//! Inlining calls to small top-level functions.
//!
//! A direct call (a top-level function nothing assigns, so the callee is
//! known) to a small function with plain parameters and nothing that needs
//! a frame of its own (no `this`, `arguments`, nested functions, `try`,
//! `yield` or `await`) is compiled in place: the arguments are evaluated in
//! order, the parameters become fresh bindings holding them (undefined when
//! missing), its `var`s are hoisted into its own scope (undefined again at
//! each call), and `return` stores into a result slot and
//! jumps past the body. The callee's numeric analysis is redone assuming
//! the parameters that receive numbers (and that it never assigns), so its
//! locals stay unboxed; a parameter given a typed array with a view keeps
//! it; and a callee whose returns all give numbers gives a typed value, a
//! bounded integer if every return is one. Recursion is inlined once.

use super::*;
use crate::numeric::Names;
use typed::Val;

/// Callees larger than this (source bytes of the body) are called. Big
/// enough for a pixel blend (fb.ts's mix).
const MAX_BODY: u32 = 600;
/// How deep inlined calls may nest.
const MAX_DEPTH: usize = 3;
/// How much callee source one function may inline in all, so code size
/// stays bounded (engines budget inlining the same way).
const BUDGET: u32 = 3000;

/// A call being inlined (FnCtx::inlining).
pub(super) struct Frame {
    sym: SymbolId,
    end: String,
    /// The result: a double slot when every return gives a number, else a boxed one.
    numeric: bool,
    slot: String,
    /// An i64 slot the integer returns also store into, and their bounds.
    ints: String,
    all_int: bool,
    lo: i64,
    hi: i64,
}

/// Whether `f` may be inlined (its calls are known to reach it).
pub(super) fn inlinable(f: &Function) -> bool {
    f.body.as_ref().is_some_and(|b| b.span.size() <= MAX_BODY) && simple(f)
}

/// Whether `f` has the shape inlining needs, whatever its size: plain
/// parameters, nothing needing a frame of its own.
pub(super) fn simple(f: &Function) -> bool {
    struct Scan(bool);
    impl<'a> Visit<'a> for Scan {
        fn visit_function(&mut self, _: &Function<'a>, _: ScopeFlags) {
            self.0 = false;
        }
        fn visit_arrow_function_expression(&mut self, _: &ArrowFunctionExpression<'a>) {
            self.0 = false;
        }
        fn visit_class(&mut self, _: &Class<'a>) {
            self.0 = false;
        }
        fn visit_this_expression(&mut self, _: &ThisExpression) {
            self.0 = false;
        }
        fn visit_super(&mut self, _: &Super) {
            self.0 = false;
        }
        fn visit_try_statement(&mut self, _: &TryStatement<'a>) {
            self.0 = false;
        }
        fn visit_yield_expression(&mut self, _: &YieldExpression<'a>) {
            self.0 = false;
        }
        fn visit_await_expression(&mut self, _: &AwaitExpression<'a>) {
            self.0 = false;
        }
        fn visit_identifier_reference(&mut self, id: &IdentifierReference<'a>) {
            if id.name == "arguments" {
                self.0 = false;
            }
        }
    }
    let Some(body) = &f.body else { return false };
    if f.r#async || f.generator || f.params.rest.is_some() {
        return false;
    }
    if !f.params.items.iter().all(|p| p.initializer.is_none() && matches!(p.pattern, BindingPattern::BindingIdentifier(_))) {
        return false;
    }
    let mut scan = Scan(true);
    scan.visit_function_body(body);
    scan.0
}

/// The returns in `body` (not in nested functions: there are none).
pub(super) fn returns<'e>(body: &'e FunctionBody<'e>) -> Vec<&'e ReturnStatement<'e>> {
    struct Collect<'e>(Vec<&'e ReturnStatement<'e>>);
    impl<'e> Visit<'e> for Collect<'e> {
        fn visit_return_statement(&mut self, r: &ReturnStatement<'e>) {
            // SAFETY: the AST lives in the parser's arena, which outlives
            // code generation; the visitor only hands out shorter borrows.
            self.0.push(unsafe { &*(r as *const ReturnStatement<'e>) });
        }
    }
    let mut c = Collect(vec![]);
    c.visit_function_body(body);
    c.0
}

impl<'s> Compiler<'s> {
    /// `call` compiled in place, if it calls an inlinable function.
    pub(super) fn try_inline(&mut self, cx: &mut FnCtx, call: &CallExpression) -> Result<Option<Val>> {
        let Expression::Identifier(id) = &call.callee else { return Ok(None) };
        if call.optional || call.arguments.iter().any(|a| matches!(a, Argument::SpreadElement(_))) {
            return Ok(None);
        }
        let Some(b) = cx.resolve(&id.name, id.span) else { return Ok(None) };
        let (Some(sym), Some(Direct::Function(_))) = (b.sym, &b.direct) else { return Ok(None) };
        let Some(&f) = self.inlinable.get(&sym) else { return Ok(None) };
        if cx.inlining.len() >= MAX_DEPTH || cx.inlining.iter().any(|fr| fr.sym == sym) {
            return Ok(None);
        }
        // SAFETY: points into the parser's arena (see `Compiler::inlinable`).
        let f: &Function = unsafe { &*f };
        let body = f.body.as_ref().unwrap();
        if cx.inlined + body.span.size() > BUDGET {
            return Ok(None);
        }
        // A callee compiled with versioned bodies (a copy per typed array
        // kind, with numeric parameters) is better called than inlined
        // without what those copies assume: a view for each indexed
        // parameter, a number for each numeric one.
        let src = FnSrc::function(f, false);
        let (views, nums) = typed::version_params(&src, body);
        let arg_for = |name: &String| {
            let i = f.params.items.iter().position(|p| matches!(&p.pattern, BindingPattern::BindingIdentifier(id) if id.name == name.as_str()))?;
            call.arguments.get(i).map(|a| a.to_expression())
        };
        let has_view = |e: Option<&Expression>| match e {
            Some(Expression::Identifier(a)) => cx.resolve(&a.name, a.span).is_some_and(|b| b.has_view()),
            _ => false,
        };
        if !views.iter().all(|v| has_view(arg_for(v))) || !nums.iter().all(|n| arg_for(n).is_some_and(|e| self.is_num(cx, e))) {
            return Ok(None);
        }
        cx.inlined += body.span.size();

        // The arguments, in order (extra ones too), then the parameters.
        let mut args = vec![];
        for a in &call.arguments {
            args.push(self.texpr(cx, a.to_expression())?);
        }
        let params: Vec<&BindingIdentifier> = f
            .params
            .items
            .iter()
            .map(|p| match &p.pattern {
                BindingPattern::BindingIdentifier(id) => &**id,
                _ => unreachable!("inlinable functions have plain parameters"),
            })
            .collect();
        let numeric_arg = |v: Option<&Val>| matches!(v, Some(Val::F64(_) | Val::I32(_) | Val::Int { .. }));
        let assumed: HashSet<SymbolId> = params
            .iter()
            .enumerate()
            .filter(|(i, p)| numeric_arg(args.get(*i)) && !self.symbols.is_mutated(p.symbol_id()))
            .map(|(_, p)| p.symbol_id())
            .collect();
        self.attach_module_views(cx, src.span);
        let mut views_in = module_view_syms(cx);
        // Parameters given a typed array with a view keep it (below).
        for (i, p) in params.iter().enumerate() {
            if let (false, Some(Argument::Identifier(a))) = (self.symbols.is_mutated(p.symbol_id()), call.arguments.get(i)) {
                if cx.resolve(&a.name, a.span).is_some_and(|ab| ab.has_view()) {
                    views_in.insert(p.symbol_id());
                }
            }
        }
        let callee_numeric = numeric_fn(&src, &|s| self.excluded(s), &assumed, &views_in, self.scoping, &self.num_fns);
        let numeric_syms: HashSet<SymbolId> = callee_numeric.spans.iter().filter_map(|s| self.symbols.symbol(*s)).collect();

        // A numeric result if the last statement returns and every return gives a number.
        let rets = returns(body);
        let names = Names {
            num: &|r| {
                self.scoping
                    .get_reference(r.reference_id())
                    .symbol_id()
                    .is_some_and(|s| assumed.contains(&s) || numeric_syms.contains(&s))
            },
            global: &|r| self.scoping.get_reference(r.reference_id()).symbol_id().is_none(),
            view: &|_| false,
            call: &|r| self.scoping.get_reference(r.reference_id()).symbol_id().and_then(|s| self.num_fns.get(&s).copied()),
        };
        let ends_in_return = matches!(body.statements.last(), Some(Statement::ReturnStatement(r)) if r.argument.is_some());
        let numeric = ends_in_return && rets.iter().all(|r| r.argument.as_ref().is_some_and(|e| crate::numeric::is_num(e, &names)));

        let end = cx.fb.label("inline.end");
        let slot = if numeric { cx.fb.alloca_double("ret") } else { cx.fb.alloca("ret") };
        let ints = cx.fb.alloca("ret.int");
        let saved_numeric = cx.numeric.clone();
        let saved_ranges = cx.int_ranges.clone();
        cx.numeric.extend(callee_numeric.spans);
        cx.int_ranges.extend(callee_numeric.ranges);
        let saved_fn_scope = cx.fn_scope;
        cx.scopes.push(HashMap::new());
        cx.fn_scope = cx.scopes.len() - 1;
        let labels = std::mem::take(&mut cx.pending_labels);

        for (i, p) in params.iter().enumerate() {
            let v = args.get(i).cloned().unwrap_or(Val::Boxed(imm(UNDEFINED)));
            let mut b = cx.declare(p.span, &p.name, false, Init::No)?;
            let never_assigned = !self.symbols.is_mutated(p.symbol_id());
            if assumed.contains(&p.symbol_id()) && !b.boxed {
                match (&v, never_assigned) {
                    (Val::Int { v, lo, hi }, true) => {
                        let ptr = cx.fb.alloca(&p.name);
                        cx.fb.emit(&format!("store i64 {v}, ptr {ptr}"));
                        b.ptr = ptr;
                        b.int_range = Some((*lo, *hi));
                    }
                    _ => {
                        let ptr = cx.fb.alloca_double(&p.name);
                        let d = self.as_f64(cx, v.clone());
                        cx.fb.emit(&format!("store double {d}, ptr {ptr}"));
                        b.ptr = ptr;
                    }
                }
                b.numeric = true;
            } else {
                let boxed = self.box_val(cx, v);
                write_binding(&mut cx.fb, &b, &boxed);
                // A typed array with a view keeps it.
                if let (true, Some(Argument::Identifier(a))) = (never_assigned, call.arguments.get(i)) {
                    b.view = cx.resolve(&a.name, a.span).filter(|ab| ab.has_view()).and_then(|ab| ab.view.clone());
                }
            }
            b.init = Init::Yes;
            *cx.scopes.last_mut().unwrap().get_mut(p.name.as_str()).unwrap() = b;
        }

        // Its `var`s, undefined again at each call (but where never read so).
        hoist_vars(cx, &body.statements);

        cx.inlining.push(Frame { sym, end: end.clone(), numeric, slot: slot.clone(), ints: ints.clone(), all_int: true, lo: i64::MAX, hi: i64::MIN });
        let r = (|| -> Result<()> {
            self.predeclare(cx, &body.statements.iter().collect::<Vec<_>>(), Init::No)?;
            for s in &body.statements {
                self.stmt(cx, s)?;
            }
            Ok(())
        })();
        let frame = cx.inlining.pop().unwrap();
        cx.scopes.pop();
        cx.fn_scope = saved_fn_scope;
        cx.numeric = saved_numeric;
        cx.int_ranges = saved_ranges;
        cx.pending_labels = labels;
        r?;
        // Falling off the end returns undefined (never for a numeric result).
        if !cx.fb.is_terminated() {
            if !numeric {
                cx.fb.emit(&format!("store i64 {}, ptr {slot}", imm(UNDEFINED)));
            }
            cx.fb.terminate(&format!("br label %{end}"));
        }
        cx.fb.block(&end);
        Ok(Some(if !numeric {
            Val::Boxed(cx.fb.value(&format!("load i64, ptr {slot}")))
        } else if frame.all_int && frame.lo <= frame.hi {
            Val::Int { v: cx.fb.value(&format!("load i64, ptr {ints}")), lo: frame.lo, hi: frame.hi }
        } else {
            Val::F64(cx.fb.value(&format!("load double, ptr {slot}")))
        }))
    }

    /// `return` inside an inlined call: into its result, then past its body.
    pub(super) fn inline_return(&mut self, cx: &mut FnCtx, r: &ReturnStatement) -> Result<()> {
        let v = match &r.argument {
            Some(e) => self.texpr(cx, e)?,
            None => Val::Boxed(imm(UNDEFINED)),
        };
        let (numeric, slot, ints, end) = {
            let fr = cx.inlining.last().unwrap();
            (fr.numeric, fr.slot.clone(), fr.ints.clone(), fr.end.clone())
        };
        if numeric {
            if let Val::Int { v: i, lo, hi } = &v {
                cx.fb.emit(&format!("store i64 {i}, ptr {ints}"));
                let fr = cx.inlining.last_mut().unwrap();
                fr.lo = fr.lo.min(*lo);
                fr.hi = fr.hi.max(*hi);
            } else {
                cx.inlining.last_mut().unwrap().all_int = false;
            }
            let d = self.as_f64(cx, v);
            cx.fb.emit(&format!("store double {d}, ptr {slot}"));
        } else {
            let b = self.box_val(cx, v);
            cx.fb.emit(&format!("store i64 {b}, ptr {slot}"));
        }
        cx.fb.terminate(&format!("br label %{end}"));
        Ok(())
    }
}
