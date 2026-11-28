//! Facts about bindings that codegen decides per declaration, from
//! oxc_semantic's symbols and references:
//!
//! - captured: some nested function (or class field initialiser) refers to
//!   it, so it lives in a heap box the closure can share;
//! - volatile: a `try` or `catch` block of the function it belongs to
//!   assigns it, so its stack slot must be read from memory after a throw
//!   resumes at the `try` (see codegen's `try_stmt`);
//! - mutated: something assigns it (a top-level function that nothing
//!   assigns is called directly).
//!
//! Codegen asks by the span of a declaration's binding identifier, and finds
//! the binding an identifier refers to by the span of the reference (its
//! symbol); the bindings it makes up itself (`this`, `arguments`, a class's
//! home object) have no symbol and are still decided and found by name.

use std::collections::{HashMap, HashSet};

use oxc_ast::ast::*;
use oxc_ast_visit::{walk, Visit};
use oxc_semantic::Scoping;
use oxc_span::Span;
use oxc_syntax::scope::ScopeFlags;
use oxc_syntax::symbol::SymbolId;

#[derive(Default)]
pub struct Symbols {
    /// Every declaration of a symbol (a `var` may have several).
    declared: HashMap<Span, SymbolId>,
    /// What each identifier reference (by its span) refers to; `None`: no
    /// declaration (a global object property, or `arguments`).
    references: HashMap<Span, Option<SymbolId>>,
    captured: HashSet<SymbolId>,
    volatile: HashSet<SymbolId>,
    mutated: HashSet<SymbolId>,
}

impl Symbols {
    pub fn analyze(program: &Program, scoping: &Scoping) -> Symbols {
        let mut walk = Walk { scoping: Some(scoping), function: 0, next_function: 1, tries: vec![0], ..Walk::default() };
        walk.visit_program(program);
        let mut out = Symbols { declared: walk.declared, volatile: walk.volatile, references: walk.resolved, ..Symbols::default() };
        for (sym, function) in walk.references {
            if walk.home.get(&sym).is_some_and(|h| *h != function) {
                out.captured.insert(sym);
            }
        }
        for (sym, _) in out.declared.iter().map(|(s, y)| (*y, s)) {
            if scoping.get_resolved_reference_ids(sym).iter().any(|r| scoping.get_reference(*r).is_write()) {
                out.mutated.insert(sym);
            }
        }
        out
    }

    /// The symbol a declaration (its binding identifier's span) declares.
    pub fn symbol(&self, decl: Span) -> Option<SymbolId> {
        self.declared.get(&decl).copied()
    }

    /// What the identifier reference at `span` refers to: `Some(None)` if
    /// nothing declares it, `None` if there is no reference there.
    pub fn reference(&self, span: Span) -> Option<Option<SymbolId>> {
        self.references.get(&span).copied()
    }

    pub fn is_captured(&self, sym: SymbolId) -> bool {
        self.captured.contains(&sym)
    }

    pub fn is_volatile(&self, sym: SymbolId) -> bool {
        self.volatile.contains(&sym)
    }

    pub fn is_mutated(&self, sym: SymbolId) -> bool {
        self.mutated.contains(&sym)
    }
}

#[derive(Default)]
struct Walk<'s> {
    scoping: Option<&'s Scoping>,
    /// The function being walked (0: top-level code), as codegen compiles
    /// them: functions, arrows and class field initialisers.
    function: usize,
    next_function: usize,
    /// `try`/`catch` nesting, per enclosing function.
    tries: Vec<usize>,
    declared: HashMap<Span, SymbolId>,
    /// The function each symbol is declared in.
    home: HashMap<SymbolId, usize>,
    references: Vec<(SymbolId, usize)>,
    resolved: HashMap<Span, Option<SymbolId>>,
    volatile: HashSet<SymbolId>,
    /// Inside a `var` declaration (whose bindings outlive a `try`).
    in_var: bool,
}

impl<'s> Walk<'s> {
    fn scoping(&self) -> &'s Scoping {
        self.scoping.unwrap()
    }

    fn in_try(&self) -> bool {
        self.tries.last().is_some_and(|t| *t > 0)
    }

    /// Walk `f` as a function of its own.
    fn function(&mut self, f: impl FnOnce(&mut Self)) {
        let outer = self.function;
        self.function = self.next_function;
        self.next_function += 1;
        self.tries.push(0);
        f(self);
        self.tries.pop();
        self.function = outer;
    }
}

impl<'a, 's> Visit<'a> for Walk<'s> {
    fn visit_binding_identifier(&mut self, id: &BindingIdentifier<'a>) {
        let sym = id.symbol_id();
        self.declared.insert(id.span, sym);
        self.home.entry(sym).or_insert(self.function);
        // `var`s belong to the function, so they outlive the try block.
        if self.in_var && self.in_try() {
            self.volatile.insert(sym);
        }
    }

    fn visit_identifier_reference(&mut self, id: &IdentifierReference<'a>) {
        let reference = self.scoping().get_reference(id.reference_id());
        self.resolved.insert(id.span, reference.symbol_id());
        if let Some(sym) = reference.symbol_id() {
            self.references.push((sym, self.function));
            if reference.is_write() && self.in_try() {
                self.volatile.insert(sym);
            }
        }
    }

    fn visit_variable_declaration(&mut self, d: &VariableDeclaration<'a>) {
        let outer = std::mem::replace(&mut self.in_var, d.kind == VariableDeclarationKind::Var);
        walk::walk_variable_declaration(self, d);
        self.in_var = outer;
    }

    fn visit_try_statement(&mut self, t: &TryStatement<'a>) {
        *self.tries.last_mut().unwrap() += 1;
        self.visit_block_statement(&t.block);
        if let Some(h) = &t.handler {
            self.visit_catch_clause(h);
        }
        *self.tries.last_mut().unwrap() -= 1;
        if let Some(f) = &t.finalizer {
            self.visit_block_statement(f);
        }
    }

    fn visit_function(&mut self, f: &Function<'a>, flags: ScopeFlags) {
        // A declaration's name belongs to the enclosing code; an
        // expression's name to the function itself.
        if let (Some(id), true) = (&f.id, f.is_declaration()) {
            self.visit_binding_identifier(id);
        }
        self.function(|this| {
            if let (Some(id), false) = (&f.id, f.is_declaration()) {
                this.visit_binding_identifier(id);
            }
            this.visit_formal_parameters(&f.params);
            if let Some(body) = &f.body {
                this.visit_function_body(body);
            }
        });
        let _ = flags;
    }

    fn visit_arrow_function_expression(&mut self, a: &ArrowFunctionExpression<'a>) {
        self.function(|this| walk::walk_arrow_function_expression(this, a));
    }

    fn visit_property_definition(&mut self, p: &PropertyDefinition<'a>) {
        // The key is evaluated by the code the class is in; the value by
        // the class's field initialiser function.
        self.visit_property_key(&p.key);
        if let Some(v) = &p.value {
            self.function(|this| this.visit_expression(v));
        }
    }
}
