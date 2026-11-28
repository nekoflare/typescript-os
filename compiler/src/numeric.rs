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
//! JS has no BigInt here, so `-`, `*`, `/`, `%`, `**`, the bitwise operators,
//! unary `-`/`+`/`~` and `++`/`--` always give numbers (or throw).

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
}

/// The Math functions compiled inline (codegen/typed.rs), which always give
/// numbers (if Math is changed, a replacement that doesn't traps).
pub const MATH_INLINE: &[&str] =
    &["sqrt", "floor", "ceil", "trunc", "round", "abs", "min", "max", "sign", "fround", "imul", "clz32"];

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
        Expression::UnaryExpression(u) => {
            matches!(u.operator, UnaryOperator::UnaryNegation | UnaryOperator::UnaryPlus | UnaryOperator::BitwiseNot)
        }
        Expression::BinaryExpression(b) => match b.operator {
            BinaryOperator::Addition => is_num(&b.left, num) && is_num(&b.right, num),
            op => always_number(op),
        },
        Expression::UpdateExpression(_) => true,
        Expression::AssignmentExpression(a) => match a.operator {
            AssignmentOperator::Assign
            | AssignmentOperator::LogicalAnd
            | AssignmentOperator::LogicalOr
            | AssignmentOperator::LogicalNullish => is_num(&a.right, num),
            AssignmentOperator::Addition => match &a.left {
                AssignmentTarget::AssignmentTargetIdentifier(id) => (names.num)(id) && is_num(&a.right, num),
                _ => false,
            },
            _ => true,
        },
        Expression::SequenceExpression(s) => s.expressions.last().is_some_and(|e| is_num(e, num)),
        Expression::ConditionalExpression(c) => is_num(&c.consequent, num) && is_num(&c.alternate, num),
        Expression::CallExpression(c) => math_call(c).is_some_and(|(math, _)| (names.global)(math)),
        _ => false,
    }
}

/// Binary operators whose result is a number whatever the operands.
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

/// The declarations (spans of their binding identifiers) of the numeric
/// bindings in a function's own code, which `visit` walks (its parameters
/// and body, or the top-level statements). `excluded`: bindings that are
/// boxed, volatile or module globals. `assumed`: parameters known to be
/// numbers (in a copy of the function that only runs when they are).
pub fn numeric_bindings(
    visit: &dyn Fn(&mut dyn VisitDyn),
    excluded: &dyn Fn(SymbolId) -> bool,
    assumed: &HashSet<SymbolId>,
    scoping: &Scoping,
) -> HashSet<Span> {
    // Pass 1: candidates, and bindings some other form rules out.
    let mut scan = Scan { scoping, phase: Phase::Collect, declared: HashMap::new(), bad: HashSet::new(), assumed };
    visit(&mut scan);
    let declared = std::mem::take(&mut scan.declared);
    let mut num: HashSet<SymbolId> = declared
        .keys()
        .filter(|sym| !scan.bad.contains(sym) && !excluded(**sym))
        .copied()
        .chain(assumed.iter().copied())
        .collect();
    // Pass 2..: drop bindings with a non-numeric initialiser or assignment.
    loop {
        let mut check = Scan { scoping, phase: Phase::Check(num.clone()), declared: HashMap::new(), bad: HashSet::new(), assumed };
        visit(&mut check);
        let before = num.len();
        num.retain(|s| !check.bad.contains(s));
        if num.len() == before {
            return num.iter().filter_map(|s| declared.get(s).copied()).collect();
        }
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
