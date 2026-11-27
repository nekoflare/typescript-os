//! Lowers the oxc AST to textual LLVM IR.
//!
//! Every JS value is an `i64` (NaN-boxed, see runtime/src/value.h). Operators
//! are calls into the runtime for now; LLVM inlines and optimises them later
//! once the runtime is linked as bitcode.

use std::collections::HashMap;

use oxc_ast::ast::*;
use oxc_ast_visit::Visit;
use oxc_span::{GetSpan, Span};
use oxc_syntax::scope::ScopeFlags;
use oxc_syntax::operator::{
    AssignmentOperator, BinaryOperator, LogicalOperator, UnaryOperator, UpdateOperator,
};

use crate::ir::{FunctionBuilder, ModuleBuilder};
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
const INTRINSICS: &[(&str, usize)] = &[("print", 1), ("gc", 0)];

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
    "declare i64 @jsos_bit_not(i64)",
    "declare i64 @jsos_neg(i64)",
    "declare i64 @jsos_not(i64)",
    "declare i64 @jsos_to_number(i64)",
    "declare i64 @jsos_to_string(i64)",
    "declare i64 @jsos_string_concat(i64, i64)",
    "declare i64 @jsos_typeof(i64)",
    "declare i32 @jsos_truthy(i64)",
    "declare i32 @jsos_is_nullish(i64)",
    "declare void @jsos_trap(ptr) noreturn",
    "declare i64 @jsos_object_new()",
    "declare i64 @jsos_array_new(i64)",
    "declare i64 @jsos_arguments_new(i64)",
    "declare void @jsos_array_init(i64, i64, i64)",
    "declare i64 @jsos_get(i64, i64)",
    "declare void @jsos_set(i64, i64, i64)",
    "declare void @jsos_object_spread(i64, i64)",
    "declare i64 @jsos_for_in_keys(i64)",
    "declare i64 @jsos_array_length_raw(i64)",
    "declare i64 @jsos_array_at_raw(i64, i64)",
    "declare i64 @jsos_array_is_array(i64)",
    "declare i64 @jsos_object_keys(i64)",
];

/// Built-in globals. Until functions are values these can only be used to
/// call one of `BUILTIN_METHODS`; `typeof` gives "function".
const BUILTIN_GLOBALS: &[&str] = &["Array", "Object", "String", "Number"];
/// (global, runtime function) for calling a built-in as a function, e.g. `String(x)`.
/// Each converts its first argument; with none, `String()` is "" and `Number()` is 0.
const BUILTIN_FUNCTIONS: &[(&str, &str)] = &[("String", "jsos_to_string"), ("Number", "jsos_to_number")];
/// (object, method, runtime function, arity) for `Object.method(...)` calls.
const BUILTIN_METHODS: &[(&str, &str, &str, usize)] =
    &[("Array", "isArray", "jsos_array_is_array", 1), ("Object", "keys", "jsos_object_keys", 1)];

/// Whether a function's own code (parameters and body, including arrow
/// functions but not nested `function`s, which have their own) mentions `arguments`.
fn uses_arguments(f: &Function) -> bool {
    struct Finder(bool);
    impl<'a> Visit<'a> for Finder {
        fn visit_identifier_reference(&mut self, it: &IdentifierReference<'a>) {
            self.0 |= it.name == "arguments";
        }
        fn visit_function(&mut self, _: &Function<'a>, _: ScopeFlags) {}
    }
    let mut finder = Finder(false);
    finder.visit_formal_parameters(&f.params);
    if let Some(body) = &f.body {
        finder.visit_function_body(body);
    }
    finder.0
}

/// An assignment target, with its object and key already evaluated.
enum Place<'p> {
    Var(&'p str, Span),
    Member { obj: String, key: String },
}

struct FnInfo {
    ir_name: String,
    arity: usize,
    /// Callers pass an arguments object holding every argument as an extra
    /// last parameter.
    uses_arguments: bool,
}

#[derive(Clone)]
struct Binding {
    ptr: String,
    constant: bool,
    init: Init,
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
}

/// Per-function compilation state.
struct FnCtx {
    fb: FunctionBuilder,
    scopes: Vec<HashMap<String, Binding>>,
    loops: Vec<Loop>,
    /// Labels seen directly before the loop statement about to be compiled.
    pending_labels: Vec<String>,
    /// Index of the scope that holds parameters and `var`s.
    fn_scope: usize,
    /// In `jsos_main` only: top-level names that live in LLVM globals.
    module_globals: HashMap<String, String>,
}

impl FnCtx {
    /// Top-level code. Declarations in its outermost scope become globals.
    fn new_main(module_globals: HashMap<String, String>) -> Self {
        Self {
            fb: FunctionBuilder::new("void @jsos_main()".into()),
            scopes: vec![HashMap::new()],
            loops: vec![],
            pending_labels: vec![],
            fn_scope: 0,
            module_globals,
        }
    }

    /// A function body, which sees the module's top-level bindings.
    fn new_function(signature: String, module: HashMap<String, Binding>) -> Self {
        Self {
            fb: FunctionBuilder::new(signature),
            scopes: vec![module, HashMap::new()],
            loops: vec![],
            pending_labels: vec![],
            fn_scope: 1,
            module_globals: HashMap::new(),
        }
    }

    /// Storage for a new binding in the innermost scope.
    fn slot(&mut self, name: &str) -> String {
        match self.module_globals.get(name) {
            Some(g) if self.scopes.len() == 1 => g.clone(),
            _ => self.fb.alloca(name),
        }
    }

    fn lookup(&self, name: &str) -> Option<&Binding> {
        self.scopes.iter().rev().find_map(|s| s.get(name))
    }

    fn declare(&mut self, span: Span, name: &str, constant: bool, init: Init) -> Result<String> {
        if self.scopes.last().unwrap().contains_key(name) {
            return err(span, format!("redeclaration of `{name}`"));
        }
        let ptr = self.slot(name);
        self.scopes.last_mut().unwrap().insert(name.to_string(), Binding { ptr: ptr.clone(), constant, init });
        Ok(ptr)
    }

    /// Declare the `let`/`const` names of a statement list up front, so that
    /// uses before the declaration see the TDZ binding and not an outer one.
    /// With `Init::Unknown` the slots are filled with `HOLE` (for `switch`,
    /// where fall-through makes the order of cases dynamic).
    fn predeclare(&mut self, stmts: &[&Statement], init: Init) -> Result<()> {
        for stmt in stmts {
            for (span, name, constant) in lexical_names(stmt) {
                let ptr = self.declare(span, &name, constant, init)?;
                if init == Init::Unknown {
                    self.fb.emit(&format!("store i64 {}, ptr {ptr}", c(HOLE)));
                }
            }
        }
        Ok(())
    }
}

#[derive(Default)]
pub struct Compiler {
    module: ModuleBuilder,
    functions: HashMap<String, FnInfo>,
    /// local name -> intrinsic name
    intrinsics: HashMap<String, &'static str>,
    /// Top-level `let`/`const`/`var` names, stored in LLVM globals so that
    /// top-level functions can see them.
    module_bindings: HashMap<String, Binding>,
}

fn c(bits: u64) -> String {
    imm(bits)
}

impl Compiler {
    pub fn compile(mut self, program: &Program) -> Result<String> {
        for d in RUNTIME_DECLS {
            self.module.declare(d);
        }
        for (name, arity) in INTRINSICS {
            let params = vec!["i64"; *arity].join(", ");
            self.module.declare(&format!("declare i64 @jsos_intrinsic_{name}({params})"));
        }

        // Pass 1: imports and (hoisted) top-level function declarations.
        for stmt in &program.body {
            match stmt {
                Statement::ImportDeclaration(import) => self.register_import(import)?,
                _ => {
                    if let Some(f) = top_level_function(stmt) {
                        self.register_function(f)?;
                    }
                }
            }
        }

        self.register_module_bindings(program)?;

        // Pass 2: function bodies.
        for stmt in &program.body {
            if let Some(f) = top_level_function(stmt) {
                self.compile_function(f)?;
            }
        }

        // Pass 3: remaining top-level code becomes `jsos_main`.
        let mut cx = FnCtx::new_main(
            self.module_bindings.iter().map(|(n, b)| (n.clone(), b.ptr.clone())).collect(),
        );
        hoist_vars(&mut cx, &program.body);
        cx.predeclare(&program.body.iter().collect::<Vec<_>>(), Init::No)?;
        for stmt in &program.body {
            match stmt {
                Statement::ImportDeclaration(_) => {}
                _ if top_level_function(stmt).is_some() => {}
                Statement::ExportDeclaration(e) => match &e.declaration {
                    Declaration::VariableDeclaration(v) => self.var_decl(&mut cx, v)?,
                    other => return err(other.span(), "unsupported export"),
                },
                _ => self.stmt(&mut cx, stmt)?,
            }
        }
        self.module.add_function(cx.fb.finish("ret void"));

        Ok(self.module.finish())
    }

    fn register_import(&mut self, import: &ImportDeclaration) -> Result<()> {
        if import.source.value.as_str() != Some(INTRINSICS_MODULE) {
            return err(
                import.span,
                format!("imports other than \"{INTRINSICS_MODULE}\" must be resolved by the bundler"),
            );
        }
        for spec in import.specifiers.iter().flatten() {
            let ImportDeclarationSpecifier::ImportSpecifier(s) = spec else {
                return err(spec.span(), "only named imports are supported for intrinsics");
            };
            let imported = s.imported.name();
            let Some((name, _)) = INTRINSICS.iter().find(|(n, _)| *n == imported.as_str()) else {
                return err(s.span, format!("unknown intrinsic `{imported}`"));
            };
            self.intrinsics.insert(s.local.name.to_string(), name);
        }
        Ok(())
    }

    fn register_module_bindings(&mut self, program: &Program) -> Result<()> {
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
            if self.functions.contains_key(&name) {
                return err(span, format!("`{name}` is already declared as a function"));
            }
            if self.module_bindings.contains_key(&name) {
                continue; // `var` twice is fine; `let` clashes are reported in pass 3
            }
            // Functions may run before a top-level `let` does, so they check
            // for `HOLE` at run time.
            let ptr = format!("@\"jsv.{name}\"");
            let (value, init) = if lexical { (HOLE, Init::Unknown) } else { (UNDEFINED, Init::Yes) };
            // The `jsos_roots` section is how the GC finds these (runtime/src/gc.c).
            self.module.add_global(format!(
                "{ptr} = internal global i64 {}, section \"jsos_roots\", align 8",
                c(value)
            ));
            self.module_bindings.insert(name, Binding { ptr, constant, init });
        }
        Ok(())
    }

    fn register_function(&mut self, f: &Function) -> Result<()> {
        let id = f.id.as_ref().unwrap();
        let name = id.name.to_string();
        if self.functions.contains_key(&name) {
            return err(id.span, format!("duplicate function `{name}`"));
        }
        let ir_name = format!("@\"js.{name}\"");
        let info = FnInfo { ir_name, arity: f.params.items.len(), uses_arguments: uses_arguments(f) };
        self.functions.insert(name, info);
        Ok(())
    }

    fn compile_function(&mut self, f: &Function) -> Result<()> {
        if f.generator {
            return err(f.span, "generators are not supported yet");
        }
        if let Some(rest) = &f.params.rest {
            return err(rest.span, "rest parameters are not supported yet");
        }
        let info = &self.functions[f.id.as_ref().unwrap().name.as_str()];
        let mut params: Vec<String> = (0..info.arity).map(|i| format!("i64 %p{i}")).collect();
        let has_arguments = info.uses_arguments;
        if has_arguments {
            params.push("i64 %arguments".into());
        }
        let mut cx =
            FnCtx::new_function(format!("i64 {}({})", info.ir_name, params.join(", ")), self.module_bindings.clone());
        if has_arguments {
            // Strict mode: parameters can't be named `arguments`, and it isn't
            // mapped to them.
            let ptr = cx.declare(f.span, "arguments", false, Init::Yes)?;
            cx.fb.emit(&format!("store i64 %arguments, ptr {ptr}"));
        }

        // All parameters are in the TDZ until initialised left to right, so a
        // default can use earlier parameters but not later ones.
        let mut slots = Vec::new();
        for p in &f.params.items {
            let BindingPattern::BindingIdentifier(id) = &p.pattern else {
                return err(p.span, "destructuring parameters are not supported yet");
            };
            slots.push((id.name.as_str(), cx.declare(id.span, &id.name, false, Init::No)?));
        }
        for (i, (p, (name, ptr))) in f.params.items.iter().zip(&slots).enumerate() {
            cx.fb.emit(&format!("store i64 %p{i}, ptr {ptr}"));
            if let Some(default) = &p.initializer {
                let is_undef = cx.fb.value(&format!("icmp eq i64 %p{i}, {}", c(UNDEFINED)));
                let default_l = cx.fb.label("param.default");
                let next_l = cx.fb.label("param.next");
                cx.fb.terminate(&format!("br i1 {is_undef}, label %{default_l}, label %{next_l}"));
                cx.fb.block(&default_l);
                let v = self.expr(&mut cx, default)?;
                cx.fb.emit(&format!("store i64 {v}, ptr {ptr}"));
                cx.fb.block(&next_l);
            }
            cx.scopes[cx.fn_scope].get_mut(*name).unwrap().init = Init::Yes;
        }
        // Body `var`s are declared after the defaults run, which therefore
        // cannot see them (they resolve to outer bindings, as in JS).
        if let Some(body) = &f.body {
            hoist_vars(&mut cx, &body.statements);
        }

        if f.r#async {
            // Async is not supported yet: calling an async function traps.
            self.trap(&mut cx, "async functions are not supported yet");
        } else if let Some(body) = &f.body {
            for s in &body.statements {
                self.stmt(&mut cx, s)?;
            }
        }
        self.module.add_function(cx.fb.finish(&format!("ret i64 {}", c(UNDEFINED))));
        Ok(())
    }

    fn trap(&mut self, cx: &mut FnCtx, msg: &str) {
        let s = self.module.cstring(msg);
        cx.fb.emit(&format!("call void @jsos_trap(ptr {s})"));
        cx.fb.terminate("unreachable");
    }

    // ---------------------------------------------------------------- statements

    fn stmt(&mut self, cx: &mut FnCtx, stmt: &Statement) -> Result<()> {
        match stmt {
            Statement::EmptyStatement(_) => {}
            Statement::ExpressionStatement(s) => {
                self.expr(cx, &s.expression)?;
            }
            Statement::VariableDeclaration(v) => self.var_decl(cx, v)?,
            Statement::BlockStatement(b) => {
                cx.scopes.push(HashMap::new());
                let r = cx.predeclare(&b.body.iter().collect::<Vec<_>>(), Init::No);
                let r = r.and_then(|()| b.body.iter().try_for_each(|s| self.stmt(cx, s)));
                cx.scopes.pop();
                r?;
            }
            // No debugger is ever attached, so this is a no-op as in JS.
            Statement::DebuggerStatement(_) => {}
            Statement::ReturnStatement(r) => {
                let v = match &r.argument {
                    Some(e) => self.expr(cx, e)?,
                    None => c(UNDEFINED),
                };
                cx.fb.terminate(&format!("ret i64 {v}"));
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
                match &s.init {
                    None => {}
                    Some(ForStatementInit::VariableDeclaration(v)) => self.var_decl(cx, v)?,
                    Some(init) => {
                        self.expr(cx, init.to_expression())?;
                    }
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
                if let Some(update) = &s.update {
                    self.expr(cx, update)?;
                }
                cx.fb.terminate(&format!("br label %{cond_l}"));
                cx.fb.block(&end_l);
                cx.scopes.pop();
            }
            Statement::BreakStatement(s) => {
                let label = s.label.as_ref().map(|l| l.name.as_str());
                let target = cx.loops.iter().rev().find(|l| match label {
                    Some(name) => l.labels.iter().any(|n| n == name),
                    None => l.unlabeled,
                });
                let Some(target) = target else {
                    return match label {
                        Some(name) => err(s.span, format!("undefined label `{name}`")),
                        None => err(s.span, "`break` outside a loop or switch"),
                    };
                };
                let target = target.break_label.clone();
                cx.fb.terminate(&format!("br label %{target}"));
            }
            Statement::ContinueStatement(s) => {
                let label = s.label.as_ref().map(|l| l.name.as_str());
                let target = cx.loops.iter().rev().find(|l| {
                    l.continue_label.is_some() && label.is_none_or(|n| l.labels.iter().any(|x| x == n))
                });
                let Some(target) = target else {
                    return match label {
                        Some(name) => err(s.span, format!("`continue` label `{name}` does not name an enclosing loop")),
                        None => err(s.span, "`continue` outside a loop"),
                    };
                };
                let target = target.continue_label.clone().unwrap();
                cx.fb.terminate(&format!("br label %{target}"));
            }
            Statement::LabeledStatement(s) => {
                let name = s.label.name.to_string();
                if cx.loops.iter().any(|l| l.labels.contains(&name)) || cx.pending_labels.contains(&name) {
                    return err(s.label.span, format!("label `{name}` is already declared"));
                }
                cx.pending_labels.push(name);
                if is_loop(&s.body) || matches!(s.body, Statement::LabeledStatement(_)) {
                    // The loop picks the labels up so `continue label` works.
                    self.stmt(cx, &s.body)?;
                } else {
                    let end_l = cx.fb.label("label.end");
                    let labels = std::mem::take(&mut cx.pending_labels);
                    cx.loops.push(Loop { break_label: end_l.clone(), continue_label: None, labels, unlabeled: false });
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
            Statement::FunctionDeclaration(f) => {
                return err(f.span, "nested functions (closures) are not supported yet");
            }
            other => return err(other.span(), "unsupported statement"),
        }
        Ok(())
    }

    /// `for (k in o)`: visits the keys `o` has when the loop starts.
    /// TODO: skip keys deleted during the loop (once `delete` exists) and
    /// walk the prototype chain (once there are prototypes).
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
            (_, Some((name, ptr))) => {
                cx.fb.emit(&format!("store i64 {key}, ptr {ptr}"));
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

    fn loop_body(&mut self, cx: &mut FnCtx, body: &Statement, brk: &str, cont: &str) -> Result<()> {
        let labels = std::mem::take(&mut cx.pending_labels);
        cx.loops.push(Loop { break_label: brk.into(), continue_label: Some(cont.into()), labels, unlabeled: true });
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
        cx.loops.push(Loop { break_label: end_l.clone(), continue_label: None, labels, unlabeled: true });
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
        cx.predeclare(&all, Init::Unknown)?;
        let bodies: Vec<String> = s.cases.iter().map(|_| cx.fb.label("switch.case")).collect();

        // Tests run in source order; `default` is taken only when none match,
        // wherever it appears.
        let mut default = None;
        for (i, case) in s.cases.iter().enumerate() {
            let Some(test) = &case.test else {
                default = Some(i); // the parser rejects a second `default`
                continue;
            };
            let v = self.expr(cx, test)?;
            let eq = cx.fb.value(&format!("call i64 @jsos_strict_eq(i64 {disc}, i64 {v})"));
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
            let BindingPattern::BindingIdentifier(id) = &d.id else {
                return err(d.span, "destructuring is not supported yet");
            };
            let name = id.name.as_str();
            // Predeclared by the enclosing block, except in a `for` head.
            let ptr = match cx.scopes.last().unwrap().get(name) {
                Some(b) if b.init != Init::Yes => b.ptr.clone(),
                _ => cx.declare(id.span, name, constant, Init::No)?,
            };
            let init = match &d.init {
                Some(e) => self.expr(cx, e)?,
                None => c(UNDEFINED),
            };
            cx.fb.emit(&format!("store i64 {init}, ptr {ptr}"));
            let b = cx.scopes.last_mut().unwrap().get_mut(name).unwrap();
            if b.init == Init::No {
                b.init = Init::Yes;
            }
        }
        Ok(())
    }

    /// `var` names were hoisted into the function scope by `hoist_vars`; here
    /// the declaration is just an assignment (or nothing, without initialiser).
    fn var_var_decl(&mut self, cx: &mut FnCtx, v: &VariableDeclaration) -> Result<()> {
        for d in &v.declarations {
            let BindingPattern::BindingIdentifier(id) = &d.id else {
                return err(d.span, "destructuring is not supported yet");
            };
            if cx.scopes[cx.fn_scope + 1..].iter().any(|s| s.contains_key(id.name.as_str())) {
                return err(id.span, format!("`var {}` conflicts with a lexical declaration", id.name));
            }
            if let Some(e) = &d.init {
                let v = self.expr(cx, e)?;
                let ptr = cx.scopes[cx.fn_scope][id.name.as_str()].ptr.clone();
                cx.fb.emit(&format!("store i64 {v}, ptr {ptr}"));
            }
        }
        Ok(())
    }

    // --------------------------------------------------------------- expressions

    /// Evaluate `e` for its truthiness, yielding an `i1`.
    fn cond(&mut self, cx: &mut FnCtx, e: &Expression) -> Result<String> {
        let v = self.expr(cx, e)?;
        Ok(self.truthy(cx, &v))
    }

    fn truthy(&mut self, cx: &mut FnCtx, v: &str) -> String {
        let t = cx.fb.value(&format!("call i32 @jsos_truthy(i64 {v})"));
        cx.fb.value(&format!("icmp ne i32 {t}, 0"))
    }

    fn expr(&mut self, cx: &mut FnCtx, e: &Expression) -> Result<String> {
        Ok(match e {
            Expression::NumericLiteral(n) => c(number_bits(n.value)),
            Expression::BooleanLiteral(b) => c(if b.value { TRUE } else { FALSE }),
            Expression::NullLiteral(_) => c(NULL),
            Expression::StringLiteral(lit) => {
                let units: Vec<u16> = lit.value.encode_utf16().collect();
                self.string_const(cx, &units)
            }
            Expression::TemplateLiteral(t) => self.template(cx, t)?,
            Expression::ParenthesizedExpression(p) => self.expr(cx, &p.expression)?,
            Expression::Identifier(id) => self.load_ident(cx, &id.name, id.span)?,
            Expression::StaticMemberExpression(_)
            | Expression::ComputedMemberExpression(_)
            | Expression::PrivateFieldExpression(_) => {
                let (obj, key) = self.member_parts(cx, e.as_member_expression().unwrap())?;
                cx.fb.value(&format!("call i64 @jsos_get(i64 {obj}, i64 {key})"))
            }
            Expression::ChainExpression(ch) => return err(ch.span, "optional chaining is not supported yet"),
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
                cx.fb.value(&format!("call i64 @jsos_{op}(i64 {l}, i64 {r})"))
            }
            Expression::UnaryExpression(u) if u.operator == UnaryOperator::Typeof => {
                if let Some(name) = self.static_typeof(cx, &u.argument) {
                    let units: Vec<u16> = name.encode_utf16().collect();
                    return Ok(self.string_const(cx, &units));
                }
                let v = self.expr(cx, &u.argument)?;
                cx.fb.value(&format!("call i64 @jsos_typeof(i64 {v})"))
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
                cx.fb.value(&format!("call i64 @jsos_{f}(i64 {v})"))
            }
            Expression::LogicalExpression(l) => self.logical(cx, l)?,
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
            Expression::AssignmentExpression(a) => {
                let place = self.place(cx, &a.left)?;
                if let Some(op) = logical_assign_op(a.operator) {
                    return self.logical_assign(cx, &place, op, &a.right);
                }
                let value = if a.operator == AssignmentOperator::Assign {
                    self.expr(cx, &a.right)?
                } else {
                    let op = a.operator.to_binary_operator().and_then(binary_op).ok_or_else(|| {
                        CompileError {
                            span: a.span,
                            message: format!("operator `{}` is not supported yet", a.operator.as_str()),
                        }
                    })?;
                    let old = self.load_place(cx, &place)?;
                    let r = self.expr(cx, &a.right)?;
                    cx.fb.value(&format!("call i64 @jsos_{op}(i64 {old}, i64 {r})"))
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
                let old = cx.fb.value(&format!("call i64 @jsos_to_number(i64 {old})"));
                let op = if u.operator == UpdateOperator::Increment { "add" } else { "sub" };
                let one = c(number_bits(1.0));
                let new = cx.fb.value(&format!("call i64 @jsos_{op}(i64 {old}, i64 {one})"));
                self.store_place(cx, &place, &new)?;
                if u.prefix { new } else { old }
            }
            Expression::CallExpression(call) => self.call(cx, call)?,
            Expression::AwaitExpression(_) => {
                self.trap(cx, "await is not supported yet");
                c(UNDEFINED)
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

    /// `typeof` of something that isn't a runtime value here: an undeclared
    /// name (no ReferenceError, just "undefined") or a function, which can't be
    /// a value yet.
    fn static_typeof(&self, cx: &FnCtx, e: &Expression) -> Option<&'static str> {
        let mut e = e;
        while let Expression::ParenthesizedExpression(p) = e {
            e = &p.expression;
        }
        let Expression::Identifier(id) = e else { return None };
        let name = id.name.as_str();
        if cx.lookup(name).is_some() {
            return None;
        }
        Some(match name {
            "undefined" | "NaN" | "Infinity" => return None,
            "Promise" => "function",
            _ if self.functions.contains_key(name) || self.intrinsics.contains_key(name) => "function",
            _ if BUILTIN_GLOBALS.contains(&name) => "function",
            _ => "undefined",
        })
    }

    fn logical(&mut self, cx: &mut FnCtx, l: &LogicalExpression) -> Result<String> {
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
        let v = self.expr(cx, right)?;
        self.store_place(cx, place, &v)?;
        cx.fb.emit(&format!("store i64 {v}, ptr {slot}"));
        cx.fb.block(&end_l);
        Ok(cx.fb.value(&format!("load i64, ptr {slot}")))
    }

    fn call(&mut self, cx: &mut FnCtx, call: &CallExpression) -> Result<String> {
        if let Expression::StaticMemberExpression(m) = &call.callee {
            if let Expression::Identifier(obj) = &m.object {
                if BUILTIN_GLOBALS.contains(&obj.name.as_str()) && cx.lookup(&obj.name).is_none() {
                    return self.builtin_call(cx, call, &obj.name, &m.property.name);
                }
            }
        }
        if call.optional {
            return err(call.span, "optional chaining is not supported yet");
        }
        let callee = match &call.callee {
            Expression::Identifier(id) => id,
            e if e.is_member_expression() => return err(call.span, "method calls are not supported yet"),
            _ => return err(call.span, "only direct calls to named functions are supported yet"),
        };
        let name = callee.name.as_str();
        if let Some((_, f)) = BUILTIN_FUNCTIONS.iter().find(|(n, _)| *n == name) {
            if cx.lookup(name).is_none() && !self.functions.contains_key(name) {
                let args = self.args(cx, &call.arguments)?;
                return Ok(match (args.first(), name) {
                    (Some(a), _) => cx.fb.value(&format!("call i64 @{f}(i64 {a})")),
                    (None, "String") => self.string_const(cx, &[]),
                    (None, _) => c(number_bits(0.0)),
                });
            }
        }
        let mut uses_arguments = false;
        let (target, arity) = if cx.lookup(name).is_some() {
            return err(callee.span, "calling function values is not supported yet");
        } else if let Some(intr) = self.intrinsics.get(name) {
            let arity = INTRINSICS.iter().find(|(n, _)| n == intr).unwrap().1;
            (format!("@jsos_intrinsic_{intr}"), arity)
        } else if let Some(f) = self.functions.get(name) {
            uses_arguments = f.uses_arguments;
            (f.ir_name.clone(), f.arity)
        } else {
            return err(callee.span, format!("unknown function `{name}`"));
        };

        // Evaluate all arguments left to right (extras only for side effects
        // and `arguments`), then pad missing ones with `undefined`.
        let mut args = self.args(cx, &call.arguments)?;
        let arguments_obj = uses_arguments.then(|| {
            let o = cx.fb.value(&format!("call i64 @jsos_arguments_new(i64 {})", args.len()));
            for (i, a) in args.iter().enumerate() {
                cx.fb.emit(&format!("call void @jsos_array_init(i64 {o}, i64 {i}, i64 {a})"));
            }
            o
        });
        args.resize(arity, c(UNDEFINED));
        args.extend(arguments_obj);
        let args: Vec<String> = args.iter().map(|a| format!("i64 {a}")).collect();
        Ok(cx.fb.value(&format!("call i64 {target}({})", args.join(", "))))
    }

    fn args(&mut self, cx: &mut FnCtx, arguments: &[Argument]) -> Result<Vec<String>> {
        let mut args = Vec::new();
        for a in arguments {
            if let Argument::SpreadElement(s) = a {
                return err(s.span, "spread arguments are not supported yet");
            }
            args.push(self.expr(cx, a.to_expression())?);
        }
        Ok(args)
    }

    /// `Array.isArray(x)` and the like (`BUILTIN_METHODS`).
    fn builtin_call(&mut self, cx: &mut FnCtx, call: &CallExpression, obj: &str, method: &str) -> Result<String> {
        let Some(&(_, _, f, arity)) = BUILTIN_METHODS.iter().find(|(o, m, _, _)| *o == obj && *m == method) else {
            return err(call.span, format!("`{obj}.{method}` is not supported yet"));
        };
        let mut args = self.args(cx, &call.arguments)?;
        args.resize(arity, c(UNDEFINED));
        let args: Vec<String> = args.iter().map(|a| format!("i64 {a}")).collect();
        Ok(cx.fb.value(&format!("call i64 @{f}({})", args.join(", "))))
    }

    /// The object and key of `o.x` / `o[k]`, evaluated in that order.
    fn member_parts(&mut self, cx: &mut FnCtx, m: &MemberExpression) -> Result<(String, String)> {
        match m {
            MemberExpression::StaticMemberExpression(s) => {
                if s.optional {
                    return err(s.span, "optional chaining is not supported yet");
                }
                let obj = self.expr(cx, &s.object)?;
                let units: Vec<u16> = s.property.name.encode_utf16().collect();
                Ok((obj, self.string_const(cx, &units)))
            }
            MemberExpression::ComputedMemberExpression(e) => {
                if e.optional {
                    return err(e.span, "optional chaining is not supported yet");
                }
                let obj = self.expr(cx, &e.object)?;
                let key = self.expr(cx, &e.expression)?;
                Ok((obj, key))
            }
            MemberExpression::PrivateFieldExpression(p) => err(p.span, "private fields are not supported yet"),
        }
    }

    fn member_place<'p>(&mut self, cx: &mut FnCtx, m: &MemberExpression) -> Result<Place<'p>> {
        let (obj, key) = self.member_parts(cx, m)?;
        Ok(Place::Member { obj, key })
    }

    /// Resolve an assignment target. A member's object and key are evaluated
    /// now; a variable is only looked up when it is read or written.
    fn place<'p>(&mut self, cx: &mut FnCtx, t: &'p AssignmentTarget) -> Result<Place<'p>> {
        if let AssignmentTarget::AssignmentTargetIdentifier(id) = t {
            return Ok(Place::Var(&id.name, id.span));
        }
        match t.as_member_expression() {
            Some(m) => self.member_place(cx, m),
            None => err(t.span(), "destructuring assignment is not supported yet"),
        }
    }

    fn load_place(&mut self, cx: &mut FnCtx, p: &Place) -> Result<String> {
        match p {
            Place::Var(name, span) => self.load_ident(cx, name, *span),
            Place::Member { obj, key } => Ok(cx.fb.value(&format!("call i64 @jsos_get(i64 {obj}, i64 {key})"))),
        }
    }

    fn store_place(&mut self, cx: &mut FnCtx, p: &Place, v: &str) -> Result<()> {
        match p {
            Place::Var(name, span) => self.store_ident(cx, name, *span, v),
            Place::Member { obj, key } => {
                cx.fb.emit(&format!("call void @jsos_set(i64 {obj}, i64 {key}, i64 {v})"));
                Ok(())
            }
        }
    }

    fn object_literal(&mut self, cx: &mut FnCtx, o: &ObjectExpression) -> Result<String> {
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
            if p.kind != PropertyKind::Init || p.method {
                return err(p.span, "methods, getters and setters are not supported yet");
            }
            let key: Option<Vec<u16>> = match &p.key {
                PropertyKey::StaticIdentifier(id) => Some(id.name.encode_utf16().collect()),
                PropertyKey::StaticStringLiteral(s) => Some(s.value.encode_utf16().collect()),
                _ => None,
            };
            if key.as_deref() == Some(&"__proto__".encode_utf16().collect::<Vec<_>>()[..]) && !p.shorthand {
                return err(p.span, "`__proto__` in object literals is not supported yet");
            }
            let key = match (&p.key, key) {
                (_, Some(units)) => self.string_const(cx, &units),
                // The runtime turns the number into its canonical string.
                (PropertyKey::StaticNumericLiteral(n), _) => c(number_bits(n.value)),
                (k, _) => match k.as_expression() {
                    Some(e) => self.expr(cx, e)?,
                    None => return err(k.span(), "unsupported property key"),
                },
            };
            let v = self.expr(cx, &p.value)?;
            cx.fb.emit(&format!("call void @jsos_set(i64 {obj}, i64 {key}, i64 {v})"));
        }
        Ok(obj)
    }

    fn array_literal(&mut self, cx: &mut FnCtx, a: &ArrayExpression) -> Result<String> {
        let arr = cx.fb.value(&format!("call i64 @jsos_array_new(i64 {})", a.elements.len()));
        for (i, el) in a.elements.iter().enumerate() {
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
        if let Some(b) = cx.lookup(name).cloned() {
            if b.init == Init::No {
                self.tdz_trap(cx, name);
                return Ok(c(UNDEFINED));
            }
            let v = cx.fb.value(&format!("load i64, ptr {}", b.ptr));
            if b.init == Init::Unknown {
                self.check_hole(cx, &v, name);
            }
            return Ok(v);
        }
        match name {
            "undefined" => Ok(c(UNDEFINED)),
            "NaN" => Ok(c(number_bits(f64::NAN))),
            "Infinity" => Ok(c(number_bits(f64::INFINITY))),
            "Promise" => {
                self.trap(cx, "Promise is not supported yet");
                Ok(c(UNDEFINED))
            }
            name if self.functions.contains_key(name) || self.intrinsics.contains_key(name) => {
                err(span, "functions as values are not supported yet")
            }
            name if BUILTIN_GLOBALS.contains(&name) => {
                err(span, format!("`{name}` can only be used to call its methods yet"))
            }
            name => err(span, format!("unknown identifier `{name}`")),
        }
    }

    fn store_ident(&mut self, cx: &mut FnCtx, name: &str, span: Span, v: &str) -> Result<()> {
        let Some(b) = cx.lookup(name) else {
            return err(span, format!("assignment to undeclared variable `{name}`"));
        };
        let b = b.clone();
        match b.init {
            Init::Yes => {}
            Init::No => {
                self.tdz_trap(cx, name);
                return Ok(());
            }
            Init::Unknown => {
                let old = cx.fb.value(&format!("load i64, ptr {}", b.ptr));
                self.check_hole(cx, &old, name);
            }
        }
        // Only an error if this code runs, and after the TDZ check.
        // TODO: throw a catchable TypeError once exceptions exist.
        if b.constant {
            self.trap(cx, "TypeError: Assignment to constant variable.");
            return Ok(());
        }
        cx.fb.emit(&format!("store i64 {v}, ptr {}", b.ptr));
        Ok(())
    }

    // TODO: these should throw a catchable ReferenceError once exceptions exist.
    fn tdz_trap(&mut self, cx: &mut FnCtx, name: &str) {
        self.trap(cx, &format!("ReferenceError: Cannot access '{name}' before initialization"));
    }

    /// Trap if the value loaded from a binding is `HOLE`.
    fn check_hole(&mut self, cx: &mut FnCtx, v: &str, name: &str) {
        let hole = cx.fb.value(&format!("icmp eq i64 {v}, {}", c(HOLE)));
        let tdz_l = cx.fb.label("tdz");
        let ok_l = cx.fb.label("tdz.ok");
        cx.fb.terminate(&format!("br i1 {hole}, label %{tdz_l}, label %{ok_l}"));
        cx.fb.block(&tdz_l);
        self.tdz_trap(cx, name);
        cx.fb.block(&ok_l);
    }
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
fn lexical_names(stmt: &Statement) -> Vec<(Span, String, bool)> {
    let v = match stmt {
        Statement::VariableDeclaration(v) => v,
        Statement::ExportDeclaration(e) => match &e.declaration {
            Declaration::VariableDeclaration(v) => v,
            _ => return vec![],
        },
        _ => return vec![],
    };
    if v.kind == VariableDeclarationKind::Var {
        return vec![];
    }
    let constant = v.kind == VariableDeclarationKind::Const;
    v.declarations
        .iter()
        .filter_map(|d| match &d.id {
            BindingPattern::BindingIdentifier(id) => Some((id.span, id.name.to_string(), constant)),
            _ => None, // destructuring is rejected when the declaration is compiled
        })
        .collect()
}

/// Declare every `var` in `stmts` (not inside nested functions) in the
/// function scope, initialised to `undefined`. Parameters keep their value.
fn hoist_vars(cx: &mut FnCtx, stmts: &[Statement]) {
    for (_, name) in var_names(stmts) {
        let scope = cx.fn_scope;
        if !cx.scopes[scope].contains_key(name.as_str()) {
            let ptr = cx.slot(&name);
            cx.fb.emit(&format!("store i64 {}, ptr {ptr}", c(UNDEFINED)));
            cx.scopes[scope].insert(name, Binding { ptr, constant: false, init: Init::Yes });
        }
    }
}

/// Names declared with `var` anywhere in `stmts`, not inside nested functions.
fn var_names(stmts: &[Statement]) -> Vec<(Span, String)> {
    fn decl(out: &mut Vec<(Span, String)>, v: &VariableDeclaration) {
        if v.kind != VariableDeclarationKind::Var {
            return;
        }
        for d in &v.declarations {
            if let BindingPattern::BindingIdentifier(id) = &d.id {
                out.push((id.span, id.name.to_string()));
            }
        }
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

fn binary_op(op: BinaryOperator) -> Option<&'static str> {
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
        _ => return None,
    })
}
