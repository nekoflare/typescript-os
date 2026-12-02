//! Lowers the oxc AST to textual LLVM IR.
//!
//! Every JS value is an `i64` (NaN-boxed, see runtime/src/value.h). Operators
//! are calls to inline helpers (fastpath.rs) that compute on numbers in place
//! and call the runtime for anything else.
//!
//! Functions. Every JS function compiles to
//!   `i64 @code(i64 %callee, i64 %this, i64 %argc, ptr %argv)`
//! (natives in the runtime use the same convention) plus a static descriptor
//! (`FN_DESC_TYPE`: code, name, source text, length, flags). A function value
//! is a runtime object pointing at its descriptor and at its environment.
//!
//! Closures. A variable that a nested function mentions (by name, an
//! over-approximation) lives in a heap "box", a one-slot cell; the binding's
//! stack slot holds the box. A closure's environment is a cell holding the
//! boxes of the variables it captures, which it copies into its own frame
//! on entry. Top-level bindings are LLVM globals that every function reads
//! directly, so they are never boxed.

use std::collections::{BTreeSet, HashMap, HashSet};

use oxc_ast::ast::*;
use oxc_ast_visit::{walk, Visit};
use oxc_span::{GetSpan, Span};
use oxc_syntax::operator::{
    AssignmentOperator, BinaryOperator, LogicalOperator, UnaryOperator, UpdateOperator,
};
use oxc_syntax::scope::ScopeFlags;

use crate::arch::Arch;
use crate::constant;
use crate::debug::{self, Locator};
use crate::ir::{FunctionBuilder, ModuleBuilder};
use crate::interface::Interface;
use crate::symbols::Symbols;
use oxc_syntax::symbol::SymbolId;
use std::rc::Rc;

mod inline;
mod purity;
mod typed;
use typed::{box_double, View};
use crate::value::{imm, number_bits, FALSE, HOLE, NULL, TAG_CELL, TRUE, UNDEFINED};

pub struct CompileError {
    pub span: Span,
    pub message: String,
}

type Result<T> = std::result::Result<T, CompileError>;

fn err<T>(span: Span, message: impl Into<String>) -> Result<T> {
    Err(CompileError { span, message: message.into() })
}

/// Module specifier for compiler-provided hardware/host intrinsics.
const INTRINSICS_MODULE: &str = "jsos:intrinsics";
/// (name, arity). Each maps to `i64 @jsos_intrinsic_<name>(i64 x arity)`.
/// The `fb*` ones are kernel internals (kernel/platform/fb.c and font.c), only linked into the kernel.
const INTRINSICS: &[(&str, usize)] = &[
    ("print", 1),
    ("gc", 0),
    ("fbWidth", 0),
    ("fbHeight", 0),
    ("fontInfo", 3),
    ("fontDirection", 1),
    ("fontShape", 3),
    ("fontRasterize", 5),
    ("fbPresent", 0),
    ("fbAttach", 4),
    ("fbSetMode", 5),
    ("fbAddress", 0),
    ("fbPalette", 1),
    ("fbScreenWidth", 0),
    ("fbScreenHeight", 0),
    ("fbScale", 1),
    ("fbCursor", 2),
    ("fbCursorImage", 5),
    ("fbBackBuffer", 0),
    ("fbDirty", 0),
    ("fbIconFile", 1),
    // kernel/platform/wad.c
    ("doomWad", 0),
    // kernel/platform/images.c
    ("imageFile", 1),
    ("soundFile", 1),
    // kernel/platform/layout.cpp: Yoga
    ("layoutNew", 1),
    ("layoutFree", 1),
    ("layoutInsert", 3),
    ("layoutRemove", 2),
    ("layoutDirty", 1),
    ("layoutStyle", 4),
    ("layoutCalculate", 4),
    ("layoutResult", 1),
    // kernel/platform/machine.c
    ("timeNow", 0),
    ("wallClock", 0),
    ("bootOption", 1),
    ("machineInfo", 0),
    ("gcStats", 0),
    // kernel/platform/hw.c: raw hardware for the TypeScript drivers
    ("portRead", 2),
    ("portWrite", 3),
    ("msrRead", 2),
    ("msrWrite", 3),
    ("cpuid", 3),
    ("mapPhys", 3),
    ("physRead", 2),
    ("physWrite", 3),
    ("acpiRsdp", 0),
    ("fdtAddress", 0),
    ("halt", 0),
    ("vmwareBackdoor", 2),
    ("dmaAlloc", 3),
    // kernel/platform/exec.c
    ("rawMemory", 1),
    ("rawMemoryAt", 3),
    ("userBegin", 0),
    ("userRoot", 2),
    ("userForget", 2),
    ("userFlush", 1),
    ("userFlushAll", 0),
    ("userCode", 2),
    ("userRun", 5),
    ("dmaBarrier", 0),
    ("irqController", 1),
    ("irqLevel", 3),
    // kernel/platform/aarch64/gic.c
    ("gicInfo", 0),
    ("gicLine", 2),
    ("gicEnable", 2),
    ("gicPend", 1),
    // kernel/platform/aarch64/hw.c
    ("psciCall", 4),
    // kernel/platform/loongarch64/eiointc.c
    ("eiointcInfo", 0),
    ("eiointcLine", 2),
    ("eiointcEnable", 2),
    ("irqEnable", 1),
    ("irqTake", 0),
    ("irqOwner", 2),
    ("irqDone", 1),
    ("irqWait", 1),
    ("agentSpawn", 3),
    ("agentAlive", 1),
    ("agentKill", 1),
    ("agentId", 0),
    ("agentParent", 0),
    ("agentLoop", 1),
    ("agentPost", 3),
    ("agentReceive", 0),
    ("agentMail", 0),
    ("agentWait", 1),
    ("agentsQuiet", 0),
    ("agentsBusy", 0),
    ("clockVirtual", 0),
    ("clockNow", 0),
    ("clockSet", 1),
    ("agentNextTimer", 1),
    ("agentsNextTimer", 0),
    ("sharedHandle", 1),
    ("sharedAdopt", 1),
    ("profileStart", 1),
    ("profileDump", 0),
    // runtime/src/promise.c: the job queue, for event loops
    ("runMicrotasks", 0),
    ("takeUnhandledRejections", 0),
];

/// `jsos_fn_desc` in runtime/src/object.h: call, construct, name, source, length, flags.
const FN_DESC_TYPE: &str = "{ ptr, ptr, ptr, ptr, i32, i32 }";
/// The section of the inline caches: together in the TLS block, so that the
/// collector can scan only those written since its last collection
/// (runtime/src/gc.c; kernel/sections.ld puts them first).
const IC_SECTION: &str = ".tdata.jsos_ics";
/// `JSOS_FN_CONSTRUCTOR`: `new` makes an object and calls the function with it.
const FN_CONSTRUCTOR: u32 = 1;
/// `JSOS_FN_CLASS`: a class constructor, which can't be called without `new`.
const FN_CLASS: u32 = 2;
/// `JSOS_FN_DERIVED`: a class constructor with `extends`, which gets
/// newTarget as `this` and makes no object (super() does).
const FN_DERIVED: u32 = 4;
/// `JSOS_FN_ASYNC`: an async function, whose prototype is %AsyncFunction.prototype%.
const FN_ASYNC: u32 = 8;
/// `JSOS_FN_GENERATOR`: a generator function (its prototype, and a `prototype` of its own).
const FN_GENERATOR: u32 = 16;
/// How a generator is resumed (runtime/src/generator.c).
const RESUME_THROW: u32 = 1;
const RESUME_RETURN: u32 = 2;
/// What a step of yield* came to (jsos_yield_star_step).
const STAR_DONE: u32 = 1;
const STAR_RETURN: u32 = 2;
/// The parameters of every compiled function.
const FN_PARAMS: &str = "i64 %callee, i64 %this, i64 %argc, ptr %argv";

const RUNTIME_DECLS: &[&str] = &[
    "declare i64 @jsos_add(i64, i64)",
    "declare i64 @jsos_sub(i64, i64)",
    "declare i64 @jsos_mul(i64, i64)",
    "declare i64 @jsos_div(i64, i64)",
    "declare i64 @jsos_mod(i64, i64)",
    "declare i64 @jsos_lt(i64, i64)",
    "declare i64 @jsos_gt(i64, i64)",
    "declare i64 @jsos_le(i64, i64)",
    "declare i64 @jsos_ge(i64, i64)",
    "declare i64 @jsos_strict_eq(i64, i64)",
    "declare i64 @jsos_strict_ne(i64, i64)",
    "declare i64 @jsos_loose_eq(i64, i64)",
    "declare i64 @jsos_loose_ne(i64, i64)",
    "declare i64 @jsos_exp(i64, i64)",
    "declare i64 @jsos_bit_and(i64, i64)",
    "declare i64 @jsos_bit_or(i64, i64)",
    "declare i64 @jsos_bit_xor(i64, i64)",
    "declare i64 @jsos_shl(i64, i64)",
    "declare i64 @jsos_sar(i64, i64)",
    "declare i64 @jsos_shr(i64, i64)",
    "declare i64 @jsos_in(i64, i64)",
    "declare i64 @jsos_instanceof(i64, i64)",
    "declare i64 @jsos_bit_not(i64)",
    "declare i64 @jsos_neg(i64)",
    "declare i64 @jsos_not(i64)",
    "declare i64 @jsos_to_number(i64)",
    "declare i64 @jsos_to_numeric(i64)",
    "declare i64 @jsos_inc(i64)",
    "declare i64 @jsos_dec(i64)",
    "declare i64 @jsos_to_string(i64)",
    "declare i64 @jsos_string_concat(i64, i64)",
    "declare i64 @jsos_typeof(i64)",
    "declare i32 @jsos_truthy(i64)",
    "declare i32 @jsos_is_nullish(i64)",
    "declare void @jsos_trap(ptr) noreturn",
    "declare void @jsos_throw(i64) noreturn",
    "declare void @jsos_throw_message(ptr) noreturn",
    "declare i64 @jsos_caught()",
    "declare i64 @jsos_regexp_new(i64, i64)",
    "declare i64 @jsos_for_of_start(i64, ptr, ptr, ptr)",
    "declare i64 @jsos_for_of_next(i64, i64, ptr)",
    "declare void @jsos_for_of_close(i64, ptr)",
    "declare void @jsos_for_of_close_quietly(i64, ptr)",
    "declare void @jsos_spread_into(i64, i64, ptr)",
    "declare void @jsos_array_push(i64, i64)",
    "declare void @jsos_array_push_hole(i64)",
    "declare i64 @jsos_call_spread(i64, i64, i64, ptr)",
    "declare i64 @jsos_construct_spread(i64, i64, ptr)",
    "declare i32 @jsos_setjmp(ptr) returns_twice",
    // Async functions (runtime/src/async.c) as LLVM switched-resume coroutines.
    "declare ptr @jsos_coro_alloc(i64)",
    "declare i64 @jsos_async_start(ptr)",
    "declare void @jsos_async_resolve(ptr, i64)",
    "declare void @jsos_async_reject(ptr, i64)",
    "declare void @jsos_await(ptr, i64)",
    "declare i64 @jsos_await_result(ptr)",
    // Generators (runtime/src/generator.c), on the same coroutines.
    "declare i64 @jsos_generator_start(ptr, i64)",
    "declare void @jsos_yield(ptr, i64)",
    "declare i64 @jsos_resume_mode(ptr)",
    "declare i64 @jsos_resume_value(ptr)",
    "declare void @jsos_generator_return(ptr, i64)",
    "declare void @jsos_generator_throw(ptr, i64) noreturn",
    "declare i64 @jsos_yield_star_iterator(i64)",
    "declare i64 @jsos_iterator_next_method(i64)",
    // Async generators and async iteration (runtime/src/asyncgen.c).
    "declare i64 @jsos_async_generator_start(ptr, i64)",
    "declare i32 @jsos_async_generator_yield(ptr, i64)",
    "declare void @jsos_async_generator_complete(ptr, i64)",
    "declare void @jsos_async_generator_fail(ptr, i64)",
    "declare i64 @jsos_async_iterator(i64, ptr)",
    "declare i64 @jsos_async_next_call(i64, i64)",
    "declare i64 @jsos_async_iter_value(i64)",
    "declare i64 @jsos_async_close_start(i64)",
    "declare i64 @jsos_async_close_quietly_start(i64)",
    "declare void @jsos_async_close_check(i64)",
    "declare i64 @jsos_async_star_call(i64, i64, i64, i64)",
    "declare i32 @jsos_iter_result_done(i64)",
    "declare i64 @jsos_iter_result_value(i64)",
    "declare void @jsos_throw_no_throw_method() noreturn",
    "declare i64 @jsos_yield_star_step(ptr, i64, i64, i64, i64)",
    "declare token @llvm.coro.id(i32, ptr, ptr, ptr)",
    "declare i64 @llvm.coro.size.i64()",
    "declare ptr @llvm.coro.begin(token, ptr)",
    "declare i8 @llvm.coro.suspend(token, i1)",
    "declare void @llvm.coro.end(ptr, i1, token)",
    "@jsos_handler_top = external thread_local(localexec) global ptr",
    "declare void @jsos_runtime_init()",
    "declare void @jsos_run_jobs_at_exit()",
    "declare void @jsos_intern_literals(ptr)",
    "declare i64 @jsos_object_new()",
    "declare i64 @jsos_array_new(i64)",
    "declare void @jsos_array_init(i64, i64, i64)",
    "declare i64 @jsos_array_from(ptr, i64)",
    "declare i64 @jsos_template_object(ptr, ptr, ptr, i64)",
    "declare i64 @llvm.read_register.i64(metadata)",
    "@jsos_stack_limit = external thread_local(localexec) global i64",
    "declare void @jsos_stack_overflow() cold noreturn",
    "declare i64 @jsos_object_literal(ptr, ptr, i64, ptr)",
    "declare i64 @jsos_arguments_new(i64, ptr)",
    "declare i64 @jsos_rest_array(i64, ptr, i64)",
    "declare i64 @jsos_get(i64, i64)",
    "declare i32 @jsos_is_typed_array(i64)",
    "declare void @jsos_set(i64, i64, i64)",
    "declare void @jsos_define(i64, i64, i64, i64)",
    "declare void @jsos_define_ic(i64, i64, i64, i64, ptr)",
    "declare void @jsos_define_getter(i64, i64, i64, i64)",
    "declare void @jsos_define_setter(i64, i64, i64, i64)",
    "declare i64 @jsos_object_rest(i64, i64)",
    "declare void @jsos_destructure_check(i64)",
    "declare i32 @jsos_array_pattern_fast(i64)",
    "declare i64 @jsos_array_rest_from(i64, i64)",
    "declare i64 @jsos_class_new(ptr, i64, i64)",
    "declare i64 @jsos_delete(i64, i64)",
    "declare void @jsos_object_spread(i64, i64)",
    "declare void @jsos_object_literal_proto(i64, i64)",
    "declare i64 @jsos_for_in_keys(i64)",
    "declare i64 @jsos_array_length_raw(i64)",
    "declare i64 @jsos_array_at_raw(i64, i64)",
    "declare i64 @jsos_closure_new(ptr, i64)",
    "declare i64 @jsos_closure_env(i64)",
    "declare i64 @jsos_env_new(i64)",
    "declare i64 @jsos_box_new()",
    "declare ptr @jsos_callee_code(i64, ptr)",
    "declare i64 @jsos_construct(i64, i64, ptr, ptr)",
    "declare void @jsos_class_extend(i64, i64, i64)",
    "declare i64 @jsos_super_construct(i64, i64, i64, ptr)",
    "declare i64 @jsos_super_construct_spread(i64, i64, i64)",
    "declare i64 @jsos_super_bind(i64, i64, i64)",
    "declare i64 @jsos_derived_return(i64, i64)",
    "declare i64 @jsos_super_get(i64, i64, i64)",
    "declare i64 @jsos_call(i64, i64, i64, ptr)",
    "declare i64 @jsos_global_get(i64, ptr)",
    "declare i64 @jsos_global_typeof(i64)",
    "declare void @jsos_global_set(i64, i64, ptr)",
    "declare i64 @jsos_private_name(i64)",
    "declare i64 @jsos_private_get(i64, i64)",
    "declare void @jsos_private_set(i64, i64, i64)",
    "declare void @jsos_private_define(i64, i64, i64)",
    "declare void @jsos_private_brand_add(i64, i64)",
    "declare void @jsos_private_brand_check(i64, i64)",
    "declare void @jsos_private_static_check(i64, i64, i64)",
    "declare i64 @jsos_private_in(i64, i64, i64)",
];

/// Built-in globals, read from `@jsos_global_<name>` (runtime/src/builtins.c)
/// when the name isn't bound.
const BUILTIN_GLOBALS: &[&str] = &[
    "Object", "Function", "Array", "String", "Number", "Boolean", "Map",
    "Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError", "EvalError", "URIError",
    "AggregateError", "Promise", "Symbol", "Set", "Math", "RegExp", "WeakMap", "WeakSet", "ArrayBuffer", "Int8Array", "Uint8Array",
    "Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array", "Uint32Array", "Float32Array", "Float64Array", "DataView",
    "SharedArrayBuffer", "BigInt", "Date",
];


/// `JSOS_ATTR_DEFAULT`: writable, enumerable, configurable.
const ATTR_DEFAULT: u64 = 7;
/// Class methods: writable and configurable, not enumerable.
const ATTR_METHOD: u64 = 5;
/// Accessors in object literals (enumerable, configurable) and classes (configurable).
const ATTR_ACCESSOR: u64 = 6;
const ATTR_CLASS_ACCESSOR: u64 = 4;

// ---------------------------------------------------------------- functions in the AST

enum FnBody<'b, 'a> {
    Block(&'b FunctionBody<'a>),
    Expr(&'b Expression<'a>),
    /// A class's field initialisers, defined in order on `this`.
    Fields(Vec<&'b PropertyDefinition<'a>>),
}

/// A function, arrow, method, accessor, class constructor or class field
/// initialiser to compile.
/// The functions inlining their fast paths throughout (`Compiler::hot`).
struct Hot {
    /// `NAME|FILE` of each.
    names: HashSet<String>,
    /// Base names of the input's files, by `debug::Loc::file`.
    files: Vec<String>,
    locator: Locator,
}

struct FnSrc<'b, 'a> {
    span: Span,
    /// The text `toString` returns (the whole class, for constructors).
    source: Span,
    params: Option<&'b FormalParameters<'a>>,
    body: Option<FnBody<'b, 'a>>,
    arrow: bool,
    is_async: bool,
    generator: bool,
    /// A named function expression's own name, bound inside it.
    self_name: Option<&'b BindingIdentifier<'a>>,
    /// Whether `new` may call it (ordinary functions and classes, not methods or arrows).
    constructor: bool,
    /// A class constructor: only `new` may call it.
    class: bool,
    /// A class constructor with `extends`.
    derived: bool,
    /// The hidden binding holding the home object `super.x` looks up from:
    /// `HOME_PROTO` (class methods, constructors, instance fields) or
    /// `HOME_CLASS` (static methods and fields). Arrows use their parent's.
    home: Option<&'static str>,
    /// A class's instance initialiser that adds the class's brand
    /// (`BRAND`) to `this` before its fields: the class has private
    /// methods or accessors.
    brand: bool,
}

/// Hidden bindings in a class's scope: its prototype and the class itself
/// (home objects for `super.x`).
const HOME_PROTO: &str = "%proto";
const HOME_CLASS: &str = "%class";
/// Hidden bindings in a derived constructor: newTarget and the constructor
/// itself (whose [[Prototype]] super() constructs).
const NEW_TARGET: &str = "new.target";
const ACTIVE_FN: &str = "%fn";
/// A hidden binding in the scope of a class with private methods or
/// accessors: its brand (a private name), which its instances get.
const BRAND: &str = "%brand";

/// The hidden bindings a class declares for its private name `#x` (each
/// where its kind of member has it): the private name of a field, a
/// method itself, an accessor's getter and setter, and what a method or
/// accessor is checked against (`BRAND`'s value, or the class for a
/// static one).
fn private_bindings(name: &str) -> [String; 4] {
    [name.to_string(), format!("get {name}"), format!("set {name}"), format!("{name} brand")]
}

/// What a class's private name `#x` is, at compile time (`Compiler::privates`).
#[derive(Clone)]
struct Private {
    kind: PrivateKind,
    is_static: bool,
    /// The class's name as V8's messages have it ("anonymous").
    class_name: String,
}

#[derive(Clone, Copy, PartialEq)]
enum PrivateKind {
    Field,
    Method,
    Accessor { get: bool, set: bool },
}

impl<'b, 'a> FnSrc<'b, 'a> {
    fn function(f: &'b Function<'a>, method: bool) -> Self {
        let expression = f.r#type == FunctionType::FunctionExpression;
        FnSrc {
            span: f.span,
            source: f.span,
            params: Some(&f.params),
            body: f.body.as_deref().map(FnBody::Block),
            arrow: false,
            is_async: f.r#async,
            generator: f.generator,
            self_name: if expression && !method { f.id.as_ref() } else { None },
            constructor: !method && !f.r#async && !f.generator,
            class: false,
            derived: false,
            home: None,
            brand: false,
        }
    }

    /// A class's constructor (an empty one if it has none).
    fn class_constructor(class: &'b Class<'a>, ctor: Option<&'b Function<'a>>) -> Self {
        let derived = class.heritage.is_some();
        FnSrc {
            span: ctor.map_or(class.span, |f| f.span),
            source: class.span,
            params: ctor.map(|f| &*f.params),
            body: ctor.and_then(|f| f.body.as_deref()).map(FnBody::Block),
            arrow: false,
            is_async: false,
            generator: false,
            self_name: None,
            constructor: true,
            class: true,
            derived,
            home: Some(HOME_PROTO),
            brand: false,
        }
    }

    /// A method-like function that defines these fields on `this`.
    fn fields(span: Span, fields: Vec<&'b PropertyDefinition<'a>>, home: &'static str) -> Self {
        FnSrc {
            span,
            source: span,
            params: None,
            body: Some(FnBody::Fields(fields)),
            arrow: false,
            is_async: false,
            generator: false,
            self_name: None,
            constructor: false,
            class: false,
            derived: false,
            home: Some(home),
            brand: false,
        }
    }

    fn with_home(mut self, home: &'static str) -> Self {
        self.home = Some(home);
        self
    }

    fn arrow(a: &'b ArrowFunctionExpression<'a>) -> Self {
        let body = match &a.body {
            ArrowFunctionBody::FunctionBody(b) => FnBody::Block(b),
            e => FnBody::Expr(e.to_expression()),
        };
        FnSrc {
            span: a.span,
            source: a.span,
            params: Some(&a.params),
            body: Some(body),
            arrow: true,
            is_async: a.r#async,
            generator: false,
            self_name: None,
            constructor: false,
            class: false,
            derived: false,
            home: None,
            brand: false,
        }
    }

    fn visit<'v, V: Visit<'a>>(&self, v: &mut V) {
        if let Some(p) = self.params {
            v.visit_formal_parameters(p);
        }
        match &self.body {
            Some(FnBody::Block(b)) => v.visit_function_body(b),
            Some(FnBody::Expr(e)) => v.visit_expression(e),
            Some(FnBody::Fields(fields)) => fields.iter().filter_map(|f| f.value.as_ref()).for_each(|e| v.visit_expression(e)),
            None => {}
        }
    }

    fn param_items(&self) -> &'b [FormalParameter<'a>] {
        self.params.map_or(&[], |p| &p.items)
    }

    /// The `length` property: parameters before the first default or rest.
    fn length(&self) -> usize {
        self.param_items().iter().take_while(|p| p.initializer.is_none()).count()
    }
}

/// The names a function mentions that may refer to bindings outside it:
/// every identifier anywhere inside (nested functions included), plus
/// `this` and `arguments` when the function is an arrow and they aren't
/// inside a nested non-arrow function (which has its own).
fn free_names(f: &FnSrc) -> BTreeSet<String> {
    struct Names {
        names: BTreeSet<String>,
        arrow: bool,
        depth: usize,
    }
    impl<'a> Visit<'a> for Names {
        fn visit_identifier_reference(&mut self, it: &IdentifierReference<'a>) {
            if it.name != "arguments" || (self.arrow && self.depth == 0) {
                self.names.insert(it.name.to_string());
            }
        }
        fn visit_this_expression(&mut self, _: &ThisExpression) {
            if self.arrow && self.depth == 0 {
                self.names.insert("this".into());
            }
        }
        // `super` reads the home object from the class's scope, and in an
        // arrow also `this` and (for super()) the constructor's hidden bindings.
        fn visit_super(&mut self, _: &Super) {
            if self.depth == 0 {
                self.names.extend([HOME_PROTO, HOME_CLASS].map(String::from));
                if self.arrow {
                    self.names.extend(["this", NEW_TARGET, ACTIVE_FN].map(String::from));
                }
            }
        }
        fn visit_function(&mut self, it: &Function<'a>, flags: ScopeFlags) {
            self.depth += 1;
            walk::walk_function(self, it, flags);
            self.depth -= 1;
        }
        // A private name's bindings (whichever its class has).
        fn visit_private_identifier(&mut self, it: &PrivateIdentifier<'a>) {
            self.names.extend(private_bindings(&format!("#{}", it.name)));
        }
    }
    let mut v = Names { names: BTreeSet::new(), arrow: f.arrow, depth: 0 };
    f.visit(&mut v);
    if let Some(FnBody::Fields(fields)) = &f.body {
        // Private fields are defined with their names' bindings.
        for f in fields {
            if let PropertyKey::PrivateIdentifier(id) = &f.key {
                v.visit_private_identifier(id);
            }
        }
    }
    if f.brand {
        v.names.insert(BRAND.into());
    }
    v.names
}

/// Names that functions nested directly in some code mention (`free_names`
/// of each): the code's bindings with these names must be boxed.
struct NestedNames(HashSet<String>);

impl<'a> Visit<'a> for NestedNames {
    fn visit_function(&mut self, it: &Function<'a>, _: ScopeFlags) {
        self.0.extend(free_names(&FnSrc::function(it, false)));
    }
    fn visit_arrow_function_expression(&mut self, it: &ArrowFunctionExpression<'a>) {
        self.0.extend(free_names(&FnSrc::arrow(it)));
    }
    fn visit_property_definition(&mut self, it: &PropertyDefinition<'a>) {
        self.0.extend(free_names(&FnSrc::fields(it.span, vec![it], HOME_PROTO)));
        // A computed key is evaluated by the code the class is in.
        if let Some(e) = it.key.as_expression() {
            self.visit_expression(e);
        }
    }
}

/// The names of a function that always hold numbers (numeric.rs).
fn numeric_fn(
    src: &FnSrc,
    excluded: &dyn Fn(SymbolId) -> bool,
    assumed: &HashSet<SymbolId>,
    views: &HashSet<SymbolId>,
    scoping: &oxc_semantic::Scoping,
    num_fns: &HashMap<SymbolId, usize>,
) -> crate::numeric::Numeric {
    crate::numeric::numeric_bindings(
        &|v| {
            if let Some(p) = src.params {
                v.params(p);
            }
            match &src.body {
                Some(FnBody::Block(b)) => v.body(b),
                Some(FnBody::Expr(e)) => v.expression(e),
                Some(FnBody::Fields(fields)) => fields.iter().filter_map(|f| f.value.as_ref()).for_each(|e| v.expression(e)),
                None => {}
            }
        },
        excluded,
        assumed,
        views,
        scoping,
        num_fns,
    )
}

fn nested_names_fn(f: &FnSrc) -> HashSet<String> {
    let mut v = NestedNames(HashSet::new());
    f.visit(&mut v);
    v.0
}

/// Whether a function's own code (parameters and body, including arrow
/// functions but not nested `function`s, which have their own) mentions `arguments`.
fn uses_arguments(f: &FnSrc) -> bool {
    struct Finder(bool);
    impl<'a> Visit<'a> for Finder {
        fn visit_identifier_reference(&mut self, it: &IdentifierReference<'a>) {
            self.0 |= it.name == "arguments";
        }
        fn visit_function(&mut self, _: &Function<'a>, _: ScopeFlags) {}
    }
    let mut finder = Finder(false);
    f.visit(&mut finder);
    finder.0
}

/// Whether `e` is an anonymous function or arrow, which takes its name from
/// where it is defined (`const f = () => {}`).
fn is_anonymous_function(e: &Expression) -> bool {
    match e {
        Expression::ParenthesizedExpression(p) => is_anonymous_function(&p.expression),
        Expression::FunctionExpression(f) => f.id.is_none(),
        Expression::ArrowFunctionExpression(_) => true,
        Expression::ClassExpression(c) => c.id.is_none(),
        _ => false,
    }
}

// ---------------------------------------------------------------- bindings

/// An assignment target, with its object and key already evaluated.
enum Place<'p> {
    Var(&'p str, Span),
    /// `computed`: `o[k]` rather than `o.name`.
    Member { obj: String, key: String, computed: bool },
    /// `o.#x`.
    Private { obj: String, name: String },
}

/// How a call to a binding can skip the generic path.
#[derive(Clone)]
enum Direct {
    /// A top-level function that is never reassigned: call its code.
    Function(String),
    /// An imported intrinsic: call it with plain arguments.
    Intrinsic(&'static str, usize),
}

#[derive(Clone)]
struct Binding {
    /// The stack slot or global holding the value, or the box if `boxed`.
    ptr: String,
    constant: bool,
    init: Init,
    boxed: bool,
    direct: Option<Direct>,
    /// Its stack slot is read and written with volatile accesses: it is
    /// assigned in a `try` block, after which a throw may resume the code at
    /// the `try` (a second return from jsos_setjmp), where the value must
    /// come from memory and not from a register saved before (see `try_stmt`).
    volatile: bool,
    /// Always a number (numeric.rs): its stack slot is a `double`.
    numeric: bool,
    /// Always the same typed array: its data, length and kind (typed.rs).
    view: Option<typed::View>,
    /// The counter of a counted loop while it runs (typed.rs): an `i32`
    /// slot that holds its value instead of `ptr`.
    int_slot: Option<String>,
    /// Its symbol (oxc_semantic), unless codegen made it up (`this`, ...).
    sym: Option<SymbolId>,
    /// A numeric `const` initialised with an integer of these bounds
    /// (typed.rs): its slot holds an i64 instead of a double.
    int_range: Option<(i64, i64)>,
}

/// The module's typed arrays (`module_views`) with views in this function.
fn module_view_syms(cx: &FnCtx) -> HashSet<SymbolId> {
    cx.scopes[0].values().filter(|b| b.view.as_ref().is_some_and(|v| v.module.is_some())).filter_map(|b| b.sym).collect()
}

impl Binding {
    /// Whether it has a view that can be used here: it's initialised, or
    /// it's a module's typed array, whose view falls back to the binding.
    fn has_view(&self) -> bool {
        self.view.as_ref().is_some_and(|v| self.init == Init::Yes || v.module.is_some())
    }
}

/// Whether a binding is known to be initialised at the code being compiled
/// (the temporal dead zone of `let`/`const`/parameters).
#[derive(Clone, Copy, PartialEq)]
enum Init {
    Yes,
    /// Still in the TDZ here: any access throws.
    No,
    /// Only known at run time; the slot holds `HOLE` until initialised.
    Unknown,
}

/// A `break`/`continue` target: a loop, a `switch`, or a labeled statement.
struct Loop {
    break_label: String,
    /// `None` for `switch` and labeled non-loop statements.
    continue_label: Option<String>,
    /// Labels attached to this statement (`a: b: while (...)`).
    labels: Vec<String>,
    /// Whether an unlabeled `break` may target it (loops and `switch`, not labeled blocks).
    unlabeled: bool,
    /// `FnCtx::cleanups.len()` outside it: breaking out leaves the ones above.
    cleanups: usize,
    /// The same at the point `continue` jumps to (more for for-of, whose
    /// iterator stays open).
    continue_cleanups: usize,
}

/// Something to do when control leaves a region of code by `break`,
/// `continue` or `return`.
#[derive(Clone)]
enum Cleanup {
    /// A `try` block (or a catch block with a finally): unregister its
    /// handler (an alloca of `Arch::handler_regs` + 1 words). Then the label
    /// a throw lands on, which an await's resume re-arms it with.
    Handler(String, String),
    /// Run the finally block `FnCtx::finallys[i]` on the way out.
    Finally(usize),
    /// Close this for-of iterator (IteratorClose).
    /// for...of's iterator (or array) and its position slot (jsos_for_of_start).
    CloseIterator(String, String),
    /// Close this for-await iterator (AsyncIteratorClose: awaits return()).
    AsyncCloseIterator(String),
}

/// A finally block. Code reaching it records why in `kind` (one of the
/// `FIN_*` values or `FIN_JUMP + i` for `targets[i]`) and, for a return or
/// throw, the value in `value`; after the block, code dispatches on `kind`.
struct Finally {
    entry: String,
    kind: String,
    value: String,
    /// The break/continue targets jumps through this block go on to: (label, `Loop::cleanups`).
    targets: Vec<(String, usize)>,
    has_return: bool,
}

const FIN_NORMAL: usize = 0;
const FIN_THROW: usize = 1;
const FIN_RETURN: usize = 2;
const FIN_JUMP: usize = 3;

/// Where an abrupt completion goes.
enum Exit {
    /// `break`/`continue` to this label, leaving cleanups down to the depth given with it.
    Label(String),
    /// `return` this value from the function.
    Return(String),
}

/// Pointer to slot `i` of the cell that value `v` points to.
fn cell_slot(fb: &mut FunctionBuilder, v: &str, i: usize) -> String {
    let s = fb.value(&format!("shl i64 {v}, 16"));
    let a = fb.value(&format!("ashr i64 {s}, 16"));
    let p = fb.value(&format!("inttoptr i64 {a} to ptr"));
    // The cell header is 8 bytes (runtime/src/gc.h).
    fb.value(&format!("getelementptr i8, ptr {p}, i64 {}", 8 + 8 * i))
}

/// Whether `e` is a constant (crate::constant) and truthy, with `undefined`
/// the global one only where no binding shadows it.
fn known_truthiness(cx: &FnCtx, e: &Expression) -> Option<bool> {
    constant::truthiness(e, &|n, s| cx.resolve(n, s).is_none())
}

/// For a switch whose discriminant and case tests are all constants, the
/// case it enters (`default`'s when none match), or `Some(None)` when it
/// enters none.
fn known_switch_entry(cx: &FnCtx, s: &SwitchStatement) -> Option<Option<usize>> {
    let g = |n: &str, sp| cx.resolve(n, sp).is_none();
    let disc = constant::value(&s.discriminant, &g)?;
    let mut tests = Vec::new();
    for case in &s.cases {
        tests.push(match &case.test {
            Some(t) => Some(constant::value(t, &g)?),
            None => None,
        });
    }
    let hit = tests.iter().position(|t| t.as_ref().is_some_and(|t| constant::strict_eq(&disc, t)));
    Some(hit.or_else(|| tests.iter().position(Option::is_none)))
}

fn read_binding(fb: &mut FunctionBuilder, b: &Binding) -> String {
    if b.int_range.is_some() {
        let i = fb.value(&format!("load i64, ptr {}", b.ptr));
        let d = fb.value(&format!("sitofp i64 {i} to double"));
        return fb.value(&format!("bitcast double {d} to i64"));
    }
    if let Some(slot) = &b.int_slot {
        let i = fb.value(&format!("load i32, ptr {slot}"));
        let d = fb.value(&format!("sitofp i32 {i} to double"));
        return fb.value(&format!("bitcast double {d} to i64"));
    }
    if b.numeric {
        let d = fb.value(&format!("load double, ptr {}", b.ptr));
        return box_double(fb, &d);
    }
    let vol = if b.volatile { "volatile " } else { "" };
    let v = fb.value(&format!("load {vol}i64, ptr {}", b.ptr));
    if !b.boxed {
        return v;
    }
    let slot = cell_slot(fb, &v, 0);
    fb.value(&format!("load i64, ptr {slot}"))
}

fn write_binding(fb: &mut FunctionBuilder, b: &Binding, v: &str) {
    if b.int_range.is_some() {
        // Always an integer in range (numeric.rs), so this is exact.
        let d = fb.value(&format!("call double @jsos.to_double(i64 {v})"));
        let i = fb.value(&format!("fptosi double {d} to i64"));
        fb.emit(&format!("store i64 {i}, ptr {}", b.ptr));
        return;
    }
    if b.numeric {
        // Always a number (numeric.rs), so this only unboxes it.
        let d = fb.value(&format!("call double @jsos.to_double(i64 {v})"));
        fb.emit(&format!("store double {d}, ptr {}", b.ptr));
        return;
    }
    let vol = if b.volatile { "volatile " } else { "" };
    if b.boxed {
        let bx = fb.value(&format!("load {vol}i64, ptr {}", b.ptr));
        let slot = cell_slot(fb, &bx, 0);
        fb.emit(&format!("store i64 {v}, ptr {slot}"));
        // The box may be old (runtime/src/gc.h, the write barrier).
        let cell = fb.value(&format!("getelementptr i8, ptr {slot}, i64 -8"));
        fb.emit(&format!("call void @jsos.wb(ptr {cell}, i64 {v})"));
    } else {
        fb.emit(&format!("store {vol}i64 {v}, ptr {}", b.ptr));
    }
}

/// Argument `i` of the current function, or undefined if it wasn't passed.
fn arg_value(fb: &mut FunctionBuilder, i: usize) -> String {
    let slot = fb.alloca("arg");
    fb.emit(&format!("store i64 {}, ptr {slot}", c(UNDEFINED)));
    let has = fb.value(&format!("icmp ugt i64 %argc, {i}"));
    let load_l = fb.label("arg.load");
    let done_l = fb.label("arg.done");
    fb.terminate(&format!("br i1 {has}, label %{load_l}, label %{done_l}"));
    fb.block(&load_l);
    let p = fb.value(&format!("getelementptr i64, ptr %argv, i64 {i}"));
    let v = fb.value(&format!("load i64, ptr {p}"));
    fb.emit(&format!("store i64 {v}, ptr {slot}"));
    fb.block(&done_l);
    fb.value(&format!("load i64, ptr {slot}"))
}

/// Per-function compilation state.
struct FnCtx {
    fb: FunctionBuilder,
    scopes: Vec<HashMap<String, Binding>>,
    loops: Vec<Loop>,
    /// Labels seen directly before the loop statement about to be compiled.
    pending_labels: Vec<String>,
    /// Compiling a loop's copy for a pristine Math (purity.rs): inline Math
    /// calls need no guard.
    math_unguarded: bool,
    /// Index of the scope that holds parameters and `var`s.
    fn_scope: usize,
    /// In `jsos_main` only: top-level names that live in LLVM globals.
    module_globals: HashMap<String, String>,
    /// Names mentioned by nested functions: the bindings codegen makes up
    /// (`this`, `arguments`, home objects) with these are boxed. Bindings
    /// with symbols are boxed when `symbols` says they are captured.
    boxed: HashSet<String>,
    symbols: Rc<Symbols>,
    /// Declarations of bindings that always hold numbers (numeric.rs): their slots are doubles.
    numeric: HashSet<Span>,
    /// Declarations of numeric `let`s that always hold integers within these
    /// bounds (numeric.rs): their slots are i64s.
    int_ranges: HashMap<Span, (i64, i64)>,
    /// Compiling the generic copy of a versioned loop: loops inside it
    /// aren't versioned again (typed.rs).
    no_loop_versions: bool,
    /// The unchecked copies of counted loops being compiled, innermost last.
    unchecked: Vec<typed::Unchecked>,
    /// The calls being inlined, innermost last (inline.rs).
    inlining: Vec<inline::Frame>,
    /// Source bytes of callees inlined into this function so far (inline.rs).
    inlined: u32,
    /// What leaving the code being compiled must do, innermost last.
    cleanups: Vec<Cleanup>,
    finallys: Vec<Finally>,
    /// A derived class constructor: what it returns goes through
    /// `jsos_derived_return`.
    derived: bool,
    /// See `FnSrc::home`.
    home: Option<&'static str>,
    /// In an async function: its coroutine.
    coro: Option<Coro>,
    /// The optional chains (`a?.b.c`) being compiled, innermost last: the
    /// slot for the chain's value and the block after it, where a `?.` on
    /// null or undefined goes with undefined in the slot.
    chains: Vec<(String, String)>,
}

/// A `[...]` pattern's iterator (see `pattern_iter_start`).
struct PatternIter {
    it: String,
    next: String,
    /// for...of's position slot (arrays' fast path).
    pos: String,
    /// Volatile: whether the iterator is done (or threw while stepping).
    done: String,
    handler: String,
    landing: String,
}

#[derive(Clone, Copy, PartialEq)]
enum CoroKind {
    Async,
    Generator,
    AsyncGenerator,
}

/// An async function's or generator's coroutine (see "async functions").
#[derive(Clone)]
struct Coro {
    kind: CoroKind,
    /// The coroutine handle (`ptr`): where the runtime (async.c,
    /// generator.c) finds the frame's header.
    hdl: String,
    /// What the call returns: the promise, the generator object.
    result: String,
    /// The block that returns from the ramp (or the resume function).
    ret: String,
}

impl FnCtx {
    /// Top-level code. Declarations in its outermost scope become globals.
    fn new_main(signature: String, module_globals: HashMap<String, String>, boxed: HashSet<String>, symbols: Rc<Symbols>) -> Self {
        Self {
            fb: FunctionBuilder::new(signature),
            scopes: vec![HashMap::new()],
            loops: vec![],
            pending_labels: vec![],
            math_unguarded: false,
            fn_scope: 0,
            module_globals,
            boxed,
            symbols,
            numeric: HashSet::new(),
            int_ranges: HashMap::new(),
            no_loop_versions: false,
            unchecked: vec![],
            inlining: vec![],
            inlined: 0,
            cleanups: vec![],
            finallys: vec![],
            derived: false,
            home: None,
            coro: None,
            chains: vec![],
        }
    }

    /// A function body, which sees the module's top-level bindings. Its
    /// scopes are [module, captured variables, parameters and vars, ...].
    fn new_function(
        signature: String,
        mut module: HashMap<String, Binding>,
        boxed: HashSet<String>,
        symbols: Rc<Symbols>,
    ) -> Self {
        for b in module.values_mut() {
            b.volatile = b.sym.is_some_and(|s| symbols.is_volatile(s));
        }
        Self {
            fb: FunctionBuilder::new(signature),
            scopes: vec![module, HashMap::new()],
            loops: vec![],
            pending_labels: vec![],
            math_unguarded: false,
            fn_scope: 2,
            module_globals: HashMap::new(),
            boxed,
            symbols,
            numeric: HashSet::new(),
            int_ranges: HashMap::new(),
            no_loop_versions: false,
            unchecked: vec![],
            inlining: vec![],
            inlined: 0,
            cleanups: vec![],
            finallys: vec![],
            derived: false,
            home: None,
            coro: None,
            chains: vec![],
        }
    }

    /// Storage for a new binding in the innermost scope: a global at the
    /// top level of the module, else a stack slot (holding a fresh box, if
    /// a nested function may capture it).
    /// `decl`: the span of its declaration's binding identifier, if any.
    fn new_binding(&mut self, name: &str, constant: bool, init: Init, numeric: bool, decl: Option<Span>) -> Binding {
        let sym = decl.and_then(|d| self.symbols.symbol(d));
        let volatile = sym.is_some_and(|s| self.symbols.is_volatile(s));
        if let Some(g) = self.module_globals.get(name).filter(|_| self.scopes.len() == 1) {
            return Binding { ptr: g.clone(), constant, init, boxed: false, direct: None, volatile, numeric: false, view: None, int_slot: None, sym, int_range: None };
        }
        let boxed = match sym {
            Some(s) => self.symbols.is_captured(s),
            None => self.boxed.contains(name),
        };
        if numeric && !boxed && !volatile && init != Init::Unknown {
            if let Some(&range) = decl.and_then(|d| self.int_ranges.get(&d)) {
                let ptr = self.fb.alloca(name);
                return Binding { ptr, constant, init, boxed: false, direct: None, volatile: false, numeric: true, view: None, int_slot: None, sym, int_range: Some(range) };
            }
            let ptr = self.fb.alloca_double(name);
            return Binding { ptr, constant, init, boxed: false, direct: None, volatile: false, numeric: true, view: None, int_slot: None, sym, int_range: None };
        }
        let ptr = self.fb.alloca(name);
        if boxed {
            let b = self.fb.value("call i64 @jsos_box_new()");
            let vol = if volatile { "volatile " } else { "" };
            self.fb.emit(&format!("store {vol}i64 {b}, ptr {ptr}"));
        }
        Binding { ptr, constant, init, boxed, direct: None, volatile, numeric: false, view: None, int_slot: None, sym, int_range: None }
    }

    /// Give a boxed binding a fresh box holding its current value (a new
    /// binding per loop iteration, so closures from different iterations
    /// don't share it).
    fn rebox(&mut self, b: &Binding) {
        if b.boxed {
            let v = read_binding(&mut self.fb, b);
            let nb = self.fb.value("call i64 @jsos_box_new()");
            let vol = if b.volatile { "volatile " } else { "" };
            self.fb.emit(&format!("store {vol}i64 {nb}, ptr {}", b.ptr));
            write_binding(&mut self.fb, b, &v);
        }
    }

    /// The binding `name` means here, by name and scope: for the bindings
    /// codegen makes up (`this`, `arguments`, hidden names), and for names
    /// it has just declared.
    fn lookup(&self, name: &str) -> Option<&Binding> {
        self.scopes.iter().rev().find_map(|s| s.get(name))
    }

    /// The binding the identifier reference `name` at `span` refers to: the
    /// one with its symbol (oxc_semantic), or none if nothing declares it
    /// (a global object property) unless codegen made it up (`arguments`).
    fn resolve(&self, name: &str, span: Span) -> Option<&Binding> {
        match self.symbols.reference(span) {
            Some(Some(sym)) => self
                .scopes
                .iter()
                .rev()
                .find_map(|s| s.get(name).filter(|b| b.sym == Some(sym)))
                .or_else(|| self.lookup(name)),
            Some(None) => self.lookup(name).filter(|b| b.sym.is_none()),
            None => self.lookup(name),
        }
    }

    fn declare(&mut self, span: Span, name: &str, constant: bool, init: Init) -> Result<Binding> {
        // oxc_semantic rejects real redeclarations; what is left here is
        // legal but not supported (two function declarations of one name
        // in a body, where the last should win).
        if self.scopes.last().unwrap().contains_key(name) {
            return err(span, format!("declaring `{name}` twice in one scope is not supported yet"));
        }
        let numeric = self.numeric.contains(&span);
        let b = self.new_binding(name, constant, init, numeric, Some(span));
        self.scopes.last_mut().unwrap().insert(name.to_string(), b.clone());
        Ok(b)
    }
}

pub struct Compiler<'s> {
    module: ModuleBuilder,
    source: &'s str,
    /// Symbols and references (oxc_semantic).
    scoping: &'s oxc_semantic::Scoping,
    /// Top-level bindings (functions, imports, `let`/`const`/`var`), stored
    /// in LLVM globals so that every function can see them.
    module_bindings: HashMap<String, Binding>,
    /// Names of top-level functions and imports.
    module_functions: HashSet<String>,
    /// Top-level bindings that only ever hold one typed array, once
    /// initialised (`const t = new Int8Array(...)`, or a `var` nothing
    /// reassigns), and its kind: functions index them through views.
    module_views: HashMap<SymbolId, u64>,
    /// Top-level functions (never reassigned, of the shape inlining needs)
    /// whose every return gives a number when their parameters are
    /// numbers, and how many parameters they have: a call of one with that
    /// many numbers is a number (numeric.rs's `is_num`).
    num_fns: HashMap<SymbolId, usize>,
    /// Captured, volatile and assigned bindings (symbols.rs).
    symbols: Rc<Symbols>,
    /// Top-level functions calls may be inlined to (inline.rs), by symbol.
    /// Pointers into the parser's arena, which outlives code generation.
    inlinable: HashMap<SymbolId, *const Function<'static>>,
    /// Top-level functions of that shape, whatever their size (purity.rs).
    simple_functions: HashMap<SymbolId, *const Function<'static>>,
    /// Descriptor of each intrinsic's wrapper function, made on first import.
    intrinsic_descs: HashMap<&'static str, String>,
    next_fn: usize,
    /// Inline caches made so far (`@.ic.N`, one per `o.name` site).
    next_ic: usize,
    /// Constant tables of array and object literals (`@.elems.N`, `@.keys.N`).
    next_elems: usize,
    /// Tagged templates' sites made so far (`@.tpl.START`, by where their
    /// template starts in the source: a body compiled more than once, inlined or in
    /// versions, still has one strings array per site).
    template_sites: HashSet<u32>,
    arch: Arch,
    /// Compiling one module of several (see "modules"): its ID, and whether
    /// it's the entry (which defines `jsos_main`). None: a whole program.
    module_id: Option<String>,
    entry: bool,
    /// Exported names of each exported top-level binding (by local name).
    exports: HashMap<String, Vec<String>>,
    /// Modules this one imports, in the order it imports them.
    deps: Vec<String>,
    /// Imported bindings' globals declared so far.
    imported_globals: HashSet<String>,
    /// Where the program's modules are (`ID.js` each), for their interfaces.
    module_root: std::path::PathBuf,
    /// This module's interface, and those of the modules it imports.
    interface: Interface,
    dep_interfaces: HashMap<String, Interface>,
    /// Debug information (`-g`), and where the input's offsets came from.
    debug: Option<(debug::Shared, Locator)>,
    /// The functions a profile found hot (`--hot`; `hot`).
    hot: Option<Hot>,
    /// The classes and functions being compiled, outermost first: what a
    /// function's name is qualified with in the debug information.
    debug_names: Vec<String>,
    /// The private names of the classes being compiled, innermost last.
    privates: Vec<HashMap<String, Private>>,
}

/// What compiling a module gives besides its IR: its interface, and the
/// modules whose interfaces it used (for make).
pub struct Compiled {
    pub ir: String,
    pub interface: Interface,
    pub deps: Vec<String>,
}

fn c(bits: u64) -> String {
    imm(bits)
}

impl<'s> Compiler<'s> {
    pub fn new(source: &'s str, scoping: &'s oxc_semantic::Scoping, arch: Arch) -> Self {
        Self {
            arch,
            module: ModuleBuilder::default(),
            source,
            scoping,
            module_bindings: HashMap::new(),
            module_functions: HashSet::new(),
            module_views: HashMap::new(),
            num_fns: HashMap::new(),
            symbols: Rc::default(),
            inlinable: HashMap::new(),
            simple_functions: HashMap::new(),
            intrinsic_descs: HashMap::new(),
            next_fn: 0,
            next_ic: 0,
            next_elems: 0,
            template_sites: HashSet::new(),
            module_id: None,
            entry: false,
            exports: HashMap::new(),
            deps: Vec::new(),
            imported_globals: HashSet::new(),
            module_root: std::path::PathBuf::new(),
            interface: Interface::new(),
            dep_interfaces: HashMap::new(),
            debug: None,
            debug_names: Vec::new(),
            privates: Vec::new(),
            hot: None,
        }
    }

    /// Emit debug information: `info` for the module, `locator` saying
    /// where offsets of the input came from.
    pub fn debug(mut self, info: debug::Shared, locator: Locator) -> Self {
        self.module.debug = Some(info.clone());
        self.debug = Some((info, locator));
        self
    }

    /// Inline the fast paths in the functions `list` names (one a line,
    /// `NAME|FILE`: a function as debug information names it, qualified by
    /// what encloses it, and the base name of the file it's in; `#` starts a
    /// comment), as well as in loops (ir.rs, FunctionBuilder::hot).
    /// `files` and `locator` say where the input's offsets came from.
    pub fn hot(mut self, list: &str, files: &[(String, String)], locator: Locator) -> Self {
        let names = list.lines().map(str::trim).filter(|l| !l.is_empty() && !l.starts_with('#')).map(String::from).collect();
        let files = files.iter().map(|(name, _)| name.rsplit('/').next().unwrap_or(name).to_string()).collect();
        self.hot = Some(Hot { names, files, locator });
        self
    }

    /// Whether the function at `offset`, `name` qualified as for
    /// debug_function, is on the hot list.
    fn listed_hot(&self, name: &str, offset: u32) -> bool {
        let Some(hot) = &self.hot else { return false };
        let Some(at) = hot.locator.locate(offset) else { return false };
        let own = if name.is_empty() { "<anonymous>" } else { name };
        let mut parts: Vec<&str> = self.debug_names.iter().map(String::as_str).collect();
        if parts.last() != Some(&own) {
            parts.push(own);
        }
        hot.names.contains(&format!("{}|{}", parts.join("."), hot.files[at.file]))
    }

    /// Gives `fb` a subprogram, `name` qualified by what encloses it (a
    /// class's constructor is the class's name alone), for code at `offset`
    /// of the input.
    fn debug_function(&mut self, fb: &mut FunctionBuilder, name: &str, offset: u32) {
        let Some((info, locator)) = &self.debug else { return };
        let Some(at) = locator.locate(offset) else { return };
        let own = if name.is_empty() { "<anonymous>" } else { name };
        let mut parts: Vec<&str> = self.debug_names.iter().map(String::as_str).collect();
        if parts.last() != Some(&own) {
            parts.push(own);
        }
        let sp = info.borrow_mut().subprogram(&parts.join("."), at);
        fb.set_debug(info.clone(), sp, at);
    }

    /// Code emitted from now on comes from `offset`; returns where it came from before.
    fn debug_at(&self, cx: &mut FnCtx, offset: u32) -> Option<debug::Loc> {
        let before = cx.fb.loc;
        if let Some((_, locator)) = &self.debug {
            if let Some(at) = locator.locate(offset) {
                cx.fb.loc = Some(at);
            }
        }
        before
    }

    /// Compile as module `id` of a program of several (`entry`: the one
    /// `jsos_main` starts), instead of as a whole program. The program's
    /// modules are `root/ID.js`.
    pub fn module(mut self, id: String, entry: bool, root: std::path::PathBuf) -> Self {
        self.module_id = Some(id);
        self.entry = entry;
        self.module_root = root;
        self
    }

    /// The symbol of top-level function `name`'s code: `jsf.ID.NAME` if
    /// other modules call it directly (interface.rs), else internal.
    fn function_code(&self, name: &str) -> String {
        match &self.module_id {
            Some(id) if self.interface.values().any(|l| l == name) => format!("@\"jsf.{id}.{}\"", llvm_name_part(name)),
            _ => format!("@\"js.{name}\""),
        }
    }

    /// Bindings that can't live in numeric slots: boxed or volatile ones.
    fn excluded(&self, sym: SymbolId) -> bool {
        self.symbols.is_captured(sym) || self.symbols.is_volatile(sym)
    }

    pub fn compile(mut self, program: &Program) -> Result<Compiled> {
        for d in RUNTIME_DECLS.iter().map(|d| d.to_string()).chain(crate::fastpath::decls()) {
            self.module.declare(&d);
        }
        for f in crate::fastpath::helpers() {
            self.module.add_function(f);
        }
        for (name, arity) in INTRINSICS {
            let params = vec!["i64"; *arity].join(", ");
            self.module.declare(&format!("declare i64 @jsos_intrinsic_{name}({params})"));
        }
        for g in BUILTIN_GLOBALS {
            self.module.declare(&format!("@jsos_global_{g} = external thread_local(localexec) global i64"));
        }
        self.symbols = Rc::new(Symbols::analyze(program, self.scoping));
        if self.module_id.is_some() {
            self.collect_exports(program)?;
            self.interface = crate::interface::of_program(program, &self.symbols);
        }

        // Pass 1: imports and (hoisted) top-level function declarations.
        // Each gets a global holding its function object, made at start-up.
        let mut startup: Vec<(String, String)> = Vec::new(); // (global, descriptor)
        for stmt in &program.body {
            match stmt {
                Statement::ImportDeclaration(import) => self.register_import(import)?,
                _ => {
                    if let Some(f) = top_level_function(stmt) {
                        self.register_function(f);
                        let ptr = f as *const Function as *const Function<'static>;
                        if inline::inlinable(f) {
                            self.inlinable.insert(f.id.as_ref().unwrap().symbol_id(), ptr);
                        }
                        if inline::simple(f) {
                            self.simple_functions.insert(f.id.as_ref().unwrap().symbol_id(), ptr);
                        }
                    }
                }
            }
        }
        self.register_module_bindings(program);
        self.find_module_views(program);
        self.find_num_fns();
        for (local, names) in &self.exports {
            let exportable = self.module_bindings.get(local).is_some_and(|b| b.ptr.starts_with("@\"jsx."));
            if !exportable {
                return err(program.span, format!("export `{}`: re-exporting an import, or exporting nothing declared here, is unsupported", names[0]));
            }
        }

        // Pass 2: top-level function bodies.
        for stmt in &program.body {
            if let Some(f) = top_level_function(stmt) {
                let name = f.id.as_ref().unwrap().name.as_str();
                let ir = self.function_code(name);
                let desc = self.compile_fn(None, &FnSrc::function(f, false), name, Some(ir))?.0;
                startup.push((self.module_bindings[name].ptr.clone(), desc));
            }
        }

        // Pass 3: remaining top-level code becomes `jsos_main`.
        let mut nested = NestedNames(HashSet::new());
        nested.visit_program(program);
        let signature = match &self.module_id {
            Some(id) => format!("void @\"jsbody.{id}\"()"),
            None => "void @jsos_main()".into(),
        };
        let mut cx = FnCtx::new_main(
            signature,
            self.module_bindings.iter().map(|(n, b)| (n.clone(), b.ptr.clone())).collect(),
            nested.0,
            self.symbols.clone(),
        );
        let top = match &self.module_id {
            Some(id) => format!("<module {id}>"),
            None => "<top level>".into(),
        };
        let start = program.body.iter().find(|s| top_level_function(s).is_none()).map_or(0, |s| s.span().start);
        self.debug_function(&mut cx.fb, &top, start);
        // Top-level bindings are LLVM globals, never numeric slots.
        let root = self.scoping.root_scope_id();
        let excluded = |sym| self.excluded(sym) || self.scoping.symbol_scope_id(sym) == root;
        let n = crate::numeric::numeric_bindings(&|v| v.statements(&program.body), &excluded, &HashSet::new(), &HashSet::new(), self.scoping, &self.num_fns);
        cx.numeric = n.spans;
        cx.int_ranges = n.ranges;
        for name in &self.module_functions {
            let mut b = self.module_bindings[name].clone();
            b.volatile = b.sym.is_some_and(|s| self.symbols.is_volatile(s));
            cx.scopes[0].insert(name.clone(), b);
        }
        if self.module_id.is_none() {
            cx.fb.external = true;
            // The program's literals are interned before the runtime's own
            // strings, so `o.push` finds the property by the literal's address.
            cx.fb.emit("call void @jsos_intern_literals(ptr @jsos.literals)");
            cx.fb.emit("call void @jsos_runtime_init()");
            for (global, desc) in &startup {
                let f = cx.fb.value(&format!("call i64 @jsos_closure_new(ptr {desc}, i64 {})", c(UNDEFINED)));
                cx.fb.emit(&format!("store i64 {f}, ptr {global}"));
            }
        }
        hoist_vars(&mut cx, &program.body);
        let rest: Vec<&Statement> = program.body.iter().filter(|s| top_level_function(s).is_none()).collect();
        self.predeclare(&mut cx, &rest, Init::No)?;
        for stmt in &program.body {
            match stmt {
                Statement::ImportDeclaration(_) | Statement::ExportNamedDeclaration(_) => {}
                _ if top_level_function(stmt).is_some() => {}
                Statement::ExportDeclaration(e) => match &e.declaration {
                    Declaration::VariableDeclaration(v) => self.var_decl(&mut cx, v)?,
                    Declaration::ClassDeclaration(class) => self.class_decl(&mut cx, class)?,
                    other => return err(other.span(), "unsupported export"),
                },
                _ => self.stmt(&mut cx, stmt)?,
            }
        }
        if self.module_id.is_none() {
            // As node does after the main module: the jobs it queued run, and a
            // rejection nobody handled ends the program.
            cx.fb.emit("call void @jsos_run_jobs_at_exit()");
        }
        self.module.add_function(cx.fb.finish("ret void"));
        if self.module_id.is_some() {
            self.module_functions_of(&startup);
        }

        let deps = self.deps.iter().filter(|d| self.dep_interfaces.contains_key(*d)).cloned().collect();
        Ok(Compiled { ir: self.module.finish(), interface: self.interface, deps })
    }

    // ------------------------------------------------------------ modules
    //
    // A program compiled one module at a time (`Compiler::module`): ES
    // modules as a bundler leaves them, importing and exporting bindings
    // between each other. An exported top-level binding's global is
    // `@"jsx.ID.NAME"` (more names: aliases of it), and an importing module
    // reads that global directly: a live binding, `HOLE` until the
    // exporter's declaration runs. Each module defines
    //
    // - `jsinst.ID`: makes its top-level functions' objects (so they are
    //   hoisted across modules, as module instantiation does);
    // - `jsinit.ID`: evaluates it, once: the modules it imports first, in
    //   order, then its body (`jsbody.ID`);
    // - `jsmod.ID`, in the `jsos_modules` section: its literals and
    //   `jsinst.ID`, for jsos_modules_start (runtime/src/global.c), which
    //   the entry's `jsos_main` calls before evaluating the entry.

    /// The exported names of each local binding: `export { a, b as c }` and
    /// `export` declarations.
    fn collect_exports(&mut self, program: &Program) -> Result<()> {
        for stmt in &program.body {
            match stmt {
                Statement::ExportNamedDeclaration(e) => {
                    for s in &e.specifiers {
                        self.exports.entry(s.local.name().to_string()).or_default().push(s.exported.name().to_string());
                    }
                }
                Statement::ExportDeclaration(_) => {
                    let mut names: Vec<String> = lexical_names(stmt).into_iter().map(|(_, n, _)| n).collect();
                    names.extend(var_names(std::slice::from_ref(stmt)).into_iter().map(|(_, n)| n));
                    if let Some(f) = top_level_function(stmt) {
                        names.push(f.id.as_ref().unwrap().name.to_string());
                    }
                    for n in names {
                        self.exports.entry(n.clone()).or_default().push(n);
                    }
                }
                Statement::ExportDefaultDeclaration(e) => return err(e.span, "default exports are unsupported (the bundler leaves none)"),
                Statement::ExportAllDeclaration(e) => return err(e.span, "`export *` is unsupported (the bundler leaves none)"),
                Statement::ExportFromDeclaration(e) => return err(e.span, "`export ... from` is unsupported (the bundler leaves none)"),
                _ => {}
            }
        }
        Ok(())
    }

    /// `jsinst.ID`, `jsinit.ID`, `jsmod.ID` and, for the entry, `jsos_main`.
    fn module_functions_of(&mut self, startup: &[(String, String)]) {
        let id = self.module_id.clone().unwrap();
        let mut inst = FunctionBuilder::new(format!("void @\"jsinst.{id}\"()"));
        for (global, desc) in startup {
            let f = inst.value(&format!("call i64 @jsos_closure_new(ptr {desc}, i64 {})", c(UNDEFINED)));
            inst.emit(&format!("store i64 {f}, ptr {global}"));
        }
        self.module.add_function(inst.finish("ret void"));

        let flag = format!("@\"jsinit.done.{id}\"");
        self.module.add_global(format!("{flag} = internal thread_local(localexec) global i1 false"));
        let mut init = FunctionBuilder::new(format!("void @\"jsinit.{id}\"()"));
        init.external = true;
        let done = init.value(&format!("load i1, ptr {flag}"));
        let (go_l, done_l) = (init.label("go"), init.label("done"));
        init.terminate(&format!("br i1 {done}, label %{done_l}, label %{go_l}"));
        init.block(&go_l);
        init.emit(&format!("store i1 true, ptr {flag}"));
        for dep in &self.deps {
            if *dep != id {
                self.module.declare(&format!("declare void @\"jsinit.{dep}\"()"));
                init.emit(&format!("call void @\"jsinit.{dep}\"()"));
            }
        }
        init.emit(&format!("call void @\"jsbody.{id}\"()"));
        init.terminate(&format!("br label %{done_l}"));
        init.block(&done_l);
        self.module.add_function(init.finish("ret void"));

        let record = format!("@\"jsmod.{id}\"");
        let name = format!("@\"jsmod.id.{id}\"");
        let bytes: String = id.bytes().map(|b| format!("\\{b:02X}")).collect();
        self.module.add_global(format!("{name} = private unnamed_addr constant [{} x i8] c\"{bytes}\\00\"", id.len() + 1));
        self.module.add_global(format!(
            "{record} = internal constant {{ ptr, ptr, ptr, ptr }} {{ ptr @jsos.literals, ptr @\"jsinst.{id}\", ptr @\"jsinit.{id}\", ptr {name} }}, section \"jsos_modules\", align 8"
        ));
        self.module.add_global(format!("@llvm.used = appending global [1 x ptr] [ptr {record}], section \"llvm.metadata\""));

        if self.entry {
            self.module.declare("declare void @jsos_modules_start()");
            let mut main = FunctionBuilder::new("void @jsos_main()".into());
            main.external = true;
            main.emit("call void @jsos_modules_start()");
            main.emit(&format!("call void @\"jsinit.{id}\"()"));
            // As node does after the main module: the jobs it queued run,
            // and a rejection nobody handled ends the program.
            main.emit("call void @jsos_run_jobs_at_exit()");
            self.module.add_function(main.finish("ret void"));
        }
    }

    /// Global storage for a top-level name.
    fn module_global(&mut self, name: &str, value: u64) -> String {
        if let (Some(id), Some(names)) = (&self.module_id, self.exports.get(name)) {
            let ptr = format!("@\"jsx.{id}.{}\"", llvm_name_part(&names[0]));
            self.module.add_global(format!("{ptr} = thread_local(localexec) global i64 {}, align 8", c(value)));
            for extra in &names[1..] {
                self.module.add_global(format!("@\"jsx.{id}.{}\" = thread_local(localexec) alias i64, ptr {ptr}", llvm_name_part(extra)));
            }
            return ptr;
        }
        let ptr = format!("@\"jsv.{name}\"");
        // Per agent, like all of a program's state: thread-local, in the
        // block the GC scans (runtime/src/gc.c).
        self.module.add_global(format!("{ptr} = internal thread_local(localexec) global i64 {}, align 8", c(value)));
        ptr
    }

    /// Bind each imported intrinsic. Its global holds the function object
    /// wrapping it once code uses it as a value (`load_ident`), so an import
    /// that is only called, or not at all, references nothing but what the
    /// calls do: an intrinsic another architecture lacks can be imported.
    fn register_import(&mut self, import: &ImportDeclaration) -> Result<()> {
        if import.source.value.as_str() != Some(INTRINSICS_MODULE) {
            return self.register_module_import(import);
        }
        for spec in import.specifiers.iter().flatten() {
            let ImportDeclarationSpecifier::ImportSpecifier(s) = spec else {
                return err(spec.span(), "only named imports are supported for intrinsics");
            };
            let imported = s.imported.name();
            let Some(&(name, arity)) = INTRINSICS.iter().find(|(n, _)| *n == imported.as_str()) else {
                return err(s.span, format!("unknown intrinsic `{imported}`"));
            };
            let local = s.local.name.to_string();
            let ptr = self.module_global(&local, UNDEFINED);
            let direct = Some(Direct::Intrinsic(name, arity));
            let sym = Some(s.local.symbol_id());
            self.module_bindings.insert(local.clone(), Binding { ptr, constant: true, init: Init::Yes, boxed: false, direct, volatile: false, numeric: false, view: None, int_slot: None, sym, int_range: None });
            self.module_functions.insert(local);
        }
        Ok(())
    }

    /// `import { a, b as c } from "./m.js"` (or just `import "./m.js"`):
    /// module m is evaluated first, and `c` reads m's global for `b`.
    fn register_module_import(&mut self, import: &ImportDeclaration) -> Result<()> {
        let Some(id) = &self.module_id else {
            return err(import.span, format!("imports other than \"{INTRINSICS_MODULE}\" must be resolved by the bundler"));
        };
        let specifier = import.source.value.as_str().unwrap_or_default();
        let Some(dep) = resolve_module(id, specifier) else {
            return err(import.source.span, format!("cannot resolve `{specifier}`: only relative paths to .js modules"));
        };
        if !self.deps.contains(&dep) {
            self.deps.push(dep.clone());
        }
        for spec in import.specifiers.iter().flatten() {
            let ImportDeclarationSpecifier::ImportSpecifier(s) = spec else {
                return err(spec.span(), "only named imports are supported between modules");
            };
            let imported = s.imported.name().to_string();
            let ptr = format!("@\"jsx.{dep}.{}\"", llvm_name_part(&imported));
            if self.imported_globals.insert(ptr.clone()) {
                self.module.declare(&format!("{ptr} = external thread_local(localexec) global i64"));
            }
            let local = s.local.name.to_string();
            let sym = Some(s.local.symbol_id());
            // A function the exporter never reassigns: called directly, and
            // there before any module runs. Anything else is `HOLE` until
            // the exporter's declaration has run (an import cycle).
            let (direct, init) = match self.dep_interface(&dep).get(&imported) {
                Some(f) => {
                    let code = format!("@\"jsf.{dep}.{}\"", llvm_name_part(f));
                    if self.imported_globals.insert(code.clone()) {
                        self.module.declare(&format!("declare i64 {code}({FN_PARAMS})"));
                    }
                    (Some(Direct::Function(code)), Init::Yes)
                }
                None => (None, Init::Unknown),
            };
            self.module_bindings.insert(local.clone(), Binding { ptr, constant: true, init, boxed: false, direct, volatile: false, numeric: false, view: None, int_slot: None, sym, int_range: None });
            self.module_functions.insert(local);
        }
        Ok(())
    }

    /// Module `dep`'s interface, from its source (read once).
    fn dep_interface(&mut self, dep: &str) -> &Interface {
        if !self.dep_interfaces.contains_key(dep) {
            let path = self.module_root.join(format!("{dep}.js"));
            let iface = std::fs::read_to_string(&path).map(|s| crate::interface::of_source(&s)).unwrap_or_default();
            self.dep_interfaces.insert(dep.to_string(), iface);
        }
        &self.dep_interfaces[dep]
    }

    /// An imported intrinsic as a value: the function object in its global,
    /// made on first use (the global starts undefined).
    fn intrinsic_value(&mut self, cx: &mut FnCtx, global: &str, name: &'static str, arity: usize) -> String {
        let desc = self.intrinsic_wrapper(name, arity);
        let make_l = cx.fb.label("intrinsic.make");
        let done_l = cx.fb.label("intrinsic.done");
        let v = cx.fb.value(&format!("load i64, ptr {global}"));
        let unmade = cx.fb.value(&format!("icmp eq i64 {v}, {}", c(UNDEFINED)));
        cx.fb.terminate(&format!("br i1 {unmade}, label %{make_l}, label %{done_l}"));
        cx.fb.block(&make_l);
        let f = cx.fb.value(&format!("call i64 @jsos_closure_new(ptr {desc}, i64 {})", c(UNDEFINED)));
        cx.fb.emit(&format!("store i64 {f}, ptr {global}"));
        cx.fb.block(&done_l);
        cx.fb.value(&format!("load i64, ptr {global}"))
    }

    /// A function wrapping intrinsic `name`, for using it as a value.
    fn intrinsic_wrapper(&mut self, name: &'static str, arity: usize) -> String {
        if let Some(d) = self.intrinsic_descs.get(name) {
            return d.clone();
        }
        let code = format!("@\"jsi.{name}\"");
        let mut fb = FunctionBuilder::new(format!("i64 {code}({FN_PARAMS})"));
        let args: Vec<String> = (0..arity).map(|i| format!("i64 {}", arg_value(&mut fb, i))).collect();
        let r = fb.value(&format!("call i64 @jsos_intrinsic_{name}({})", args.join(", ")));
        self.module.add_function(fb.finish(&format!("ret i64 {r}")));
        let desc = self.fn_descriptor(&code, name, None, arity, 0);
        self.intrinsic_descs.insert(name, desc.clone());
        desc
    }

    fn register_function(&mut self, f: &Function) {
        let id = f.id.as_ref().unwrap();
        let name = id.name.to_string();
        let ptr = self.module_global(&name, UNDEFINED);
        let sym = id.symbol_id();
        let direct = (!self.symbols.is_mutated(sym)).then(|| Direct::Function(self.function_code(&name)));
        self.module_bindings.insert(name.clone(), Binding { ptr, constant: false, init: Init::Yes, boxed: false, direct, volatile: false, numeric: false, view: None, int_slot: None, sym: Some(sym), int_range: None });
        self.module_functions.insert(name);
    }

    /// Top-level `const t = new Int8Array(...)` and the like (`module_views`).
    fn find_module_views(&mut self, program: &Program) {
        let mut vars: HashMap<String, usize> = HashMap::new();
        for (_, name) in var_names(&program.body) {
            *vars.entry(name).or_default() += 1;
        }
        for stmt in &program.body {
            let decl = match stmt {
                Statement::VariableDeclaration(v) => v,
                Statement::ExportDeclaration(e) => match &e.declaration {
                    Declaration::VariableDeclaration(v) => v,
                    _ => continue,
                },
                _ => continue,
            };
            for d in &decl.declarations {
                let (BindingPattern::BindingIdentifier(id), Some(Expression::NewExpression(n))) = (&d.id, &d.init) else { continue };
                let Expression::Identifier(ctor) = &n.callee else { continue };
                let unshadowed = self.symbols.reference(ctor.span) == Some(None);
                let Some(kind) = crate::numeric::TA_NAMES.iter().position(|t| *t == ctor.name.as_str()).filter(|_| unshadowed) else { continue };
                let sym = id.symbol_id();
                let once = match decl.kind {
                    VariableDeclarationKind::Const => true,
                    VariableDeclarationKind::Var => vars.get(id.name.as_str()) == Some(&1) && !self.symbols.is_mutated(sym),
                    _ => false,
                };
                if once {
                    self.module_views.insert(sym, kind as u64);
                }
            }
        }
        if !self.module_views.is_empty() {
            self.module.add_global(typed::ZERO_VIEW.to_string());
        }
    }

    /// `num_fns`: the largest set of the module's simple functions whose
    /// returns are all numbers, assuming its own calls give numbers too.
    fn find_num_fns(&mut self) {
        let views: HashSet<SymbolId> = self.module_views.keys().copied().collect();
        let mut fns: Vec<(SymbolId, *const Function<'static>)> = self
            .simple_functions
            .iter()
            .filter(|(sym, f)| {
                // SAFETY: points into the parser's arena (see `Compiler::inlinable`).
                let f: &Function = unsafe { &***f };
                !self.symbols.is_mutated(**sym) && f.body.as_ref().is_some_and(|b| b.span.size() <= 2000)
            })
            .map(|(s, f)| (*s, *f))
            .collect();
        fns.sort_by_key(|(s, _)| s.index());
        self.num_fns = fns
            .iter()
            .map(|(s, f)| {
                let f: &Function = unsafe { &**f };
                (*s, f.params.items.len())
            })
            .collect();
        loop {
            let mut out = vec![];
            for (sym, f) in &fns {
                if !self.num_fns.contains_key(sym) {
                    continue;
                }
                let f: &Function = unsafe { &**f };
                if !self.returns_numbers(f, &views) {
                    out.push(*sym);
                }
            }
            if out.is_empty() {
                break;
            }
            for s in out {
                self.num_fns.remove(&s);
            }
        }
    }

    /// Whether every return of `f` gives a number (and it doesn't fall off
    /// its end) when its parameters are numbers.
    fn returns_numbers(&self, f: &Function, views: &HashSet<SymbolId>) -> bool {
        let Some(body) = &f.body else { return false };
        if !matches!(body.statements.last(), Some(Statement::ReturnStatement(r)) if r.argument.is_some()) {
            return false;
        }
        let params: HashSet<SymbolId> = f
            .params
            .items
            .iter()
            .filter_map(|p| match &p.pattern {
                BindingPattern::BindingIdentifier(id) => Some(id.symbol_id()),
                _ => None,
            })
            .collect();
        let src = FnSrc::function(f, false);
        let n = numeric_fn(&src, &|s| self.excluded(s), &params, views, self.scoping, &self.num_fns);
        let syms: HashSet<SymbolId> = n.spans.iter().filter_map(|s| self.symbols.symbol(*s)).collect();
        let names = crate::numeric::Names {
            num: &|r| self.scoping.get_reference(r.reference_id()).symbol_id().is_some_and(|s| n.params.contains(&s) || syms.contains(&s)),
            global: &|r| self.scoping.get_reference(r.reference_id()).symbol_id().is_none(),
            view: &|r| self.scoping.get_reference(r.reference_id()).symbol_id().is_some_and(|s| views.contains(&s)),
            call: &|r| self.scoping.get_reference(r.reference_id()).symbol_id().and_then(|s| self.num_fns.get(&s).copied()),
        };
        inline::returns(body).iter().all(|r| r.argument.as_ref().is_some_and(|e| crate::numeric::is_num(e, &names)))
    }

    /// Views of the module's typed arrays (`module_views`) that the
    /// function at `span` mentions, loaded on entry; their symbols.
    fn attach_module_views(&mut self, cx: &mut FnCtx, span: Span) -> HashSet<SymbolId> {
        let mut syms = HashSet::new();
        if self.module_views.is_empty() || cx.fb.coroutine || cx.coro.is_some() {
            return syms;
        }
        let text = &self.source[span.start as usize..span.end as usize];
        let mut names: Vec<String> = cx.scopes[0].keys().cloned().collect();
        names.sort();
        for name in names {
            let b = &cx.scopes[0][&name];
            let Some(&kind) = b.sym.and_then(|s| self.module_views.get(&s)) else { continue };
            if b.view.is_some() || !text.contains(name.as_str()) {
                continue;
            }
            let global = b.ptr.clone();
            let view = typed::View::module(&mut cx.fb, &global, &name, kind);
            let b = cx.scopes[0].get_mut(&name).unwrap();
            b.view = Some(view);
            syms.insert(b.sym.unwrap());
        }
        syms
    }

    fn register_module_bindings(&mut self, program: &Program) {
        // (span, name, constant, lexical)
        let mut names: Vec<(Span, String, bool, bool)> = Vec::new();
        for stmt in &program.body {
            for (span, name, constant) in lexical_names(stmt) {
                names.push((span, name, constant, true));
            }
        }
        for (span, name) in var_names(&program.body) {
            names.push((span, name, false, false));
        }
        for (span, name, constant, lexical) in names {
            if self.module_bindings.contains_key(&name) {
                continue; // `var` twice (oxc_semantic rejects the other clashes)
            }
            // Functions may run before a top-level `let` does, so they check
            // for `HOLE` at run time.
            let (value, init) = if lexical { (HOLE, Init::Unknown) } else { (UNDEFINED, Init::Yes) };
            let ptr = self.module_global(&name, value);
            let sym = self.symbols.symbol(span);
            self.module_bindings.insert(name, Binding { ptr, constant, init, boxed: false, direct: None, volatile: false, numeric: false, view: None, int_slot: None, sym, int_range: None });
        }
    }

    /// A static descriptor for function code `code`. Returns its global.
    fn fn_descriptor(&mut self, code: &str, name: &str, source: Option<Span>, length: usize, flags: u32) -> String {
        let n = self.next_fn;
        self.next_fn += 1;
        let units: Vec<u16> = name.encode_utf16().collect();
        let name_g = self.module.js_string(&units);
        let src_g = match source {
            Some(span) => {
                let units: Vec<u16> = self.source[span.start as usize..span.end as usize].encode_utf16().collect();
                self.module.js_string(&units)
            }
            None => "null".into(),
        };
        let desc = format!("@\"jsfd.{n}\"");
        self.module.add_global(format!(
            "{desc} = private unnamed_addr constant {FN_DESC_TYPE} \
             {{ ptr {code}, ptr null, ptr {name_g}, ptr {src_g}, i32 {length}, i32 {flags} }}, align 8"
        ));
        desc
    }

    /// Compile a function. `parent` is the code it is nested in (None for
    /// top-level functions). Returns its descriptor and the parent bindings
    /// it captures, in environment order.
    fn compile_fn(
        &mut self,
        parent: Option<&FnCtx>,
        src: &FnSrc,
        name: &str,
        ir_name: Option<String>,
    ) -> Result<(String, Vec<Binding>)> {
        let code = ir_name.unwrap_or_else(|| {
            let clean: String = name.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '$').collect();
            // Reserve the number now: nested functions are compiled (and
            // numbered) before this one's descriptor is made.
            self.next_fn += 1;
            format!("@\"js.{clean}.{}\"", self.next_fn - 1)
        });
        let mut cx = FnCtx::new_function(
            format!("i64 {code}({FN_PARAMS})"),
            self.module_bindings.clone(),
            nested_names_fn(src),
            self.symbols.clone(),
        );
        // Called directly from other modules (interface.rs).
        cx.fb.external = code.starts_with("@\"jsf.");
        self.debug_function(&mut cx.fb, name, src.span.start);
        cx.fb.hot = self.listed_hot(name, src.span.start) as u32;
        self.stack_check(&mut cx);
        self.debug_names.push(if name.is_empty() { "<anonymous>".into() } else { name.to_string() });
        let module_views = if src.generator || src.is_async { HashSet::new() } else { self.attach_module_views(&mut cx, src.span) };
        let n = numeric_fn(src, &|sym| self.excluded(sym), &HashSet::new(), &module_views, self.scoping, &self.num_fns);
        cx.numeric = n.spans;
        cx.int_ranges = n.ranges;
        cx.derived = src.derived;
        cx.home = if src.arrow { parent.and_then(|p| p.home) } else { src.home };
        if src.generator {
            self.coro_begin(&mut cx, if src.is_async { CoroKind::AsyncGenerator } else { CoroKind::Generator });
        } else if src.is_async {
            self.async_prologue(&mut cx);
        }

        // Captured variables: their boxes come from the environment.
        let mut captured = Vec::new();
        if let Some(parent) = parent {
            let names: Vec<String> = free_names(src).into_iter().collect();
            let caps: Vec<(String, Binding)> = names
                .into_iter()
                .filter_map(|n| parent.lookup(&n).filter(|b| b.boxed).map(|b| (n, b.clone())))
                .collect();
            if !caps.is_empty() {
                let env = cx.fb.value("call i64 @jsos_closure_env(i64 %callee)");
                for (i, (n, b)) in caps.iter().enumerate() {
                    let slot = cell_slot(&mut cx.fb, &env, i);
                    let bx = cx.fb.value(&format!("load i64, ptr {slot}"));
                    let ptr = cx.fb.alloca(n);
                    cx.fb.emit(&format!("store i64 {bx}, ptr {ptr}"));
                    let init = if b.init == Init::Yes { Init::Yes } else { Init::Unknown };
                    let own = Binding { ptr, constant: b.constant, init, boxed: true, direct: None, volatile: false, numeric: false, view: None, int_slot: None, sym: b.sym, int_range: None };
                    cx.scopes[1].insert(n.clone(), own);
                }
            }
            captured = caps.into_iter().map(|(_, b)| b).collect();
        }
        // A named function expression sees its own name (read-only).
        if let Some(id) = src.self_name {
            let b = cx.declare(id.span, &id.name, true, Init::Yes)?;
            write_binding(&mut cx.fb, &b, "%callee");
        }
        cx.scopes.push(HashMap::new());

        if src.derived {
            // No `this` until super() binds it; newTarget came as `this`.
            let b = cx.declare(src.span, "this", true, Init::Unknown)?;
            write_binding(&mut cx.fb, &b, &c(HOLE));
            let b = cx.declare(src.span, NEW_TARGET, true, Init::Yes)?;
            write_binding(&mut cx.fb, &b, "%this");
            let b = cx.declare(src.span, ACTIVE_FN, true, Init::Yes)?;
            write_binding(&mut cx.fb, &b, "%callee");
        }
        if src.arrow {
        } else if src.derived {
            if uses_arguments(src) {
                let b = cx.declare(src.span, "arguments", false, Init::Yes)?;
                let a = cx.fb.value("call i64 @jsos_arguments_new(i64 %argc, ptr %argv)");
                write_binding(&mut cx.fb, &b, &a);
            }
        } else {
            let b = cx.declare(src.span, "this", true, Init::Yes)?;
            write_binding(&mut cx.fb, &b, "%this");
            if uses_arguments(src) {
                // Strict mode: parameters can't be named `arguments`, and it
                // isn't mapped to them.
                let b = cx.declare(src.span, "arguments", false, Init::Yes)?;
                let a = cx.fb.value("call i64 @jsos_arguments_new(i64 %argc, ptr %argv)");
                write_binding(&mut cx.fb, &b, &a);
            }
        }

        // All parameters are in the TDZ until initialised left to right, so a
        // default can use earlier parameters but not later ones.
        let items = src.param_items();
        let rest = src.params.and_then(|p| p.rest.as_deref());
        let mut names = Vec::new();
        items.iter().for_each(|p| pattern_names(&p.pattern, &mut names));
        if let Some(r) = rest {
            pattern_names(&r.rest.argument, &mut names);
        }
        for (span, name) in &names {
            cx.declare(*span, name, false, Init::No)?;
        }
        for (i, p) in items.iter().enumerate() {
            let mut v = arg_value(&mut cx.fb, i);
            if let Some(default) = &p.initializer {
                v = self.default_value(&mut cx, &v, default, pattern_name(&p.pattern))?;
            }
            self.bind_pattern(&mut cx, &p.pattern, &v, Bind::Lexical)?;
        }
        if let Some(r) = rest {
            let n = items.len();
            let a = cx.fb.value(&format!("call i64 @jsos_rest_array(i64 %argc, ptr %argv, i64 {n})"));
            self.bind_pattern(&mut cx, &r.rest.argument, &a, Bind::Lexical)?;
        }

        if src.generator {
            self.generator_start(&mut cx);
        }
        {
            match &src.body {
                Some(FnBody::Block(body)) => {
                    // Body `var`s are declared after the defaults run, which therefore
                    // cannot see them (they resolve to outer bindings, as in JS).
                    hoist_vars(&mut cx, &body.statements);
                    let (views, nums) = typed::version_params(src, body);
                    if views.is_empty() && nums.is_empty() {
                        self.predeclare(&mut cx, &body.statements.iter().collect::<Vec<_>>(), Init::No)?;
                        for s in &body.statements {
                            self.stmt(&mut cx, s)?;
                        }
                    } else {
                        // A copy of a body for each of seven kinds: small bodies
                        // indexing a view in a loop, and tiny ones (a kind switch
                        // at every access costs more than the copies).
                        let small = (body.span.size() <= 4000 && typed::indexes_in_loop(body, &views)) || body.span.size() <= 1200;
                        self.versioned_body(&mut cx, src, &views, &nums, &body.statements, small)?;
                    }
                }
                Some(FnBody::Expr(e)) => {
                    let v = self.expr(&mut cx, e)?;
                    if cx.coro.is_some() {
                        self.exit(&mut cx, 0, Exit::Return(v));
                    } else {
                        cx.fb.terminate(&format!("ret i64 {v}"));
                    }
                }
                Some(FnBody::Fields(fields)) => {
                    // The brand first (private methods and accessors), then
                    // CreateDataPropertyOrThrow on `this`, in order.
                    if src.brand {
                        let brand = self.private_binding(&mut cx, BRAND);
                        cx.fb.emit(&format!("call void @jsos_private_brand_add(i64 %this, i64 {brand})"));
                    }
                    for f in fields {
                        if let PropertyKey::PrivateIdentifier(id) = &f.key {
                            let name = format!("#{}", id.name);
                            let v = match &f.value {
                                Some(e) => self.expr_named(&mut cx, e, &name)?,
                                None => c(UNDEFINED),
                            };
                            let key = self.private_binding(&mut cx, &name);
                            cx.fb.emit(&format!("call void @jsos_private_define(i64 %this, i64 {key}, i64 {v})"));
                            continue;
                        }
                        let (key, units) = self.prop_key(&mut cx, &f.key)?;
                        let name = units.as_deref().map(String::from_utf16_lossy).unwrap_or_default();
                        let v = match &f.value {
                            Some(e) => self.expr_named(&mut cx, e, &name)?,
                            None => c(UNDEFINED),
                        };
                        self.define(&mut cx, "%this", &key, units.is_some(), &v, ATTR_DEFAULT);
                    }
                }
                // The default derived constructor: `constructor(...args) { super(...args) }`,
                // passing the arguments on as they came.
                None if src.derived => {
                    let r = self.super_construct(&mut cx, "%argc", "%argv");
                    self.exit(&mut cx, 0, Exit::Return(r));
                }
                None => {}
            }
        }
        if cx.derived {
            // Falling off the end returns `this` (if super() ran).
            self.exit(&mut cx, 0, Exit::Return(c(UNDEFINED)));
        }
        if cx.coro.is_some() {
            self.async_epilogue(&mut cx);
        }
        self.module.add_function(cx.fb.finish(&format!("ret i64 {}", c(UNDEFINED))));
        self.debug_names.pop();
        let flags = match (src.constructor, src.class) {
            (_, true) if src.derived => FN_CONSTRUCTOR | FN_CLASS | FN_DERIVED,
            (_, true) => FN_CONSTRUCTOR | FN_CLASS,
            (true, false) => FN_CONSTRUCTOR,
            _ => 0,
        } | if src.is_async { FN_ASYNC } else { 0 }
            | if src.generator { FN_GENERATOR } else { 0 };
        let desc = self.fn_descriptor(&code, name, Some(src.source), src.length(), flags);
        Ok((desc, captured))
    }

    /// Make a closure for a function nested in `cx`.
    fn closure(&mut self, cx: &mut FnCtx, src: &FnSrc, name: &str) -> Result<String> {
        let (desc, env) = self.closure_parts(cx, src, name)?;
        Ok(cx.fb.value(&format!("call i64 @jsos_closure_new(ptr {desc}, i64 {env})")))
    }

    /// Compile a function nested in `cx` and build its environment: (descriptor, env).
    fn closure_parts(&mut self, cx: &mut FnCtx, src: &FnSrc, name: &str) -> Result<(String, String)> {
        let (desc, captured) = self.compile_fn(Some(cx), src, name, None)?;
        let env = if captured.is_empty() {
            c(UNDEFINED)
        } else {
            let env = cx.fb.value(&format!("call i64 @jsos_env_new(i64 {})", captured.len()));
            for (i, b) in captured.iter().enumerate() {
                let bx = cx.fb.value(&format!("load i64, ptr {}", b.ptr));
                let slot = cell_slot(&mut cx.fb, &env, i);
                cx.fb.emit(&format!("store i64 {bx}, ptr {slot}"));
            }
            env
        };
        Ok((desc, env))
    }

    /// Declare the `let`/`const` names of a statement list up front, so that
    /// uses before the declaration see the TDZ binding and not an outer one,
    /// then create its function declarations (hoisted to the top).
    /// With `Init::Unknown` the slots are filled with `HOLE` (for `switch`,
    /// where fall-through makes the order of cases dynamic).
    fn predeclare(&mut self, cx: &mut FnCtx, stmts: &[&Statement], init: Init) -> Result<()> {
        for stmt in stmts {
            for (span, name, constant) in lexical_names(stmt) {
                let b = cx.declare(span, &name, constant, init)?;
                if init == Init::Unknown {
                    write_binding(&mut cx.fb, &b, &c(HOLE));
                }
            }
        }
        let all: Vec<&Function> = stmts
            .iter()
            .filter_map(|s| match s {
                Statement::FunctionDeclaration(f) => Some(&**f),
                _ => None,
            })
            .collect();
        // Of several declarations of one name the last wins (making the
        // others has no effect anyone can see), and a function declaration
        // takes over a `var` or parameter of its name in this scope.
        let functions: Vec<&Function> = all
            .iter()
            .enumerate()
            .filter(|(i, f)| !all[i + 1..].iter().any(|g| g.id.as_ref().unwrap().name == f.id.as_ref().unwrap().name))
            .map(|(_, f)| *f)
            .collect();
        for f in &functions {
            let id = f.id.as_ref().unwrap();
            if !cx.scopes.last().unwrap().contains_key(id.name.as_str()) {
                cx.declare(id.span, &id.name, false, Init::Yes)?;
            }
        }
        for f in functions {
            let id = f.id.as_ref().unwrap();
            let v = self.closure(cx, &FnSrc::function(f, false), &id.name)?;
            let b = cx.lookup(&id.name).unwrap().clone();
            write_binding(&mut cx.fb, &b, &v);
        }
        Ok(())
    }

    fn trap(&mut self, cx: &mut FnCtx, msg: &str) {
        let s = self.module.cstring(msg);
        cx.fb.emit(&format!("call void @jsos_trap(ptr {s})"));
        cx.fb.terminate("unreachable");
    }

    /// Throw a new error from "TypeError: message" (`jsos_throw_message`).
    fn throw_message(&mut self, cx: &mut FnCtx, msg: &str) {
        let s = self.module.cstring(msg);
        cx.fb.emit(&format!("call void @jsos_throw_message(ptr {s})"));
        cx.fb.terminate("unreachable");
    }

    /// A block: its own scope, with its declarations hoisted.
    fn block(&mut self, cx: &mut FnCtx, body: &[Statement]) -> Result<()> {
        cx.scopes.push(HashMap::new());
        let r = self.predeclare(cx, &body.iter().collect::<Vec<_>>(), Init::No);
        let r = r.and_then(|()| body.iter().try_for_each(|s| self.stmt(cx, s)));
        cx.scopes.pop();
        r
    }

    // ---------------------------------------------------------------- exceptions
    //
    // A try block registers a handler (runtime/src/exception.c): a record
    // in the frame, pushed on the runtime's handler stack, that jsos_setjmp
    // fills with the registers to resume with. A throw pops the innermost
    // handler and jumps back into its jsos_setjmp, which returns nonzero;
    // the code after it branches to the catch block. Every other way out of
    // the try block pops the handler itself (`Cleanup::Handler`).
    //
    // A finally block is compiled once. Everything that leaves the try and
    // catch blocks goes through it: falling off their end, a throw (the
    // landing code of a handler that covers both), and break, continue and
    // return, which record where they were going (`Finally::kind`) for the
    // dispatch at the end of the finally block to carry on.
    //
    // A throw resumes the code at the try with the callee-saved registers
    // as jsos_setjmp saved them, but LLVM sees no edge from the try block to
    // the catch block, only one from the jsos_setjmp call: it would let the
    // catch block see a variable as it was before the try, from a register.
    // So variables assigned in try blocks are volatile (symbols.rs),
    // as C requires around setjmp, and always read from their stack slots.

    /// Register a handler: returns the handler's alloca and the label where
    /// a throw lands (after it was popped). The try code continues in a
    /// new block.
    fn enter_try(&mut self, cx: &mut FnCtx) -> (String, String) {
        let h = cx.fb.alloca_array("handler", self.arch.handler_regs() + 1);
        let prev = self.handler_prev(cx, &h);
        let top = cx.fb.value("load ptr, ptr @jsos_handler_top");
        cx.fb.emit(&format!("store ptr {top}, ptr {prev}"));
        cx.fb.emit(&format!("store ptr {h}, ptr @jsos_handler_top"));
        let r = cx.fb.value(&format!("call i32 @jsos_setjmp(ptr {h}) returns_twice"));
        let thrown = cx.fb.value(&format!("icmp ne i32 {r}, 0"));
        let body_l = cx.fb.label("try.body");
        let landing_l = cx.fb.label("try.landing");
        cx.fb.terminate(&format!("br i1 {thrown}, label %{landing_l}, label %{body_l}"));
        cx.fb.block(&body_l);
        (h, landing_l)
    }

    /// `&h->prev`: `jsos_handler` (runtime/src/exception.h) is the saved
    /// registers, then `prev`.
    fn handler_prev(&mut self, cx: &mut FnCtx, h: &str) -> String {
        cx.fb.value(&format!("getelementptr i8, ptr {h}, i64 {}", self.arch.handler_regs() * 8))
    }

    /// Unregister handler `h` (the innermost one).
    fn leave_try(&mut self, cx: &mut FnCtx, h: &str) {
        let prev = self.handler_prev(cx, h);
        let p = cx.fb.value(&format!("load ptr, ptr {prev}"));
        cx.fb.emit(&format!("store ptr {p}, ptr @jsos_handler_top"));
    }

    /// Jump out of the code being compiled to a `break`/`continue` target
    /// whose `Loop::cleanups` is `depth` (0 for return), doing the cleanups
    /// on the way: unregistering handlers, and going through finally
    /// blocks, whose dispatch continues the jump.
    fn exit(&mut self, cx: &mut FnCtx, depth: usize, exit: Exit) {
        for i in (depth..cx.cleanups.len()).rev() {
            match cx.cleanups[i].clone() {
                Cleanup::Handler(h, _) => self.leave_try(cx, &h),
                Cleanup::CloseIterator(it, pos) => cx.fb.emit(&format!("call void @jsos_for_of_close(i64 {it}, ptr {pos})")),
                Cleanup::AsyncCloseIterator(it) => {
                    // The handlers inside were left already: an await here re-arms only those outside.
                    let inside = cx.cleanups.split_off(i);
                    self.async_close(cx, &it);
                    cx.cleanups.extend(inside);
                }
                Cleanup::Finally(fi) => {
                    let kind = match exit {
                        Exit::Return(v) => {
                            cx.fb.emit(&format!("store i64 {v}, ptr {}", cx.finallys[fi].value));
                            cx.finallys[fi].has_return = true;
                            FIN_RETURN
                        }
                        Exit::Label(l) => {
                            let targets = &mut cx.finallys[fi].targets;
                            let i = targets.iter().position(|(t, _)| *t == l).unwrap_or_else(|| {
                                targets.push((l, depth));
                                targets.len() - 1
                            });
                            FIN_JUMP + i
                        }
                    };
                    let f = &cx.finallys[fi];
                    let (kind_slot, entry) = (f.kind.clone(), f.entry.clone());
                    cx.fb.emit(&format!("store i64 {kind}, ptr {kind_slot}"));
                    cx.fb.terminate(&format!("br label %{entry}"));
                    return;
                }
            }
        }
        match exit {
            Exit::Label(l) => cx.fb.terminate(&format!("br label %{l}")),
            Exit::Return(v) if cx.derived => {
                let this = cx.lookup("this").cloned().unwrap();
                let this = read_binding(&mut cx.fb, &this);
                let r = cx.fb.value(&format!("call i64 @jsos_derived_return(i64 {v}, i64 {this})"));
                cx.fb.terminate(&format!("ret i64 {r}"));
            }
            Exit::Return(v) => match cx.coro.clone() {
                // The handlers (the body's own included) are unlinked by now.
                Some(coro) => {
                    let f = match coro.kind {
                        CoroKind::Generator => "jsos_generator_return",
                        CoroKind::AsyncGenerator => "jsos_async_generator_complete",
                        CoroKind::Async => "jsos_async_resolve",
                    };
                    cx.fb.emit(&format!("call void @{f}(ptr {}, i64 {v})", coro.hdl));
                    cx.fb.terminate(&format!("br label %{}", coro.ret));
                }
                None => cx.fb.terminate(&format!("ret i64 {v}")),
            },
        }
    }

    // ---------------------------------------------------------------- async functions
    //
    // An async function is an LLVM switched-resume coroutine (`llvm.coro.*`):
    // CoroSplit turns it into a ramp, which runs from the call to the first
    // await and returns the promise, and a resume function, which
    // runtime/src/async.c calls when an awaited promise settles. Whatever
    // lives across an await (values, and allocas: variables, try handler
    // records) LLVM keeps in the coroutine's frame, a GC cell the runtime
    // allocates and scans conservatively.
    //
    // The body, parameters included, runs in an implicit try whose landing
    // rejects the promise; returning resolves it. A try handler is a record
    // holding a stack pointer and a resume address, which mean nothing once
    // the code that set it has suspended: so an await unlinks the
    // function's handlers before suspending, and after resuming re-arms each
    // one, outermost first, with a fresh jsos_setjmp that lands where the
    // original did.

    // ---------------------------------------------------------------- async generators
    //
    // Both: awaits as async functions do; yields as generators do, but each
    // request (next/return/throw) comes with a promise and waits in a queue
    // (runtime/src/asyncgen.c). `yield v` awaits v, settles the oldest
    // request, and suspends only if no other is waiting. Resumed with
    // return, it awaits the value first; `return x` awaits x.

    fn async_yield(&mut self, cx: &mut FnCtx, coro: &Coro, v: &str, span: Span) -> Result<String> {
        let v = self.await_value(cx, v, span)?;
        self.async_yield_raw(cx, coro, &v);
        let hdl = coro.hdl.clone();
        let mode = cx.fb.value(&format!("call i64 @jsos_resume_mode(ptr {hdl})"));
        let rv = cx.fb.value(&format!("call i64 @jsos_resume_value(ptr {hdl})"));
        let throw_l = cx.fb.label("resume.throw");
        let return_l = cx.fb.label("resume.return");
        let next_l = cx.fb.label("resume.next");
        cx.fb.terminate(&format!("switch i64 {mode}, label %{next_l} [i64 {RESUME_THROW}, label %{throw_l} i64 {RESUME_RETURN}, label %{return_l}]"));
        cx.fb.block(&throw_l);
        cx.fb.emit(&format!("call void @jsos_throw(i64 {rv})"));
        cx.fb.terminate("unreachable");
        cx.fb.block(&return_l);
        let awaited = self.await_value(cx, &rv, span)?;
        self.exit(cx, 0, Exit::Return(awaited));
        cx.fb.block(&next_l);
        Ok(rv)
    }

    /// AsyncGeneratorYield of v (awaited already): suspends unless a request is waiting.
    fn async_yield_raw(&mut self, cx: &mut FnCtx, coro: &Coro, v: &str) {
        let s = cx.fb.value(&format!("call i32 @jsos_async_generator_yield(ptr {}, i64 {v})", coro.hdl));
        let must = cx.fb.value(&format!("icmp ne i32 {s}, 0"));
        let suspend_l = cx.fb.label("ayield.suspend");
        let ready_l = cx.fb.label("ayield.ready");
        cx.fb.terminate(&format!("br i1 {must}, label %{suspend_l}, label %{ready_l}"));
        cx.fb.block(&suspend_l);
        self.suspend(cx, coro);
        cx.fb.terminate(&format!("br label %{ready_l}"));
        cx.fb.block(&ready_l);
    }

    /// Async `yield*`: as yield*, but through the async iterator protocol,
    /// each inner result awaited, the inner values yielded without another
    /// await (14.4.14).
    fn async_yield_star(&mut self, cx: &mut FnCtx, coro: &Coro, iterable: &str, span: Span) -> Result<String> {
        let hdl = coro.hdl.clone();
        let what = self.module.cstring("");
        let it = cx.fb.value(&format!("call i64 @jsos_async_iterator(i64 {iterable}, ptr {what})"));
        let next = cx.fb.value(&format!("call i64 @jsos_iterator_next_method(i64 {it})"));
        let mode = cx.fb.alloca("astar.mode");
        let received = cx.fb.alloca("astar.received");
        let result = cx.fb.alloca("astar.result");
        cx.fb.emit(&format!("store i64 0, ptr {mode}"));
        cx.fb.emit(&format!("store i64 {}, ptr {received}", c(UNDEFINED)));
        let step_l = cx.fb.label("astar.step");
        let missing_l = cx.fb.label("astar.missing");
        let called_l = cx.fb.label("astar.called");
        let no_throw_l = cx.fb.label("astar.no_throw");
        let no_return_l = cx.fb.label("astar.no_return");
        let end_l = cx.fb.label("astar.end");
        cx.fb.block(&step_l);
        let m = cx.fb.value(&format!("load i64, ptr {mode}"));
        let r = cx.fb.value(&format!("load i64, ptr {received}"));
        let res = cx.fb.value(&format!("call i64 @jsos_async_star_call(i64 {it}, i64 {next}, i64 {m}, i64 {r})"));
        let missing = cx.fb.value(&format!("icmp eq i64 {res}, {}", c(HOLE)));
        cx.fb.terminate(&format!("br i1 {missing}, label %{missing_l}, label %{called_l}"));
        // No throw (close the inner iterator, then a TypeError) or no return (return from here).
        cx.fb.block(&missing_l);
        let is_throw = cx.fb.value(&format!("icmp eq i64 {m}, {RESUME_THROW}"));
        cx.fb.terminate(&format!("br i1 {is_throw}, label %{no_throw_l}, label %{no_return_l}"));
        cx.fb.block(&no_throw_l);
        self.async_close(cx, &it);
        cx.fb.emit("call void @jsos_throw_no_throw_method()");
        cx.fb.terminate("unreachable");
        cx.fb.block(&no_return_l);
        let rv = self.await_value(cx, &r, span)?;
        self.exit(cx, 0, Exit::Return(rv));
        // The inner result, awaited.
        cx.fb.block(&called_l);
        let inner = self.await_value(cx, &res, span)?;
        let done = cx.fb.value(&format!("call i32 @jsos_iter_result_done(i64 {inner})"));
        let val = cx.fb.value(&format!("call i64 @jsos_iter_result_value(i64 {inner})"));
        let is_done = cx.fb.value(&format!("icmp ne i32 {done}, 0"));
        let done_l = cx.fb.label("astar.done");
        let yield_l = cx.fb.label("astar.yield");
        cx.fb.terminate(&format!("br i1 {is_done}, label %{done_l}, label %{yield_l}"));
        cx.fb.block(&done_l);
        let m = cx.fb.value(&format!("load i64, ptr {mode}"));
        let was_return = cx.fb.value(&format!("icmp eq i64 {m}, {RESUME_RETURN}"));
        let done_return_l = cx.fb.label("astar.done_return");
        let done_value_l = cx.fb.label("astar.done_value");
        cx.fb.terminate(&format!("br i1 {was_return}, label %{done_return_l}, label %{done_value_l}"));
        cx.fb.block(&done_return_l);
        let rv = self.await_value(cx, &val, span)?;
        self.exit(cx, 0, Exit::Return(rv));
        cx.fb.block(&done_value_l);
        cx.fb.emit(&format!("store i64 {val}, ptr {result}"));
        cx.fb.terminate(&format!("br label %{end_l}"));
        // Not done: yield its value, and go round with how the generator is resumed.
        cx.fb.block(&yield_l);
        self.async_yield_raw(cx, coro, &val);
        let m2 = cx.fb.value(&format!("call i64 @jsos_resume_mode(ptr {hdl})"));
        let v2 = cx.fb.value(&format!("call i64 @jsos_resume_value(ptr {hdl})"));
        cx.fb.emit(&format!("store i64 {m2}, ptr {mode}"));
        cx.fb.emit(&format!("store i64 {v2}, ptr {received}"));
        let is_return = cx.fb.value(&format!("icmp eq i64 {m2}, {RESUME_RETURN}"));
        let unwrap_l = cx.fb.label("astar.unwrap");
        cx.fb.terminate(&format!("br i1 {is_return}, label %{unwrap_l}, label %{step_l}"));
        // A return resumption awaits its value; if that rejects, it's a throw resumption.
        cx.fb.block(&unwrap_l);
        let (h, landing) = self.enter_try(cx);
        cx.cleanups.push(Cleanup::Handler(h.clone(), landing.clone()));
        let aw = self.await_value(cx, &v2, span);
        cx.cleanups.pop();
        let aw = aw?;
        self.leave_try(cx, &h);
        cx.fb.emit(&format!("store i64 {aw}, ptr {received}"));
        cx.fb.terminate(&format!("br label %{step_l}"));
        cx.fb.block(&landing);
        let e = cx.fb.value("call i64 @jsos_caught()");
        cx.fb.emit(&format!("store i64 {RESUME_THROW}, ptr {mode}"));
        cx.fb.emit(&format!("store i64 {e}, ptr {received}"));
        cx.fb.terminate(&format!("br label %{step_l}"));
        cx.fb.block(&end_l);
        Ok(cx.fb.value(&format!("load i64, ptr {result}")))
    }

    /// AsyncIteratorClose for a normal completion: return() called and its
    /// result awaited (throws go on).
    fn async_close(&mut self, cx: &mut FnCtx, it: &str) {
        let r = cx.fb.value(&format!("call i64 @jsos_async_close_start(i64 {it})"));
        let none = cx.fb.value(&format!("icmp eq i64 {r}, {}", c(HOLE)));
        let await_l = cx.fb.label("aclose.await");
        let end_l = cx.fb.label("aclose.end");
        cx.fb.terminate(&format!("br i1 {none}, label %{end_l}, label %{await_l}"));
        cx.fb.block(&await_l);
        let Ok(aw) = self.await_value(cx, &r, Span::default()) else { unreachable!("async iterators are closed in async functions") };
        cx.fb.emit(&format!("call void @jsos_async_close_check(i64 {aw})"));
        cx.fb.terminate(&format!("br label %{end_l}"));
        cx.fb.block(&end_l);
    }

    /// AsyncIteratorClose for a throw completion: whatever return() or its
    /// awaited result throws is dropped.
    fn async_close_quietly(&mut self, cx: &mut FnCtx, it: &str) {
        let r = cx.fb.value(&format!("call i64 @jsos_async_close_quietly_start(i64 {it})"));
        let none = cx.fb.value(&format!("icmp eq i64 {r}, {}", c(HOLE)));
        let await_l = cx.fb.label("aclose.await");
        let end_l = cx.fb.label("aclose.end");
        cx.fb.terminate(&format!("br i1 {none}, label %{end_l}, label %{await_l}"));
        cx.fb.block(&await_l);
        let (h, landing) = self.enter_try(cx);
        cx.cleanups.push(Cleanup::Handler(h.clone(), landing.clone()));
        let _ = self.await_value(cx, &r, Span::default());
        cx.cleanups.pop();
        self.leave_try(cx, &h);
        cx.fb.terminate(&format!("br label %{end_l}"));
        cx.fb.block(&landing);
        cx.fb.emit("call i64 @jsos_caught()");
        cx.fb.terminate(&format!("br label %{end_l}"));
        cx.fb.block(&end_l);
    }

    /// The coroutine's frame and handle: the first thing such a function does.
    fn coro_begin(&mut self, cx: &mut FnCtx, kind: CoroKind) {
        cx.fb.coroutine = true;
        let id = cx.fb.value("call token @llvm.coro.id(i32 16, ptr null, ptr null, ptr null)");
        let size = cx.fb.value("call i64 @llvm.coro.size.i64()");
        let mem = cx.fb.value(&format!("call ptr @jsos_coro_alloc(i64 {size})"));
        let hdl = cx.fb.value(&format!("call ptr @llvm.coro.begin(token {id}, ptr {mem})"));
        let ret = cx.fb.label("coro.ret");
        cx.coro = Some(Coro { kind, hdl, result: String::new(), ret });
    }

    /// The body's own handler, around everything after this.
    fn body_handler(&mut self, cx: &mut FnCtx) {
        let (h, landing) = self.enter_try(cx);
        cx.cleanups.push(Cleanup::Handler(h, landing));
    }

    fn async_prologue(&mut self, cx: &mut FnCtx) {
        self.coro_begin(cx, CoroKind::Async);
        let hdl = cx.coro.as_ref().unwrap().hdl.clone();
        let promise = cx.fb.value(&format!("call i64 @jsos_async_start(ptr {hdl})"));
        cx.coro.as_mut().unwrap().result = promise;
        self.body_handler(cx);
    }

    // ---------------------------------------------------------------- generators
    //
    // A generator function is a coroutine too. Its parameters run when it's
    // called (a throw there is the call's), then it makes the generator
    // object and suspends; the ramp returns the object. next/return/throw
    // (runtime/src/generator.c) resume it, into the body, which has its own
    // handler (a throw out of the body marks the generator done and goes on
    // out of next()). A yield suspends, and on resuming reads how: with
    // throw, it throws there; with return, it returns from there, through
    // the finally blocks around it, which may yield again.

    fn generator_start(&mut self, cx: &mut FnCtx) {
        let coro = cx.coro.clone().expect("a generator's coroutine");
        let start = if coro.kind == CoroKind::AsyncGenerator { "jsos_async_generator_start" } else { "jsos_generator_start" };
        let g = cx.fb.value(&format!("call i64 @{start}(ptr {}, i64 %callee)", coro.hdl));
        cx.coro.as_mut().unwrap().result = g;
        let s = cx.fb.value("call i8 @llvm.coro.suspend(token none, i1 false)");
        let body = cx.fb.label("gen.body");
        cx.fb.terminate(&format!("switch i8 {s}, label %{ret} [i8 0, label %{body} i8 1, label %{ret}]", ret = coro.ret));
        cx.fb.block(&body);
        self.body_handler(cx);
    }

    /// Suspends the coroutine (whatever it's waiting for is set up), with
    /// the function's handlers unlinked, and re-arms them once it's resumed.
    fn suspend(&mut self, cx: &mut FnCtx, coro: &Coro) {
        let handlers: Vec<(String, String)> = cx
            .cleanups
            .iter()
            .filter_map(|c| match c {
                Cleanup::Handler(h, l) => Some((h.clone(), l.clone())),
                _ => None,
            })
            .collect();
        // Unlink them all: the top goes back to what it was below the outermost.
        let prev = self.handler_prev(cx, &handlers[0].0);
        let below = cx.fb.value(&format!("load ptr, ptr {prev}"));
        cx.fb.emit(&format!("store ptr {below}, ptr @jsos_handler_top"));
        let s = cx.fb.value("call i8 @llvm.coro.suspend(token none, i1 false)");
        let resume = cx.fb.label("resume");
        cx.fb.terminate(&format!("switch i8 {s}, label %{ret} [i8 0, label %{resume} i8 1, label %{ret}]", ret = coro.ret));
        cx.fb.block(&resume);
        for (h, landing) in &handlers {
            let prev = self.handler_prev(cx, h);
            let top = cx.fb.value("load ptr, ptr @jsos_handler_top");
            cx.fb.emit(&format!("store ptr {top}, ptr {prev}"));
            cx.fb.emit(&format!("store ptr {h}, ptr @jsos_handler_top"));
            let r = cx.fb.value(&format!("call i32 @jsos_setjmp(ptr {h}) returns_twice"));
            let thrown = cx.fb.value(&format!("icmp ne i32 {r}, 0"));
            let next = cx.fb.label("rearmed");
            cx.fb.terminate(&format!("br i1 {thrown}, label %{landing}, label %{next}"));
            cx.fb.block(&next);
        }
    }

    /// `yield v`: what next() is called with next, or a throw or return there.
    fn yield_value(&mut self, cx: &mut FnCtx, v: &str, span: Span) -> Result<String> {
        let coro = match cx.coro.clone() {
            Some(c) if c.kind == CoroKind::Generator => c,
            Some(c) if c.kind == CoroKind::AsyncGenerator => return self.async_yield(cx, &c, v, span),
            _ => return err(span, "yield outside a generator"),
        };
        let hdl = coro.hdl.clone();
        cx.fb.emit(&format!("call void @jsos_yield(ptr {hdl}, i64 {v})"));
        self.suspend(cx, &coro);
        self.resumption(cx, &hdl)
    }

    /// After a generator resumes at a yield: throw or return there, or the value it was given.
    fn resumption(&mut self, cx: &mut FnCtx, hdl: &str) -> Result<String> {
        let mode = cx.fb.value(&format!("call i64 @jsos_resume_mode(ptr {hdl})"));
        let v = cx.fb.value(&format!("call i64 @jsos_resume_value(ptr {hdl})"));
        let throw_l = cx.fb.label("resume.throw");
        let return_l = cx.fb.label("resume.return");
        let next_l = cx.fb.label("resume.next");
        cx.fb.terminate(&format!("switch i64 {mode}, label %{next_l} [i64 {RESUME_THROW}, label %{throw_l} i64 {RESUME_RETURN}, label %{return_l}]"));
        cx.fb.block(&throw_l);
        cx.fb.emit(&format!("call void @jsos_throw(i64 {v})"));
        cx.fb.terminate("unreachable");
        cx.fb.block(&return_l);
        self.exit(cx, 0, Exit::Return(v.clone()));
        cx.fb.block(&next_l);
        Ok(v)
    }

    /// `yield* iterable`: the inner iterator's steps go out as the
    /// generator's own, next/throw/return passed on (jsos_yield_star_step);
    /// its final value is the expression's.
    fn yield_star(&mut self, cx: &mut FnCtx, iterable: &str, span: Span) -> Result<String> {
        let coro = match cx.coro.clone() {
            Some(c) if c.kind == CoroKind::Generator => c,
            Some(c) if c.kind == CoroKind::AsyncGenerator => return self.async_yield_star(cx, &c, iterable, span),
            _ => return err(span, "yield outside a generator"),
        };
        let hdl = coro.hdl.clone();
        let it = cx.fb.value(&format!("call i64 @jsos_yield_star_iterator(i64 {iterable})"));
        let next = cx.fb.value(&format!("call i64 @jsos_iterator_next_method(i64 {it})"));
        let mode = cx.fb.alloca("star.mode");
        let received = cx.fb.alloca("star.received");
        cx.fb.emit(&format!("store i64 0, ptr {mode}"));
        cx.fb.emit(&format!("store i64 {}, ptr {received}", c(UNDEFINED)));
        let step_l = cx.fb.label("star.step");
        let yield_l = cx.fb.label("star.yield");
        let done_l = cx.fb.label("star.done");
        let return_l = cx.fb.label("star.return");
        cx.fb.block(&step_l);
        let m = cx.fb.value(&format!("load i64, ptr {mode}"));
        let r = cx.fb.value(&format!("load i64, ptr {received}"));
        let outcome = cx.fb.value(&format!("call i64 @jsos_yield_star_step(ptr {hdl}, i64 {it}, i64 {next}, i64 {m}, i64 {r})"));
        cx.fb.terminate(&format!("switch i64 {outcome}, label %{yield_l} [i64 {STAR_DONE}, label %{done_l} i64 {STAR_RETURN}, label %{return_l}]"));
        cx.fb.block(&yield_l);
        self.suspend(cx, &coro);
        let m = cx.fb.value(&format!("call i64 @jsos_resume_mode(ptr {hdl})"));
        let r = cx.fb.value(&format!("call i64 @jsos_resume_value(ptr {hdl})"));
        cx.fb.emit(&format!("store i64 {m}, ptr {mode}"));
        cx.fb.emit(&format!("store i64 {r}, ptr {received}"));
        cx.fb.terminate(&format!("br label %{step_l}"));
        cx.fb.block(&return_l);
        let v = cx.fb.value(&format!("call i64 @jsos_resume_value(ptr {hdl})"));
        self.exit(cx, 0, Exit::Return(v));
        cx.fb.block(&done_l);
        Ok(cx.fb.value(&format!("call i64 @jsos_resume_value(ptr {hdl})")))
    }

    fn async_epilogue(&mut self, cx: &mut FnCtx) {
        // Falling off the end resolves the promise with undefined.
        self.exit(cx, 0, Exit::Return(c(UNDEFINED)));
        let coro = cx.coro.clone().expect("an async function");
        let Some(Cleanup::Handler(_, landing)) = cx.cleanups.first().cloned() else {
            unreachable!("the body's own handler is the first cleanup")
        };
        cx.cleanups.clear();
        // A throw nothing in the body caught rejects the promise, or, in a
        // generator, finishes it and goes on out.
        cx.fb.block(&landing);
        let e = cx.fb.value("call i64 @jsos_caught()");
        if coro.kind == CoroKind::Generator {
            cx.fb.emit(&format!("call void @jsos_generator_throw(ptr {}, i64 {e})", coro.hdl));
            cx.fb.terminate("unreachable");
        } else if coro.kind == CoroKind::AsyncGenerator {
            cx.fb.emit(&format!("call void @jsos_async_generator_fail(ptr {}, i64 {e})", coro.hdl));
            cx.fb.terminate(&format!("br label %{}", coro.ret));
        } else {
            cx.fb.emit(&format!("call void @jsos_async_reject(ptr {}, i64 {e})", coro.hdl));
            cx.fb.terminate(&format!("br label %{}", coro.ret));
        }
        cx.fb.block(&coro.ret);
        cx.fb.emit(&format!("call void @llvm.coro.end(ptr {}, i1 false, token none)", coro.hdl));
        cx.fb.terminate(&format!("ret i64 {}", coro.result));
    }

    /// `await v`: what the promise v resolves to fulfils with, or a throw
    /// of what it rejects with.
    fn await_value(&mut self, cx: &mut FnCtx, v: &str, span: Span) -> Result<String> {
        let coro = match cx.coro.clone() {
            Some(c) if c.kind != CoroKind::Generator => c,
            Some(_) => return err(span, "await in a generator"),
            None => return err(span, "top-level await is not supported yet"),
        };
        let hdl = coro.hdl.clone();
        cx.fb.emit(&format!("call void @jsos_await(ptr {hdl}, i64 {v})"));
        self.suspend(cx, &coro);
        Ok(cx.fb.value(&format!("call i64 @jsos_await_result(ptr {hdl})")))
    }

    /// super(...) with these arguments, in a derived constructor or an arrow
    /// in one: construct the parent, then bind `this` and run the fields.
    fn super_construct(&mut self, cx: &mut FnCtx, argc: &str, argv: &str) -> String {
        let (cls, nt) = self.super_call_bindings(cx);
        let obj = cx.fb.value(&format!("call i64 @jsos_super_construct(i64 {cls}, i64 {nt}, i64 {argc}, ptr {argv})"));
        self.super_bind(cx, &cls, &obj)
    }

    fn super_call_bindings(&mut self, cx: &mut FnCtx) -> (String, String) {
        let cls = cx.lookup(ACTIVE_FN).cloned().expect("super() outside a derived constructor");
        let nt = cx.lookup(NEW_TARGET).cloned().expect("super() outside a derived constructor");
        (read_binding(&mut cx.fb, &cls), read_binding(&mut cx.fb, &nt))
    }

    fn super_bind(&mut self, cx: &mut FnCtx, cls: &str, obj: &str) -> String {
        let this = cx.lookup("this").cloned().unwrap();
        let old = read_binding(&mut cx.fb, &this);
        let obj = cx.fb.value(&format!("call i64 @jsos_super_bind(i64 {cls}, i64 {obj}, i64 {old})"));
        write_binding(&mut cx.fb, &this, &obj);
        obj
    }

    /// `this`, checked in derived constructors (and arrows in them), where
    /// it isn't bound before super().
    fn this_value(&mut self, cx: &mut FnCtx) -> String {
        match cx.lookup("this").cloned() {
            Some(b) => {
                let v = read_binding(&mut cx.fb, &b);
                if b.init == Init::Unknown {
                    self.check_hole(cx, &v, "this");
                }
                v
            }
            None => c(UNDEFINED), // top-level code of a module
        }
    }

    /// `super.x` / `super[k]`: (the value, `this`). The key is evaluated
    /// after `this` is checked, as GetSuperBase does.
    fn super_member(&mut self, cx: &mut FnCtx, m: &MemberExpression) -> Result<Option<(String, String)>> {
        if !matches!(m.object(), Expression::Super(_)) {
            return Ok(None);
        }
        let Some(home) = cx.home.and_then(|h| cx.lookup(h).cloned()) else {
            return err(m.span(), "`super` in object literal methods is not supported yet");
        };
        let this = self.this_value(cx);
        let key = match m {
            MemberExpression::StaticMemberExpression(s) => {
                let units: Vec<u16> = s.property.name.encode_utf16().collect();
                self.string_const(cx, &units)
            }
            MemberExpression::ComputedMemberExpression(e) => self.expr(cx, &e.expression)?,
            MemberExpression::PrivateFieldExpression(p) => return err(p.span, "private fields are not supported yet"),
        };
        let home = read_binding(&mut cx.fb, &home);
        let v = cx.fb.value(&format!("call i64 @jsos_super_get(i64 {home}, i64 {key}, i64 {this})"));
        Ok(Some((v, this)))
    }

    /// Leave the try or catch block normally: on to the finally block or past the try statement.
    fn try_completed(&mut self, cx: &mut FnCtx, fin: Option<usize>, end_l: &str) {
        match fin {
            Some(fi) => {
                let f = &cx.finallys[fi];
                let (kind, entry) = (f.kind.clone(), f.entry.clone());
                cx.fb.emit(&format!("store i64 {FIN_NORMAL}, ptr {kind}"));
                cx.fb.terminate(&format!("br label %{entry}"));
            }
            None => cx.fb.terminate(&format!("br label %{end_l}")),
        }
    }

    /// Go to finally block `fi` with exception `exc` in flight.
    fn finally_throw(&mut self, cx: &mut FnCtx, fi: usize, exc: &str) {
        let f = &cx.finallys[fi];
        let (kind, value, entry) = (f.kind.clone(), f.value.clone(), f.entry.clone());
        cx.fb.emit(&format!("store i64 {FIN_THROW}, ptr {kind}"));
        cx.fb.emit(&format!("store i64 {exc}, ptr {value}"));
        cx.fb.terminate(&format!("br label %{entry}"));
    }

    fn try_stmt(&mut self, cx: &mut FnCtx, t: &TryStatement) -> Result<()> {
        let end_l = cx.fb.label("try.end");
        let outside = cx.cleanups.len();
        let fin = t.finalizer.as_ref().map(|_| {
            let f = Finally {
                entry: cx.fb.label("finally"),
                kind: cx.fb.alloca("finally.kind"),
                value: cx.fb.alloca("finally.value"),
                targets: vec![],
                has_return: false,
            };
            cx.finallys.push(f);
            cx.cleanups.push(Cleanup::Finally(cx.finallys.len() - 1));
            cx.finallys.len() - 1
        });
        let r = self.try_and_catch(cx, t, fin, &end_l);
        cx.cleanups.truncate(outside);
        r?;
        if let (Some(fi), Some(body)) = (fin, &t.finalizer) {
            let entry = cx.finallys[fi].entry.clone();
            cx.fb.block(&entry);
            self.block(cx, &body.body)?;
            self.finally_dispatch(cx, fi, &end_l);
        }
        cx.fb.block(&end_l);
        Ok(())
    }

    fn try_and_catch(&mut self, cx: &mut FnCtx, t: &TryStatement, fin: Option<usize>, end_l: &str) -> Result<()> {
        let (h, landing_l) = self.enter_try(cx);
        cx.cleanups.push(Cleanup::Handler(h.clone(), landing_l.clone()));
        let r = self.block(cx, &t.block.body);
        cx.cleanups.pop();
        r?;
        self.leave_try(cx, &h);
        self.try_completed(cx, fin, end_l);

        cx.fb.block(&landing_l);
        let exc = cx.fb.value("call i64 @jsos_caught()");
        let Some(handler) = &t.handler else {
            self.finally_throw(cx, fin.unwrap(), &exc);
            return Ok(());
        };
        // With a finally block, the catch block has a handler too, so that
        // the finally block runs when the catch block throws.
        let catch_try = fin.map(|_| self.enter_try(cx));
        if let Some((h, l)) = &catch_try {
            cx.cleanups.push(Cleanup::Handler(h.clone(), l.clone()));
        }
        cx.scopes.push(HashMap::new());
        let r = self.catch_clause(cx, handler, &exc);
        cx.scopes.pop();
        if catch_try.is_some() {
            cx.cleanups.pop();
        }
        r?;
        match catch_try {
            Some((h, landing_l)) => {
                self.leave_try(cx, &h);
                self.try_completed(cx, fin, end_l);
                cx.fb.block(&landing_l);
                let exc = cx.fb.value("call i64 @jsos_caught()");
                self.finally_throw(cx, fin.unwrap(), &exc);
            }
            None => self.try_completed(cx, None, end_l),
        }
        Ok(())
    }

    /// The catch parameter (in its own scope, made by the caller) and block.
    fn catch_clause(&mut self, cx: &mut FnCtx, handler: &CatchClause, exc: &str) -> Result<()> {
        if let Some(param) = &handler.param {
            let mut names = Vec::new();
            pattern_names(&param.pattern, &mut names);
            for (span, name) in &names {
                cx.declare(*span, name, false, Init::No)?;
            }
            self.bind_pattern(cx, &param.pattern, exc, Bind::Lexical)?;
        }
        self.block(cx, &handler.body.body)
    }

    /// After finally block `fi`: carry on with what led to it.
    fn finally_dispatch(&mut self, cx: &mut FnCtx, fi: usize, end_l: &str) {
        let f = &cx.finallys[fi];
        let (kind, value, targets, has_return) = (f.kind.clone(), f.value.clone(), f.targets.clone(), f.has_return);
        let k = cx.fb.value(&format!("load i64, ptr {kind}"));
        let throw_l = cx.fb.label("finally.throw");
        let return_l = cx.fb.label("finally.return");
        let jump_ls: Vec<String> = targets.iter().map(|_| cx.fb.label("finally.jump")).collect();
        let mut cases = format!("i64 {FIN_THROW}, label %{throw_l}");
        if has_return {
            cases += &format!(" i64 {FIN_RETURN}, label %{return_l}");
        }
        for (i, l) in jump_ls.iter().enumerate() {
            cases += &format!(" i64 {}, label %{l}", FIN_JUMP + i);
        }
        cx.fb.terminate(&format!("switch i64 {k}, label %{end_l} [ {cases} ]"));
        cx.fb.block(&throw_l);
        let v = cx.fb.value(&format!("load i64, ptr {value}"));
        cx.fb.emit(&format!("call void @jsos_throw(i64 {v})"));
        cx.fb.terminate("unreachable");
        if has_return {
            cx.fb.block(&return_l);
            let v = cx.fb.value(&format!("load i64, ptr {value}"));
            self.exit(cx, 0, Exit::Return(v));
        }
        for ((label, depth), l) in targets.into_iter().zip(jump_ls) {
            cx.fb.block(&l);
            self.exit(cx, depth, Exit::Label(label));
        }
    }

    // ---------------------------------------------------------------- statements

    fn stmt(&mut self, cx: &mut FnCtx, stmt: &Statement) -> Result<()> {
        let before = self.debug_at(cx, stmt.span().start);
        // A loop's code is hot: the fast paths are inlined there (ir.rs,
        // FunctionBuilder::hot).
        let hot = is_loop(stmt) as u32;
        cx.fb.hot += hot;
        let r = self.stmt_at(cx, stmt);
        cx.fb.hot -= hot;
        cx.fb.loc = before;
        r
    }

    fn stmt_at(&mut self, cx: &mut FnCtx, stmt: &Statement) -> Result<()> {
        match stmt {
            Statement::EmptyStatement(_) => {}
            Statement::ExpressionStatement(s) => {
                self.expr(cx, &s.expression)?;
            }
            Statement::VariableDeclaration(v) => self.var_decl(cx, v)?,
            Statement::BlockStatement(b) => self.block(cx, &b.body)?,
            // No debugger is ever attached, so this is a no-op as in JS.
            Statement::DebuggerStatement(_) => {}
            Statement::ReturnStatement(r) if !cx.inlining.is_empty() => self.inline_return(cx, r)?,
            Statement::ReturnStatement(r) => {
                let v = match &r.argument {
                    // An async generator's `return x` awaits x.
                    Some(e) if cx.coro.as_ref().is_some_and(|c| c.kind == CoroKind::AsyncGenerator) => {
                        let v = self.expr(cx, e)?;
                        self.await_value(cx, &v, r.span)?
                    }
                    Some(e) => self.expr(cx, e)?,
                    None => c(UNDEFINED),
                };
                self.exit(cx, 0, Exit::Return(v));
            }
            Statement::ThrowStatement(s) => {
                let v = self.expr(cx, &s.argument)?;
                cx.fb.emit(&format!("call void @jsos_throw(i64 {v})"));
                cx.fb.terminate("unreachable");
            }
            Statement::TryStatement(t) => self.try_stmt(cx, t)?,
            // Known at compile time: only the branch that runs is compiled.
            Statement::IfStatement(s) if known_truthiness(cx, &s.test).is_some() => {
                if known_truthiness(cx, &s.test) == Some(true) {
                    self.stmt(cx, &s.consequent)?;
                } else if let Some(alt) = &s.alternate {
                    self.stmt(cx, alt)?;
                }
            }
            Statement::IfStatement(s) => {
                let then_l = cx.fb.label("if.then");
                let else_l = cx.fb.label("if.else");
                let end_l = cx.fb.label("if.end");
                let cond = self.cond(cx, &s.test)?;
                let false_target = if s.alternate.is_some() { &else_l } else { &end_l };
                cx.fb.terminate(&format!("br i1 {cond}, label %{then_l}, label %{false_target}"));
                cx.fb.block(&then_l);
                self.stmt(cx, &s.consequent)?;
                if let Some(alt) = &s.alternate {
                    cx.fb.terminate(&format!("br label %{end_l}"));
                    cx.fb.block(&else_l);
                    self.stmt(cx, alt)?;
                }
                cx.fb.block(&end_l);
            }
            Statement::WhileStatement(s) => {
                let cond_l = cx.fb.label("while.cond");
                let body_l = cx.fb.label("while.body");
                let end_l = cx.fb.label("while.end");
                cx.fb.block(&cond_l);
                let cond = self.cond(cx, &s.test)?;
                cx.fb.terminate(&format!("br i1 {cond}, label %{body_l}, label %{end_l}"));
                cx.fb.block(&body_l);
                self.loop_body(cx, &s.body, &end_l, &cond_l)?;
                cx.fb.terminate(&format!("br label %{cond_l}"));
                cx.fb.block(&end_l);
            }
            Statement::DoWhileStatement(s) => {
                let body_l = cx.fb.label("do.body");
                let cond_l = cx.fb.label("do.cond");
                let end_l = cx.fb.label("do.end");
                cx.fb.block(&body_l);
                self.loop_body(cx, &s.body, &end_l, &cond_l)?;
                cx.fb.block(&cond_l);
                let cond = self.cond(cx, &s.test)?;
                cx.fb.terminate(&format!("br i1 {cond}, label %{body_l}, label %{end_l}"));
                cx.fb.block(&end_l);
            }
            Statement::ForStatement(s) => {
                cx.scopes.push(HashMap::new());
                let r = self.for_stmt(cx, s);
                cx.scopes.pop();
                r?;
            }
            Statement::BreakStatement(s) => {
                let label = s.label.as_ref().map(|l| l.name.as_str());
                let target = cx.loops.iter().rev().find(|l| match label {
                    Some(name) => l.labels.iter().any(|n| n == name),
                    None => l.unlabeled,
                });
                // oxc_semantic checks that every break has a target.
                let Some(target) = target else { return err(s.span, "internal error: no target for `break`") };
                let (label, depth) = (target.break_label.clone(), target.cleanups);
                self.exit(cx, depth, Exit::Label(label));
            }
            Statement::ContinueStatement(s) => {
                let label = s.label.as_ref().map(|l| l.name.as_str());
                let target = cx.loops.iter().rev().find(|l| {
                    l.continue_label.is_some() && label.is_none_or(|n| l.labels.iter().any(|x| x == n))
                });
                // oxc_semantic checks that every continue has a loop to go to.
                let Some(target) = target else { return err(s.span, "internal error: no target for `continue`") };
                let (label, depth) = (target.continue_label.clone().unwrap(), target.continue_cleanups);
                self.exit(cx, depth, Exit::Label(label));
            }
            Statement::LabeledStatement(s) => {
                // oxc_semantic rejects duplicate labels.
                cx.pending_labels.push(s.label.name.to_string());
                if is_loop(&s.body) || matches!(s.body, Statement::LabeledStatement(_)) {
                    // The loop picks the labels up so `continue label` works.
                    self.stmt(cx, &s.body)?;
                } else {
                    let end_l = cx.fb.label("label.end");
                    let labels = std::mem::take(&mut cx.pending_labels);
                    let cleanups = cx.cleanups.len();
                    cx.loops.push(Loop { break_label: end_l.clone(), continue_label: None, labels, unlabeled: false, cleanups, continue_cleanups: cleanups });
                    let r = self.stmt(cx, &s.body);
                    cx.loops.pop();
                    r?;
                    cx.fb.block(&end_l);
                }
            }
            Statement::SwitchStatement(s) => self.switch(cx, s)?,
            Statement::ForInStatement(s) => {
                cx.scopes.push(HashMap::new());
                let r = self.for_in(cx, s);
                cx.scopes.pop();
                r?;
            }
            Statement::ForOfStatement(s) => {
                cx.scopes.push(HashMap::new());
                let r = self.for_of(cx, s);
                cx.scopes.pop();
                r?;
            }
            // Hoisted: created when its block was entered (`predeclare`).
            Statement::FunctionDeclaration(_) => {}
            Statement::ClassDeclaration(class) => self.class_decl(cx, class)?,
            other => return err(other.span(), "unsupported statement"),
        }
        Ok(())
    }

    /// `class C {}`: C was predeclared (in its TDZ) with the block's `let`s.
    fn class_decl(&mut self, cx: &mut FnCtx, class: &Class) -> Result<()> {
        let id = class.id.as_ref().unwrap();
        let f = self.class(cx, class, &id.name)?;
        self.bind_name(cx, &id.name, &f, Bind::Lexical);
        Ok(())
    }

    fn for_stmt(&mut self, cx: &mut FnCtx, s: &ForStatement) -> Result<()> {
        // `let` bindings of the head get a fresh copy per iteration
        // (CreatePerIterationEnvironment), which matters once closures capture them.
        let mut per_iteration = Vec::new();
        match &s.init {
            None => {}
            Some(ForStatementInit::VariableDeclaration(v)) => {
                self.var_decl(cx, v)?;
                if v.kind == VariableDeclarationKind::Let {
                    per_iteration = cx.scopes.last().unwrap().values().filter(|b| b.boxed).cloned().collect();
                }
            }
            Some(init) => {
                self.expr(cx, init.to_expression())?;
            }
        }
        // A pure loop calling inline Math: a copy without the guards, for
        // when Math is as the runtime made it (purity.rs). Not inside a rare
        // copy of another loop: copies of copies grow exponentially with depth.
        if !cx.math_unguarded && !cx.no_loop_versions && cx.pending_labels.is_empty() && self.math_pure_loop(cx, s) {
            let fast = cx.fb.label("for.pristine");
            let slow = cx.fb.label("for.guarded");
            let done = cx.fb.label("for.after");
            let p = cx.fb.value("load i8, ptr @jsos_math_pristine");
            let p = cx.fb.value(&format!("icmp ne i8 {p}, 0"));
            cx.fb.terminate(&format!("br i1 {p}, label %{fast}, label %{slow}"));
            cx.fb.block(&fast);
            // Only one copy runs: each gets the whole inlining budget.
            let budget_start = cx.inlined;
            cx.math_unguarded = true;
            let r = self.for_after_init(cx, s, &per_iteration);
            cx.math_unguarded = false;
            r?;
            if !cx.fb.is_terminated() {
                cx.fb.terminate(&format!("br label %{done}"));
            }
            let budget_fast = cx.inlined;
            cx.inlined = budget_start;
            cx.fb.block(&slow);
            // The rare copy (something changed Math): loops inside it, and
            // this one, aren't versioned again.
            let outer = std::mem::replace(&mut cx.no_loop_versions, true);
            let r = self.for_after_init(cx, s, &per_iteration);
            cx.no_loop_versions = outer;
            r?;
            cx.inlined = cx.inlined.max(budget_fast);
            if !cx.fb.is_terminated() {
                cx.fb.terminate(&format!("br label %{done}"));
            }
            cx.fb.block(&done);
            return Ok(());
        }
        self.for_after_init(cx, s, &per_iteration)
    }

    fn for_after_init(&mut self, cx: &mut FnCtx, s: &ForStatement, per_iteration: &[Binding]) -> Result<()> {
        if per_iteration.is_empty() {
            if let Some(counted) = self.counted_loop(cx, s) {
                return self.counted_for(cx, s, counted);
            }
        }
        self.for_rest(cx, s, per_iteration)
    }

    /// A `for` loop after its head's declarations.
    fn for_rest(&mut self, cx: &mut FnCtx, s: &ForStatement, per_iteration: &[Binding]) -> Result<()> {
        for b in per_iteration {
            cx.rebox(b);
        }
        let cond_l = cx.fb.label("for.cond");
        let body_l = cx.fb.label("for.body");
        let update_l = cx.fb.label("for.update");
        let end_l = cx.fb.label("for.end");
        cx.fb.block(&cond_l);
        if let Some(test) = &s.test {
            let cond = self.cond(cx, test)?;
            cx.fb.terminate(&format!("br i1 {cond}, label %{body_l}, label %{end_l}"));
        }
        cx.fb.block(&body_l);
        self.loop_body(cx, &s.body, &end_l, &update_l)?;
        cx.fb.block(&update_l);
        for b in per_iteration {
            cx.rebox(b);
        }
        if let Some(update) = &s.update {
            self.expr(cx, update)?;
        }
        cx.fb.terminate(&format!("br label %{cond_l}"));
        cx.fb.block(&end_l);
        Ok(())
    }

    /// `for (k in o)`: visits the keys `o` has when the loop starts.
    /// TODO: skip keys deleted during the loop and walk the prototype chain.
    fn for_in(&mut self, cx: &mut FnCtx, s: &ForInStatement) -> Result<()> {
        // A `let`/`const` binding is in its TDZ while the object is evaluated.
        let mut lexical = None;
        if let ForStatementLeft::VariableDeclaration(v) = &s.left {
            let [d] = v.declarations.as_slice() else {
                return err(v.span, "a for-in declaration must declare one variable");
            };
            let BindingPattern::BindingIdentifier(id) = &d.id else {
                return err(d.span, "destructuring is not supported yet");
            };
            if v.kind != VariableDeclarationKind::Var {
                let constant = v.kind == VariableDeclarationKind::Const;
                lexical = Some((id.name.as_str(), cx.declare(id.span, &id.name, constant, Init::No)?));
            }
        }
        let obj = self.expr(cx, &s.right)?;
        let keys = cx.fb.value(&format!("call i64 @jsos_for_in_keys(i64 {obj})"));
        let n = cx.fb.value(&format!("call i64 @jsos_array_length_raw(i64 {keys})"));
        let i_slot = cx.fb.alloca("forin.i");
        cx.fb.emit(&format!("store i64 0, ptr {i_slot}"));
        let cond_l = cx.fb.label("forin.cond");
        let body_l = cx.fb.label("forin.body");
        let next_l = cx.fb.label("forin.next");
        let end_l = cx.fb.label("forin.end");
        cx.fb.block(&cond_l);
        let i = cx.fb.value(&format!("load i64, ptr {i_slot}"));
        let more = cx.fb.value(&format!("icmp ult i64 {i}, {n}"));
        cx.fb.terminate(&format!("br i1 {more}, label %{body_l}, label %{end_l}"));
        cx.fb.block(&body_l);
        let key = cx.fb.value(&format!("call i64 @jsos_array_at_raw(i64 {keys}, i64 {i})"));
        match (&s.left, lexical) {
            (_, Some((name, b))) => {
                // A new binding per iteration.
                if b.boxed {
                    let nb = cx.fb.value("call i64 @jsos_box_new()");
                    let vol = if b.volatile { "volatile " } else { "" };
                    cx.fb.emit(&format!("store {vol}i64 {nb}, ptr {}", b.ptr));
                }
                write_binding(&mut cx.fb, &b, &key);
                cx.scopes.last_mut().unwrap().get_mut(name).unwrap().init = Init::Yes;
            }
            (ForStatementLeft::VariableDeclaration(v), None) => {
                let BindingPattern::BindingIdentifier(id) = &v.declarations[0].id else { unreachable!() };
                self.store_ident(cx, &id.name, id.span, &key)?;
            }
            (left, None) => {
                let place = self.place(cx, left.to_assignment_target())?;
                self.store_place(cx, &place, &key)?;
            }
        }
        self.loop_body(cx, &s.body, &end_l, &next_l)?;
        cx.fb.block(&next_l);
        let i = cx.fb.value(&format!("load i64, ptr {i_slot}"));
        let i1 = cx.fb.value(&format!("add i64 {i}, 1"));
        cx.fb.emit(&format!("store i64 {i1}, ptr {i_slot}"));
        cx.fb.terminate(&format!("br label %{cond_l}"));
        cx.fb.block(&end_l);
        Ok(())
    }

    /// `for (x of iterable)`, by the iterator protocol. Leaving the loop
    /// early (break, return, a jump further out, a throw from the body)
    /// closes the iterator; running out or a throw from `next` doesn't.
    /// for...of, and for await...of: the same loop, but the iterator from
    /// GetIterator(async) (an async-from-sync one over a plain iterable),
    /// each step's result awaited, and closing awaits return().
    fn for_of(&mut self, cx: &mut FnCtx, s: &ForOfStatement) -> Result<()> {
        let is_await = s.r#await;
        if is_await && !cx.coro.as_ref().is_some_and(|c| c.kind != CoroKind::Generator) {
            return err(s.span, "for await outside an async function (top-level await is not supported yet)");
        }
        // `let`/`const` bindings are in their TDZ while the iterable is evaluated.
        let decl = match &s.left {
            ForStatementLeft::VariableDeclaration(v) => {
                let [d] = v.declarations.as_slice() else {
                    return err(v.span, "a for-of declaration must declare one variable");
                };
                Some((v.kind, d))
            }
            _ => None,
        };
        let mut lexical = Vec::new();
        if let Some((kind, d)) = decl {
            if kind != VariableDeclarationKind::Var {
                pattern_names(&d.id, &mut lexical);
                for (span, name) in &lexical {
                    cx.declare(*span, name, kind == VariableDeclarationKind::Const, Init::No)?;
                }
            }
        }
        let iterable = self.expr(cx, &s.right)?;
        let what = self.callee_text(&s.right);
        // Over an array, no iterator object: `it` is the array and `pos` the
        // position (see jsos_for_of_start).
        let pos = cx.fb.alloca("forof.pos");
        let next_slot = cx.fb.alloca("forof.nextfn");
        let (it, next) = if is_await {
            let it = cx.fb.value(&format!("call i64 @jsos_async_iterator(i64 {iterable}, ptr {what})"));
            let next = cx.fb.value(&format!("call i64 @jsos_iterator_next_method(i64 {it})"));
            (it, next)
        } else {
            let it = cx.fb.value(&format!("call i64 @jsos_for_of_start(i64 {iterable}, ptr {what}, ptr {pos}, ptr {next_slot})"));
            let next = cx.fb.value(&format!("load i64, ptr {next_slot}"));
            (it, next)
        };

        // A handler around the loop closes the iterator when the body throws
        // (`in_body` tells that from a throw by `next`, which mustn't close it).
        let in_body = cx.fb.alloca("forof.in_body");
        let outside = cx.cleanups.len();
        cx.cleanups.push(if is_await { Cleanup::AsyncCloseIterator(it.clone()) } else { Cleanup::CloseIterator(it.clone(), pos.clone()) });
        let (h, landing_l) = self.enter_try(cx);
        cx.cleanups.push(Cleanup::Handler(h.clone(), landing_l.clone()));
        let head_l = cx.fb.label("forof.next");
        let body_l = cx.fb.label("forof.body");
        let done_l = cx.fb.label("forof.done");
        let end_l = cx.fb.label("forof.end");
        cx.fb.block(&head_l);
        cx.fb.emit(&format!("store volatile i64 0, ptr {in_body}"));
        let v = if is_await {
            let r = cx.fb.value(&format!("call i64 @jsos_async_next_call(i64 {it}, i64 {next})"));
            let aw = self.await_value(cx, &r, s.span)?;
            cx.fb.value(&format!("call i64 @jsos_async_iter_value(i64 {aw})"))
        } else {
            cx.fb.value(&format!("call i64 @jsos_for_of_next(i64 {it}, i64 {next}, ptr {pos})"))
        };
        let done = cx.fb.value(&format!("icmp eq i64 {v}, {}", c(HOLE)));
        cx.fb.terminate(&format!("br i1 {done}, label %{done_l}, label %{body_l}"));
        cx.fb.block(&body_l);
        cx.fb.emit(&format!("store volatile i64 1, ptr {in_body}"));
        let r = (|| {
            match (&s.left, decl) {
                (_, Some((kind, d))) if kind != VariableDeclarationKind::Var => {
                    // A new binding per iteration.
                    for (_, name) in &lexical {
                        let b = cx.scopes.last().unwrap()[name.as_str()].clone();
                        if b.boxed {
                            let nb = cx.fb.value("call i64 @jsos_box_new()");
                            let vol = if b.volatile { "volatile " } else { "" };
                            cx.fb.emit(&format!("store {vol}i64 {nb}, ptr {}", b.ptr));
                        }
                    }
                    self.bind_pattern(cx, &d.id, &v, Bind::Lexical)
                }
                (_, Some((_, d))) => self.bind_pattern(cx, &d.id, &v, Bind::Var),
                (left, None) => self.assign_pattern(cx, left.to_assignment_target(), &v),
            }?;
            self.loop_body_at(cx, &s.body, &end_l, &head_l, outside)
        })();
        cx.cleanups.truncate(outside);
        r?;
        cx.fb.terminate(&format!("br label %{head_l}"));
        cx.fb.block(&done_l);
        self.leave_try(cx, &h);
        cx.fb.terminate(&format!("br label %{end_l}"));

        cx.fb.block(&landing_l);
        let exc = cx.fb.value("call i64 @jsos_caught()");
        let flag = cx.fb.value(&format!("load volatile i64, ptr {in_body}"));
        let from_body = cx.fb.value(&format!("icmp ne i64 {flag}, 0"));
        let close_l = cx.fb.label("forof.close");
        let rethrow_l = cx.fb.label("forof.rethrow");
        cx.fb.terminate(&format!("br i1 {from_body}, label %{close_l}, label %{rethrow_l}"));
        cx.fb.block(&close_l);
        if is_await {
            self.async_close_quietly(cx, &it);
        } else {
            cx.fb.emit(&format!("call void @jsos_for_of_close_quietly(i64 {it}, ptr {pos})"));
        }
        cx.fb.block(&rethrow_l);
        cx.fb.emit(&format!("call void @jsos_throw(i64 {exc})"));
        cx.fb.terminate("unreachable");
        cx.fb.block(&end_l);
        Ok(())
    }

    fn loop_body(&mut self, cx: &mut FnCtx, body: &Statement, brk: &str, cont: &str) -> Result<()> {
        let depth = cx.cleanups.len();
        self.loop_body_at(cx, body, brk, cont, depth)
    }

    /// A loop body; `break` leaves the cleanups down to `break_cleanups`.
    fn loop_body_at(&mut self, cx: &mut FnCtx, body: &Statement, brk: &str, cont: &str, break_cleanups: usize) -> Result<()> {
        let labels = std::mem::take(&mut cx.pending_labels);
        let continue_cleanups = cx.cleanups.len();
        let cleanups = break_cleanups;
        cx.loops.push(Loop {
            break_label: brk.into(),
            continue_label: Some(cont.into()),
            labels,
            unlabeled: true,
            cleanups,
            continue_cleanups,
        });
        let r = self.stmt(cx, body);
        cx.loops.pop();
        r
    }

    fn switch(&mut self, cx: &mut FnCtx, s: &SwitchStatement) -> Result<()> {
        let disc = self.expr(cx, &s.discriminant)?;
        let end_l = cx.fb.label("switch.end");
        // The case tests and bodies share one lexical scope. Fall-through makes
        // the order its `let`s run in dynamic, so they are checked at run time.
        let labels = std::mem::take(&mut cx.pending_labels);
        let cleanups = cx.cleanups.len();
        cx.loops.push(Loop { break_label: end_l.clone(), continue_label: None, labels, unlabeled: true, cleanups, continue_cleanups: cleanups });
        cx.scopes.push(HashMap::new());
        let r = self.switch_cases(cx, s, &disc, &end_l);
        cx.scopes.pop();
        cx.loops.pop();
        r?;
        cx.fb.block(&end_l);
        Ok(())
    }

    fn switch_cases(&mut self, cx: &mut FnCtx, s: &SwitchStatement, disc: &str, end_l: &str) -> Result<()> {
        let all: Vec<&Statement> = s.cases.iter().flat_map(|c| c.consequent.iter()).collect();
        self.predeclare(cx, &all, Init::Unknown)?;
        let bodies: Vec<String> = s.cases.iter().map(|_| cx.fb.label("switch.case")).collect();

        // A constant discriminant and case tests: jump straight to the case
        // that matches, and skip the bodies before it (nothing reaches them).
        if let Some(entry) = known_switch_entry(cx, s) {
            let Some(entry) = entry else {
                cx.fb.terminate(&format!("br label %{end_l}"));
                return Ok(());
            };
            for (case, body_l) in s.cases.iter().zip(&bodies).skip(entry) {
                cx.fb.block(body_l);
                for st in &case.consequent {
                    self.stmt(cx, st)?;
                }
            }
            return Ok(());
        }

        // Tests run in source order; `default` is taken only when none match,
        // wherever it appears.
        let mut default = None;
        for (i, case) in s.cases.iter().enumerate() {
            let Some(test) = &case.test else {
                default = Some(i); // the parser rejects a second `default`
                continue;
            };
            let v = self.expr(cx, test)?;
            let eq = cx.fb.value(&format!("call i64 @jsos.strict_eq(i64 {disc}, i64 {v})"));
            let hit = cx.fb.value(&format!("icmp eq i64 {eq}, {}", c(TRUE)));
            let next_l = cx.fb.label("switch.test");
            cx.fb.terminate(&format!("br i1 {hit}, label %{}, label %{next_l}", bodies[i]));
            cx.fb.block(&next_l);
        }
        let fallback = default.map_or(end_l, |i| &bodies[i]);
        cx.fb.terminate(&format!("br label %{fallback}"));

        // Bodies fall through into each other.
        for (case, body_l) in s.cases.iter().zip(&bodies) {
            cx.fb.block(body_l);
            for st in &case.consequent {
                self.stmt(cx, st)?;
            }
        }
        Ok(())
    }

    fn var_decl(&mut self, cx: &mut FnCtx, v: &VariableDeclaration) -> Result<()> {
        let constant = match v.kind {
            VariableDeclarationKind::Let => false,
            VariableDeclarationKind::Const => true,
            VariableDeclarationKind::Var => return self.var_var_decl(cx, v),
            _ => return err(v.span, "`using` declarations are not supported yet"),
        };
        for d in &v.declarations {
            let mut names = Vec::new();
            pattern_names(&d.id, &mut names);
            // Predeclared by the enclosing block, except in a `for` head.
            for (span, name) in &names {
                match cx.scopes.last().unwrap().get(name.as_str()) {
                    Some(b) if b.init != Init::Yes => {}
                    _ => {
                        cx.declare(*span, name, constant, Init::No)?;
                    }
                }
            }
            // A numeric binding is initialised from the typed value, unboxed.
            if let (BindingPattern::BindingIdentifier(id), Some(e)) = (&d.id, &d.init) {
                let b = cx.scopes.last().unwrap().get(id.name.as_str()).cloned();
                if let Some(b) = b.filter(|b| b.numeric) {
                    let mut v = self.texpr(cx, e)?;
                    if b.int_range.is_some() {
                        let i = self.as_i64(cx, v);
                        cx.fb.emit(&format!("store i64 {i}, ptr {}", b.ptr));
                        cx.scopes.last_mut().unwrap().get_mut(id.name.as_str()).unwrap().init = Init::Yes;
                        continue;
                    }
                    if let (true, typed::Val::I32(i)) = (b.constant, &v) {
                        let w = cx.fb.value(&format!("sext i32 {i} to i64"));
                        v = typed::Val::Int { v: w, lo: i32::MIN as i64, hi: i32::MAX as i64 };
                    }
                    let slot = cx.scopes.last_mut().unwrap().get_mut(id.name.as_str()).unwrap();
                    slot.init = Init::Yes;
                    // A const integer keeps its bounds in an integer slot.
                    if let (true, typed::Val::Int { v, lo, hi }) = (b.constant, &v) {
                        let ptr = cx.fb.alloca(&id.name);
                        cx.fb.emit(&format!("store i64 {v}, ptr {ptr}"));
                        let slot = cx.scopes.last_mut().unwrap().get_mut(id.name.as_str()).unwrap();
                        slot.ptr = ptr;
                        slot.int_range = Some((*lo, *hi));
                        continue;
                    }
                    let x = self.as_f64(cx, v);
                    cx.fb.emit(&format!("store double {x}, ptr {}", b.ptr));
                    continue;
                }
            }
            let init = match &d.init {
                Some(e) => self.init_expr(cx, e, &d.id)?,
                None => c(UNDEFINED),
            };
            self.bind_pattern(cx, &d.id, &init, Bind::Lexical)?;
            // `const a = new Uint8Array(...)`: always that typed array.
            if let (true, BindingPattern::BindingIdentifier(id), Some(e)) = (constant, &d.id, &d.init) {
                if let Some(kind) = self.typed_array_kind(cx, e) {
                    let view = View::load(&mut cx.fb, &init, Some(kind));
                    cx.scopes.last_mut().unwrap().get_mut(id.name.as_str()).unwrap().view = Some(view);
                }
            }
        }
        Ok(())
    }

    /// An initialiser for `pattern`, named after it if it is a plain name.
    fn init_expr(&mut self, cx: &mut FnCtx, e: &Expression, pattern: &BindingPattern) -> Result<String> {
        match pattern_name(pattern) {
            Some(name) => self.expr_named(cx, e, name),
            None => self.expr(cx, e),
        }
    }

    /// `v` if it isn't undefined, else `default` (named `name` if it is an anonymous function).
    fn default_value(&mut self, cx: &mut FnCtx, v: &str, default: &Expression, name: Option<&str>) -> Result<String> {
        let slot = cx.fb.alloca("default");
        cx.fb.emit(&format!("store i64 {v}, ptr {slot}"));
        let is_undef = cx.fb.value(&format!("icmp eq i64 {v}, {}", c(UNDEFINED)));
        let default_l = cx.fb.label("default");
        let next_l = cx.fb.label("default.next");
        cx.fb.terminate(&format!("br i1 {is_undef}, label %{default_l}, label %{next_l}"));
        cx.fb.block(&default_l);
        let d = match name {
            Some(n) => self.expr_named(cx, default, n)?,
            None => self.expr(cx, default)?,
        };
        cx.fb.emit(&format!("store i64 {d}, ptr {slot}"));
        cx.fb.block(&next_l);
        Ok(cx.fb.value(&format!("load i64, ptr {slot}")))
    }

    /// Initialise the bindings of a declaration or parameter pattern from `v`
    /// (BindingInitialization). The names were declared beforehand.
    fn bind_pattern(&mut self, cx: &mut FnCtx, pat: &BindingPattern, v: &str, kind: Bind) -> Result<()> {
        match pat {
            BindingPattern::BindingIdentifier(id) => {
                self.bind_name(cx, &id.name, v, kind);
                Ok(())
            }
            BindingPattern::AssignmentPattern(a) => {
                let v = self.default_value(cx, v, &a.right, pattern_name(&a.left))?;
                self.bind_pattern(cx, &a.left, &v, kind)
            }
            BindingPattern::ObjectPattern(o) => {
                cx.fb.emit(&format!("call void @jsos_destructure_check(i64 {v})"));
                let mut keys = Vec::new();
                for p in &o.properties {
                    let (key, units) = self.prop_key(cx, &p.key)?;
                    let pv = match units {
                        Some(_) => self.get_named(cx, v, &key),
                        None => cx.fb.value(&format!("call i64 @jsos_get(i64 {v}, i64 {key})")),
                    };
                    keys.push(key);
                    self.bind_pattern(cx, &p.value, &pv, kind)?;
                }
                if let Some(r) = &o.rest {
                    let rest = self.object_rest(cx, v, &keys);
                    self.bind_pattern(cx, &r.argument, &rest, kind)?;
                }
                Ok(())
            }
            BindingPattern::ArrayPattern(a) => {
                // Plain names from a plain array: read by index (see jsos_array_pattern_fast).
                let simple = a.elements.iter().all(|e| e.as_ref().is_none_or(|p| matches!(p, BindingPattern::BindingIdentifier(_))))
                    && a.rest.as_ref().is_none_or(|r| matches!(r.argument, BindingPattern::BindingIdentifier(_)));
                let end_l = cx.fb.label("pattern.end");
                if simple {
                    let fast = cx.fb.value(&format!("call i32 @jsos_array_pattern_fast(i64 {v})"));
                    let is_fast = cx.fb.value(&format!("icmp ne i32 {fast}, 0"));
                    let fast_l = cx.fb.label("pattern.fast");
                    let slow_l = cx.fb.label("pattern.slow");
                    cx.fb.terminate(&format!("br i1 {is_fast}, label %{fast_l}, label %{slow_l}"));
                    cx.fb.block(&fast_l);
                    for (i, el) in a.elements.iter().enumerate() {
                        if let Some(p) = el {
                            let ev = cx.fb.value(&format!("call i64 @jsos_get(i64 {v}, i64 {})", c(number_bits(i as f64))));
                            self.bind_pattern(cx, p, &ev, kind)?;
                        }
                    }
                    if let Some(r) = &a.rest {
                        let rest = cx.fb.value(&format!("call i64 @jsos_array_rest_from(i64 {v}, i64 {})", a.elements.len()));
                        self.bind_pattern(cx, &r.argument, &rest, kind)?;
                    }
                    cx.fb.terminate(&format!("br label %{end_l}"));
                    cx.fb.block(&slow_l);
                }
                let pi = self.pattern_iter_start(cx, v);
                let r = (|| {
                    for el in &a.elements {
                        let ev = self.pattern_step(cx, &pi);
                        if let Some(p) = el {
                            self.bind_pattern(cx, p, &ev, kind)?;
                        }
                    }
                    if let Some(r) = &a.rest {
                        let rest = self.pattern_rest(cx, &pi);
                        self.bind_pattern(cx, &r.argument, &rest, kind)?;
                    }
                    Ok(())
                })();
                self.pattern_iter_finish(cx, &pi);
                cx.fb.block(&end_l);
                r
            }
        }
    }

    /// `[...]` destructuring of `v`, through the iterator protocol (for...of's
    /// machinery, with its fast path for arrays): the iterator is stepped
    /// once per element, in order with the elements' own targets and
    /// defaults; the rest takes what's left; at the end an iterator that
    /// isn't done is closed, and if an element throws it is closed quietly
    /// (unless the throw came from the iterator itself: `done` is set
    /// around each step, as IteratorStep sets [[Done]]).
    fn pattern_iter_start(&mut self, cx: &mut FnCtx, v: &str) -> PatternIter {
        let what = self.module.cstring("");
        let pos = cx.fb.alloca("pattern.pos");
        let next_slot = cx.fb.alloca("pattern.next");
        let done = cx.fb.alloca("pattern.done");
        let it = cx.fb.value(&format!("call i64 @jsos_for_of_start(i64 {v}, ptr {what}, ptr {pos}, ptr {next_slot})"));
        let next = cx.fb.value(&format!("load i64, ptr {next_slot}"));
        cx.fb.emit(&format!("store volatile i64 0, ptr {done}"));
        let (h, landing) = self.enter_try(cx);
        cx.cleanups.push(Cleanup::Handler(h.clone(), landing.clone()));
        PatternIter { it, next, pos, done, handler: h, landing }
    }

    /// The next value from the iterator, or undefined once it's done.
    fn pattern_step(&mut self, cx: &mut FnCtx, pi: &PatternIter) -> String {
        let d = cx.fb.value(&format!("load volatile i64, ptr {}", pi.done));
        let is_done = cx.fb.value(&format!("icmp ne i64 {d}, 0"));
        let step_l = cx.fb.label("pattern.step");
        let got_l = cx.fb.label("pattern.got");
        let ended_l = cx.fb.label("pattern.ended");
        let undef_l = cx.fb.label("pattern.undefined");
        let join_l = cx.fb.label("pattern.value");
        cx.fb.terminate(&format!("br i1 {is_done}, label %{undef_l}, label %{step_l}"));
        cx.fb.block(&step_l);
        cx.fb.emit(&format!("store volatile i64 1, ptr {}", pi.done));
        let r = cx.fb.value(&format!("call i64 @jsos_for_of_next(i64 {}, i64 {}, ptr {})", pi.it, pi.next, pi.pos));
        let ended = cx.fb.value(&format!("icmp eq i64 {r}, {}", c(HOLE)));
        cx.fb.terminate(&format!("br i1 {ended}, label %{ended_l}, label %{got_l}"));
        cx.fb.block(&got_l);
        cx.fb.emit(&format!("store volatile i64 0, ptr {}", pi.done));
        cx.fb.terminate(&format!("br label %{join_l}"));
        cx.fb.block(&ended_l);
        cx.fb.terminate(&format!("br label %{join_l}"));
        cx.fb.block(&undef_l);
        cx.fb.terminate(&format!("br label %{join_l}"));
        cx.fb.block(&join_l);
        let u = c(UNDEFINED);
        cx.fb.value(&format!("phi i64 [{r}, %{got_l}], [{u}, %{ended_l}], [{u}, %{undef_l}]"))
    }

    /// The rest element: an array of everything the iterator has left.
    fn pattern_rest(&mut self, cx: &mut FnCtx, pi: &PatternIter) -> String {
        let arr = cx.fb.value("call i64 @jsos_array_new(i64 0)");
        let head_l = cx.fb.label("rest.next");
        let body_l = cx.fb.label("rest.push");
        let end_l = cx.fb.label("rest.end");
        cx.fb.terminate(&format!("br label %{head_l}"));
        cx.fb.block(&head_l);
        let d = cx.fb.value(&format!("load volatile i64, ptr {}", pi.done));
        let is_done = cx.fb.value(&format!("icmp ne i64 {d}, 0"));
        let step_l = cx.fb.label("rest.step");
        cx.fb.terminate(&format!("br i1 {is_done}, label %{end_l}, label %{step_l}"));
        cx.fb.block(&step_l);
        cx.fb.emit(&format!("store volatile i64 1, ptr {}", pi.done));
        let r = cx.fb.value(&format!("call i64 @jsos_for_of_next(i64 {}, i64 {}, ptr {})", pi.it, pi.next, pi.pos));
        let ended = cx.fb.value(&format!("icmp eq i64 {r}, {}", c(HOLE)));
        cx.fb.terminate(&format!("br i1 {ended}, label %{end_l}, label %{body_l}"));
        cx.fb.block(&body_l);
        cx.fb.emit(&format!("store volatile i64 0, ptr {}", pi.done));
        cx.fb.emit(&format!("call void @jsos_array_push(i64 {arr}, i64 {r})"));
        cx.fb.terminate(&format!("br label %{head_l}"));
        cx.fb.block(&end_l);
        arr
    }

    /// After the elements: close the iterator if it isn't done; the landing
    /// closes it quietly and rethrows.
    fn pattern_iter_finish(&mut self, cx: &mut FnCtx, pi: &PatternIter) {
        cx.cleanups.pop();
        self.leave_try(cx, &pi.handler);
        let close_l = cx.fb.label("pattern.close");
        let end_l = cx.fb.label("pattern.end");
        let d = cx.fb.value(&format!("load volatile i64, ptr {}", pi.done));
        let is_done = cx.fb.value(&format!("icmp ne i64 {d}, 0"));
        cx.fb.terminate(&format!("br i1 {is_done}, label %{end_l}, label %{close_l}"));
        cx.fb.block(&close_l);
        cx.fb.emit(&format!("call void @jsos_for_of_close(i64 {}, ptr {})", pi.it, pi.pos));
        cx.fb.terminate(&format!("br label %{end_l}"));
        cx.fb.block(&pi.landing);
        let exc = cx.fb.value("call i64 @jsos_caught()");
        let d = cx.fb.value(&format!("load volatile i64, ptr {}", pi.done));
        let is_done = cx.fb.value(&format!("icmp ne i64 {d}, 0"));
        let quiet_l = cx.fb.label("pattern.close_quietly");
        let rethrow_l = cx.fb.label("pattern.rethrow");
        cx.fb.terminate(&format!("br i1 {is_done}, label %{rethrow_l}, label %{quiet_l}"));
        cx.fb.block(&quiet_l);
        cx.fb.emit(&format!("call void @jsos_for_of_close_quietly(i64 {}, ptr {})", pi.it, pi.pos));
        cx.fb.terminate(&format!("br label %{rethrow_l}"));
        cx.fb.block(&rethrow_l);
        cx.fb.emit(&format!("call void @jsos_throw(i64 {exc})"));
        cx.fb.terminate("unreachable");
        cx.fb.block(&end_l);
    }

    /// `{...rest}` of `v` without the keys already destructured.
    fn object_rest(&mut self, cx: &mut FnCtx, v: &str, keys: &[String]) -> String {
        let arr = cx.fb.value(&format!("call i64 @jsos_array_new(i64 {})", keys.len()));
        for (i, k) in keys.iter().enumerate() {
            cx.fb.emit(&format!("call void @jsos_array_init(i64 {arr}, i64 {i}, i64 {k})"));
        }
        cx.fb.value(&format!("call i64 @jsos_object_rest(i64 {v}, i64 {arr})"))
    }

    /// Initialise binding `name`: a declared `let`/`const`/parameter/class in
    /// the innermost scope, or a hoisted `var`.
    fn bind_name(&mut self, cx: &mut FnCtx, name: &str, v: &str, kind: Bind) {
        let scope = match kind {
            Bind::Lexical => cx.scopes.len() - 1,
            // A versioned body's copy has its `var`s in a scope of its own;
            // a parameter's name is in the function's.
            Bind::Var => (0..=cx.fn_scope).rev().find(|&i| cx.scopes[i].contains_key(name)).unwrap_or(cx.fn_scope),
        };
        let b = cx.scopes[scope].get_mut(name).unwrap();
        if b.init == Init::No {
            b.init = Init::Yes;
        }
        let b = b.clone();
        write_binding(&mut cx.fb, &b, v);
    }

    /// Destructuring assignment `[a, o.x] = v` / `({a, b: c = 1} = v)`.
    fn assign_pattern(&mut self, cx: &mut FnCtx, t: &AssignmentTarget, v: &str) -> Result<()> {
        match t {
            AssignmentTarget::ObjectAssignmentTarget(o) => {
                cx.fb.emit(&format!("call void @jsos_destructure_check(i64 {v})"));
                let mut keys = Vec::new();
                for p in &o.properties {
                    match p {
                        AssignmentTargetProperty::AssignmentTargetPropertyIdentifier(p) => {
                            let units: Vec<u16> = p.binding.name.encode_utf16().collect();
                            let key = self.string_const(cx, &units);
                            let mut pv = self.get_named(cx, v, &key);
                            if let Some(init) = &p.init {
                                pv = self.default_value(cx, &pv, init, Some(&p.binding.name))?;
                            }
                            self.store_ident(cx, &p.binding.name, p.binding.span, &pv)?;
                            keys.push(key);
                        }
                        AssignmentTargetProperty::AssignmentTargetPropertyProperty(p) => {
                            let (key, _) = self.prop_key(cx, &p.name)?;
                            self.assign_element(cx, &p.binding, v, &key)?;
                            keys.push(key);
                        }
                    }
                }
                if let Some(r) = &o.rest {
                    let place = self.place(cx, &r.target)?;
                    let rest = self.object_rest(cx, v, &keys);
                    self.store_place(cx, &place, &rest)?;
                }
                Ok(())
            }
            AssignmentTarget::ArrayAssignmentTarget(a) => {
                // Plain variables from a plain array: read by index (see jsos_array_pattern_fast).
                let plain = |t: &AssignmentTarget| matches!(t, AssignmentTarget::AssignmentTargetIdentifier(_));
                let simple = a.elements.iter().all(|e| match e {
                    None => true,
                    Some(AssignmentTargetMaybeDefault::AssignmentTargetWithDefault(_)) => false,
                    Some(e) => e.as_assignment_target().is_some_and(plain),
                }) && a.rest.as_ref().is_none_or(|r| plain(&r.target));
                let end_l = cx.fb.label("pattern.end");
                if simple {
                    let fast = cx.fb.value(&format!("call i32 @jsos_array_pattern_fast(i64 {v})"));
                    let is_fast = cx.fb.value(&format!("icmp ne i32 {fast}, 0"));
                    let fast_l = cx.fb.label("pattern.fast");
                    let slow_l = cx.fb.label("pattern.slow");
                    cx.fb.terminate(&format!("br i1 {is_fast}, label %{fast_l}, label %{slow_l}"));
                    cx.fb.block(&fast_l);
                    for (i, el) in a.elements.iter().enumerate() {
                        if let Some(el) = el {
                            let key = c(number_bits(i as f64));
                            self.assign_element(cx, el, v, &key)?;
                        }
                    }
                    if let Some(r) = &a.rest {
                        let place = self.place(cx, &r.target)?;
                        let rest = cx.fb.value(&format!("call i64 @jsos_array_rest_from(i64 {v}, i64 {})", a.elements.len()));
                        self.store_place(cx, &place, &rest)?;
                    }
                    cx.fb.terminate(&format!("br label %{end_l}"));
                    cx.fb.block(&slow_l);
                }
                let pi = self.pattern_iter_start(cx, v);
                let r = (|| {
                    for el in &a.elements {
                        match el {
                            Some(el) => self.assign_element_with(cx, el, &mut |g: &mut Self, cx: &mut FnCtx| g.pattern_step(cx, &pi))?,
                            None => {
                                self.pattern_step(cx, &pi);
                            }
                        }
                    }
                    if let Some(r) = &a.rest {
                        if is_pattern(&r.target) {
                            let rest = self.pattern_rest(cx, &pi);
                            self.assign_pattern(cx, &r.target, &rest)?;
                        } else {
                            let place = self.place(cx, &r.target)?;
                            let rest = self.pattern_rest(cx, &pi);
                            self.store_place(cx, &place, &rest)?;
                        }
                    }
                    Ok(())
                })();
                self.pattern_iter_finish(cx, &pi);
                cx.fb.block(&end_l);
                r
            }
            t => {
                let place = self.place(cx, t)?;
                self.store_place(cx, &place, v)
            }
        }
    }

    /// One element of an assignment pattern, taking `obj[key]`: the target
    /// reference is evaluated first, then the value is read, then the default.
    fn assign_element(&mut self, cx: &mut FnCtx, el: &AssignmentTargetMaybeDefault, obj: &str, key: &str) -> Result<()> {
        let (obj, key) = (obj.to_string(), key.to_string());
        self.assign_element_with(cx, el, &mut |_: &mut Self, cx: &mut FnCtx| cx.fb.value(&format!("call i64 @jsos_get(i64 {obj}, i64 {key})")))
    }

    /// One element of an assignment pattern, its value from `get`, called
    /// after the target reference is evaluated and before the default.
    fn assign_element_with(
        &mut self,
        cx: &mut FnCtx,
        el: &AssignmentTargetMaybeDefault,
        get: &mut dyn FnMut(&mut Self, &mut FnCtx) -> String,
    ) -> Result<()> {
        let (target, default) = match el {
            AssignmentTargetMaybeDefault::AssignmentTargetWithDefault(d) => (&d.binding, Some(&d.init)),
            el => (el.as_assignment_target().unwrap(), None),
        };
        let place = if is_pattern(target) { None } else { Some(self.place(cx, target)?) };
        let mut v = get(self, cx);
        if let Some(d) = default {
            let name = match &place {
                Some(Place::Var(name, _)) => Some(*name),
                _ => None,
            };
            v = self.default_value(cx, &v, d, name)?;
        }
        match place {
            Some(p) => self.store_place(cx, &p, &v),
            None => self.assign_pattern(cx, target, &v),
        }
    }

    /// `var` names were hoisted into the function scope by `hoist_vars`; here
    /// the declaration is just an assignment (or nothing, without initialiser).
    fn var_var_decl(&mut self, cx: &mut FnCtx, v: &VariableDeclaration) -> Result<()> {
        for d in &v.declarations {
            // A numeric binding is given the typed value, unboxed.
            if let (BindingPattern::BindingIdentifier(id), Some(e)) = (&d.id, &d.init) {
                if let Some(b) = cx.resolve(&id.name, id.span).filter(|b| b.numeric && b.sym == Some(id.symbol_id())).cloned() {
                    let v = self.texpr(cx, e)?;
                    if b.int_range.is_some() {
                        let i = self.as_i64(cx, v);
                        cx.fb.emit(&format!("store i64 {i}, ptr {}", b.ptr));
                    } else {
                        let x = self.as_f64(cx, v);
                        cx.fb.emit(&format!("store double {x}, ptr {}", b.ptr));
                    }
                    continue;
                }
            }
            if let Some(e) = &d.init {
                let v = self.init_expr(cx, e, &d.id)?;
                self.bind_pattern(cx, &d.id, &v, Bind::Var)?;
            }
        }
        Ok(())
    }

    // --------------------------------------------------------------- expressions

    /// Evaluate `e` for its truthiness, yielding an `i1`.
    fn cond(&mut self, cx: &mut FnCtx, e: &Expression) -> Result<String> {
        if let Some(t) = self.try_num_compare(cx, e)? {
            return Ok(t);
        }
        if self.is_num(cx, e) {
            let v = self.texpr(cx, e)?;
            let d = self.as_f64(cx, v);
            return Ok(cx.fb.value(&format!("fcmp one double {d}, 0.0")));
        }
        let v = self.expr(cx, e)?;
        Ok(self.truthy(cx, &v))
    }

    fn truthy(&mut self, cx: &mut FnCtx, v: &str) -> String {
        cx.fb.value(&format!("call i1 @jsos.truthy(i64 {v})"))
    }

    /// `e`, naming it `name` if it is an anonymous function.
    fn expr_named(&mut self, cx: &mut FnCtx, e: &Expression, name: &str) -> Result<String> {
        match e {
            Expression::ParenthesizedExpression(p) if is_anonymous_function(e) => self.expr_named(cx, &p.expression, name),
            Expression::FunctionExpression(f) if f.id.is_none() => self.closure(cx, &FnSrc::function(f, false), name),
            Expression::ArrowFunctionExpression(a) => self.closure(cx, &FnSrc::arrow(a), name),
            Expression::ClassExpression(class) if class.id.is_none() => self.class(cx, class, name),
            _ => self.expr(cx, e),
        }
    }

    fn expr(&mut self, cx: &mut FnCtx, e: &Expression) -> Result<String> {
        let before = self.debug_at(cx, e.span().start);
        let r = self.expr_at(cx, e);
        cx.fb.loc = before;
        r
    }

    fn expr_at(&mut self, cx: &mut FnCtx, e: &Expression) -> Result<String> {
        // Numbers stay unboxed inside typed expressions (typed.rs).
        if !matches!(e, Expression::NumericLiteral(_) | Expression::Identifier(_)) {
            if let Expression::ComputedMemberExpression(m) = e {
                if !m.optional {
                    if let Some(v) = self.view_read_boxed(cx, &m.object, &m.expression, Some(m))? {
                        return Ok(v);
                    }
                }
            }
            if let Some(t) = self.try_num_compare(cx, e)? {
                return Ok(cx.fb.value(&format!("select i1 {t}, i64 {}, i64 {}", c(TRUE), c(FALSE))));
            }
            if let Some(v) = self.try_texpr(cx, e)? {
                return Ok(self.box_val(cx, v));
            }
        }
        Ok(match e {
            Expression::NumericLiteral(n) => c(number_bits(n.value)),
            Expression::BigIntLiteral(b) => {
                // The magnitude from the decimal digits (literals are never negative).
                let mut limbs: Vec<u32> = Vec::new();
                for d in b.value.as_str().bytes().filter(u8::is_ascii_digit) {
                    let mut carry = (d - b'0') as u64;
                    for l in limbs.iter_mut() {
                        let v = *l as u64 * 10 + carry;
                        *l = v as u32;
                        carry = v >> 32;
                    }
                    if carry != 0 {
                        limbs.push(carry as u32);
                    }
                }
                let g = self.module.js_bigint(&limbs);
                let p = cx.fb.value(&format!("ptrtoint ptr {g} to i64"));
                let low = cx.fb.value(&format!("and i64 {p}, {}", (1u64 << 48) - 1));
                cx.fb.value(&format!("or i64 {low}, {}", c(TAG_CELL)))
            }
            Expression::BooleanLiteral(b) => c(if b.value { TRUE } else { FALSE }),
            Expression::NullLiteral(_) => c(NULL),
            Expression::StringLiteral(lit) => {
                let units: Vec<u16> = lit.value.encode_utf16().collect();
                self.string_const(cx, &units)
            }
            Expression::TemplateLiteral(t) => self.template(cx, t)?,
            Expression::TaggedTemplateExpression(t) => self.tagged_template(cx, t)?,
            Expression::RegExpLiteral(r) => {
                // A new object each time it is evaluated: /source/flags.
                let text = &self.source[r.span.start as usize..r.span.end as usize];
                let close = text.rfind('/').unwrap();
                let source: Vec<u16> = text[1..close].encode_utf16().collect();
                let flags: Vec<u16> = text[close + 1..].encode_utf16().collect();
                let source = self.string_const(cx, &source);
                let flags = self.string_const(cx, &flags);
                cx.fb.value(&format!("call i64 @jsos_regexp_new(i64 {source}, i64 {flags})"))
            }
            Expression::ParenthesizedExpression(p) => self.expr(cx, &p.expression)?,
            Expression::Identifier(id) => self.load_ident(cx, &id.name, id.span)?,
            Expression::ThisExpression(_) => self.this_value(cx),
            Expression::FunctionExpression(f) => {
                let name = f.id.as_ref().map_or("", |id| id.name.as_str());
                self.closure(cx, &FnSrc::function(f, false), name)?
            }
            Expression::ArrowFunctionExpression(a) => self.closure(cx, &FnSrc::arrow(a), "")?,
            Expression::ClassExpression(class) => {
                let name = class.id.as_ref().map_or("", |id| id.name.as_str());
                self.class(cx, class, name)?
            }
            Expression::StaticMemberExpression(_)
            | Expression::ComputedMemberExpression(_)
            | Expression::PrivateFieldExpression(_) => {
                let m = e.as_member_expression().unwrap();
                self.member_get(cx, m)?
            }
            Expression::ChainExpression(ch) => self.chain(cx, ch)?,
            Expression::PrivateInExpression(p) => {
                let name = format!("#{}", p.left.name);
                let o = self.expr(cx, &p.right)?;
                let what = self.name_const(cx, &name);
                let key = match self.private(&name).kind {
                    PrivateKind::Field => self.private_binding(cx, &name),
                    _ => self.private_binding(cx, &format!("{name} brand")),
                };
                cx.fb.value(&format!("call i64 @jsos_private_in(i64 {key}, i64 {o}, i64 {what})"))
            }
            Expression::ObjectExpression(o) => self.object_literal(cx, o)?,
            Expression::ArrayExpression(a) => self.array_literal(cx, a)?,
            Expression::SequenceExpression(s) => {
                let mut last = c(UNDEFINED);
                for e in &s.expressions {
                    last = self.expr(cx, e)?;
                }
                last
            }
            Expression::BinaryExpression(b) => {
                let l = self.expr(cx, &b.left)?;
                let r = self.expr(cx, &b.right)?;
                let op = binary_op(b.operator).ok_or_else(|| CompileError {
                    span: b.span,
                    message: format!("operator `{}` is not supported yet", b.operator.as_str()),
                })?;
                cx.fb.value(&format!("call i64 {}(i64 {l}, i64 {r})", op_fn(op)))
            }
            Expression::UnaryExpression(u) if u.operator == UnaryOperator::Typeof => {
                if let Some(name) = self.static_typeof(cx, &u.argument) {
                    let units: Vec<u16> = name.encode_utf16().collect();
                    return Ok(self.string_const(cx, &units));
                }
                if let Some(name) = self.unbound_name(cx, &u.argument) {
                    let key = self.name_const(cx, name);
                    return Ok(cx.fb.value(&format!("call i64 @jsos_global_typeof(i64 {key})")));
                }
                let v = self.expr(cx, &u.argument)?;
                cx.fb.value(&format!("call i64 @jsos_typeof(i64 {v})"))
            }
            Expression::UnaryExpression(u) if u.operator == UnaryOperator::Delete => {
                let mut arg = &u.argument;
                while let Expression::ParenthesizedExpression(p) = arg {
                    arg = &p.expression;
                }
                match arg.as_member_expression() {
                    Some(m) => {
                        let (obj, key) = self.member_parts(cx, m)?;
                        cx.fb.value(&format!("call i64 @jsos_delete(i64 {obj}, i64 {key})"))
                    }
                    None => {
                        self.expr(cx, arg)?;
                        c(TRUE)
                    }
                }
            }
            Expression::UnaryExpression(u) => {
                let v = self.expr(cx, &u.argument)?;
                let f = match u.operator {
                    UnaryOperator::UnaryNegation => "neg",
                    UnaryOperator::UnaryPlus => "to_number",
                    UnaryOperator::LogicalNot => "not",
                    UnaryOperator::BitwiseNot => "bit_not",
                    UnaryOperator::Void => return Ok(c(UNDEFINED)),
                    op => return err(u.span, format!("operator `{}` is not supported yet", op.as_str())),
                };
                cx.fb.value(&format!("call i64 {}(i64 {v})", op_fn(f)))
            }
            Expression::LogicalExpression(l) => self.logical(cx, l)?,
            Expression::ConditionalExpression(ce) if known_truthiness(cx, &ce.test).is_some() => {
                let taken = if known_truthiness(cx, &ce.test) == Some(true) { &ce.consequent } else { &ce.alternate };
                self.expr(cx, taken)?
            }
            Expression::ConditionalExpression(ce) => {
                let slot = cx.fb.alloca("cond");
                let then_l = cx.fb.label("cond.then");
                let else_l = cx.fb.label("cond.else");
                let end_l = cx.fb.label("cond.end");
                let t = self.cond(cx, &ce.test)?;
                cx.fb.terminate(&format!("br i1 {t}, label %{then_l}, label %{else_l}"));
                cx.fb.block(&then_l);
                let a = self.expr(cx, &ce.consequent)?;
                cx.fb.emit(&format!("store i64 {a}, ptr {slot}"));
                cx.fb.terminate(&format!("br label %{end_l}"));
                cx.fb.block(&else_l);
                let b = self.expr(cx, &ce.alternate)?;
                cx.fb.emit(&format!("store i64 {b}, ptr {slot}"));
                cx.fb.block(&end_l);
                cx.fb.value(&format!("load i64, ptr {slot}"))
            }
            Expression::AssignmentExpression(a) if is_pattern(&a.left) => {
                let v = self.expr(cx, &a.right)?;
                self.assign_pattern(cx, &a.left, &v)?;
                v
            }
            Expression::AssignmentExpression(a) => {
                let place = self.place(cx, &a.left)?;
                if let Some(op) = logical_assign_op(a.operator) {
                    return self.logical_assign(cx, &place, op, &a.right);
                }
                let value = if a.operator == AssignmentOperator::Assign {
                    match &place {
                        Place::Var(name, _) => self.expr_named(cx, &a.right, name)?,
                        Place::Member { .. } | Place::Private { .. } => self.expr(cx, &a.right)?,
                    }
                } else {
                    let op = a.operator.to_binary_operator().and_then(binary_op).ok_or_else(|| {
                        CompileError {
                            span: a.span,
                            message: format!("operator `{}` is not supported yet", a.operator.as_str()),
                        }
                    })?;
                    let old = self.load_place(cx, &place)?;
                    let r = self.expr(cx, &a.right)?;
                    cx.fb.value(&format!("call i64 {}(i64 {old}, i64 {r})", op_fn(op)))
                };
                self.store_place(cx, &place, &value)?;
                value
            }
            Expression::UpdateExpression(u) => {
                let place = match &u.argument {
                    SimpleAssignmentTarget::AssignmentTargetIdentifier(id) => Place::Var(&id.name, id.span),
                    t => match t.as_member_expression() {
                        Some(m) => self.member_place(cx, m)?,
                        None => return err(u.span, "unsupported update target"),
                    },
                };
                let old = self.load_place(cx, &place)?;
                // ToNumeric, then +1 or +1n.
                let old = cx.fb.value(&format!("call i64 @jsos.to_numeric(i64 {old})"));
                let op = if u.operator == UpdateOperator::Increment { "inc" } else { "dec" };
                let new = cx.fb.value(&format!("call i64 @jsos.{op}(i64 {old})"));
                self.store_place(cx, &place, &new)?;
                if u.prefix { new } else { old }
            }
            Expression::CallExpression(call) => self.call(cx, call)?,
            Expression::NewExpression(n) if has_spread(&n.arguments) => {
                let f = self.expr(cx, &n.callee)?;
                let arr = self.spread_args(cx, &n.arguments)?;
                let what = self.callee_text(&n.callee);
                cx.fb.value(&format!("call i64 @jsos_construct_spread(i64 {f}, i64 {arr}, ptr {what})"))
            }
            Expression::NewExpression(n) => {
                let f = self.expr(cx, &n.callee)?;
                let args = self.args(cx, &n.arguments)?;
                let (argc, argv) = self.argv(cx, &args);
                let what = self.callee_text(&n.callee);
                cx.fb.value(&format!("call i64 @jsos_construct(i64 {f}, i64 {argc}, ptr {argv}, ptr {what})"))
            }
            Expression::AwaitExpression(a) => {
                let v = self.expr(cx, &a.argument)?;
                self.await_value(cx, &v, a.span)?
            }
            Expression::YieldExpression(y) => {
                let v = match &y.argument {
                    Some(e) => self.expr(cx, e)?,
                    None => c(UNDEFINED),
                };
                if y.delegate {
                    self.yield_star(cx, &v, y.span)?
                } else {
                    self.yield_value(cx, &v, y.span)?
                }
            }
            other => return err(other.span(), "unsupported expression"),
        })
    }

    /// A NaN-boxed pointer to a static string cell with these code units.
    fn string_const(&mut self, cx: &mut FnCtx, units: &[u16]) -> String {
        let g = self.module.js_string(units);
        let p = cx.fb.value(&format!("ptrtoint ptr {g} to i64"));
        let low = cx.fb.value(&format!("and i64 {p}, {}", (1u64 << 48) - 1));
        cx.fb.value(&format!("or i64 {low}, {}", c(TAG_CELL)))
    }

    /// `a${x}b`: each substitution is evaluated and converted with ToString
    /// in order, then everything is concatenated.
    fn template(&mut self, cx: &mut FnCtx, t: &TemplateLiteral) -> Result<String> {
        let quasi = |i: usize| -> Vec<u16> {
            // `cooked` is only missing for invalid escapes, which the parser
            // rejects in untagged templates.
            t.quasis[i].value.cooked.as_ref().map(|s| s.encode_utf16().collect()).unwrap_or_default()
        };
        let first = quasi(0);
        let mut acc = self.string_const(cx, &first);
        for (i, e) in t.expressions.iter().enumerate() {
            let v = self.expr(cx, e)?;
            let s = cx.fb.value(&format!("call i64 @jsos_to_string(i64 {v})"));
            acc = cx.fb.value(&format!("call i64 @jsos_string_concat(i64 {acc}, i64 {s})"));
            let q = quasi(i + 1);
            if !q.is_empty() {
                let q = self.string_const(cx, &q);
                acc = cx.fb.value(&format!("call i64 @jsos_string_concat(i64 {acc}, i64 {q})"));
            }
        }
        Ok(acc)
    }

    /// `typeof` of a name that isn't bound: "undefined" (no ReferenceError),
    /// except for globals that exist.
    fn static_typeof(&self, cx: &FnCtx, e: &Expression) -> Option<&'static str> {
        let mut e = e;
        while let Expression::ParenthesizedExpression(p) = e {
            e = &p.expression;
        }
        let Expression::Identifier(id) = e else { return None };
        let name = id.name.as_str();
        if cx.resolve(name, id.span).is_some() {
            return None;
        }
        match name {
            "Promise" => Some("function"),
            _ => None,
        }
    }

    /// `name` when `e` is an identifier no scope binds that isn't read
    /// specially (`undefined`, the built-in constructors): a global object
    /// property.
    fn unbound_name<'e>(&self, cx: &FnCtx, e: &'e Expression) -> Option<&'e str> {
        let mut e = e;
        while let Expression::ParenthesizedExpression(p) = e {
            e = &p.expression;
        }
        let Expression::Identifier(id) = e else { return None };
        let name = id.name.as_str();
        if cx.resolve(name, id.span).is_some() || BUILTIN_GLOBALS.contains(&name) {
            return None;
        }
        match name {
            "undefined" | "NaN" | "Infinity" => None,
            _ => Some(name),
        }
    }

    fn name_const(&mut self, cx: &mut FnCtx, name: &str) -> String {
        let units: Vec<u16> = name.encode_utf16().collect();
        self.string_const(cx, &units)
    }

    fn logical(&mut self, cx: &mut FnCtx, l: &LogicalExpression) -> Result<String> {
        // A constant left side (which has no side effects) decides which side it is.
        if let Some(left) = constant::value(&l.left, &|n, s| cx.resolve(n, s).is_none()) {
            let taken = if constant::takes_left(l.operator, &left) { &l.left } else { &l.right };
            return self.expr(cx, taken);
        }
        let slot = cx.fb.alloca("logical");
        let rhs_l = cx.fb.label("logical.rhs");
        let end_l = cx.fb.label("logical.end");
        let left = self.expr(cx, &l.left)?;
        cx.fb.emit(&format!("store i64 {left}, ptr {slot}"));
        let take_left = match l.operator {
            // `a || b`: keep a when truthy.  `a && b`: keep a when falsy.
            LogicalOperator::Or | LogicalOperator::And => self.truthy(cx, &left),
            LogicalOperator::Coalesce => {
                let n = cx.fb.value(&format!("call i32 @jsos_is_nullish(i64 {left})"));
                cx.fb.value(&format!("icmp eq i32 {n}, 0"))
            }
        };
        let (on_true, on_false) = match l.operator {
            LogicalOperator::And => (&rhs_l, &end_l),
            _ => (&end_l, &rhs_l),
        };
        cx.fb.terminate(&format!("br i1 {take_left}, label %{on_true}, label %{on_false}"));
        cx.fb.block(&rhs_l);
        let right = self.expr(cx, &l.right)?;
        cx.fb.emit(&format!("store i64 {right}, ptr {slot}"));
        cx.fb.block(&end_l);
        Ok(cx.fb.value(&format!("load i64, ptr {slot}")))
    }

    /// `x ||= y`, `x &&= y`, `x ??= y`: only assigns when the right side is evaluated.
    fn logical_assign(
        &mut self,
        cx: &mut FnCtx,
        place: &Place,
        op: LogicalOperator,
        right: &Expression,
    ) -> Result<String> {
        let slot = cx.fb.alloca("logical");
        let rhs_l = cx.fb.label("lassign.rhs");
        let end_l = cx.fb.label("lassign.end");
        let old = self.load_place(cx, place)?;
        cx.fb.emit(&format!("store i64 {old}, ptr {slot}"));
        let keep = match op {
            LogicalOperator::Or => self.truthy(cx, &old),
            LogicalOperator::And => {
                let t = self.truthy(cx, &old);
                cx.fb.value(&format!("xor i1 {t}, true"))
            }
            LogicalOperator::Coalesce => {
                let n = cx.fb.value(&format!("call i32 @jsos_is_nullish(i64 {old})"));
                cx.fb.value(&format!("icmp eq i32 {n}, 0"))
            }
        };
        cx.fb.terminate(&format!("br i1 {keep}, label %{end_l}, label %{rhs_l}"));
        cx.fb.block(&rhs_l);
        let v = match place {
            Place::Var(name, _) => self.expr_named(cx, right, name)?,
            Place::Member { .. } | Place::Private { .. } => self.expr(cx, right)?,
        };
        self.store_place(cx, place, &v)?;
        cx.fb.emit(&format!("store i64 {v}, ptr {slot}"));
        cx.fb.block(&end_l);
        Ok(cx.fb.value(&format!("load i64, ptr {slot}")))
    }

    /// The callee's source text for "x is not a function" messages, as V8 does.
    fn callee_text(&mut self, callee: &Expression) -> String {
        let text = self.callee_source(callee);
        let text = if text.len() <= 60 && !text.contains('\n') { &text } else { "expression" };
        self.module.cstring(text)
    }

    /// The callee as V8 prints it: its source, but `o["k"]` as `o.k`.
    fn callee_source(&self, e: &Expression) -> String {
        let source = |span: Span| self.source[span.start as usize..span.end as usize].to_string();
        match e {
            Expression::StaticMemberExpression(m) => format!("{}.{}", self.callee_source(&m.object), m.property.name),
            Expression::ComputedMemberExpression(m) => match &m.expression {
                Expression::StringLiteral(k) => {
                    let k = String::from_utf16_lossy(&k.value.encode_utf16().collect::<Vec<_>>());
                    format!("{}.{k}", self.callee_source(&m.object))
                }
                Expression::TemplateLiteral(t) if t.expressions.is_empty() => {
                    let k: Vec<u16> = t.quasis[0].value.cooked.as_ref().map(|c| c.encode_utf16().collect()).unwrap_or_default();
                    let k = String::from_utf16_lossy(&k);
                    format!("{}.{k}", self.callee_source(&m.object))
                }
                k => format!("{}[{}]", self.callee_source(&m.object), source(k.span())),
            },
            Expression::PrivateFieldExpression(m) => format!("{}[#{}]", self.callee_source(&m.object), m.field.name),
            e => source(e.span()),
        }
    }

    /// `a?.b`, `a?.[k]`, `f?.()` and what follows them in the chain: each
    /// `?.` (see `optional_check`) skips the rest of the chain, which is then
    /// undefined.
    fn chain(&mut self, cx: &mut FnCtx, ch: &ChainExpression) -> Result<String> {
        let slot = cx.fb.alloca("chain");
        let end = cx.fb.label("chain.end");
        cx.chains.push((slot.clone(), end.clone()));
        let v = match &ch.expression {
            ChainElement::CallExpression(call) => self.call(cx, call),
            ChainElement::TSNonNullExpression(e) => self.expr(cx, &e.expression),
            m => self.member_get(cx, m.as_member_expression().unwrap()),
        };
        cx.chains.pop();
        let v = v?;
        cx.fb.emit(&format!("store i64 {v}, ptr {slot}"));
        cx.fb.block(&end);
        Ok(cx.fb.value(&format!("load i64, ptr {slot}")))
    }

    /// The value of `o.name`, `o[k]` or `super.x`.
    fn member_get(&mut self, cx: &mut FnCtx, m: &MemberExpression) -> Result<String> {
        if let Some((v, _)) = self.super_member(cx, m)? {
            return Ok(v);
        }
        if let MemberExpression::PrivateFieldExpression(p) = m {
            let obj = self.private_object(cx, p)?;
            return Ok(self.private_get(cx, &obj, &format!("#{}", p.field.name)));
        }
        let (obj, key) = self.member_parts(cx, m)?;
        Ok(match m {
            MemberExpression::StaticMemberExpression(_) => self.get_named(cx, &obj, &key),
            _ => cx.fb.value(&format!("call i64 {}(i64 {obj}, i64 {key})", get_fn(true))),
        })
    }

    /// At a `?.`: if `v` is null or undefined, the innermost chain is
    /// undefined and nothing more of it runs.
    fn optional_check(&mut self, cx: &mut FnCtx, v: &str, span: Span) -> Result<()> {
        let Some((slot, end)) = cx.chains.last().cloned() else {
            return err(span, "`?.` outside an optional chain");
        };
        let go_on = cx.fb.label("chain.go");
        // The slot is undefined unless the chain gets to its end, which stores its value.
        cx.fb.emit(&format!("store i64 {}, ptr {slot}", c(UNDEFINED)));
        let n = cx.fb.value(&format!("call i32 @jsos_is_nullish(i64 {v})"));
        let nullish = cx.fb.value(&format!("icmp ne i32 {n}, 0"));
        cx.fb.terminate(&format!("br i1 {nullish}, label %{end}, label %{go_on}"));
        cx.fb.block(&go_on);
        Ok(())
    }

    fn call(&mut self, cx: &mut FnCtx, call: &CallExpression) -> Result<String> {
        let mut direct = None;
        let (f, this) = match &call.callee {
            callee if callee.is_member_expression() => self.member_callee(cx, callee.as_member_expression().unwrap())?,
            Expression::Identifier(id) => {
                match cx.resolve(&id.name, id.span).and_then(|b| b.direct.clone()) {
                    Some(Direct::Intrinsic(name, arity)) if !has_spread(&call.arguments) => {
                        // Evaluate all arguments left to right, then pad or drop.
                        let mut args = self.args(cx, &call.arguments)?;
                        args.resize(arity, c(UNDEFINED));
                        let args: Vec<String> = args.iter().map(|a| format!("i64 {a}")).collect();
                        return Ok(cx.fb.value(&format!("call i64 @jsos_intrinsic_{name}({})", args.join(", "))));
                    }
                    Some(Direct::Function(ir)) => direct = Some(ir),
                    // With spread, intrinsics are called through their wrapper.
                    Some(Direct::Intrinsic(..)) | None => {}
                }
                (self.load_ident(cx, &id.name, id.span)?, c(UNDEFINED))
            }
            Expression::Super(s) => {
                if cx.lookup(ACTIVE_FN).is_none() {
                    return err(s.span, "super() outside a derived constructor");
                }
                if has_spread(&call.arguments) {
                    let arr = self.spread_args(cx, &call.arguments)?;
                    let (cls, nt) = self.super_call_bindings(cx);
                    let obj = cx.fb.value(&format!("call i64 @jsos_super_construct_spread(i64 {cls}, i64 {nt}, i64 {arr})"));
                    return Ok(self.super_bind(cx, &cls, &obj));
                }
                let args = self.args(cx, &call.arguments)?;
                let (argc, argv) = self.argv(cx, &args);
                return Ok(self.super_construct(cx, &argc, &argv));
            }
            callee => (self.expr(cx, callee)?, c(UNDEFINED)),
        };
        if call.optional {
            // `f?.()`: a direct call's function is never nullish.
            direct = None;
            self.optional_check(cx, &f, call.span)?;
        }
        if has_spread(&call.arguments) {
            let arr = self.spread_args(cx, &call.arguments)?;
            let what = self.callee_text(&call.callee);
            return Ok(cx.fb.value(&format!("call i64 @jsos_call_spread(i64 {f}, i64 {this}, i64 {arr}, ptr {what})")));
        }
        let args = self.args(cx, &call.arguments)?;
        let (argc, argv) = self.argv(cx, &args);
        let code = match direct {
            Some(ir) => ir,
            None => {
                let what = self.callee_text(&call.callee);
                cx.fb.value(&format!("call ptr @jsos_callee_code(i64 {f}, ptr {what})"))
            }
        };
        Ok(cx.fb.value(&format!("call i64 {code}(i64 {f}, i64 {this}, i64 {argc}, ptr {argv})")))
    }

    /// Where a function starts: below the agent's stack limit, a RangeError
    /// (runtime/src/exception.h, jsos_stack_overflow) instead of running
    /// off the end of the stack. A coroutine checks in its ramp only: its
    /// resumptions come through the runtime, from frames that checked.
    fn stack_check(&mut self, cx: &mut FnCtx) {
        let sp = match self.arch {
            Arch::X86_64 => "rsp",
            Arch::Aarch64 | Arch::Riscv64 => "sp",
            Arch::Loongarch64 => "$sp",
        };
        let sp = cx.fb.value(&format!("call i64 @llvm.read_register.i64(metadata !{{!\"{sp}\"}})"));
        let limit = cx.fb.value("load i64, ptr @jsos_stack_limit");
        let low = cx.fb.value(&format!("icmp ult i64 {sp}, {limit}"));
        let (over, go) = (cx.fb.label("stack.over"), cx.fb.label("stack.ok"));
        cx.fb.terminate(&format!("br i1 {low}, label %{over}, label %{go}"));
        cx.fb.block(&over);
        cx.fb.emit("call void @jsos_stack_overflow()");
        cx.fb.terminate("unreachable");
        cx.fb.block(&go);
    }

    /// The function and `this` of a call to `o.f`, `o[k]`, `o.#f` or `super.f`.
    fn member_callee(&mut self, cx: &mut FnCtx, m: &MemberExpression) -> Result<(String, String)> {
        Ok(match self.super_member(cx, m)? {
            Some(r) => r,
            None if matches!(m, MemberExpression::PrivateFieldExpression(_)) => {
                let MemberExpression::PrivateFieldExpression(p) = m else { unreachable!() };
                let obj = self.private_object(cx, p)?;
                (self.private_get(cx, &obj, &format!("#{}", p.field.name)), obj)
            }
            None => {
                let (obj, key) = self.member_parts(cx, m)?;
                let f = match m {
                    MemberExpression::StaticMemberExpression(_) => self.get_named(cx, &obj, &key),
                    _ => cx.fb.value(&format!("call i64 @jsos_get(i64 {obj}, i64 {key})")),
                };
                (f, obj)
            }
        })
    }

    /// tag`a${x}b`: the tag is called (with `this` as for a call) with the
    /// site's strings array (`jsos_template_object`: the same object each
    /// time this site runs, in this agent) and the substitutions, unconverted.
    fn tagged_template(&mut self, cx: &mut FnCtx, t: &TaggedTemplateExpression) -> Result<String> {
        let (f, this) = match &t.tag {
            tag if tag.is_member_expression() => self.member_callee(cx, tag.as_member_expression().unwrap())?,
            tag => (self.expr(cx, tag)?, c(UNDEFINED)),
        };
        let n = t.quasi.quasis.len();
        // The template's start, not the tag's: tag`a``b` has two sites.
        let id = t.quasi.span.start;
        if self.template_sites.insert(id) {
            let mut cooked = Vec::with_capacity(n);
            let mut raw = Vec::with_capacity(n);
            for q in &t.quasi.quasis {
                cooked.push(match &q.value.cooked {
                    Some(s) => format!("ptr {}", self.module.js_string(&s.encode_utf16().collect::<Vec<u16>>())),
                    None => "ptr null".into(),
                });
                // The raw text with each CR LF and lone CR read as LF (TRV).
                let text = q.value.raw.as_str().replace("\r\n", "\n").replace('\r', "\n");
                raw.push(format!("ptr {}", self.module.js_string(&text.encode_utf16().collect::<Vec<u16>>())));
            }
            self.module.add_global(format!("@.tpl.cooked.{id} = private unnamed_addr constant [{n} x ptr] [{}], align 8", cooked.join(", ")));
            self.module.add_global(format!("@.tpl.raw.{id} = private unnamed_addr constant [{n} x ptr] [{}], align 8", raw.join(", ")));
            // Per agent, like inline caches: thread-local, in the block the GC scans.
            self.module.add_global(format!("@.tpl.{id} = internal thread_local(localexec) global i64 {}, align 8", c(UNDEFINED)));
        }
        let strings = cx.fb.value(&format!("call i64 @jsos_template_object(ptr @.tpl.{id}, ptr @.tpl.cooked.{id}, ptr @.tpl.raw.{id}, i64 {n})"));
        let mut args = vec![strings];
        for e in &t.quasi.expressions {
            args.push(self.expr(cx, e)?);
        }
        let (argc, argv) = self.argv(cx, &args);
        let what = self.callee_text(&t.tag);
        let code = cx.fb.value(&format!("call ptr @jsos_callee_code(i64 {f}, ptr {what})"));
        Ok(cx.fb.value(&format!("call i64 {code}(i64 {f}, i64 {this}, i64 {argc}, ptr {argv})")))
    }

    /// Arguments without spread (see `spread_args`).
    fn args(&mut self, cx: &mut FnCtx, arguments: &[Argument]) -> Result<Vec<String>> {
        arguments.iter().map(|a| self.expr(cx, a.to_expression())).collect()
    }

    /// Arguments with spread, collected into a new array.
    fn spread_args(&mut self, cx: &mut FnCtx, arguments: &[Argument]) -> Result<String> {
        let arr = cx.fb.value("call i64 @jsos_array_new(i64 0)");
        for a in arguments {
            match a {
                Argument::SpreadElement(s) => {
                    let v = self.expr(cx, &s.argument)?;
                    cx.fb.emit(&format!("call void @jsos_spread_into(i64 {arr}, i64 {v}, ptr null)"));
                }
                a => {
                    let v = self.expr(cx, a.to_expression())?;
                    cx.fb.emit(&format!("call void @jsos_array_push(i64 {arr}, i64 {v})"));
                }
            }
        }
        Ok(arr)
    }

    /// Store evaluated arguments in a stack array: (argc, argv).
    fn argv(&mut self, cx: &mut FnCtx, args: &[String]) -> (String, String) {
        if args.is_empty() {
            return ("0".into(), "null".into());
        }
        let arr = cx.fb.alloca_array("argv", args.len());
        for (i, a) in args.iter().enumerate() {
            let p = cx.fb.value(&format!("getelementptr [{} x i64], ptr {arr}, i64 0, i64 {i}", args.len()));
            cx.fb.emit(&format!("store i64 {a}, ptr {p}"));
        }
        (args.len().to_string(), arr)
    }

    /// The object and key of `o.x` / `o[k]`, evaluated in that order.
    /// A new inline cache (runtime/src/object.c, "inline caches"): per agent
    /// (thread-local), in the block the GC scans, so the shapes and
    /// prototype it holds stay alive. In IC_SECTION, with the others.
    /// Shapes start as undefined, which no object's OBJ_SHAPE ever is.
    fn ic_global(&mut self) -> String {
        let name = format!("@.ic.{}", self.next_ic);
        self.next_ic += 1;
        let u = c(UNDEFINED);
        self.module.add_global(format!(
            "{name} = internal thread_local(localexec) global [6 x i64] [i64 {u}, i64 0, i64 {u}, i64 0, i64 0, i64 0], section \"{IC_SECTION}\", align 8"
        ));
        name
    }

    /// jsos_define(obj, key, value, attrs), through a transition cache when
    /// the key is a string literal (object literals, class members).
    fn define(&mut self, cx: &mut FnCtx, obj: &str, key: &str, static_key: bool, value: &str, attrs: u64) {
        if static_key {
            let ic = self.ic_global();
            cx.fb.emit(&format!("call void @jsos_define_ic(i64 {obj}, i64 {key}, i64 {value}, i64 {attrs}, ptr {ic})"));
        } else {
            cx.fb.emit(&format!("call void @jsos_define(i64 {obj}, i64 {key}, i64 {value}, i64 {attrs})"));
        }
    }

    /// `obj.name` (`key` the name's string constant), through an inline cache.
    fn get_named(&mut self, cx: &mut FnCtx, obj: &str, key: &str) -> String {
        let ic = self.ic_global();
        cx.fb.value(&format!("call i64 @jsos.get_ic(i64 {obj}, i64 {key}, ptr {ic})"))
    }

    fn member_parts(&mut self, cx: &mut FnCtx, m: &MemberExpression) -> Result<(String, String)> {
        match m {
            MemberExpression::StaticMemberExpression(s) => {
                if let Expression::Super(sp) = &s.object {
                    return err(sp.span, "assigning to or deleting `super` properties is not supported yet");
                }
                let obj = self.expr(cx, &s.object)?;
                if s.optional {
                    self.optional_check(cx, &obj, s.span)?;
                }
                let units: Vec<u16> = s.property.name.encode_utf16().collect();
                Ok((obj, self.string_const(cx, &units)))
            }
            MemberExpression::ComputedMemberExpression(e) => {
                if let Expression::Super(sp) = &e.object {
                    return err(sp.span, "assigning to or deleting `super` properties is not supported yet");
                }
                let obj = self.expr(cx, &e.object)?;
                if e.optional {
                    self.optional_check(cx, &obj, e.span)?;
                }
                let key = self.expr(cx, &e.expression)?;
                Ok((obj, key))
            }
            MemberExpression::PrivateFieldExpression(p) => err(p.span, "private fields are not supported yet"),
        }
    }

    fn member_place<'p>(&mut self, cx: &mut FnCtx, m: &MemberExpression) -> Result<Place<'p>> {
        if let MemberExpression::PrivateFieldExpression(p) = m {
            let obj = self.private_object(cx, p)?;
            return Ok(Place::Private { obj, name: format!("#{}", p.field.name) });
        }
        let (obj, key) = self.member_parts(cx, m)?;
        Ok(Place::Member { obj, key, computed: matches!(m, MemberExpression::ComputedMemberExpression(_)) })
    }

    /// Resolve an assignment target. A member's object and key are evaluated
    /// now; a variable is only looked up when it is read or written.
    fn place<'p>(&mut self, cx: &mut FnCtx, t: &'p AssignmentTarget) -> Result<Place<'p>> {
        if let AssignmentTarget::AssignmentTargetIdentifier(id) = t {
            return Ok(Place::Var(&id.name, id.span));
        }
        match t.as_member_expression() {
            Some(m) => self.member_place(cx, m),
            None => err(t.span(), "unsupported assignment target"),
        }
    }

    fn load_place(&mut self, cx: &mut FnCtx, p: &Place) -> Result<String> {
        match p {
            Place::Var(name, span) => self.load_ident(cx, name, *span),
            Place::Member { obj, key, computed: false } => Ok(self.get_named(cx, obj, key)),
            Place::Member { obj, key, computed: true } => Ok(cx.fb.value(&format!("call i64 {}(i64 {obj}, i64 {key})", get_fn(true)))),
            Place::Private { obj, name } => Ok(self.private_get(cx, obj, name)),
        }
    }

    fn store_place(&mut self, cx: &mut FnCtx, p: &Place, v: &str) -> Result<()> {
        match p {
            Place::Var(name, span) => self.store_ident(cx, name, *span, v),
            Place::Member { obj, key, computed: false } => {
                let ic = self.ic_global();
                cx.fb.emit(&format!("call void @jsos.set_ic(i64 {obj}, i64 {key}, i64 {v}, ptr {ic})"));
                Ok(())
            }
            Place::Member { obj, key, computed: true } => {
                cx.fb.emit(&format!("call void @jsos.set_elem(i64 {obj}, i64 {key}, i64 {v})"));
                Ok(())
            }
            Place::Private { obj, name } => {
                self.private_set(cx, obj, name, v);
                Ok(())
            }
        }
    }

    fn object_literal(&mut self, cx: &mut FnCtx, o: &ObjectExpression) -> Result<String> {
        if let Some(obj) = self.object_literal_table(cx, o)? {
            return Ok(obj);
        }
        let obj = cx.fb.value("call i64 @jsos_object_new()");
        for prop in &o.properties {
            let p = match prop {
                ObjectPropertyKind::ObjectProperty(p) => p,
                ObjectPropertyKind::SpreadProperty(s) => {
                    let v = self.expr(cx, &s.argument)?;
                    cx.fb.emit(&format!("call void @jsos_object_spread(i64 {obj}, i64 {v})"));
                    continue;
                }
            };
            let proto: Vec<u16> = "__proto__".encode_utf16().collect();
            if static_key(&p.key).as_ref() == Some(&proto) && !p.shorthand && !p.method && p.kind == PropertyKind::Init {
                // `__proto__: v` sets the prototype (if v is an object or null).
                let v = self.expr(cx, &p.value)?;
                cx.fb.emit(&format!("call void @jsos_object_literal_proto(i64 {obj}, i64 {v})"));
                continue;
            }
            let (key, static_key) = self.prop_key(cx, &p.key)?;
            // TODO: names for functions under computed keys.
            let name = static_key.as_deref().map(String::from_utf16_lossy).unwrap_or_default();
            let value = match (&p.value, p.method || p.kind != PropertyKind::Init) {
                (Expression::FunctionExpression(f), true) => {
                    let prefix = match p.kind {
                        PropertyKind::Get => "get ",
                        PropertyKind::Set => "set ",
                        PropertyKind::Init => "",
                    };
                    self.closure(cx, &FnSrc::function(f, true), &format!("{prefix}{name}"))?
                }
                _ => self.expr_named(cx, &p.value, &name)?,
            };
            match p.kind {
                PropertyKind::Init => self.define(cx, &obj, &key, static_key.is_some(), &value, ATTR_DEFAULT),
                PropertyKind::Get => cx.fb.emit(&format!(
                    "call void @jsos_define_getter(i64 {obj}, i64 {key}, i64 {value}, i64 {ATTR_ACCESSOR})"
                )),
                PropertyKind::Set => cx.fb.emit(&format!(
                    "call void @jsos_define_setter(i64 {obj}, i64 {key}, i64 {value}, i64 {ATTR_ACCESSOR})"
                )),
            }
        }
        Ok(obj)
    }

    /// An object literal of plain `key: value` properties with static keys
    /// (a few at least): the values are evaluated in order into an array
    /// (or are a constant table), and one call defines them all, from a
    /// table of the keys, each through a transition cache of its own. Doom's
    /// tables of thousands of records were a call and a key per property.
    fn object_literal_table(&mut self, cx: &mut FnCtx, o: &ObjectExpression) -> Result<Option<String>> {
        let proto: Vec<u16> = "__proto__".encode_utf16().collect();
        let mut props = vec![];
        for prop in &o.properties {
            let ObjectPropertyKind::ObjectProperty(p) = prop else { return Ok(None) };
            if p.method || p.kind != PropertyKind::Init {
                return Ok(None);
            }
            match static_key(&p.key) {
                Some(units) if units != proto => props.push((units, &p.value)),
                _ => return Ok(None),
            }
        }
        // A value array live across a suspension isn't worth the trouble.
        if props.len() < 4 || cx.coro.is_some() {
            return Ok(None);
        }
        let n = props.len();
        let id = self.next_elems;
        self.next_elems += 1;
        let keys: Vec<String> = props.iter().map(|(units, _)| format!("ptr {}", self.module.js_string(units))).collect();
        self.module.add_global(format!("@.keys.{id} = private unnamed_addr constant [{n} x ptr] [{}], align 8", keys.join(", ")));
        let u = c(UNDEFINED);
        let ic = format!("[6 x i64] [i64 {u}, i64 0, i64 {u}, i64 0, i64 0, i64 0]");
        let ics = vec![ic.as_str(); n].join(", ");
        self.module.add_global(format!("@.ics.{id} = internal thread_local(localexec) global [{n} x [6 x i64]] [{ics}], section \"{IC_SECTION}\", align 8"));
        let is_global = |name: &str, s: Span| cx.resolve(name, s).is_none();
        let consts: Option<Vec<u64>> = props
            .iter()
            .map(|(_, v)| match constant::value(v, &is_global)? {
                constant::Const::Number(x) => Some(number_bits(x)),
                constant::Const::Bool(b) => Some(if b { TRUE } else { FALSE }),
                constant::Const::Null => Some(NULL),
                constant::Const::Undefined => Some(UNDEFINED),
                constant::Const::Str(_) => None,
            })
            .collect();
        let vals = match consts {
            Some(consts) => {
                let items: Vec<String> = consts.iter().map(|&b| format!("i64 {}", imm(b))).collect();
                let name = format!("@.vals.{id}");
                self.module.add_global(format!("{name} = private unnamed_addr constant [{n} x i64] [{}], align 8", items.join(", ")));
                name
            }
            None => {
                let arr = cx.fb.alloca_array("props", n);
                for (i, (units, v)) in props.iter().enumerate() {
                    let v = self.expr_named(cx, v, &String::from_utf16_lossy(units))?;
                    let slot = cx.fb.value(&format!("getelementptr [{n} x i64], ptr {arr}, i64 0, i64 {i}"));
                    cx.fb.emit(&format!("store i64 {v}, ptr {slot}"));
                }
                arr
            }
        };
        Ok(Some(cx.fb.value(&format!("call i64 @jsos_object_literal(ptr @.keys.{id}, ptr {vals}, i64 {n}, ptr @.ics.{id})"))))
    }

    /// Evaluate a property key: (value, its code units if it is static).
    fn prop_key(&mut self, cx: &mut FnCtx, key: &PropertyKey) -> Result<(String, Option<Vec<u16>>)> {
        if let Some(units) = static_key(key) {
            return Ok((self.string_const(cx, &units), Some(units)));
        }
        Ok(match key {
            // The runtime turns the number into its canonical string.
            PropertyKey::StaticNumericLiteral(n) => (c(number_bits(n.value)), None),
            PropertyKey::PrivateIdentifier(p) => return err(p.span, "private class members are not supported yet"),
            k => match k.as_expression() {
                Some(e) => (self.expr(cx, e)?, None),
                None => return err(k.span(), "unsupported property key"),
            },
        })
    }

    /// What the private name `name` (`#x`) is here: the innermost class's
    /// that declares it (oxc_semantic rejects names no class declares).
    fn private(&self, name: &str) -> Private {
        self.privates.iter().rev().find_map(|p| p.get(name)).cloned().expect("undeclared private name")
    }

    /// The value of a class's hidden binding for a private name (`private_bindings`).
    fn private_binding(&mut self, cx: &mut FnCtx, name: &str) -> String {
        let b = cx.lookup(name).cloned().expect("a private name's binding");
        read_binding(&mut cx.fb, &b)
    }

    /// The object of `o.#x` or `o?.#x`.
    fn private_object(&mut self, cx: &mut FnCtx, p: &PrivateFieldExpression) -> Result<String> {
        let obj = self.expr(cx, &p.object)?;
        if p.optional {
            self.optional_check(cx, &obj, p.span)?;
        }
        Ok(obj)
    }

    /// That `obj` has private method or accessor `name`: it's branded by
    /// the class, or it's the class for a static one.
    fn private_check(&mut self, cx: &mut FnCtx, obj: &str, name: &str, private: &Private) {
        let brand = self.private_binding(cx, &format!("{name} brand"));
        if private.is_static {
            let class_name = self.name_const(cx, &private.class_name);
            cx.fb.emit(&format!("call void @jsos_private_static_check(i64 {obj}, i64 {brand}, i64 {class_name})"));
        } else {
            cx.fb.emit(&format!("call void @jsos_private_brand_check(i64 {obj}, i64 {brand})"));
        }
    }

    /// `obj.#x`.
    fn private_get(&mut self, cx: &mut FnCtx, obj: &str, name: &str) -> String {
        let private = self.private(name);
        match private.kind {
            PrivateKind::Field => {
                let key = self.private_binding(cx, name);
                cx.fb.value(&format!("call i64 @jsos_private_get(i64 {obj}, i64 {key})"))
            }
            PrivateKind::Method => {
                self.private_check(cx, obj, name, &private);
                self.private_binding(cx, name)
            }
            PrivateKind::Accessor { get, .. } => {
                self.private_check(cx, obj, name, &private);
                if !get {
                    self.throw_message(cx, &format!("TypeError: '{name}' was defined without a getter"));
                    return c(UNDEFINED);
                }
                let getter = self.private_binding(cx, &format!("get {name}"));
                cx.fb.value(&format!("call i64 @jsos_call(i64 {getter}, i64 {obj}, i64 0, ptr null)"))
            }
        }
    }

    /// `obj.#x = v`.
    fn private_set(&mut self, cx: &mut FnCtx, obj: &str, name: &str, v: &str) {
        let private = self.private(name);
        match private.kind {
            PrivateKind::Field => {
                let key = self.private_binding(cx, name);
                cx.fb.emit(&format!("call void @jsos_private_set(i64 {obj}, i64 {key}, i64 {v})"));
            }
            PrivateKind::Method => {
                self.private_check(cx, obj, name, &private);
                self.throw_message(cx, &format!("TypeError: Private method '{name}' is not writable"));
            }
            PrivateKind::Accessor { set, .. } => {
                self.private_check(cx, obj, name, &private);
                if !set {
                    return self.throw_message(cx, &format!("TypeError: '{name}' was defined without a setter"));
                }
                let setter = self.private_binding(cx, &format!("set {name}"));
                let (argc, argv) = self.argv(cx, &[v.to_string()]);
                cx.fb.emit(&format!("call i64 @jsos_call(i64 {setter}, i64 {obj}, i64 {argc}, ptr {argv})"));
            }
        }
    }

    /// ClassDefinitionEvaluation (no static blocks yet).
    fn class(&mut self, cx: &mut FnCtx, class: &Class, name: &str) -> Result<String> {
        self.debug_names.push(if name.is_empty() { "<class>".into() } else { name.to_string() });
        let r = self.class_eval(cx, class, name);
        self.debug_names.pop();
        r
    }

    fn class_eval(&mut self, cx: &mut FnCtx, class: &Class, name: &str) -> Result<String> {
        let mut ctor = None;
        let mut fields = Vec::new();
        let mut static_fields = Vec::new();
        let mut privates: HashMap<String, Private> = HashMap::new();
        let class_name = class.id.as_ref().map_or("anonymous".to_string(), |id| id.name.to_string());
        for el in &class.body.body {
            match el {
                ClassElement::MethodDefinition(m) if m.kind == MethodDefinitionKind::Constructor => ctor = Some(&*m.value),
                ClassElement::MethodDefinition(m) if m.r#type == MethodDefinitionType::TSAbstractMethodDefinition => {}
                ClassElement::MethodDefinition(m) => {
                    let PropertyKey::PrivateIdentifier(id) = &m.key else { continue };
                    let (get, set) = (m.kind == MethodDefinitionKind::Get, m.kind == MethodDefinitionKind::Set);
                    let p = privates.entry(format!("#{}", id.name)).or_insert(Private {
                        kind: if get || set { PrivateKind::Accessor { get: false, set: false } } else { PrivateKind::Method },
                        is_static: m.r#static,
                        class_name: class_name.clone(),
                    });
                    if let PrivateKind::Accessor { get: g, set: s } = &mut p.kind {
                        *g |= get;
                        *s |= set;
                    }
                }
                ClassElement::PropertyDefinition(p) => {
                    if p.r#type == PropertyDefinitionType::TSAbstractPropertyDefinition || p.declare {
                        continue;
                    }
                    if let PropertyKey::PrivateIdentifier(id) = &p.key {
                        privates.insert(
                            format!("#{}", id.name),
                            Private { kind: PrivateKind::Field, is_static: p.r#static, class_name: class_name.clone() },
                        );
                    } else if static_key(&p.key).is_none() && !matches!(p.key, PropertyKey::StaticNumericLiteral(_)) {
                        return err(p.key.span(), "computed class field names are not supported yet");
                    }
                    if p.r#static { static_fields.push(&**p) } else { fields.push(&**p) }
                }
                ClassElement::StaticBlock(b) => return err(b.span, "static blocks are not supported yet"),
                ClassElement::AccessorProperty(a) => return err(a.span, "`accessor` fields are not supported yet"),
                ClassElement::TSIndexSignature(_) => {}
            }
        }

        // The class's own name is a constant binding inside it, in its TDZ
        // until the methods are defined.
        cx.scopes.push(HashMap::new());
        let r = self.class_body(cx, class, name, ctor, fields, static_fields, privates);
        cx.scopes.pop();
        r
    }

    fn class_body<'b, 'a>(
        &mut self,
        cx: &mut FnCtx,
        class: &'b Class<'a>,
        name: &str,
        ctor: Option<&'b Function<'a>>,
        fields: Vec<&'b PropertyDefinition<'a>>,
        static_fields: Vec<&'b PropertyDefinition<'a>>,
        privates: HashMap<String, Private>,
    ) -> Result<String> {
        if let Some(id) = &class.id {
            cx.declare(id.span, &id.name, true, Init::No)?;
        }
        // Evaluated with the class's name in its TDZ.
        let parent = match &class.heritage {
            Some(h) => Some(self.expr(cx, &h.expression)?),
            None => None,
        };
        // The home objects, set once they exist (the methods capture their boxes).
        let home_proto = cx.declare(class.span, HOME_PROTO, true, Init::Yes)?;
        let home_class = cx.declare(class.span, HOME_CLASS, true, Init::Yes)?;
        // Private names (after the heritage, which sees the outer class's):
        // the bindings of each, boxed for the members to capture, and the
        // brand, made now; methods and accessors are bound as they're made.
        let brand = privates.values().any(|p| p.kind != PrivateKind::Field && !p.is_static);
        let mut sorted: Vec<(&String, &Private)> = privates.iter().collect();
        sorted.sort_by_key(|(n, _)| n.as_str());
        let declare_hidden = |cx: &mut FnCtx, name: &str| {
            cx.boxed.insert(name.to_string());
            cx.declare(class.span, name, true, Init::Yes)
        };
        let brand_value = if brand {
            let b = declare_hidden(cx, BRAND)?;
            let class_name = self.name_const(cx, &privates.values().next().unwrap().class_name);
            let v = cx.fb.value(&format!("call i64 @jsos_private_name(i64 {class_name})"));
            write_binding(&mut cx.fb, &b, &v);
            Some(v)
        } else {
            None
        };
        let mut static_brands = Vec::new();
        for (name, p) in &sorted {
            let [field, get, set, branded] = private_bindings(name);
            match p.kind {
                PrivateKind::Field => {
                    let b = declare_hidden(cx, &field)?;
                    let description = self.name_const(cx, name);
                    let v = cx.fb.value(&format!("call i64 @jsos_private_name(i64 {description})"));
                    write_binding(&mut cx.fb, &b, &v);
                    continue;
                }
                PrivateKind::Method => {
                    declare_hidden(cx, &field)?;
                }
                PrivateKind::Accessor { get: g, set: s } => {
                    if g {
                        declare_hidden(cx, &get)?;
                    }
                    if s {
                        declare_hidden(cx, &set)?;
                    }
                }
            }
            let b = declare_hidden(cx, &branded)?;
            match &brand_value {
                Some(v) if !p.is_static => write_binding(&mut cx.fb, &b, v),
                _ => static_brands.push(b),
            }
        }
        self.privates.push(privates);
        let fields_fn = if fields.is_empty() && !brand {
            c(UNDEFINED)
        } else {
            let mut src = FnSrc::fields(class.span, fields, HOME_PROTO);
            src.brand = brand;
            self.closure(cx, &src, "<instance_members_initializer>")?
        };
        let (desc, env) = self.closure_parts(cx, &FnSrc::class_constructor(class, ctor), name)?;
        let f = cx.fb.value(&format!("call i64 @jsos_class_new(ptr {desc}, i64 {env}, i64 {fields_fn})"));
        let proto = cx.fb.value("call i64 @jsos_object_new()");
        if let Some(parent) = parent {
            cx.fb.emit(&format!("call void @jsos_class_extend(i64 {f}, i64 {proto}, i64 {parent})"));
        }
        write_binding(&mut cx.fb, &home_proto, &proto);
        write_binding(&mut cx.fb, &home_class, &f);
        for b in &static_brands {
            write_binding(&mut cx.fb, b, &f);
        }
        let prototype = self.string_const(cx, &"prototype".encode_utf16().collect::<Vec<_>>());
        let constructor = self.string_const(cx, &"constructor".encode_utf16().collect::<Vec<_>>());
        cx.fb.emit(&format!("call void @jsos_define(i64 {f}, i64 {prototype}, i64 {proto}, i64 0)"));
        cx.fb.emit(&format!("call void @jsos_define(i64 {proto}, i64 {constructor}, i64 {f}, i64 {ATTR_METHOD})"));

        for el in &class.body.body {
            let ClassElement::MethodDefinition(m) = el else { continue };
            if m.kind == MethodDefinitionKind::Constructor || m.r#type == MethodDefinitionType::TSAbstractMethodDefinition {
                continue;
            }
            let target = if m.r#static { &f } else { &proto };
            let home = if m.r#static { HOME_CLASS } else { HOME_PROTO };
            if let PropertyKey::PrivateIdentifier(id) = &m.key {
                let name = format!("#{}", id.name);
                let prefix = match m.kind {
                    MethodDefinitionKind::Get => "get ",
                    MethodDefinitionKind::Set => "set ",
                    _ => "",
                };
                let method = self.closure(cx, &FnSrc::function(&m.value, true).with_home(home), &format!("{prefix}{name}"))?;
                let b = cx.lookup(&format!("{prefix}{name}")).cloned().unwrap();
                write_binding(&mut cx.fb, &b, &method);
                continue;
            }
            let (key, units) = self.prop_key(cx, &m.key)?;
            let base = units.as_deref().map(String::from_utf16_lossy).unwrap_or_default();
            let (prefix, define) = match m.kind {
                MethodDefinitionKind::Get => ("get ", "getter"),
                MethodDefinitionKind::Set => ("set ", "setter"),
                _ => ("", ""),
            };
            let method = self.closure(cx, &FnSrc::function(&m.value, true).with_home(home), &format!("{prefix}{base}"))?;
            if define.is_empty() {
                self.define(cx, target, &key, units.is_some(), &method, ATTR_METHOD);
            } else {
                cx.fb.emit(&format!(
                    "call void @jsos_define_{define}(i64 {target}, i64 {key}, i64 {method}, i64 {ATTR_CLASS_ACCESSOR})"
                ));
            }
        }
        if let Some(id) = &class.id {
            self.bind_name(cx, &id.name, &f, Bind::Lexical);
        }
        // Static fields are defined on the class once it is bound.
        if !static_fields.is_empty() {
            let init = self.closure(cx, &FnSrc::fields(class.span, static_fields, HOME_CLASS), "<static_initializer>")?;
            cx.fb.emit(&format!("call i64 @jsos_call(i64 {init}, i64 {f}, i64 0, ptr null)"));
        }
        self.privates.pop();
        Ok(f)
    }

    fn array_literal(&mut self, cx: &mut FnCtx, a: &ArrayExpression) -> Result<String> {
        if a.elements.iter().any(|e| matches!(e, ArrayExpressionElement::SpreadElement(_))) {
            // Positions are only known at run time: append everything.
            let arr = cx.fb.value("call i64 @jsos_array_new(i64 0)");
            for el in &a.elements {
                match el {
                    ArrayExpressionElement::Elision(_) => cx.fb.emit(&format!("call void @jsos_array_push_hole(i64 {arr})")),
                    ArrayExpressionElement::SpreadElement(s) => {
                        let v = self.expr(cx, &s.argument)?;
                        let what = self.callee_text(&s.argument);
                        cx.fb.emit(&format!("call void @jsos_spread_into(i64 {arr}, i64 {v}, ptr {what})"));
                    }
                    e => {
                        let v = self.expr(cx, e.to_expression())?;
                        cx.fb.emit(&format!("call void @jsos_array_push(i64 {arr}, i64 {v})"));
                    }
                }
            }
            return Ok(arr);
        }
        // Elements known at compile time (numbers, booleans, null,
        // undefined) come from a constant table: a lookup table of
        // thousands of numbers is data, not a call per element. The others
        // are holes in it until they are stored, in order, below.
        let is_global = |n: &str, s: Span| cx.resolve(n, s).is_none();
        let consts: Vec<Option<u64>> = a
            .elements
            .iter()
            .map(|el| match el {
                ArrayExpressionElement::Elision(_) => Some(HOLE),
                el => match constant::value(el.to_expression(), &is_global)? {
                    constant::Const::Number(n) => Some(number_bits(n)),
                    constant::Const::Bool(b) => Some(if b { TRUE } else { FALSE }),
                    constant::Const::Null => Some(NULL),
                    constant::Const::Undefined => Some(UNDEFINED),
                    constant::Const::Str(_) => None,
                },
            })
            .collect();
        let tabled = consts.iter().filter(|c| c.is_some()).count() >= 4;
        let arr = if tabled {
            let name = format!("@.elems.{}", self.next_elems);
            self.next_elems += 1;
            let items: Vec<String> = consts.iter().map(|c| format!("i64 {}", imm(c.unwrap_or(HOLE)))).collect();
            self.module.add_global(format!("{name} = private unnamed_addr constant [{} x i64] [{}], align 8", items.len(), items.join(", ")));
            cx.fb.value(&format!("call i64 @jsos_array_from(ptr {name}, i64 {})", a.elements.len()))
        } else {
            cx.fb.value(&format!("call i64 @jsos_array_new(i64 {})", a.elements.len()))
        };
        for (i, el) in a.elements.iter().enumerate() {
            if tabled && consts[i].is_some() {
                continue;
            }
            match el {
                ArrayExpressionElement::Elision(_) => {} // a hole
                ArrayExpressionElement::SpreadElement(s) => {
                    return err(s.span, "spread in array literals is not supported yet (needs iterators)");
                }
                e => {
                    let v = self.expr(cx, e.to_expression())?;
                    cx.fb.emit(&format!("call void @jsos_array_init(i64 {arr}, i64 {i}, i64 {v})"));
                }
            }
        }
        Ok(arr)
    }

    fn load_ident(&mut self, cx: &mut FnCtx, name: &str, span: Span) -> Result<String> {
        if let Some(b) = cx.resolve(name, span).cloned() {
            if b.init == Init::No {
                self.tdz_error(cx, name);
                return Ok(c(UNDEFINED));
            }
            if let Some(Direct::Intrinsic(intrinsic, arity)) = b.direct {
                return Ok(self.intrinsic_value(cx, &b.ptr, intrinsic, arity));
            }
            let v = read_binding(&mut cx.fb, &b);
            if b.init == Init::Unknown {
                self.check_hole(cx, &v, name);
            }
            return Ok(v);
        }
        match name {
            "undefined" => Ok(c(UNDEFINED)),
            "NaN" => Ok(c(number_bits(f64::NAN))),
            "Infinity" => Ok(c(number_bits(f64::INFINITY))),
            name if BUILTIN_GLOBALS.contains(&name) => Ok(cx.fb.value(&format!("load i64, ptr @jsos_global_{name}"))),
            // A property of the global object (runtime/src/global.c), or a
            // ReferenceError when this code runs.
            name => {
                let _ = span;
                let key = self.name_const(cx, name);
                let msg = self.module.cstring(&format!("ReferenceError: {name} is not defined"));
                Ok(cx.fb.value(&format!("call i64 @jsos_global_get(i64 {key}, ptr {msg})")))
            }
        }
    }

    fn store_ident(&mut self, cx: &mut FnCtx, name: &str, span: Span, v: &str) -> Result<()> {
        let Some(b) = cx.resolve(name, span) else {
            // An existing global object property; strict mode has no
            // implicit globals, so anything else throws.
            let key = self.name_const(cx, name);
            let msg = self.module.cstring(&format!("ReferenceError: {name} is not defined"));
            cx.fb.emit(&format!("call void @jsos_global_set(i64 {key}, i64 {v}, ptr {msg})"));
            return Ok(());
        };
        let b = b.clone();
        match b.init {
            Init::Yes => {}
            Init::No => {
                self.tdz_error(cx, name);
                return Ok(());
            }
            Init::Unknown => {
                let old = read_binding(&mut cx.fb, &b);
                self.check_hole(cx, &old, name);
            }
        }
        // Only an error if this code runs, and after the TDZ check.
        if b.constant {
            self.throw_message(cx, "TypeError: Assignment to constant variable.");
            return Ok(());
        }
        write_binding(&mut cx.fb, &b, v);
        Ok(())
    }

    fn tdz_error(&mut self, cx: &mut FnCtx, name: &str) {
        if name == "this" {
            return self.throw_message(
                cx,
                "ReferenceError: Must call super constructor in derived class before accessing 'this' or returning from derived constructor",
            );
        }
        self.throw_message(cx, &format!("ReferenceError: Cannot access '{name}' before initialization"));
    }

    /// Throw a ReferenceError if the value loaded from a binding is `HOLE`.
    fn check_hole(&mut self, cx: &mut FnCtx, v: &str, name: &str) {
        let hole = cx.fb.value(&format!("icmp eq i64 {v}, {}", c(HOLE)));
        let tdz_l = cx.fb.label("tdz");
        let ok_l = cx.fb.label("tdz.ok");
        cx.fb.terminate(&format!("br i1 {hole}, label %{tdz_l}, label %{ok_l}"));
        cx.fb.block(&tdz_l);
        self.tdz_error(cx, name);
        cx.fb.block(&ok_l);
    }
}

/// How `bind_pattern` finds the bindings it initialises.
#[derive(Clone, Copy)]
enum Bind {
    /// Declared (`let`/`const`/parameter/class) in the innermost scope.
    Lexical,
    /// A `var`, hoisted to the function scope.
    Var,
}

/// The names a binding pattern declares, in source order.
fn pattern_names(pat: &BindingPattern, out: &mut Vec<(Span, String)>) {
    match pat {
        BindingPattern::BindingIdentifier(id) => out.push((id.span, id.name.to_string())),
        BindingPattern::AssignmentPattern(a) => pattern_names(&a.left, out),
        BindingPattern::ObjectPattern(o) => {
            o.properties.iter().for_each(|p| pattern_names(&p.value, out));
            if let Some(r) = &o.rest {
                pattern_names(&r.argument, out);
            }
        }
        BindingPattern::ArrayPattern(a) => {
            a.elements.iter().flatten().for_each(|p| pattern_names(p, out));
            if let Some(r) = &a.rest {
                pattern_names(&r.argument, out);
            }
        }
    }
}

/// The name of a pattern that is just a name.
fn pattern_name<'p>(pat: &'p BindingPattern) -> Option<&'p str> {
    match pat {
        BindingPattern::BindingIdentifier(id) => Some(id.name.as_str()),
        _ => None,
    }
}

fn is_pattern(t: &AssignmentTarget) -> bool {
    matches!(t, AssignmentTarget::ArrayAssignmentTarget(_) | AssignmentTarget::ObjectAssignmentTarget(_))
}

/// The code units of an identifier or string property key.
fn static_key(key: &PropertyKey) -> Option<Vec<u16>> {
    match key {
        PropertyKey::StaticIdentifier(id) => Some(id.name.encode_utf16().collect()),
        PropertyKey::StaticStringLiteral(s) => Some(s.value.encode_utf16().collect()),
        _ => None,
    }
}

fn has_spread(arguments: &[Argument]) -> bool {
    arguments.iter().any(|a| matches!(a, Argument::SpreadElement(_)))
}

fn top_level_function<'a>(stmt: &'a Statement<'a>) -> Option<&'a Function<'a>> {
    match stmt {
        Statement::FunctionDeclaration(f) => Some(f),
        Statement::ExportDeclaration(e) => match &e.declaration {
            Declaration::FunctionDeclaration(f) => Some(f),
            _ => None,
        },
        _ => None,
    }
}

fn logical_assign_op(op: AssignmentOperator) -> Option<LogicalOperator> {
    Some(match op {
        AssignmentOperator::LogicalOr => LogicalOperator::Or,
        AssignmentOperator::LogicalAnd => LogicalOperator::And,
        AssignmentOperator::LogicalNullish => LogicalOperator::Coalesce,
        _ => return None,
    })
}

/// `let`/`const` names declared directly by `stmt` (also via `export`), with
/// whether each is `const`.
/// Classes are mutable bindings, like `let`.
fn lexical_names(stmt: &Statement) -> Vec<(Span, String, bool)> {
    let decl = match stmt {
        Statement::VariableDeclaration(v) => Some(v),
        Statement::ExportDeclaration(e) => match &e.declaration {
            Declaration::VariableDeclaration(v) => Some(v),
            _ => None,
        },
        _ => None,
    };
    let class = match stmt {
        Statement::ClassDeclaration(c) => Some(c),
        Statement::ExportDeclaration(e) => match &e.declaration {
            Declaration::ClassDeclaration(c) => Some(c),
            _ => None,
        },
        _ => None,
    };
    if let Some(id) = class.and_then(|c| c.id.as_ref()) {
        return vec![(id.span, id.name.to_string(), false)];
    }
    let Some(v) = decl.filter(|v| v.kind != VariableDeclarationKind::Var) else { return vec![] };
    let constant = v.kind == VariableDeclarationKind::Const;
    let mut names = Vec::new();
    v.declarations.iter().for_each(|d| pattern_names(&d.id, &mut names));
    names.into_iter().map(|(span, name)| (span, name, constant)).collect()
}

/// Declare every `var` in `stmts` (not inside nested functions) in the
/// function scope, initialised to `undefined`. Parameters keep their value.
fn hoist_vars(cx: &mut FnCtx, stmts: &[Statement]) {
    hoist_vars_except(cx, stmts, &HashSet::new());
}

/// `hoist_vars`, but for the names in `except` (parameters, declared in an
/// outer scope).
fn hoist_vars_except(cx: &mut FnCtx, stmts: &[Statement], except: &HashSet<String>) {
    for (span, name) in var_names(stmts) {
        if except.contains(&name) {
            continue;
        }
        let scope = cx.fn_scope;
        if !cx.scopes[scope].contains_key(name.as_str()) {
            // Declared into the function scope, which is innermost here.
            // A numeric one is never read before it's given a number
            // (numeric.rs), so its slot needn't hold undefined.
            let numeric = cx.numeric.contains(&span);
            let b = cx.new_binding(&name, false, Init::Yes, numeric, Some(span));
            if !b.numeric {
                write_binding(&mut cx.fb, &b, &c(UNDEFINED));
            }
            cx.scopes[scope].insert(name, b);
        }
    }
}

/// Names declared with `var` anywhere in `stmts`, not inside nested functions.
fn var_names(stmts: &[Statement]) -> Vec<(Span, String)> {
    fn decl(out: &mut Vec<(Span, String)>, v: &VariableDeclaration) {
        if v.kind != VariableDeclarationKind::Var {
            return;
        }
        v.declarations.iter().for_each(|d| pattern_names(&d.id, out));
    }
    fn walk(out: &mut Vec<(Span, String)>, s: &Statement) {
        match s {
            Statement::VariableDeclaration(v) => decl(out, v),
            Statement::ExportDeclaration(e) => {
                if let Declaration::VariableDeclaration(v) = &e.declaration {
                    decl(out, v);
                }
            }
            Statement::BlockStatement(b) => b.body.iter().for_each(|s| walk(out, s)),
            Statement::IfStatement(i) => {
                walk(out, &i.consequent);
                if let Some(a) = &i.alternate {
                    walk(out, a);
                }
            }
            Statement::WhileStatement(w) => walk(out, &w.body),
            Statement::DoWhileStatement(w) => walk(out, &w.body),
            Statement::ForStatement(f) => {
                if let Some(ForStatementInit::VariableDeclaration(v)) = &f.init {
                    decl(out, v);
                }
                walk(out, &f.body);
            }
            Statement::ForInStatement(f) => {
                if let ForStatementLeft::VariableDeclaration(v) = &f.left {
                    decl(out, v);
                }
                walk(out, &f.body)
            }
            Statement::ForOfStatement(f) => {
                if let ForStatementLeft::VariableDeclaration(v) = &f.left {
                    decl(out, v);
                }
                walk(out, &f.body)
            }
            Statement::LabeledStatement(l) => walk(out, &l.body),
            Statement::SwitchStatement(sw) => {
                sw.cases.iter().flat_map(|c| &c.consequent).for_each(|s| walk(out, s))
            }
            Statement::TryStatement(t) => {
                t.block.body.iter().for_each(|s| walk(out, s));
                if let Some(h) = &t.handler {
                    h.body.body.iter().for_each(|s| walk(out, s));
                }
                if let Some(f) = &t.finalizer {
                    f.body.iter().for_each(|s| walk(out, s));
                }
            }
            _ => {}
        }
    }
    let mut out = Vec::new();
    stmts.iter().for_each(|s| walk(&mut out, s));
    out
}

fn is_loop(stmt: &Statement) -> bool {
    matches!(
        stmt,
        Statement::WhileStatement(_)
            | Statement::DoWhileStatement(_)
            | Statement::ForStatement(_)
            | Statement::ForInStatement(_)
            | Statement::ForOfStatement(_)
    )
}

/// [[Get]] for a member expression: computed keys may be element indices
/// (fastpath.rs reads arrays and typed arrays in place).
fn get_fn(computed: bool) -> &'static str {
    if computed { "@jsos.get_elem" } else { "@jsos_get" }
}

/// The function to call for a runtime operator: its inline fast path
/// (fastpath.rs) if it has one.
fn op_fn(op: &str) -> String {
    if crate::fastpath::BINARY.contains(&op) || crate::fastpath::UNARY.contains(&op) {
        format!("@jsos.{op}")
    } else {
        format!("@jsos_{op}")
    }
}

fn binary_op(op: BinaryOperator) -> Option<&'static str> {
    // Every binary operator is supported.
    Some(match op {
        BinaryOperator::Addition => "add",
        BinaryOperator::Subtraction => "sub",
        BinaryOperator::Multiplication => "mul",
        BinaryOperator::Division => "div",
        BinaryOperator::Remainder => "mod",
        BinaryOperator::LessThan => "lt",
        BinaryOperator::GreaterThan => "gt",
        BinaryOperator::LessEqualThan => "le",
        BinaryOperator::GreaterEqualThan => "ge",
        BinaryOperator::StrictEquality => "strict_eq",
        BinaryOperator::StrictInequality => "strict_ne",
        BinaryOperator::Equality => "loose_eq",
        BinaryOperator::Inequality => "loose_ne",
        BinaryOperator::Exponential => "exp",
        BinaryOperator::BitwiseAnd => "bit_and",
        BinaryOperator::BitwiseOR => "bit_or",
        BinaryOperator::BitwiseXOR => "bit_xor",
        BinaryOperator::ShiftLeft => "shl",
        BinaryOperator::ShiftRight => "sar",
        BinaryOperator::ShiftRightZeroFill => "shr",
        BinaryOperator::In => "in",
        BinaryOperator::Instanceof => "instanceof",
    })
}

/// The module `specifier` (relative, `.js`) names, imported by module `from`:
/// module IDs are paths without `.js`, relative to the program's root.
fn resolve_module(from: &str, specifier: &str) -> Option<String> {
    if !(specifier.starts_with("./") || specifier.starts_with("../")) {
        return None;
    }
    let path = specifier.strip_suffix(".js")?;
    let mut parts: Vec<&str> = from.split('/').collect();
    parts.pop(); // the importing module's own name
    for p in path.split('/') {
        match p {
            "." | "" => {}
            ".." => {
                parts.pop()?;
            }
            p => parts.push(p),
        }
    }
    Some(parts.join("/"))
}

/// `s` inside a quoted LLVM name: `"` and `\\` (and other bytes outside
/// printable ASCII) escaped.
fn llvm_name_part(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        if (0x20..0x7f).contains(&b) && b != b'"' && b != b'\\' {
            out.push(b as char);
        } else {
            out.push_str(&format!("\\{b:02X}"));
        }
    }
    out
}
