//! Which local variables of a function always hold numbers.
//!
//! Such a variable lives in a `double` stack slot instead of a boxed value,
//! and expressions built from numbers compute in doubles and int32s without
//! boxing in between (codegen's `texpr`). Bindings are told apart by their
//! symbols (oxc_semantic resolves every reference to the declaration it
//! means). A binding qualifies when, in the function's own code:
//!
//! - it is a `let`/`const` of a plain identifier with an initialiser (not a
//!   `var`, which starts out undefined, a parameter, a function, a class, a
//!   catch parameter, a destructured name, a `for-in`/`for-of` head or `let x;`);
//! - it isn't assigned by destructuring or as a `for-in`/`for-of` target;
//! - no nested function refers to it and no `try` block assigns it (the
//!   caller passes those as `excluded`: codegen boxes them, or makes them
//!   volatile; see symbols.rs);
//! - every initialiser and assignment is a numeric expression (`is_num`),
//!   assuming the same of the other candidates: the largest such set is
//!   found by removing bindings until nothing changes.
//!
//! `-`, `*`, `/`, `%`, `**`, the bitwise operators, unary `-`/`~` and
//! `++`/`--` give BigInts for BigInts, so they are numbers only when an
//! operand is known not to be one (`never_big`: a number, or an element of a
//! typed array, which are never BigInt64Arrays): the other then can't be a
//! BigInt either, or the operator throws. Unary `+` and `>>>` always give
//! numbers (or throw).

use std::collections::{HashMap, HashSet};

use oxc_ast::ast::*;
use oxc_ast_visit::{walk, Visit};
use oxc_semantic::Scoping;
use oxc_span::Span;
use oxc_syntax::operator::{AssignmentOperator, BinaryOperator, UnaryOperator};
use oxc_syntax::scope::ScopeFlags;
use oxc_syntax::symbol::SymbolId;

/// How `is_num` sees identifiers: `num` accepts the numeric bindings,
/// `global` the references nothing declares (global object properties).
pub struct Names<'f> {
    pub num: &'f dyn Fn(&IdentifierReference) -> bool,
    pub global: &'f dyn Fn(&IdentifierReference) -> bool,
    /// Bindings that always hold a typed array (codegen's views).
    pub view: &'f dyn Fn(&IdentifierReference) -> bool,
}

/// The typed array constructors, by `jsos_ta_kind` (runtime/src/object.h).
pub const TA_NAMES: &[&str] = &[
    "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array", "Uint32Array",
    "Float32Array", "Float64Array",
];

/// Whether `e` is never a BigInt: a number, or `view[k]` with a numeric key
/// (an element, or undefined out of range).
pub fn never_big(e: &Expression, names: &Names) -> bool {
    match e {
        Expression::ParenthesizedExpression(p) => never_big(&p.expression, names),
        Expression::ComputedMemberExpression(m) => {
            !m.optional && matches!(&m.object, Expression::Identifier(id) if (names.view)(id)) && is_num(&m.expression, names)
        }
        e => is_num(e, names),
    }
}

/// Whether assigning target `t` reads a number before `op=`: a numeric
/// binding or a typed array element.
fn num_target(t: &SimpleAssignmentTarget, names: &Names) -> bool {
    match t {
        SimpleAssignmentTarget::AssignmentTargetIdentifier(id) => (names.num)(id),
        SimpleAssignmentTarget::ComputedMemberExpression(m) => {
            matches!(&m.object, Expression::Identifier(id) if (names.view)(id)) && is_num(&m.expression, names)
        }
        _ => false,
    }
}

/// The Math functions compiled inline (codegen/typed.rs), which always give
/// numbers (if Math is changed, a replacement that doesn't traps). The
/// MATH_LIBM ones are direct calls to the runtime's (jsmath.c).
pub const MATH_INLINE: &[&str] = &[
    "sqrt", "floor", "ceil", "trunc", "round", "abs", "min", "max", "sign", "fround", "imul", "clz32", "sin", "cos", "tan",
    "asin", "acos", "atan", "atan2", "sinh", "cosh", "tanh", "asinh", "acosh", "atanh", "exp", "expm1", "log", "log1p",
    "log2", "log10", "cbrt",
];

/// The Math functions that are `double jsos_libm_<name>(double...)` in the
/// runtime, and how many arguments they take.
pub const MATH_LIBM: &[(&str, usize)] = &[
    ("sin", 1), ("cos", 1), ("tan", 1), ("asin", 1), ("acos", 1), ("atan", 1), ("atan2", 2), ("sinh", 1), ("cosh", 1),
    ("tanh", 1), ("asinh", 1), ("acosh", 1), ("atanh", 1), ("exp", 1), ("expm1", 1), ("log", 1), ("log1p", 1),
    ("log2", 1), ("log10", 1), ("cbrt", 1),
];

/// `Math.name(...)` with one of MATH_INLINE and no spread: the `Math`
/// reference and the name.
pub fn math_call<'c, 'a>(c: &'c CallExpression<'a>) -> Option<(&'c IdentifierReference<'a>, &'c str)> {
    let Expression::StaticMemberExpression(m) = &c.callee else { return None };
    let Expression::Identifier(math) = &m.object else { return None };
    let name = m.property.name.as_str();
    let plain = !c.optional && !m.optional && !c.arguments.iter().any(|a| matches!(a, Argument::SpreadElement(_)));
    (math.name == "Math" && plain && MATH_INLINE.contains(&name)).then_some((math, name))
}

/// Whether `e` always evaluates to a number when the identifiers `names.num`
/// accepts do.
pub fn is_num(e: &Expression, names: &Names) -> bool {
    let num = names;
    match e {
        Expression::NumericLiteral(_) => true,
        Expression::ParenthesizedExpression(p) => is_num(&p.expression, num),
        Expression::Identifier(id) => (names.num)(id),
        Expression::UnaryExpression(u) => match u.operator {
            UnaryOperator::UnaryPlus => true,
            UnaryOperator::UnaryNegation | UnaryOperator::BitwiseNot => never_big(&u.argument, num),
            _ => false,
        },
        Expression::BinaryExpression(b) => match b.operator {
            BinaryOperator::Addition => is_num(&b.left, num) && is_num(&b.right, num),
            BinaryOperator::ShiftRightZeroFill => true,
            op => always_number(op) && (never_big(&b.left, num) || never_big(&b.right, num)),
        },
        Expression::UpdateExpression(u) => num_target(&u.argument, num),
        Expression::AssignmentExpression(a) => match a.operator {
            AssignmentOperator::Assign
            | AssignmentOperator::LogicalAnd
            | AssignmentOperator::LogicalOr
            | AssignmentOperator::LogicalNullish => is_num(&a.right, num),
            AssignmentOperator::Addition => match &a.left {
                AssignmentTarget::AssignmentTargetIdentifier(id) => (names.num)(id) && is_num(&a.right, num),
                _ => false,
            },
            AssignmentOperator::ShiftRightZeroFill => true,
            _ => never_big(&a.right, num) || a.left.as_simple_assignment_target().is_some_and(|t| num_target(t, num)),
        },
        Expression::SequenceExpression(s) => s.expressions.last().is_some_and(|e| is_num(e, num)),
        Expression::ConditionalExpression(c) => is_num(&c.consequent, num) && is_num(&c.alternate, num),
        Expression::CallExpression(c) => math_call(c).is_some_and(|(math, _)| (names.global)(math)),
        _ => false,
    }
}

/// Binary operators whose result is a number unless both operands are BigInts.
pub fn always_number(op: BinaryOperator) -> bool {
    matches!(
        op,
        BinaryOperator::Subtraction
            | BinaryOperator::Multiplication
            | BinaryOperator::Division
            | BinaryOperator::Remainder
            | BinaryOperator::Exponential
            | BinaryOperator::BitwiseAnd
            | BinaryOperator::BitwiseOR
            | BinaryOperator::BitwiseXOR
            | BinaryOperator::ShiftLeft
            | BinaryOperator::ShiftRight
            | BinaryOperator::ShiftRightZeroFill
    )
}

/// What `numeric_bindings` finds: the declarations (spans of their binding
/// identifiers) of the numeric bindings, and for the numeric `let`s whose
/// values are always integers within known bounds, those bounds.
pub struct Numeric {
    pub spans: HashSet<Span>,
    pub ranges: HashMap<Span, (i64, i64)>,
}

/// The declarations (spans of their binding identifiers) of the numeric
/// bindings in a function's own code, which `visit` walks (its parameters
/// and body, or the top-level statements). `excluded`: bindings that are
/// boxed, volatile or module globals. `assumed`: parameters known to be
/// numbers (in a copy of the function that only runs when they are).
pub fn numeric_bindings(
    visit: &dyn Fn(&mut dyn VisitDyn),
    excluded: &dyn Fn(SymbolId) -> bool,
    assumed: &HashSet<SymbolId>,
    views: &HashSet<SymbolId>,
    scoping: &Scoping,
) -> Numeric {
    // Pass 1: candidates, and bindings some other form rules out.
    let mut scan = Scan { scoping, phase: Phase::Collect, declared: HashMap::new(), bad: HashSet::new(), assumed, lets: HashSet::new(), views: views.clone() };
    visit(&mut scan);
    let views = std::mem::take(&mut scan.views);
    let declared = std::mem::take(&mut scan.declared);
    let mut num: HashSet<SymbolId> = declared
        .keys()
        .filter(|sym| !scan.bad.contains(sym) && !excluded(**sym))
        .copied()
        .chain(assumed.iter().copied())
        .collect();
    // Pass 2..: drop bindings with a non-numeric initialiser or assignment.
    loop {
        let mut check = Scan { scoping, phase: Phase::Check(num.clone()), declared: HashMap::new(), bad: HashSet::new(), assumed, lets: HashSet::new(), views: views.clone() };
        visit(&mut check);
        let before = num.len();
        num.retain(|s| !check.bad.contains(s));
        if num.len() == before {
            break;
        }
    }
    let ranges = int_ranges(visit, &num, scan.lets, scoping)
        .into_iter()
        .filter_map(|(sym, r)| declared.get(&sym).map(|d| (*d, r)))
        .collect();
    Numeric { spans: num.iter().filter_map(|s| declared.get(s).copied()).collect(), ranges }
}

// ---------------------------------------------------------------- integer ranges
//
// Bounds for numeric `let`s that only ever hold integers (SpiderMonkey's
// range analysis, in small): every initialiser, assignment, `x op= e`,
// `x++` and `x--` is evaluated over ranges, starting from no values at all,
// until nothing changes. A binding whose range has grown 8 times (a counter
// in an open loop) gets none: without deoptimisation nothing may
// assume it stops. Ranges stay within ±2^53 and never include -0, so an
// integer in them is exactly the double JS computes.

#[derive(Clone, Copy, PartialEq, Debug)]
enum R {
    /// No values yet.
    Bot,
    Int(i64, i64),
    /// Anything (or not an integer).
    Top,
}

const EXACT: i128 = 1 << 53;
const I32: R = R::Int(i32::MIN as i64, i32::MAX as i64);

impl R {
    fn join(self, o: R) -> R {
        match (self, o) {
            (R::Bot, x) | (x, R::Bot) => x,
            (R::Int(a, b), R::Int(c, d)) => R::Int(a.min(c), b.max(d)),
            _ => R::Top,
        }
    }
}

fn exact(lo: i128, hi: i128) -> R {
    if lo >= -EXACT && hi <= EXACT { R::Int(lo as i64, hi as i64) } else { R::Top }
}

/// The range of `e`'s values, with `env` for the bindings being bounded.
fn range(e: &Expression, env: &dyn Fn(&IdentifierReference) -> R) -> R {
    let both = |a: R, b: R, f: &dyn Fn(i128, i128, i128, i128) -> R| match (a, b) {
        (R::Top, _) | (_, R::Top) => R::Top,
        (R::Bot, _) | (_, R::Bot) => R::Bot,
        (R::Int(a, b), R::Int(c, d)) => f(a as i128, b as i128, c as i128, d as i128),
    };
    match e {
        Expression::NumericLiteral(n) => {
            let x = n.value;
            if x.fract() == 0.0 && (x.abs() as i128) <= EXACT && !(x == 0.0 && x.is_sign_negative()) {
                R::Int(x as i64, x as i64)
            } else {
                R::Top
            }
        }
        Expression::ParenthesizedExpression(p) => range(&p.expression, env),
        Expression::Identifier(id) => env(id),
        Expression::SequenceExpression(s) => s.expressions.last().map_or(R::Top, |e| range(e, env)),
        Expression::ConditionalExpression(c) => range(&c.consequent, env).join(range(&c.alternate, env)),
        Expression::UnaryExpression(u) => match u.operator {
            UnaryOperator::UnaryPlus => range(&u.argument, env),
            UnaryOperator::BitwiseNot => I32,
            // -x is -0 when x can be 0.
            UnaryOperator::UnaryNegation => match range(&u.argument, env) {
                R::Int(a, b) if a > 0 || b < 0 => R::Int(-b, -a),
                R::Bot => R::Bot,
                _ => R::Top,
            },
            _ => R::Top,
        },
        Expression::BinaryExpression(b) => {
            let (l, r) = (range(&b.left, env), range(&b.right, env));
            let count = || match strip(&b.right) {
                Expression::NumericLiteral(n) if n.value.fract() == 0.0 => Some(((n.value as i64) & 31) as u32),
                _ => None,
            };
            match b.operator {
                BinaryOperator::Addition => both(l, r, &|a, b, c, d| exact(a + c, b + d)),
                BinaryOperator::Subtraction => both(l, r, &|a, b, c, d| exact(a - d, b - c)),
                BinaryOperator::Multiplication => both(l, r, &|a, b, c, d| {
                    // 0 times a negative number is -0.
                    if (a <= 0 && b >= 0 && c < 0) || (c <= 0 && d >= 0 && a < 0) {
                        return R::Top;
                    }
                    let p = [a * c, a * d, b * c, b * d];
                    exact(*p.iter().min().unwrap(), *p.iter().max().unwrap())
                }),
                BinaryOperator::Remainder => both(l, r, &|a, b, c, d| {
                    if a >= 0 && c > 0 { R::Int(0, b.min(d - 1) as i64) } else { R::Top }
                }),
                BinaryOperator::BitwiseAnd => {
                    let bound = |x: R| match x {
                        R::Int(a, b) if a >= 0 && b <= i32::MAX as i64 => Some(b),
                        _ => None,
                    };
                    match (bound(l), bound(r)) {
                        (Some(a), Some(b)) => R::Int(0, a.min(b)),
                        (Some(a), None) | (None, Some(a)) => R::Int(0, a),
                        _ => I32,
                    }
                }
                BinaryOperator::BitwiseOR | BinaryOperator::BitwiseXOR | BinaryOperator::ShiftLeft => I32,
                BinaryOperator::ShiftRight => match count() {
                    Some(n) => R::Int((i32::MIN >> n) as i64, (i32::MAX >> n) as i64),
                    None => I32,
                },
                BinaryOperator::ShiftRightZeroFill => R::Int(0, (u32::MAX >> count().unwrap_or(0)) as i64),
                _ => R::Top,
            }
        }
        Expression::CallExpression(c) => match math_call(c) {
            Some((_, "imul")) => I32,
            Some((_, "clz32")) => R::Int(0, 32),
            _ => R::Top,
        },
        _ => R::Top,
    }
}

fn strip<'e, 'a>(mut e: &'e Expression<'a>) -> &'e Expression<'a> {
    while let Expression::ParenthesizedExpression(p) = e {
        e = &p.expression;
    }
    e
}

/// Bounds for the numeric bindings `num` that are `let`s (`lets`).
fn int_ranges(
    visit: &dyn Fn(&mut dyn VisitDyn),
    num: &HashSet<SymbolId>,
    lets: HashSet<SymbolId>,
    scoping: &Scoping,
) -> HashMap<SymbolId, (i64, i64)> {
    let targets: HashSet<SymbolId> = lets.intersection(num).copied().collect();
    if targets.is_empty() {
        return HashMap::new();
    }
    // Consts bound too (their single value), as lets read them.
    let mut env: HashMap<SymbolId, R> = num.iter().map(|s| (*s, R::Bot)).collect();
    let mut changes: HashMap<SymbolId, u32> = HashMap::new();
    for _ in 0..20 {
        let mut ranges = Ranges { scoping, env: &env, new: HashMap::new(), num };
        visit(&mut ranges);
        let new = ranges.new;
        let mut changed = false;
        for (s, old) in env.clone() {
            let mut r = new.get(&s).copied().unwrap_or(R::Top);
            if r != old {
                let n = changes.entry(s).or_insert(0);
                *n += 1;
                // Still growing: no bound it can be trusted to keep.
                if *n > 8 {
                    r = R::Top;
                }
                if r != old {
                    env.insert(s, r);
                    changed = true;
                }
            }
        }
        if !changed {
            break;
        }
    }
    targets
        .into_iter()
        .filter_map(|s| match env.get(&s) {
            Some(R::Int(a, b)) => Some((s, (*a, *b))),
            _ => None,
        })
        .collect()
}

/// One round of `int_ranges`: every definition of the bindings, over `env`.
struct Ranges<'s> {
    scoping: &'s Scoping,
    env: &'s HashMap<SymbolId, R>,
    new: HashMap<SymbolId, R>,
    num: &'s HashSet<SymbolId>,
}

impl Ranges<'_> {
    fn symbol(&self, id: &IdentifierReference) -> Option<SymbolId> {
        self.scoping.get_reference(id.reference_id()).symbol_id()
    }
    fn lookup(&self, id: &IdentifierReference) -> R {
        self.symbol(id).and_then(|s| self.env.get(&s).copied()).unwrap_or(R::Top)
    }
    fn define(&mut self, sym: SymbolId, r: R) {
        let e = self.new.entry(sym).or_insert(R::Bot);
        *e = e.join(r);
    }
}

impl VisitDyn for Ranges<'_> {
    fn statements(&mut self, stmts: &[Statement]) {
        for s in stmts {
            self.visit_statement(s);
        }
    }
    fn params(&mut self, p: &FormalParameters) {
        self.visit_formal_parameters(p);
    }
    fn body(&mut self, b: &FunctionBody) {
        self.visit_function_body(b);
    }
    fn expression(&mut self, e: &Expression) {
        self.visit_expression(e);
    }
}

impl<'a> Visit<'a> for Ranges<'_> {
    fn visit_variable_declarator(&mut self, d: &VariableDeclarator<'a>) {
        if let (BindingPattern::BindingIdentifier(id), Some(init)) = (&d.id, &d.init) {
            if self.num.contains(&id.symbol_id()) {
                let r = range(init, &|i| self.lookup(i));
                self.define(id.symbol_id(), r);
            }
        }
        walk::walk_variable_declarator(self, d);
    }

    fn visit_assignment_expression(&mut self, a: &AssignmentExpression<'a>) {
        if let AssignmentTarget::AssignmentTargetIdentifier(id) = &a.left {
            if let Some(sym) = self.symbol(id).filter(|s| self.num.contains(s)) {
                let rhs = range(&a.right, &|i| self.lookup(i));
                let old = self.lookup(id);
                let r = match a.operator {
                    AssignmentOperator::Assign => rhs,
                    AssignmentOperator::LogicalAnd | AssignmentOperator::LogicalOr | AssignmentOperator::LogicalNullish => {
                        old.join(rhs)
                    }
                    op => match op.to_binary_operator() {
                        // x op= e is x op e, with x as it is.
                        Some(bop) => binary_range(bop, old, rhs, &a.right),
                        None => R::Top,
                    },
                };
                self.define(sym, r);
            }
        }
        walk::walk_assignment_expression(self, a);
    }

    fn visit_update_expression(&mut self, u: &UpdateExpression<'a>) {
        if let SimpleAssignmentTarget::AssignmentTargetIdentifier(id) = &u.argument {
            if let Some(sym) = self.symbol(id).filter(|s| self.num.contains(s)) {
                let d = if u.operator == oxc_syntax::operator::UpdateOperator::Increment { 1 } else { -1 };
                let r = match self.lookup(id) {
                    R::Int(a, b) => exact(a as i128 + d, b as i128 + d),
                    x => x,
                };
                self.define(sym, r);
            }
        }
        walk::walk_update_expression(self, u);
    }

    fn visit_function(&mut self, _: &Function<'a>, _: ScopeFlags) {}
    fn visit_arrow_function_expression(&mut self, _: &ArrowFunctionExpression<'a>) {}
}

/// `l op r` over ranges (for `x op= e`), where `right` is r's expression.
fn binary_range(op: BinaryOperator, l: R, r: R, right: &Expression) -> R {
    // The cases of `range` for binary expressions, on two ranges.
    let both = |f: &dyn Fn(i128, i128, i128, i128) -> R| match (l, r) {
        (R::Top, _) | (_, R::Top) => R::Top,
        (R::Bot, _) | (_, R::Bot) => R::Bot,
        (R::Int(a, b), R::Int(c, d)) => f(a as i128, b as i128, c as i128, d as i128),
    };
    let count = match strip(right) {
        Expression::NumericLiteral(n) if n.value.fract() == 0.0 => Some(((n.value as i64) & 31) as u32),
        _ => None,
    };
    match op {
        BinaryOperator::Addition => both(&|a, b, c, d| exact(a + c, b + d)),
        BinaryOperator::Subtraction => both(&|a, b, c, d| exact(a - d, b - c)),
        BinaryOperator::Multiplication => both(&|a, b, c, d| {
            if (a <= 0 && b >= 0 && c < 0) || (c <= 0 && d >= 0 && a < 0) {
                return R::Top;
            }
            let p = [a * c, a * d, b * c, b * d];
            exact(*p.iter().min().unwrap(), *p.iter().max().unwrap())
        }),
        BinaryOperator::Remainder => both(&|a, b, c, d| if a >= 0 && c > 0 { R::Int(0, b.min(d - 1) as i64) } else { R::Top }),
        BinaryOperator::BitwiseAnd => {
            let bound = |x: R| match x {
                R::Int(a, b) if a >= 0 && b <= i32::MAX as i64 => Some(b),
                _ => None,
            };
            match (bound(l), bound(r)) {
                (Some(a), Some(b)) => R::Int(0, a.min(b)),
                (Some(a), None) | (None, Some(a)) => R::Int(0, a),
                _ => I32,
            }
        }
        BinaryOperator::BitwiseOR | BinaryOperator::BitwiseXOR | BinaryOperator::ShiftLeft => I32,
        BinaryOperator::ShiftRight => match count {
            Some(n) => R::Int((i32::MIN >> n) as i64, (i32::MAX >> n) as i64),
            None => I32,
        },
        BinaryOperator::ShiftRightZeroFill => R::Int(0, (u32::MAX >> count.unwrap_or(0)) as i64),
        _ => R::Top,
    }
}

/// Object-safe access to a `Visit` implementation, so callers can walk
/// whatever code they have (a function or a program) with a `Scan`.
pub trait VisitDyn {
    fn statements(&mut self, stmts: &[Statement]);
    fn params(&mut self, p: &FormalParameters);
    fn body(&mut self, b: &FunctionBody);
    fn expression(&mut self, e: &Expression);
}

impl VisitDyn for Scan<'_> {
    fn statements(&mut self, stmts: &[Statement]) {
        for s in stmts {
            self.visit_statement(s);
        }
    }
    fn params(&mut self, p: &FormalParameters) {
        self.visit_formal_parameters(p);
    }
    fn body(&mut self, b: &FunctionBody) {
        self.visit_function_body(b);
    }
    fn expression(&mut self, e: &Expression) {
        self.visit_expression(e);
    }
}

enum Phase {
    Collect,
    Check(HashSet<SymbolId>),
}

pub struct Scan<'s> {
    scoping: &'s Scoping,
    phase: Phase,
    /// Candidate bindings and their declarations.
    declared: HashMap<SymbolId, Span>,
    /// Bindings ruled out.
    bad: HashSet<SymbolId>,
    assumed: &'s HashSet<SymbolId>,
    /// The candidates declared with `let`.
    lets: HashSet<SymbolId>,
    /// Bindings that always hold a typed array: `const a = new Uint8Array(...)`
    /// (found while collecting), and the parameters codegen made views.
    views: HashSet<SymbolId>,
}

impl Scan<'_> {
    fn symbol(&self, id: &IdentifierReference) -> Option<SymbolId> {
        self.scoping.get_reference(id.reference_id()).symbol_id()
    }

    /// In the check phase, rule out `sym` unless `ok` holds.
    fn require(&mut self, sym: Option<SymbolId>, ok: impl FnOnce(&Names) -> bool) {
        let (Phase::Check(num), Some(sym)) = (&self.phase, sym) else { return };
        let names = Names {
            num: &|id| self.symbol(id).is_some_and(|s| num.contains(&s)),
            global: &|id| self.symbol(id).is_none(),
            view: &|id| self.symbol(id).is_some_and(|s| self.views.contains(&s)),
        };
        if num.contains(&sym) && !ok(&names) {
            self.bad.insert(sym);
        }
    }

    fn rule_out(&mut self, id: &IdentifierReference) {
        if let Some(s) = self.symbol(id) {
            self.bad.insert(s);
        }
    }
}

impl<'a> Visit<'a> for Scan<'_> {
    /// `var`s start out undefined (hoisted), so they never qualify.
    fn visit_variable_declaration(&mut self, d: &VariableDeclaration<'a>) {
        if d.kind == VariableDeclarationKind::Var {
            for decl in &d.declarations {
                self.visit_binding_pattern(&decl.id);
                if let Some(init) = &decl.init {
                    self.visit_expression(init);
                }
            }
        } else {
            if let (VariableDeclarationKind::Let, Phase::Collect) = (d.kind, &self.phase) {
                for decl in &d.declarations {
                    if let BindingPattern::BindingIdentifier(id) = &decl.id {
                        self.lets.insert(id.symbol_id());
                    }
                }
            }
            if let (VariableDeclarationKind::Const, Phase::Collect) = (d.kind, &self.phase) {
                for decl in &d.declarations {
                    if let (BindingPattern::BindingIdentifier(id), Some(Expression::NewExpression(n))) = (&decl.id, &decl.init) {
                        if let Expression::Identifier(c) = &n.callee {
                            if TA_NAMES.contains(&c.name.as_str()) && self.symbol(c).is_none() {
                                self.views.insert(id.symbol_id());
                            }
                        }
                    }
                }
            }
            walk::walk_variable_declaration(self, d);
        }
    }

    fn visit_variable_declarator(&mut self, d: &VariableDeclarator<'a>) {
        match (&d.id, &d.init) {
            (BindingPattern::BindingIdentifier(id), Some(init)) => {
                let sym = id.symbol_id();
                if let Phase::Collect = self.phase {
                    self.declared.insert(sym, id.span);
                }
                self.require(Some(sym), |num| is_num(init, num));
                self.visit_expression(init);
            }
            _ => walk::walk_variable_declarator(self, d),
        }
    }

    /// Any other binding (parameters, patterns, functions, classes, catch
    /// parameters, `for-in`/`for-of` heads, `let x;`).
    fn visit_binding_identifier(&mut self, id: &BindingIdentifier<'a>) {
        if !self.assumed.contains(&id.symbol_id()) {
            self.bad.insert(id.symbol_id());
        }
    }

    fn visit_assignment_expression(&mut self, a: &AssignmentExpression<'a>) {
        if let AssignmentTarget::AssignmentTargetIdentifier(id) = &a.left {
            let (op, right) = (a.operator, &a.right);
            self.require(self.symbol(id), |num| match op {
                AssignmentOperator::Assign
                | AssignmentOperator::Addition
                | AssignmentOperator::LogicalAnd
                | AssignmentOperator::LogicalOr
                | AssignmentOperator::LogicalNullish => is_num(right, num),
                _ => true,
            });
            self.visit_expression(&a.right);
        } else {
            walk::walk_assignment_expression(self, a);
        }
    }

    fn visit_update_expression(&mut self, u: &UpdateExpression<'a>) {
        if !matches!(&u.argument, SimpleAssignmentTarget::AssignmentTargetIdentifier(_)) {
            walk::walk_update_expression(self, u);
        }
    }

    /// Identifiers assigned some other way: destructuring, `for (x of ...)`.
    fn visit_simple_assignment_target(&mut self, t: &SimpleAssignmentTarget<'a>) {
        if let SimpleAssignmentTarget::AssignmentTargetIdentifier(id) = t {
            self.rule_out(id);
        }
        walk::walk_simple_assignment_target(self, t);
    }

    fn visit_assignment_target_property_identifier(&mut self, p: &AssignmentTargetPropertyIdentifier<'a>) {
        self.rule_out(&p.binding);
        walk::walk_assignment_target_property_identifier(self, p);
    }

    // Nested functions have their own bindings; what they refer to of ours
    // is boxed (excluded).
    fn visit_function(&mut self, f: &Function<'a>, _: ScopeFlags) {
        if let Some(id) = &f.id {
            self.bad.insert(id.symbol_id());
        }
    }

    fn visit_arrow_function_expression(&mut self, _: &ArrowFunctionExpression<'a>) {}
}
