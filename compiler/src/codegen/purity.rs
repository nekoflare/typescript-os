//! Loops that can't run user code, so Math stays as it is while they run.
//!
//! Inline `Math.*` calls are guarded by `jsos_math_pristine` (cleared when
//! anything changes the Math object), with a generic call for when it isn't.
//! Those guards keep pixel loops from being vectorised: a call in the loop,
//! even one never taken, and the flag reloaded every iteration. A loop that
//! evaluates nothing that could run JavaScript (no getters, no `valueOf`, no
//! calls but inline Math and top-level functions that are pure too)
//! can't change Math, so checking the flag once before it is enough: it is
//! compiled twice, and the copy for a pristine Math has no guards
//! (`FnCtx::math_unguarded`).
//!
//! Pure here means: literals; reading and writing locals; operators whose
//! operands are primitives (an object operand could run `valueOf`), where a
//! primitive is a literal, a binding the numeric analysis found holds
//! numbers, a typed array element, or what an operator gives; typed array
//! views indexed by primitives (stores of primitives); `Math.*` calls of
//! primitives; and calls of top-level functions (never reassigned, of the
//! shape inlining needs) whose bodies are pure with the parameters given
//! primitives taken as numbers.

use std::cell::{Cell, RefCell};

use super::*;
use crate::numeric::math_call;

/// How deep the calls of pure functions are followed.
const MAX_DEPTH: usize = 3;

struct Purity<'p> {
    /// Bindings known to hold primitives.
    num: &'p dyn Fn(&IdentifierReference) -> bool,
    /// Bindings holding a typed array with a view (indexing is pure).
    view: &'p dyn Fn(&IdentifierReference) -> bool,
    /// `Math` is the global one.
    global: &'p dyn Fn(&IdentifierReference) -> bool,
    /// Whether a call of something other than Math is pure.
    call: &'p dyn Fn(&CallExpression, &Purity) -> bool,
    /// Whether such a call gives a primitive.
    call_prim: &'p dyn Fn(&CallExpression, &Purity) -> bool,
    /// An inline Math call was seen.
    math: Cell<bool>,
    /// The binding a reference is to.
    sym: &'p dyn Fn(&IdentifierReference) -> Option<SymbolId>,
    /// Locals of the loop taken to hold primitives (see `math_pure_loop`),
    /// and those found to get something else.
    cands: HashSet<SymbolId>,
    bad: RefCell<HashSet<SymbolId>>,
}

impl Purity<'_> {
    fn ident_prim(&self, id: &IdentifierReference) -> bool {
        (self.num)(id) || (self.sym)(id).is_some_and(|s| self.cands.contains(&s))
    }

    fn view_index(&self, m: &ComputedMemberExpression) -> bool {
        matches!(&m.object, Expression::Identifier(id) if (self.view)(id)) && self.expr(&m.expression) && self.prim(&m.expression)
    }

    /// e gives a primitive (assuming it is pure).
    fn prim(&self, e: &Expression) -> bool {
        match e {
            Expression::NumericLiteral(_) | Expression::StringLiteral(_) | Expression::BooleanLiteral(_) | Expression::NullLiteral(_) => true,
            Expression::ParenthesizedExpression(p) => self.prim(&p.expression),
            Expression::Identifier(id) => (self.num)(id) || id.name == "undefined" || (self.sym)(id).is_some_and(|s| self.cands.contains(&s)),
            Expression::ComputedMemberExpression(m) => matches!(&m.object, Expression::Identifier(id) if (self.view)(id)),
            Expression::UnaryExpression(u) => u.operator != UnaryOperator::Delete,
            Expression::BinaryExpression(b) => b.operator != BinaryOperator::Addition || (self.prim(&b.left) && self.prim(&b.right)),
            Expression::LogicalExpression(l) => self.prim(&l.left) && self.prim(&l.right),
            Expression::ConditionalExpression(c) => self.prim(&c.consequent) && self.prim(&c.alternate),
            Expression::UpdateExpression(_) => true,
            Expression::AssignmentExpression(a) => a.operator != AssignmentOperator::Assign || self.prim(&a.right),
            Expression::SequenceExpression(s) => s.expressions.last().is_some_and(|e| self.prim(e)),
            Expression::CallExpression(c) => math_call(c).is_some_and(|(m, _)| (self.global)(m)) || (self.call_prim)(c, self),
            _ => false,
        }
    }

    /// Every `return` in the statements gives a primitive (falling off the
    /// end gives undefined, one too).
    fn returns_prim(&self, s: &Statement) -> bool {
        match s {
            Statement::ReturnStatement(r) => r.argument.as_ref().is_none_or(|e| self.prim(e)),
            Statement::BlockStatement(b) => b.body.iter().all(|s| self.returns_prim(s)),
            Statement::IfStatement(i) => self.returns_prim(&i.consequent) && i.alternate.as_ref().is_none_or(|s| self.returns_prim(s)),
            Statement::ForStatement(f) => self.returns_prim(&f.body),
            Statement::WhileStatement(w) => self.returns_prim(&w.body),
            _ => true,
        }
    }

    /// Evaluating e runs no JavaScript.
    fn expr(&self, e: &Expression) -> bool {
        match e {
            Expression::NumericLiteral(_)
            | Expression::StringLiteral(_)
            | Expression::BooleanLiteral(_)
            | Expression::NullLiteral(_)
            | Expression::Identifier(_) => true,
            Expression::ParenthesizedExpression(p) => self.expr(&p.expression),
            Expression::UnaryExpression(u) => {
                self.expr(&u.argument)
                    && match u.operator {
                        UnaryOperator::LogicalNot | UnaryOperator::Void | UnaryOperator::Typeof => true,
                        UnaryOperator::Delete => false,
                        _ => self.prim(&u.argument),
                    }
            }
            Expression::BinaryExpression(b) => {
                self.expr(&b.left)
                    && self.expr(&b.right)
                    && match b.operator {
                        BinaryOperator::StrictEquality | BinaryOperator::StrictInequality => true,
                        BinaryOperator::In | BinaryOperator::Instanceof => false,
                        _ => self.prim(&b.left) && self.prim(&b.right),
                    }
            }
            Expression::LogicalExpression(l) => self.expr(&l.left) && self.expr(&l.right),
            Expression::ConditionalExpression(c) => self.expr(&c.test) && self.expr(&c.consequent) && self.expr(&c.alternate),
            Expression::SequenceExpression(s) => s.expressions.iter().all(|e| self.expr(e)),
            Expression::ComputedMemberExpression(m) => self.view_index(m),
            Expression::UpdateExpression(u) => match &u.argument {
                SimpleAssignmentTarget::AssignmentTargetIdentifier(id) => self.ident_prim(id),
                SimpleAssignmentTarget::ComputedMemberExpression(m) => self.view_index(m),
                _ => false,
            },
            Expression::AssignmentExpression(a) => {
                let simple = matches!(
                    a.operator,
                    AssignmentOperator::Assign | AssignmentOperator::LogicalAnd | AssignmentOperator::LogicalOr | AssignmentOperator::LogicalNullish
                );
                if let AssignmentTarget::AssignmentTargetIdentifier(id) = &a.left {
                    if let Some(s) = (self.sym)(id) {
                        if self.cands.contains(&s) && a.operator == AssignmentOperator::Assign && !self.prim(&a.right) {
                            self.bad.borrow_mut().insert(s);
                        }
                    }
                }
                self.expr(&a.right)
                    && match &a.left {
                        AssignmentTarget::AssignmentTargetIdentifier(id) => simple || (self.ident_prim(id) && self.prim(&a.right)),
                        // Typed array stores convert the value with ToNumber.
                        AssignmentTarget::ComputedMemberExpression(m) => self.view_index(m) && self.prim(&a.right),
                        _ => false,
                    }
            }
            Expression::CallExpression(c) => {
                if c.optional || c.arguments.iter().any(|a| matches!(a, Argument::SpreadElement(_))) {
                    return false;
                }
                if let Some((m, _)) = math_call(c) {
                    if (self.global)(m) {
                        self.math.set(true);
                        return c.arguments.iter().all(|a| self.expr(a.to_expression()) && self.prim(a.to_expression()));
                    }
                }
                c.arguments.iter().all(|a| self.expr(a.to_expression())) && (self.call)(c, self)
            }
            _ => false,
        }
    }

    fn decl(&self, v: &VariableDeclaration) -> bool {
        v.kind != VariableDeclarationKind::Var
            && v.declarations.iter().all(|d| {
                let BindingPattern::BindingIdentifier(b) = &d.id else { return false };
                if let Some(e) = &d.init {
                    if self.cands.contains(&b.symbol_id()) && !self.prim(e) {
                        self.bad.borrow_mut().insert(b.symbol_id());
                    }
                }
                d.init.as_ref().is_none_or(|e| self.expr(e))
            })
    }

    fn stmt(&self, s: &Statement) -> bool {
        match s {
            Statement::ExpressionStatement(e) => self.expr(&e.expression),
            Statement::BlockStatement(b) => b.body.iter().all(|s| self.stmt(s)),
            Statement::IfStatement(i) => self.expr(&i.test) && self.stmt(&i.consequent) && i.alternate.as_ref().is_none_or(|s| self.stmt(s)),
            Statement::VariableDeclaration(v) => self.decl(v),
            Statement::ForStatement(f) => self.for_parts(f) && f.init.as_ref().is_none_or(|i| match i {
                ForStatementInit::VariableDeclaration(v) => self.decl(v),
                i => i.as_expression().is_some_and(|e| self.expr(e)),
            }),
            Statement::WhileStatement(w) => self.expr(&w.test) && self.stmt(&w.body),
            Statement::BreakStatement(_) | Statement::ContinueStatement(_) | Statement::EmptyStatement(_) => true,
            Statement::ReturnStatement(r) => r.argument.as_ref().is_none_or(|e| self.expr(e)),
            _ => false,
        }
    }

    /// A `for` loop's test, update and body (its head's declarations ran already).
    fn for_parts(&self, f: &ForStatement) -> bool {
        f.test.as_ref().is_none_or(|e| self.expr(e)) && f.update.as_ref().is_none_or(|e| self.expr(e)) && self.stmt(&f.body)
    }
}

impl<'s> Compiler<'s> {
    /// Whether `for` loop `s` (after its head's declarations) is pure and
    /// calls inline Math, so a copy without Math guards is worth having.
    pub(super) fn math_pure_loop(&self, cx: &FnCtx, s: &ForStatement) -> bool {
        let syms: HashSet<SymbolId> = cx.numeric.iter().filter_map(|sp| self.symbols.symbol(*sp)).collect();
        let sym_of = |id: &IdentifierReference| self.scoping.get_reference(id.reference_id()).symbol_id();
        let num = |id: &IdentifierReference| {
            sym_of(id).is_some_and(|s| syms.contains(&s))
                || cx.resolve(&id.name, id.span).is_some_and(|b| b.numeric && b.init == Init::Yes)
        };
        let view = |id: &IdentifierReference| cx.resolve(&id.name, id.span).is_some_and(|b| b.init == Init::Yes && b.view.is_some());
        let global = |id: &IdentifierReference| sym_of(id).is_none();
        let call = |c: &CallExpression, outer: &Purity| self.callee(c, outer, 1, &|p, body| body.statements.iter().all(|s| p.stmt(s)));
        let call_prim = |c: &CallExpression, outer: &Purity| self.callee(c, outer, 1, &|p, body| body.statements.iter().all(|s| p.returns_prim(s)));
        // The loop's own locals hold primitives unless one is given
        // something else: assume they all do, drop those that don't, again
        // until none is dropped.
        struct Locals(HashSet<SymbolId>);
        impl<'a> Visit<'a> for Locals {
            fn visit_binding_identifier(&mut self, b: &BindingIdentifier<'a>) {
                self.0.insert(b.symbol_id());
            }
        }
        let mut locals = Locals(HashSet::new());
        locals.visit_statement(&s.body);
        let mut cands = locals.0;
        loop {
            let p = Purity {
                num: &num,
                view: &view,
                global: &global,
                call: &call,
                call_prim: &call_prim,
                math: Cell::new(false),
                sym: &sym_of,
                cands: cands.clone(),
                bad: RefCell::new(HashSet::new()),
            };
            let pure = p.for_parts(s);
            let bad = p.bad.into_inner();
            if bad.is_empty() {
                return pure && p.math.get();
            }
            cands.retain(|s| !bad.contains(s));
        }
    }

    /// `ask` about the body of `c`'s callee, if it is an inlinable top-level
    /// function: its parameters given primitives taken as numbers, those
    /// given views as views (false otherwise, or too deep).
    fn callee(&self, c: &CallExpression, outer: &Purity, depth: usize, ask: &dyn Fn(&Purity, &FunctionBody) -> bool) -> bool {
        if depth > MAX_DEPTH {
            return false;
        }
        let Expression::Identifier(id) = &c.callee else { return false };
        let Some(sym) = self.scoping.get_reference(id.reference_id()).symbol_id() else { return false };
        // A top-level function nothing reassigns: the call reaches it,
        // inlined or not.
        if self.symbols.is_mutated(sym) {
            return false;
        }
        let Some(&f) = self.simple_functions.get(&sym) else { return false };
        // SAFETY: points into the parser's arena (see `Compiler::inlinable`).
        let f: &Function = unsafe { &*f };
        let Some(body) = &f.body else { return false };
        let mut prim_params = HashSet::new();
        let mut view_params = HashSet::new();
        for (i, p) in f.params.items.iter().enumerate() {
            let BindingPattern::BindingIdentifier(b) = &p.pattern else { return false };
            let Some(arg) = c.arguments.get(i).map(|a| a.to_expression()) else { continue };
            if self.symbols.is_mutated(b.symbol_id()) {
                continue;
            }
            if outer.prim(arg) {
                prim_params.insert(b.symbol_id());
            } else if let Expression::Identifier(a) = arg {
                if (outer.view)(a) {
                    view_params.insert(b.symbol_id());
                }
            }
        }
        let src = FnSrc::function(f, false);
        let numeric = numeric_fn(&src, &|s| self.excluded(s), &prim_params, &HashSet::new(), self.scoping);
        let syms: HashSet<SymbolId> = numeric.spans.iter().filter_map(|sp| self.symbols.symbol(*sp)).collect();
        let sym_of = |id: &IdentifierReference| self.scoping.get_reference(id.reference_id()).symbol_id();
        let num = |id: &IdentifierReference| sym_of(id).is_some_and(|s| prim_params.contains(&s) || syms.contains(&s));
        let view = |id: &IdentifierReference| sym_of(id).is_some_and(|s| view_params.contains(&s));
        let global = |id: &IdentifierReference| sym_of(id).is_none();
        let call = |c: &CallExpression, inner: &Purity| self.callee(c, inner, depth + 1, &|p, body| body.statements.iter().all(|s| p.stmt(s)));
        let call_prim =
            |c: &CallExpression, inner: &Purity| self.callee(c, inner, depth + 1, &|p, body| body.statements.iter().all(|s| p.returns_prim(s)));
        let p = Purity {
            num: &num,
            view: &view,
            global: &global,
            call: &call,
            call_prim: &call_prim,
            math: Cell::new(false),
            sym: &sym_of,
            cands: HashSet::new(),
            bad: RefCell::new(HashSet::new()),
        };
        let answer = ask(&p, body);
        if p.math.get() {
            outer.math.set(true);
        }
        answer
    }
}
