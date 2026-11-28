//! Which local variables of a function always hold numbers.
//!
//! Such a variable lives in a `double` stack slot instead of a boxed value,
//! and expressions built from numbers compute in doubles and int32s without
//! boxing in between (codegen's `texpr`). A name qualifies when, in the
//! function's own code:
//!
//! - every binding of it is a `let`/`const` of a plain identifier with
//!   an initialiser (no parameters, functions, classes, catch parameters,
//!   destructuring, `for-in`/`for-of` heads or `let x;`);
//! - every reference to it is inside a scope that declares it, so none of
//!   them can mean an outer or global binding of the same name;
//! - nested functions don't mention it and no `try` block assigns it (the
//!   caller passes those names as `excluded`: they are boxed or volatile);
//! - every initialiser and assignment is a numeric expression (`is_num`),
//!   assuming the same of the other names: the largest such set is found by
//!   removing names until nothing changes.
//!
//! JS has no BigInt here, so `-`, `*`, `/`, `%`, `**`, the bitwise operators,
//! unary `-`/`+`/`~` and `++`/`--` always give numbers (or throw).

use std::collections::HashSet;

use oxc_ast::ast::*;
use oxc_ast_visit::{walk, Visit};
use oxc_syntax::operator::{AssignmentOperator, BinaryOperator, UnaryOperator};
use oxc_syntax::scope::ScopeFlags;

/// Whether `e` always evaluates to a number when the names in `num` do.
pub fn is_num(e: &Expression, num: &dyn Fn(&str) -> bool) -> bool {
    match e {
        Expression::NumericLiteral(_) => true,
        Expression::ParenthesizedExpression(p) => is_num(&p.expression, num),
        Expression::Identifier(id) => num(&id.name),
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
                AssignmentTarget::AssignmentTargetIdentifier(id) => num(&id.name) && is_num(&a.right, num),
                _ => false,
            },
            _ => true,
        },
        Expression::SequenceExpression(s) => s.expressions.last().is_some_and(|e| is_num(e, num)),
        Expression::ConditionalExpression(c) => is_num(&c.consequent, num) && is_num(&c.alternate, num),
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

/// The numeric names of a function's own code, which `visit` walks (its
/// parameters and body, or the top-level statements). `excluded`: names that
/// are boxed, volatile or module globals.
pub fn numeric_names(visit: &dyn Fn(&mut dyn VisitDyn), excluded: &HashSet<String>) -> HashSet<String> {
    // Pass 1: candidates, and names that some other binding form or an
    // unscoped reference rules out.
    let mut scan = Scan { phase: Phase::Collect, ..Scan::default() };
    visit(&mut scan);
    let mut num: HashSet<String> = scan.declared.difference(&scan.bad).filter(|n| !excluded.contains(*n)).cloned().collect();
    // Pass 2..: drop names with a non-numeric initialiser or assignment.
    loop {
        let mut check = Scan { phase: Phase::Check(num.clone()), ..Scan::default() };
        visit(&mut check);
        let before = num.len();
        num.retain(|n| !check.bad.contains(n));
        if num.len() == before {
            return num;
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

impl VisitDyn for Scan {
    fn statements(&mut self, stmts: &[Statement]) {
        self.push_block(stmts);
        for s in stmts {
            self.visit_statement(s);
        }
        self.scopes.pop();
    }
    fn params(&mut self, p: &FormalParameters) {
        self.visit_formal_parameters(p);
    }
    fn body(&mut self, b: &FunctionBody) {
        self.statements(&b.statements);
    }
    fn expression(&mut self, e: &Expression) {
        self.visit_expression(e);
    }
}

#[derive(Default)]
enum Phase {
    #[default]
    Collect,
    Check(HashSet<String>),
}

#[derive(Default)]
pub struct Scan {
    phase: Phase,
    /// Names declared by candidate declarations.
    declared: HashSet<String>,
    /// Names ruled out.
    bad: HashSet<String>,
    /// Names each enclosing scope declares (lexical ones hoisted to their
    /// block, `var`s to the function).
    scopes: Vec<HashSet<String>>,
}

impl Scan {
    fn in_scope(&self, name: &str) -> bool {
        self.scopes.iter().any(|s| s.contains(name))
    }

    fn reference(&mut self, name: &str) {
        if let Phase::Collect = self.phase {
            if !self.in_scope(name) {
                self.bad.insert(name.to_string());
            }
        }
    }

    /// In the check phase, rule out `name` unless `ok` holds.
    fn require(&mut self, name: &str, ok: impl FnOnce(&dyn Fn(&str) -> bool) -> bool) {
        if let Phase::Check(num) = &self.phase {
            if num.contains(name) && !ok(&|n: &str| num.contains(n)) {
                self.bad.insert(name.to_string());
            }
        }
    }

    /// A scope for a block's statements: its lexical declarations, and (for
    /// a function body or the program) all `var`s, which are hoisted to it.
    fn push_block(&mut self, stmts: &[Statement]) {
        let mut names = HashSet::new();
        let top = self.scopes.is_empty();
        for s in stmts {
            declared_in(s, top, &mut names);
        }
        self.scopes.push(names);
    }
}

/// Names `s` declares in the scope it is directly in; `vars` also collects
/// the `var`s anywhere below it (not in nested functions).
fn declared_in(s: &Statement, vars: bool, out: &mut HashSet<String>) {
    match s {
        Statement::VariableDeclaration(d) if d.kind != VariableDeclarationKind::Var || vars => {
            let mut names = vec![];
            for decl in &d.declarations {
                binding_names(&decl.id, &mut names);
            }
            out.extend(names);
        }
        Statement::FunctionDeclaration(f) => out.extend(f.id.iter().map(|id| id.name.to_string())),
        Statement::ClassDeclaration(c) => out.extend(c.id.iter().map(|id| id.name.to_string())),
        _ => {}
    }
    if vars {
        struct Vars<'o>(&'o mut HashSet<String>);
        impl<'a> Visit<'a> for Vars<'_> {
            fn visit_variable_declaration(&mut self, d: &VariableDeclaration<'a>) {
                if d.kind == VariableDeclarationKind::Var {
                    let mut names = vec![];
                    for decl in &d.declarations {
                        binding_names(&decl.id, &mut names);
                    }
                    self.0.extend(names);
                }
                walk::walk_variable_declaration(self, d);
            }
            fn visit_function(&mut self, _: &Function<'a>, _: ScopeFlags) {}
            fn visit_arrow_function_expression(&mut self, _: &ArrowFunctionExpression<'a>) {}
        }
        Vars(out).visit_statement(s);
    }
}

fn binding_names(p: &BindingPattern, out: &mut Vec<String>) {
    struct Names<'o>(&'o mut Vec<String>);
    impl<'a> Visit<'a> for Names<'_> {
        fn visit_binding_identifier(&mut self, id: &BindingIdentifier<'a>) {
            self.0.push(id.name.to_string());
        }
    }
    Names(out).visit_binding_pattern(p);
}

impl<'a> Visit<'a> for Scan {
    fn visit_block_statement(&mut self, b: &BlockStatement<'a>) {
        VisitDyn::statements(self, &b.body);
    }

    fn visit_switch_statement(&mut self, s: &SwitchStatement<'a>) {
        self.visit_expression(&s.discriminant);
        let mut names = HashSet::new();
        for case in &s.cases {
            for st in &case.consequent {
                declared_in(st, false, &mut names);
            }
        }
        self.scopes.push(names);
        for case in &s.cases {
            self.visit_switch_case(case);
        }
        self.scopes.pop();
    }

    fn visit_for_statement(&mut self, f: &ForStatement<'a>) {
        let mut names = HashSet::new();
        if let Some(ForStatementInit::VariableDeclaration(d)) = &f.init {
            if d.kind != VariableDeclarationKind::Var {
                let mut v = vec![];
                d.declarations.iter().for_each(|decl| binding_names(&decl.id, &mut v));
                names.extend(v);
            }
        }
        self.scopes.push(names);
        walk::walk_for_statement(self, f);
        self.scopes.pop();
    }

    fn visit_for_in_statement(&mut self, f: &ForInStatement<'a>) {
        self.for_head(&f.left);
        walk::walk_for_in_statement(self, f);
        self.scopes.pop();
    }

    fn visit_for_of_statement(&mut self, f: &ForOfStatement<'a>) {
        self.for_head(&f.left);
        walk::walk_for_of_statement(self, f);
        self.scopes.pop();
    }

    fn visit_catch_clause(&mut self, c: &CatchClause<'a>) {
        let mut v = vec![];
        if let Some(p) = &c.param {
            binding_names(&p.pattern, &mut v);
        }
        self.bad.extend(v.iter().cloned());
        self.scopes.push(v.into_iter().collect());
        walk::walk_catch_clause(self, c);
        self.scopes.pop();
    }

    /// `var`s start out undefined (hoisted), so they never qualify.
    fn visit_variable_declaration(&mut self, d: &VariableDeclaration<'a>) {
        if d.kind == VariableDeclarationKind::Var {
            for decl in &d.declarations {
                let mut v = vec![];
                binding_names(&decl.id, &mut v);
                self.bad.extend(v);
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
                if let Phase::Collect = self.phase {
                    self.declared.insert(id.name.to_string());
                }
                self.require(&id.name, |num| is_num(init, num));
                self.visit_expression(init);
            }
            _ => walk::walk_variable_declarator(self, d),
        }
    }

    /// Any other binding (parameters, patterns, functions, classes, imports).
    fn visit_binding_identifier(&mut self, id: &BindingIdentifier<'a>) {
        self.bad.insert(id.name.to_string());
    }

    fn visit_identifier_reference(&mut self, id: &IdentifierReference<'a>) {
        self.reference(&id.name);
    }

    fn visit_assignment_expression(&mut self, a: &AssignmentExpression<'a>) {
        if let AssignmentTarget::AssignmentTargetIdentifier(id) = &a.left {
            self.reference(&id.name);
            let (op, right) = (a.operator, &a.right);
            self.require(&id.name, |num| match op {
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
        if let SimpleAssignmentTarget::AssignmentTargetIdentifier(id) = &u.argument {
            self.reference(&id.name);
        } else {
            walk::walk_update_expression(self, u);
        }
    }

    /// Identifiers assigned some other way: destructuring, `for (x of ...)`.
    fn visit_simple_assignment_target(&mut self, t: &SimpleAssignmentTarget<'a>) {
        if let SimpleAssignmentTarget::AssignmentTargetIdentifier(id) = t {
            self.bad.insert(id.name.to_string());
        }
        walk::walk_simple_assignment_target(self, t);
    }

    fn visit_assignment_target_property_identifier(&mut self, p: &AssignmentTargetPropertyIdentifier<'a>) {
        self.bad.insert(p.binding.name.to_string());
        walk::walk_assignment_target_property_identifier(self, p);
    }

    // Nested functions have their own bindings; what they mention of ours
    // is boxed (excluded). Their names are bindings here.
    fn visit_function(&mut self, f: &Function<'a>, _: ScopeFlags) {
        if let Some(id) = &f.id {
            self.bad.insert(id.name.to_string());
        }
    }

    fn visit_arrow_function_expression(&mut self, _: &ArrowFunctionExpression<'a>) {}
}

impl Scan {
    /// The scope of a `for-in`/`for-of` head; its declaration has no
    /// initialiser, so its names are ruled out by `visit_variable_declarator`.
    fn for_head(&mut self, left: &ForStatementLeft) {
        let mut names = HashSet::new();
        if let ForStatementLeft::VariableDeclaration(d) = left {
            if d.kind != VariableDeclarationKind::Var {
                let mut v = vec![];
                d.declarations.iter().for_each(|decl| binding_names(&decl.id, &mut v));
                self.bad.extend(v.iter().cloned());
                names.extend(v);
            }
        }
        self.scopes.push(names);
    }
}
