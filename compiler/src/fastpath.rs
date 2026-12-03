//! Inline fast paths for operators on numbers.
//!
//! Each operator the code generator emits as `call i64 @jsos.<op>(...)` is
//! defined here as an `internal` function: when its operands are numbers
//! (raw doubles, see kernel/runtime/src/value.h) it computes the result in place,
//! else it calls the runtime's generic `@jsos_<op>`. Inside loops each call
//! is inlined (`alwaysinline` on the call); elsewhere it's a call (`noinline`)
//! of the module's one copy (ir.rs, FunctionBuilder::emit). LLVM drops the
//! ones a module doesn't use.

use crate::value::{imm, FALSE, TAG_SPECIAL, TRUE};

const CANON_NAN: u64 = 0x7FF8_0000_0000_0000;

/// Operators with a fast path, by the runtime function name they fall back to.
pub const BINARY: &[&str] = &[
    "add", "sub", "mul", "div", "mod", "lt", "gt", "le", "ge", "strict_eq", "strict_ne", "loose_eq", "loose_ne",
    "bit_and", "bit_or", "bit_xor", "shl", "sar", "shr",
];
pub const UNARY: &[&str] = &["neg", "to_number", "to_numeric", "inc", "dec", "bit_not", "not"];

/// Declarations of the LLVM intrinsics the helpers use, and the runtime's
/// libm (numeric::MATH_LIBM; jsmath.c), which reads and writes no memory.
pub fn decls() -> impl Iterator<Item = String> {
    DECLS.iter().map(|d| d.to_string()).chain(crate::numeric::MATH_LIBM.iter().map(|(name, n)| {
        let params = vec!["double"; *n].join(", ");
        format!("declare double @jsos_libm_{name}({params}) nounwind willreturn memory(none)")
    }))
}

const DECLS: &[&str] = &[
    "declare i64 @llvm.umax.i64(i64, i64)",
    "declare double @llvm.fabs.f64(double)",
    "declare double @llvm.copysign.f64(double, double)",
    "declare double @llvm.maxnum.f64(double, double)",
    "declare double @llvm.minnum.f64(double, double)",
    "declare double @llvm.roundeven.f64(double)",
    "declare double @llvm.floor.f64(double)",
    "declare double @llvm.ceil.f64(double)",
    "declare double @llvm.sqrt.f64(double)",
    "declare double @llvm.trunc.f64(double)",
    "declare double @llvm.minimum.f64(double, double)",
    "declare double @llvm.maximum.f64(double, double)",
    "declare i32 @llvm.ctlz.i32(i32, i1)",
    "@jsos_math_pristine = external thread_local(localexec) global i8",
    "declare double @js_to_number(i64)",
    "declare double @jsos_to_number_mix(i64)",
    "declare double @jsos_to_number_ushr(i64)",
    "declare double @jsos_fmod(double, double)",
    "declare double @jsos_pow(double, double)",
    "declare i64 @jsos_get_ic(i64, i64, ptr)",
    "declare i64 @jsos_get_keyed(i64, i64)",
    "declare void @jsos_set_keyed(i64, i64, i64)",
    "declare void @jsos_set_ic(i64, i64, i64, ptr)",
    "declare void @jsos_gc_remember(ptr)",
];

/// The `@jsos.<op>` helper definitions (and `@jsos.truthy`, which yields an i1).
pub fn helpers() -> Vec<String> {
    let mut out = vec![truthy()];
    for op in ["add", "sub", "mul", "div"] {
        out.push(arith(op));
    }
    out.push(modulo());
    for (op, pred) in [("lt", "olt"), ("gt", "ogt"), ("le", "ole"), ("ge", "oge"), ("loose_eq", "oeq"), ("loose_ne", "une")] {
        out.push(compare(op, pred));
    }
    out.push(strict("strict_eq", "oeq", "eq"));
    out.push(strict("strict_ne", "une", "ne"));
    for (op, instr) in [("bit_and", "and"), ("bit_or", "or"), ("bit_xor", "xor")] {
        out.push(bitwise(op, &format!("%r = {instr} i32 %x, %y"), "sitofp"));
    }
    out.push(bitwise("shl", "%c = and i32 %y, 31\n  %r = shl i32 %x, %c", "sitofp"));
    out.push(bitwise("sar", "%c = and i32 %y, 31\n  %r = ashr i32 %x, %c", "sitofp"));
    out.push(bitwise("shr", "%c = and i32 %y, 31\n  %r = lshr i32 %x, %c", "uitofp"));
    out.push(neg());
    out.push(to_number());
    out.push(unary("to_numeric", "  ret i64 %a\n"));
    for (op, instr) in [("inc", "fadd"), ("dec", "fsub")] {
        out.push(unary(op, &format!("  %x = bitcast i64 %a to double\n  %r = {instr} double %x, 1.0\n{}", box_double("%r"))));
    }
    out.push(bit_not());
    out.push(not());
    out.push(conversions());
    out.push(get_elem());
    out.push(get_typed());
    out.push(set_elem());
    out.push(set_typed());
    out.push(get_ic());
    out.push(set_ic());
    out.push(write_barrier());
    out
}

// ------------------------------------------------------------- write barrier
//
// After a store of `v` into the heap cell at `c` (a box, an object's
// properties, an array's elements): when v is a cell and c is old and not
// remembered yet (kernel/runtime/src/gc.h, JSOS_CELL_OLD), the collector has to
// hear of it (jsos_gc_remember), or a minor collection would miss v.

/// kernel/runtime/src/gc.h: JSOS_CELL_OLD.
const CELL_OLD: u16 = 32;

pub fn write_barrier() -> String {
    format!(
        "define internal void @jsos.wb(ptr %c, i64 %v) #1 {{\nentry:\n  %t = lshr i64 %v, 48\n  %isc = icmp eq i64 %t, {cell}\n  \
         br i1 %isc, label %cell, label %done\n\
         cell:\n  %fp = getelementptr i8, ptr %c, i64 2\n  %f = load i16, ptr %fp\n  %o = and i16 %f, {CELL_OLD}\n  \
         %old = icmp ne i16 %o, 0\n  br i1 %old, label %remember, label %done\n\
         remember:\n  call void @jsos_gc_remember(ptr %c)\n  br label %done\n\
         done:\n  ret void\n}}",
        cell = 0xFFFC,
    )
}

/// Both operands numbers: every number's bits are below `TAG_SPECIAL`, so
/// it is enough to compare the larger of the two.
fn both_numbers() -> String {
    format!(
        "  %m = call i64 @llvm.umax.i64(i64 %a, i64 %b)\n  %n = icmp ult i64 %m, {}\n  br i1 %n, label %fast, label %slow\n",
        imm(TAG_SPECIAL)
    )
}

fn doubles() -> &'static str {
    "  %x = bitcast i64 %a to double\n  %y = bitcast i64 %b to double\n"
}

/// Box the double `%r`, canonicalising NaN.
fn box_double(r: &str) -> String {
    format!(
        "  %rb = bitcast double {r} to i64\n  %nan = fcmp uno double {r}, 0.0\n  %v = select i1 %nan, i64 {}, i64 %rb\n  ret i64 %v\n",
        imm(CANON_NAN)
    )
}

fn binary(op: &str, body: &str) -> String {
    format!(
        "define internal i64 @jsos.{op}(i64 %a, i64 %b) #1 {{\nentry:\n{body}slow:\n  %s = call i64 @jsos_{op}(i64 %a, i64 %b)\n  ret i64 %s\n}}"
    )
}

fn arith(op: &str) -> String {
    binary(op, &format!("{}fast:\n{}  %r = f{op} double %x, %y\n{}", both_numbers(), doubles(), box_double("%r")))
}

/// `%`: exact on integers below 2^53 (the result has the dividend's sign,
/// so -6 % 3 is -0); fmod in the runtime for anything else.
fn modulo() -> String {
    let lim = "9.007199254740992e15";
    binary(
        "mod",
        &format!(
            "{}fast:\n{}  %ax = call double @llvm.fabs.f64(double %x)\n  %ay = call double @llvm.fabs.f64(double %y)\n  \
             %xs = fcmp olt double %ax, {lim}\n  %ys = fcmp olt double %ay, {lim}\n  %y0 = fcmp one double %y, 0.0\n  \
             %s1 = and i1 %xs, %ys\n  %s2 = and i1 %s1, %y0\n  br i1 %s2, label %ints, label %slow\n\
             ints:\n  %xi = fptosi double %x to i64\n  %yi = fptosi double %y to i64\n  %xf = sitofp i64 %xi to double\n  \
             %yf = sitofp i64 %yi to double\n  %xe = fcmp oeq double %xf, %x\n  %ye = fcmp oeq double %yf, %y\n  \
             %e = and i1 %xe, %ye\n  br i1 %e, label %int, label %slow\n\
             int:\n  %ri = srem i64 %xi, %yi\n  %rf = sitofp i64 %ri to double\n  %r = call double @llvm.copysign.f64(double %rf, double %x)\n  \
             %rb = bitcast double %r to i64\n  ret i64 %rb\n",
            both_numbers(),
            doubles()
        ),
    )
}

fn bool_ret(cond: &str) -> String {
    format!("  %v = select i1 {cond}, i64 {}, i64 {}\n  ret i64 %v\n", imm(TRUE), imm(FALSE))
}

fn compare(op: &str, pred: &str) -> String {
    binary(op, &format!("{}fast:\n{}  %r = fcmp {pred} double %x, %y\n{}", both_numbers(), doubles(), bool_ret("%r")))
}

/// `===`/`!==`: numbers compare as doubles; two cells (strings) go to the
/// runtime; anything else is equal exactly when the bits are.
fn strict(op: &str, pred: &str, ipred: &str) -> String {
    let tag = imm(0xFFFC);
    binary(
        op,
        &format!(
            "{}fast:\n{}  %r = fcmp {pred} double %x, %y\n{}\
             notnum:\n  %ta = lshr i64 %a, 48\n  %tb = lshr i64 %b, 48\n  %ca = icmp eq i64 %ta, {tag}\n  \
             %cb = icmp eq i64 %tb, {tag}\n  %cc = and i1 %ca, %cb\n  br i1 %cc, label %slow, label %bits\n\
             bits:\n  %q = icmp {ipred} i64 %a, %b\n  %w = select i1 %q, i64 {}, i64 {}\n  ret i64 %w\n",
            both_numbers().replace("label %slow", "label %notnum"),
            doubles(),
            bool_ret("%r"),
            imm(TRUE),
            imm(FALSE)
        ),
    )
}

/// ToInt32 of number `v` (as `%name`) when |v| < 2^63, where fptosi is exact
/// after truncation; anything else goes to the runtime.
fn to_int32(v: &str, name: &str) -> String {
    format!(
        "  %{name}d = bitcast i64 {v} to double\n  %{name}abs = call double @llvm.fabs.f64(double %{name}d)\n  \
         %{name}ok = fcmp olt double %{name}abs, 9.223372036854775808e18\n"
    )
}

fn bitwise(op: &str, instr: &str, conv: &str) -> String {
    binary(
        op,
        &format!(
            "{}fast:\n{}{}  %ok = and i1 %xok, %yok\n  br i1 %ok, label %int, label %slow\n\
             int:\n  %xl = fptosi double %xd to i64\n  %yl = fptosi double %yd to i64\n  %x = trunc i64 %xl to i32\n  \
             %y = trunc i64 %yl to i32\n  {instr}\n  %f = {conv} i32 %r to double\n  %rb = bitcast double %f to i64\n  ret i64 %rb\n",
            both_numbers(),
            to_int32("%a", "x"),
            to_int32("%b", "y"),
        ),
    )
}

fn unary(op: &str, body: &str) -> String {
    format!(
        "define internal i64 @jsos.{op}(i64 %a) #1 {{\nentry:\n  %t = lshr i64 %a, 48\n  %n = icmp ult i64 %t, {}\n  \
         br i1 %n, label %fast, label %slow\nfast:\n{body}slow:\n  %s = call i64 @jsos_{op}(i64 %a)\n  ret i64 %s\n}}",
        TAG_SPECIAL >> 48
    )
}

fn neg() -> String {
    unary("neg", &format!("  %x = bitcast i64 %a to double\n  %r = fneg double %x\n{}", box_double("%r")))
}

fn to_number() -> String {
    unary("to_number", "  ret i64 %a\n")
}

fn bit_not() -> String {
    unary(
        "bit_not",
        &format!(
            "{}  br i1 %xok, label %int, label %slow\nint:\n  %xl = fptosi double %xd to i64\n  %x = trunc i64 %xl to i32\n  \
             %r = xor i32 %x, -1\n  %f = sitofp i32 %r to double\n  %rb = bitcast double %f to i64\n  ret i64 %rb\n",
            to_int32("%a", "x")
        ),
    )
}

/// `@jsos.truthy`: ToBoolean as an i1. Numbers: neither 0 nor NaN; true is
/// true; the other specials (false, null, undefined) are false; cells
/// (strings, objects, symbols) ask the runtime.
fn truthy() -> String {
    format!(
        "define internal i1 @jsos.truthy(i64 %a) #1 {{\nentry:\n  %t = lshr i64 %a, 48\n  %n = icmp ult i64 %t, {}\n  \
         br i1 %n, label %num, label %notnum\nnum:\n  %x = bitcast i64 %a to double\n  %r = fcmp one double %x, 0.0\n  ret i1 %r\n\
         notnum:\n  %c = icmp eq i64 %t, {}\n  br i1 %c, label %slow, label %special\n\
         special:\n  %q = icmp eq i64 %a, {}\n  ret i1 %q\n\
         slow:\n  %s = call i32 @jsos_truthy(i64 %a)\n  %b = icmp ne i32 %s, 0\n  ret i1 %b\n}}",
        TAG_SPECIAL >> 48,
        0xFFFC,
        imm(TRUE)
    )
}

fn not() -> String {
    format!(
        "define internal i64 @jsos.not(i64 %a) #1 {{\nentry:\n  %t = call i1 @jsos.truthy(i64 %a) #3\n  \
         %v = select i1 %t, i64 {}, i64 {}\n  ret i64 %v\n}}",
        imm(FALSE),
        imm(TRUE)
    )
}

// ------------------------------------------------------------- elements
//
// `o[k]` and `o[k] = v` with a computed key: arrays and typed arrays are read
// and written in place when k is an integer index below the length (and, for
// arrays, inside the element storage and not a hole; for typed array writes,
// v a number), else the runtime's jsos_get_keyed/jsos_set_keyed. Offsets follow
// kernel/runtime/src/gc.h (an 8-byte cell header) and object.h (the slots).

const CELL_OBJECT: u16 = 5;
/// kernel/runtime/src/gc.h: JSOS_CELL_NOT_EXTENSIBLE | JSOS_CELL_FROZEN_ELEMS.
const CELL_LOCKED: u16 = 4 | 16;
const CLASS_ARRAY: u64 = 1;
const CLASS_TYPEDARRAY: u64 = 13;
const fn slot(i: u64) -> u64 {
    8 + 8 * i
}
const OBJ_CLASS: u64 = slot(0);
const OBJ_PROPS: u64 = slot(2);
const OBJ_SHAPE: u64 = slot(3);
const OBJ_ELEMS: u64 = slot(4);
const OBJ_LENGTH: u64 = slot(5);
const TA_DATA: u64 = slot(7);
const TA_KIND: u64 = slot(8);
/// Element types by `jsos_ta_kind`: LLVM type, signed.
const TA_KINDS: &[(&str, bool)] =
    &[("i8", true), ("i8", false), ("i8", false), ("i16", true), ("i16", false), ("i32", true), ("i32", false)];
const TA_FLOAT32: u64 = 7;

/// Checks shared by element reads and writes: o is an object, k an integer
/// index (as `%i`) below its length; `%p` points at o's cell, `%cl` is its class.
fn element_prologue() -> String {
    format!(
        "entry:\n  %ot = lshr i64 %o, 48\n  %oc = icmp eq i64 %ot, {cell}\n  %kt = lshr i64 %k, 48\n  %kn = icmp ult i64 %kt, {special}\n  \
         %ok = and i1 %oc, %kn\n  br i1 %ok, label %idx, label %slow\n\
         idx:\n  %d = bitcast i64 %k to double\n  %ge = fcmp oge double %d, 0.0\n  %lt = fcmp olt double %d, 4.294967295e9\n  \
         %rng = and i1 %ge, %lt\n  br i1 %rng, label %int, label %slow\n\
         int:\n  %i = fptoui double %d to i64\n  %back = uitofp i64 %i to double\n  %exact = fcmp oeq double %back, %d\n  \
         br i1 %exact, label %obj, label %slow\n\
         obj:\n  %os = shl i64 %o, 16\n  %oa = ashr i64 %os, 16\n  %p = inttoptr i64 %oa to ptr\n  %ck = load i16, ptr %p\n  \
         %isobj = icmp eq i16 %ck, {CELL_OBJECT}\n  br i1 %isobj, label %cls, label %slow\n\
         cls:\n  %clp = getelementptr i8, ptr %p, i64 {OBJ_CLASS}\n  %cl = load i64, ptr %clp\n  \
         %lenp = getelementptr i8, ptr %p, i64 {OBJ_LENGTH}\n  %len = load i64, ptr %lenp\n  %inb = icmp ult i64 %i, %len\n  \
         br i1 %inb, label %dispatch, label %slow\n\
         dispatch:\n  switch i64 %cl, label %slow [ i64 {CLASS_ARRAY}, label %array i64 {CLASS_TYPEDARRAY}, label %typed ]\n\
         array:\n  %ep = getelementptr i8, ptr %p, i64 {OBJ_ELEMS}\n  %e = load i64, ptr %ep\n  %et = lshr i64 %e, 48\n  \
         %ec = icmp eq i64 %et, {cell}\n  br i1 %ec, label %elems, label %slow\n\
         elems:\n  %es = shl i64 %e, 16\n  %ea = ashr i64 %es, 16\n  %eq = inttoptr i64 %ea to ptr\n  \
         %capp = getelementptr i8, ptr %eq, i64 4\n  %cap = load i32, ptr %capp\n  %cap64 = zext i32 %cap to i64\n  \
         %inc = icmp ult i64 %i, %cap64\n  %vp0 = getelementptr i8, ptr %eq, i64 8\n  %vp = getelementptr i64, ptr %vp0, i64 %i\n  \
         br i1 %inc, label %elem, label %slow\n\
         typed:\n  %dp = getelementptr i8, ptr %p, i64 {TA_DATA}\n  %data = load ptr, ptr %dp\n  \
         %kp = getelementptr i8, ptr %p, i64 {TA_KIND}\n  %kind = load i64, ptr %kp\n",
        cell = 0xFFFC,
        special = TAG_SPECIAL >> 48,
    )
}

/// The `switch` over typed array kinds, to blocks named `{prefix}{kind}`
/// (kind 8, Float64, is the default).
fn kind_switch(prefix: &str) -> String {
    let cases: Vec<String> = (0..=TA_FLOAT32).map(|k| format!("i64 {k}, label %{prefix}{k}")).collect();
    format!("  switch i64 %kind, label %{prefix}8 [ {} ]\n", cases.join(" "))
}

// The typed array half of each is a function of its own (#2: not inlined),
// a copy per module: it's a switch over the element types, with their
// conversions, which inlined at every `o[k]` made most of the kernel's code.

pub fn get_elem() -> String {
    let mut s = format!("define internal i64 @jsos.get_elem(i64 %o, i64 %k) #1 {{\n{}", element_prologue());
    s += "  %tv = call i64 @jsos.get_typed(ptr %data, i64 %kind, i64 %i)\n  ret i64 %tv\n";
    s += &format!(
        "elem:\n  %ev = load i64, ptr %vp\n  %hole = icmp eq i64 %ev, {}\n  br i1 %hole, label %slow, label %found\nfound:\n  ret i64 %ev\n",
        imm(crate::value::HOLE)
    );
    s += "slow:\n  %s = call i64 @jsos_get_keyed(i64 %o, i64 %k)\n  ret i64 %s\n}";
    s
}

/// Element `%i` of a typed array of kind `%kind` whose data is at `%data`, boxed.
pub fn get_typed() -> String {
    let mut s = "define internal i64 @jsos.get_typed(ptr %data, i64 %kind, i64 %i) #2 {\nentry:\n".to_string();
    s += &kind_switch("rd");
    let mut phi = vec![];
    for (k, (ty, signed)) in TA_KINDS.iter().enumerate() {
        let conv = if *signed { "sitofp" } else { "uitofp" };
        s += &format!(
            "rd{k}:\n  %p{k} = getelementptr {ty}, ptr %data, i64 %i\n  %l{k} = load {ty}, ptr %p{k}\n  \
             %f{k} = {conv} {ty} %l{k} to double\n  br label %box\n"
        );
        phi.push(format!("[ %f{k}, %rd{k} ]"));
    }
    s += "rd7:\n  %p7 = getelementptr float, ptr %data, i64 %i\n  %l7 = load float, ptr %p7\n  %f7 = fpext float %l7 to double\n  br label %box\n";
    s += "rd8:\n  %p8 = getelementptr double, ptr %data, i64 %i\n  %f8 = load double, ptr %p8\n  br label %box\n";
    phi.push("[ %f7, %rd7 ]".into());
    phi.push("[ %f8, %rd8 ]".into());
    s += &format!("box:\n  %r = phi double {}\n{}}}", phi.join(", "), box_double("%r"));
    s
}

pub fn set_elem() -> String {
    let mut s = format!("define internal void @jsos.set_elem(i64 %o, i64 %k, i64 %v) #1 {{\n{}", element_prologue());
    s += "  %done = call i1 @jsos.set_typed(ptr %data, i64 %kind, i64 %i, i64 %v)\n  br i1 %done, label %stored, label %slow\nstored:\n  ret void\n";
    // Arrays: any value, in place (a hole becomes the value, as elem_put does),
    // unless the array isn't extensible or is frozen (the cell's flags).
    s += &format!(
        "elem:\n  %flp = getelementptr i8, ptr %p, i64 2\n  %fl = load i16, ptr %flp\n  %fm = and i16 %fl, {CELL_LOCKED}\n  \
         %locked = icmp ne i16 %fm, 0\n  br i1 %locked, label %slow, label %store\nstore:\n  store i64 %v, ptr %vp\n  \
         call void @jsos.wb(ptr %eq, i64 %v) #3\n  ret void\n"
    );
    s += "slow:\n  call void @jsos_set_keyed(i64 %o, i64 %k, i64 %v)\n  ret void\n}";
    s
}

/// Stores `%v` as element `%i` of a typed array of kind `%kind` whose data is
/// at `%data`; false (nothing stored) when v isn't a number, which needs
/// ToNumber, or is one the conversion here doesn't take.
pub fn set_typed() -> String {
    let mut s = format!(
        "define internal i1 @jsos.set_typed(ptr %data, i64 %kind, i64 %i, i64 %v) #2 {{\nentry:\n  \
         %vt = lshr i64 %v, 48\n  %vn = icmp ult i64 %vt, {}\n  br i1 %vn, label %num, label %no\n\
         num:\n  %x = bitcast i64 %v to double\n  %ax = call double @llvm.fabs.f64(double %x)\n  \
         %small = fcmp olt double %ax, 9.223372036854775808e18\n",
        TAG_SPECIAL >> 48
    );
    s += &kind_switch("wr");
    for (k, (ty, _)) in TA_KINDS.iter().enumerate() {
        if k == 2 {
            continue;
        }
        // ToInt32 and friends: exact through i64 below 2^63, then truncated.
        s += &format!(
            "wr{k}:\n  br i1 %small, label %wi{k}, label %no\nwi{k}:\n  %w{k} = fptosi double %x to i64\n  \
             %t{k} = trunc i64 %w{k} to {ty}\n  %q{k} = getelementptr {ty}, ptr %data, i64 %i\n  store {ty} %t{k}, ptr %q{k}\n  ret i1 true\n"
        );
    }
    // ToUint8Clamp: NaN is 0, then clamp and round half to even.
    s += "wr2:\n  %n2 = fcmp uno double %x, 0.0\n  %c0 = select i1 %n2, double 0.0, double %x\n  \
          %c1 = call double @llvm.maxnum.f64(double %c0, double 0.0)\n  %c2 = call double @llvm.minnum.f64(double %c1, double 255.0)\n  \
          %c3 = call double @llvm.roundeven.f64(double %c2)\n  %t2 = fptoui double %c3 to i8\n  \
          %q2 = getelementptr i8, ptr %data, i64 %i\n  store i8 %t2, ptr %q2\n  ret i1 true\n";
    s += "wr7:\n  %t7 = fptrunc double %x to float\n  %q7 = getelementptr float, ptr %data, i64 %i\n  store float %t7, ptr %q7\n  ret i1 true\n";
    s += "wr8:\n  %q8 = getelementptr double, ptr %data, i64 %i\n  store double %x, ptr %q8\n  ret i1 true\n";
    s += "no:\n  ret i1 false\n}";
    s
}

// ------------------------------------------------------------- typed code
//
// Conversions and `%` for codegen's typed expressions (codegen/typed.rs).
// ToInt32 of a double has no call: below 2^63 it truncates through i64;
// beyond (where the result is mant * 2^e modulo 2^32, e >= 11), and for NaN
// and the infinities (0), it works on the bits. Both paths are pure, so LLVM
// can hoist it out of loops and if-convert it when vectorising, while scalar
// code keeps a well-predicted branch.

fn conversions() -> String {
    let special = TAG_SPECIAL >> 48;
    let lim = "9.007199254740992e15";
    format!(
        "define internal double @jsos.to_double(i64 %a) #1 {{\nentry:\n  %t = lshr i64 %a, 48\n  %n = icmp ult i64 %t, {special}\n  \
         br i1 %n, label %fast, label %slow\nfast:\n  %d = bitcast i64 %a to double\n  ret double %d\n\
         slow:\n  %r = call double @js_to_number(i64 %a)\n  ret double %r\n}}\n\n\
         define internal double @jsos.to_double_mix(i64 %a) #1 {{\nentry:\n  %t = lshr i64 %a, 48\n  %n = icmp ult i64 %t, {special}\n  \
         br i1 %n, label %fast, label %slow\nfast:\n  %d = bitcast i64 %a to double\n  ret double %d\n\
         slow:\n  %r = call double @jsos_to_number_mix(i64 %a)\n  ret double %r\n}}\n\n\
         define internal double @jsos.to_double_ushr(i64 %a) #1 {{\nentry:\n  %t = lshr i64 %a, 48\n  %n = icmp ult i64 %t, {special}\n  \
         br i1 %n, label %fast, label %slow\nfast:\n  %d = bitcast i64 %a to double\n  ret double %d\n\
         slow:\n  %r = call double @jsos_to_number_ushr(i64 %a)\n  ret double %r\n}}\n\n\
         define internal i32 @jsos.f64_to_i32(double %x) #1 {{\nentry:\n  %ax = call double @llvm.fabs.f64(double %x)\n  \
         %small = fcmp olt double %ax, 9.223372036854775808e18\n  br i1 %small, label %fast, label %big\n\
         fast:\n  %l = fptosi double %x to i64\n  %lo = trunc i64 %l to i32\n  ret i32 %lo\n\
         big:\n  %bits = bitcast double %x to i64\n  %exp = lshr i64 %bits, 52\n  %ex = and i64 %exp, 2047\n  %e = sub i64 %ex, 1075\n  \
         %m0 = and i64 %bits, 4503599627370495\n  %mant = or i64 %m0, 4503599627370496\n  %inr = icmp ult i64 %e, 64\n  \
         %es = select i1 %inr, i64 %e, i64 0\n  %sh = shl i64 %mant, %es\n  %bigv = select i1 %inr, i64 %sh, i64 0\n  \
         %neg = icmp slt i64 %bits, 0\n  %nv = sub i64 0, %bigv\n  %sv = select i1 %neg, i64 %nv, i64 %bigv\n  \
         %hi = trunc i64 %sv to i32\n  ret i32 %hi\n}}\n\n\
         define internal i32 @jsos.to_i32(i64 %a) #1 {{\nentry:\n  %d = call double @jsos.to_double(i64 %a) #3\n  \
         %i = call i32 @jsos.f64_to_i32(double %d) #3\n  ret i32 %i\n}}\n\n\
         define internal double @jsos.fmod(double %x, double %y) #1 {{\nentry:\n  \
         %ax = call double @llvm.fabs.f64(double %x)\n  %ay = call double @llvm.fabs.f64(double %y)\n  \
         %xs = fcmp olt double %ax, {lim}\n  %ys = fcmp olt double %ay, {lim}\n  %y0 = fcmp one double %y, 0.0\n  \
         %s1 = and i1 %xs, %ys\n  %s2 = and i1 %s1, %y0\n  br i1 %s2, label %ints, label %slow\n\
         ints:\n  %xi = fptosi double %x to i64\n  %yi = fptosi double %y to i64\n  %xf = sitofp i64 %xi to double\n  \
         %yf = sitofp i64 %yi to double\n  %xe = fcmp oeq double %xf, %x\n  %ye = fcmp oeq double %yf, %y\n  \
         %e = and i1 %xe, %ye\n  br i1 %e, label %int, label %slow\n\
         int:\n  %ri = srem i64 %xi, %yi\n  %rf = sitofp i64 %ri to double\n  %r = call double @llvm.copysign.f64(double %rf, double %x)\n  ret double %r\n\
         slow:\n  %s = call double @jsos_fmod(double %x, double %y)\n  ret double %s\n}}"
    )
}


// `o.name` and `o.name = v` through an inline cache (kernel/runtime/src/object.c,
// "inline caches"): when o is an object whose shape is the cache's first
// word, the property is its own data property (writable, for stores) in the
// slot of the second, read or written in place; anything else is the
// runtime's jsos_get_ic/jsos_set_ic, which also fills the cache.

/// o is an object whose OBJ_SHAPE is ic[0]: `%vp` points at the cached slot.
fn ic_prologue() -> String {
    format!(
        "entry:\n  %ot = lshr i64 %o, 48\n  %oc = icmp eq i64 %ot, {cell}\n  br i1 %oc, label %cell, label %slow\n\
         cell:\n  %os = shl i64 %o, 16\n  %oa = ashr i64 %os, 16\n  %p = inttoptr i64 %oa to ptr\n  %ck = load i16, ptr %p\n  \
         %isobj = icmp eq i16 %ck, {CELL_OBJECT}\n  br i1 %isobj, label %obj, label %slow\n\
         obj:\n  %shp = getelementptr i8, ptr %p, i64 {OBJ_SHAPE}\n  %shape = load i64, ptr %shp\n  %want = load i64, ptr %ic\n  \
         %hit = icmp eq i64 %shape, %want\n  br i1 %hit, label %own, label %slow\n\
         own:\n  %sp = getelementptr i64, ptr %ic, i64 1\n  %slot = load i64, ptr %sp\n  \
         %pp = getelementptr i8, ptr %p, i64 {OBJ_PROPS}\n  %pv = load i64, ptr %pp\n  %ps = shl i64 %pv, 16\n  %pa = ashr i64 %ps, 16\n  \
         %q = inttoptr i64 %pa to ptr\n  %q8 = getelementptr i8, ptr %q, i64 8\n  %vp = getelementptr i64, ptr %q8, i64 %slot\n",
        cell = 0xFFFC,
    )
}

pub fn get_ic() -> String {
    format!(
        "define internal i64 @jsos.get_ic(i64 %o, i64 %k, ptr %ic) #1 {{\n{}  %v = load i64, ptr %vp\n  ret i64 %v\n\
         slow:\n  %s = call i64 @jsos_get_ic(i64 %o, i64 %k, ptr %ic)\n  ret i64 %s\n}}",
        ic_prologue()
    )
}

pub fn set_ic() -> String {
    format!(
        "define internal void @jsos.set_ic(i64 %o, i64 %k, i64 %v, ptr %ic) #1 {{\n{}  store i64 %v, ptr %vp\n  \
         call void @jsos.wb(ptr %q, i64 %v) #3\n  ret void\n\
         slow:\n  call void @jsos_set_ic(i64 %o, i64 %k, i64 %v, ptr %ic)\n  ret void\n}}",
        ic_prologue()
    )
}
