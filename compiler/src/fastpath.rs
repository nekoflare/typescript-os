//! Inline fast paths for operators on numbers.
//!
//! Each operator the code generator emits as `call i64 @jsos.<op>(...)` is
//! defined here as an `internal alwaysinline` function: when its operands are
//! numbers (raw doubles, see runtime/src/value.h) it computes the result in
//! place, else it calls the runtime's generic `@jsos_<op>`. LLVM inlines them
//! into every call site and drops the ones a module doesn't use.

use crate::value::{imm, FALSE, TAG_SPECIAL, TRUE};

const CANON_NAN: u64 = 0x7FF8_0000_0000_0000;

/// Operators with a fast path, by the runtime function name they fall back to.
pub const BINARY: &[&str] = &[
    "add", "sub", "mul", "div", "mod", "lt", "gt", "le", "ge", "strict_eq", "strict_ne", "loose_eq", "loose_ne",
    "bit_and", "bit_or", "bit_xor", "shl", "sar", "shr",
];
pub const UNARY: &[&str] = &["neg", "to_number", "bit_not", "not"];

/// Declarations of the LLVM intrinsics the helpers use.
pub const DECLS: &[&str] = &[
    "declare i64 @llvm.umax.i64(i64, i64)",
    "declare double @llvm.fabs.f64(double)",
    "declare double @llvm.copysign.f64(double, double)",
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
    out.push(bit_not());
    out.push(not());
    out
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
        "define internal i64 @jsos.not(i64 %a) #1 {{\nentry:\n  %t = call i1 @jsos.truthy(i64 %a)\n  \
         %v = select i1 %t, i64 {}, i64 {}\n  ret i64 %v\n}}",
        imm(FALSE),
        imm(TRUE)
    )
}
