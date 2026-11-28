//! Typed expressions: numbers as LLVM doubles and int32s between operators.
//!
//! `texpr` compiles an expression to a `Val`: a boxed `i64` as usual, or an
//! unboxed `double` or `i32` when the expression is known to give a number
//! (an arithmetic or bitwise operator, a numeric local; see numeric.rs). An
//! operator takes its operands in whatever form they come, converts them
//! (ToNumber or ToInt32, in order, after both are evaluated, as the spec
//! does) and leaves its result unboxed; values are boxed only where they
//! leave typed code. Comparisons of numbers branch on `fcmp` directly.

use super::*;
use crate::numeric::always_number;
use oxc_ast_visit::walk;

#[derive(Clone)]
pub(super) enum Val {
    Boxed(String),
    F64(String),
    I32(String),
}

fn f64_const(n: f64) -> String {
    format!("0x{:016X}", n.to_bits())
}

impl<'s> Compiler<'s> {
    /// Whether `e` is a number, with the bindings visible here.
    pub(super) fn is_num(&self, cx: &FnCtx, e: &Expression) -> bool {
        crate::numeric::is_num(e, &|id| cx.resolve(&id.name, id.span).is_some_and(|b| b.numeric && b.init == Init::Yes))
    }

    /// A numeric local that this code may read and write directly.
    fn numeric_binding(&self, cx: &FnCtx, id: &IdentifierReference) -> Option<Binding> {
        cx.resolve(&id.name, id.span).filter(|b| b.numeric && b.init == Init::Yes && !b.constant && b.int_slot.is_none()).cloned()
    }

    pub(super) fn box_val(&mut self, cx: &mut FnCtx, v: Val) -> String {
        match v {
            Val::Boxed(v) => v,
            Val::F64(d) => box_double(&mut cx.fb, &d),
            Val::I32(i) => {
                let f = cx.fb.value(&format!("sitofp i32 {i} to double"));
                cx.fb.value(&format!("bitcast double {f} to i64"))
            }
        }
    }

    /// ToNumber.
    pub(super) fn as_f64(&mut self, cx: &mut FnCtx, v: Val) -> String {
        match v {
            Val::F64(d) => d,
            Val::I32(i) => cx.fb.value(&format!("sitofp i32 {i} to double")),
            Val::Boxed(v) => cx.fb.value(&format!("call double @jsos.to_double(i64 {v})")),
        }
    }

    /// ToInt32.
    fn as_i32(&mut self, cx: &mut FnCtx, v: Val) -> String {
        match v {
            Val::I32(i) => i,
            Val::F64(d) => cx.fb.value(&format!("call i32 @jsos.f64_to_i32(double {d})")),
            Val::Boxed(v) => cx.fb.value(&format!("call i32 @jsos.to_i32(i64 {v})")),
        }
    }

    pub(super) fn texpr(&mut self, cx: &mut FnCtx, e: &Expression) -> Result<Val> {
        match self.try_texpr(cx, e)? {
            Some(v) => Ok(v),
            None => Ok(Val::Boxed(self.expr(cx, e)?)),
        }
    }

    /// The typed form of `e`, if it has one (else nothing is evaluated).
    pub(super) fn try_texpr(&mut self, cx: &mut FnCtx, e: &Expression) -> Result<Option<Val>> {
        Ok(Some(match e {
            Expression::NumericLiteral(n) => Val::F64(f64_const(n.value)),
            Expression::ParenthesizedExpression(p) => return self.try_texpr(cx, &p.expression),
            Expression::Identifier(id) => match cx.resolve(&id.name, id.span).filter(|b| b.numeric && b.init == Init::Yes).cloned() {
                Some(Binding { int_slot: Some(slot), .. }) => Val::I32(cx.fb.value(&format!("load i32, ptr {slot}"))),
                Some(b) => Val::F64(cx.fb.value(&format!("load double, ptr {}", b.ptr))),
                None => return Ok(None),
            },
            Expression::BinaryExpression(b)
                if (always_number(b.operator) && b.operator != BinaryOperator::Exponential)
                    || (b.operator == BinaryOperator::Addition && self.is_num(cx, &b.left) && self.is_num(cx, &b.right)) =>
            {
                let l = self.texpr(cx, &b.left)?;
                let r = self.texpr(cx, &b.right)?;
                self.tbinary(cx, b.operator, l, r)
            }
            Expression::UnaryExpression(u) => match u.operator {
                UnaryOperator::UnaryNegation => {
                    let v = self.texpr(cx, &u.argument)?;
                    let d = self.as_f64(cx, v);
                    Val::F64(cx.fb.value(&format!("fneg double {d}")))
                }
                UnaryOperator::UnaryPlus => {
                    let v = self.texpr(cx, &u.argument)?;
                    Val::F64(self.as_f64(cx, v))
                }
                UnaryOperator::BitwiseNot => {
                    let v = self.texpr(cx, &u.argument)?;
                    let i = self.as_i32(cx, v);
                    Val::I32(cx.fb.value(&format!("xor i32 {i}, -1")))
                }
                _ => return Ok(None),
            },
            Expression::UpdateExpression(u) => {
                let SimpleAssignmentTarget::AssignmentTargetIdentifier(id) = &u.argument else { return Ok(None) };
                let Some(b) = self.numeric_binding(cx, id) else { return Ok(None) };
                let old = cx.fb.value(&format!("load double, ptr {}", b.ptr));
                let op = if u.operator == UpdateOperator::Increment { "fadd" } else { "fsub" };
                let new = cx.fb.value(&format!("{op} double {old}, {}", f64_const(1.0)));
                cx.fb.emit(&format!("store double {new}, ptr {}", b.ptr));
                Val::F64(if u.prefix { new } else { old })
            }
            Expression::ComputedMemberExpression(m) if !m.optional && self.is_num(cx, &m.expression) => {
                let Some((view, b)) = self.view_of(cx, &m.object) else { return Ok(None) };
                Val::F64(self.view_read(cx, &view, &b, &m.expression)?)
            }
            Expression::AssignmentExpression(a) if matches!(&a.left, AssignmentTarget::ComputedMemberExpression(_)) => {
                let AssignmentTarget::ComputedMemberExpression(m) = &a.left else { unreachable!() };
                let numeric_op = match a.operator {
                    AssignmentOperator::Assign => true,
                    op => op.to_binary_operator().is_some_and(|b| {
                        (always_number(b) && b != BinaryOperator::Exponential)
                            || (b == BinaryOperator::Addition && self.is_num(cx, &a.right))
                    }),
                };
                if m.optional || !numeric_op || !self.is_num(cx, &m.expression) {
                    return Ok(None);
                }
                let Some((view, b)) = self.view_of(cx, &m.object) else { return Ok(None) };
                self.view_assign(cx, &view, &b, &m.expression, a.operator, &a.right)?
            }
            Expression::AssignmentExpression(a) => {
                let AssignmentTarget::AssignmentTargetIdentifier(id) = &a.left else { return Ok(None) };
                let Some(b) = self.numeric_binding(cx, id) else { return Ok(None) };
                let v = match a.operator {
                    AssignmentOperator::Assign => self.texpr(cx, &a.right)?,
                    AssignmentOperator::Addition if !self.is_num(cx, &a.right) => return Ok(None),
                    op => match op.to_binary_operator() {
                        Some(bop) if always_number(bop) && bop != BinaryOperator::Exponential || bop == BinaryOperator::Addition => {
                            let old = cx.fb.value(&format!("load double, ptr {}", b.ptr));
                            let r = self.texpr(cx, &a.right)?;
                            self.tbinary(cx, bop, Val::F64(old), r)
                        }
                        _ => return Ok(None),
                    },
                };
                let d = self.as_f64(cx, v);
                cx.fb.emit(&format!("store double {d}, ptr {}", b.ptr));
                Val::F64(d)
            }
            _ => return Ok(None),
        }))
    }

    /// A numeric binary operator on evaluated operands.
    fn tbinary(&mut self, cx: &mut FnCtx, op: BinaryOperator, l: Val, r: Val) -> Val {
        let float = |op: &str, this: &mut Self, cx: &mut FnCtx, l: Val, r: Val| {
            let x = this.as_f64(cx, l);
            let y = this.as_f64(cx, r);
            Val::F64(cx.fb.value(&format!("{op} double {x}, {y}")))
        };
        let int = |op: &str, this: &mut Self, cx: &mut FnCtx, l: Val, r: Val, count: bool| {
            let x = this.as_i32(cx, l);
            let mut y = this.as_i32(cx, r);
            if count {
                y = cx.fb.value(&format!("and i32 {y}, 31"));
            }
            cx.fb.value(&format!("{op} i32 {x}, {y}"))
        };
        match op {
            BinaryOperator::Addition => float("fadd", self, cx, l, r),
            BinaryOperator::Subtraction => float("fsub", self, cx, l, r),
            BinaryOperator::Multiplication => float("fmul", self, cx, l, r),
            BinaryOperator::Division => float("fdiv", self, cx, l, r),
            BinaryOperator::Remainder => {
                let x = self.as_f64(cx, l);
                let y = self.as_f64(cx, r);
                Val::F64(cx.fb.value(&format!("call double @jsos.fmod(double {x}, double {y})")))
            }
            BinaryOperator::BitwiseAnd => Val::I32(int("and", self, cx, l, r, false)),
            BinaryOperator::BitwiseOR => Val::I32(int("or", self, cx, l, r, false)),
            BinaryOperator::BitwiseXOR => Val::I32(int("xor", self, cx, l, r, false)),
            BinaryOperator::ShiftLeft => Val::I32(int("shl", self, cx, l, r, true)),
            BinaryOperator::ShiftRight => Val::I32(int("ashr", self, cx, l, r, true)),
            BinaryOperator::ShiftRightZeroFill => {
                let u = int("lshr", self, cx, l, r, true);
                Val::F64(cx.fb.value(&format!("uitofp i32 {u} to double")))
            }
            _ => unreachable!("not a numeric operator"),
        }
    }

    /// A comparison that can be done on doubles, as an `i1`: both operands
    /// numbers, or (for `<`, `>`, `<=`, `>=`) at least one, since the other
    /// is then compared by ToNumber whatever it is.
    pub(super) fn try_num_compare(&mut self, cx: &mut FnCtx, e: &Expression) -> Result<Option<String>> {
        let e = strip_parens(e);
        let Expression::BinaryExpression(b) = e else { return Ok(None) };
        let (ln, rn) = (self.is_num(cx, &b.left), self.is_num(cx, &b.right));
        let pred = match b.operator {
            BinaryOperator::LessThan if ln || rn => "olt",
            BinaryOperator::GreaterThan if ln || rn => "ogt",
            BinaryOperator::LessEqualThan if ln || rn => "ole",
            BinaryOperator::GreaterEqualThan if ln || rn => "oge",
            BinaryOperator::StrictEquality | BinaryOperator::Equality if ln && rn => "oeq",
            BinaryOperator::StrictInequality | BinaryOperator::Inequality if ln && rn => "une",
            _ => return Ok(None),
        };
        let l = self.texpr(cx, &b.left)?;
        let r = self.texpr(cx, &b.right)?;
        let x = self.as_f64(cx, l);
        let y = self.as_f64(cx, r);
        Ok(Some(cx.fb.value(&format!("fcmp {pred} double {x}, {y}"))))
    }
}

fn strip_parens<'e, 'a>(mut e: &'e Expression<'a>) -> &'e Expression<'a> {
    while let Expression::ParenthesizedExpression(p) = e {
        e = &p.expression;
    }
    e
}

/// Box a double, canonicalising NaN (runtime/src/value.h).
pub(super) fn box_double(fb: &mut FunctionBuilder, d: &str) -> String {
    let bits = fb.value(&format!("bitcast double {d} to i64"));
    let nan = fb.value(&format!("fcmp uno double {d}, 0.0"));
    fb.value(&format!("select i1 {nan}, i64 {}, i64 {bits}", imm(0x7FF8_0000_0000_0000)))
}

// ------------------------------------------------------------- typed array views
//
// A typed array's data pointer, length and kind never change (no detached
// or resizable buffers), so a binding that always holds the same one can
// read them once, into slots written only there: LLVM keeps them in
// registers across loops. Two kinds of bindings qualify:
//
// - `const a = new Uint8Array(...)` with the built-in constructor: the kind
//   is known statically;
// - parameters that the function indexes and never assigns: the function
//   body is compiled twice, and the copy with views runs when every such
//   parameter is a typed array on entry (`versioned_body`).
//
// `a[k]` with a numeric key then reads and writes the elements directly;
// out of range it is undefined (NaN in typed code) and writes are dropped,
// after ToNumber of the value, as TypedArraySetElement does.

const TA_NAMES: &[&str] = &[
    "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array", "Uint32Array",
    "Float32Array", "Float64Array",
];
/// LLVM element type of each kind, and whether it is a signed integer.
const TA_TYPES: &[(&str, bool)] = &[
    ("i8", true), ("i8", false), ("i8", false), ("i16", true), ("i16", false), ("i32", true), ("i32", false),
    ("float", false), ("double", false),
];
const UINT8_CLAMPED: u64 = 2;
const FLOAT32: u64 = 7;
const FLOAT64: u64 = 8;
/// Byte offsets in an object cell (runtime/src/object.h).
const OBJ_LENGTH: u64 = 8 + 8 * 5;
const TA_DATA: u64 = 8 + 8 * 7;
const TA_KIND: u64 = 8 + 8 * 8;

#[derive(Clone)]
pub(super) struct View {
    /// i64 slots holding the data pointer and the length.
    data: String,
    len: String,
    kind: ViewKind,
}

#[derive(Clone)]
enum ViewKind {
    Static(u64),
    /// An i64 slot holding the kind.
    Dynamic(String),
}

impl View {
    /// Read the view of typed array `obj` (a boxed value) into new slots.
    pub(super) fn load(fb: &mut FunctionBuilder, obj: &str, kind: Option<u64>) -> View {
        let sh = fb.value(&format!("shl i64 {obj}, 16"));
        let a = fb.value(&format!("ashr i64 {sh}, 16"));
        let p = fb.value(&format!("inttoptr i64 {a} to ptr"));
        let field = |fb: &mut FunctionBuilder, off: u64| {
            let q = fb.value(&format!("getelementptr i8, ptr {p}, i64 {off}"));
            let v = fb.value(&format!("load i64, ptr {q}"));
            let slot = fb.alloca("view");
            fb.emit(&format!("store i64 {v}, ptr {slot}"));
            slot
        };
        let data = field(fb, TA_DATA);
        let len = field(fb, OBJ_LENGTH);
        let kind = match kind {
            Some(k) => ViewKind::Static(k),
            None => ViewKind::Dynamic(field(fb, TA_KIND)),
        };
        View { data, len, kind }
    }
}

/// Parameters that a function's body indexes (`p[k]`) and never assigns,
/// if the body has no nested functions or classes (it is compiled twice).
pub(super) fn view_params(src: &FnSrc, body: &FunctionBody) -> Vec<String> {
    #[derive(Default)]
    struct Scan {
        indexed: HashSet<String>,
        assigned: HashSet<String>,
        nested: bool,
    }
    impl<'a> Visit<'a> for Scan {
        fn visit_computed_member_expression(&mut self, m: &ComputedMemberExpression<'a>) {
            if let Expression::Identifier(id) = &m.object {
                self.indexed.insert(id.name.to_string());
            }
            walk::walk_computed_member_expression(self, m);
        }
        fn visit_simple_assignment_target(&mut self, t: &SimpleAssignmentTarget<'a>) {
            if let SimpleAssignmentTarget::AssignmentTargetIdentifier(id) = t {
                self.assigned.insert(id.name.to_string());
            }
            walk::walk_simple_assignment_target(self, t);
        }
        fn visit_assignment_target_property_identifier(&mut self, p: &AssignmentTargetPropertyIdentifier<'a>) {
            self.assigned.insert(p.binding.name.to_string());
        }
        fn visit_binding_identifier(&mut self, id: &BindingIdentifier<'a>) {
            // A body binding with a parameter's name shadows it somewhere.
            self.assigned.insert(id.name.to_string());
        }
        fn visit_function(&mut self, _: &Function<'a>, _: ScopeFlags) {
            self.nested = true;
        }
        fn visit_arrow_function_expression(&mut self, _: &ArrowFunctionExpression<'a>) {
            self.nested = true;
        }
        fn visit_class(&mut self, _: &Class<'a>) {
            self.nested = true;
        }
    }
    if src.is_async || src.generator || src.derived {
        return vec![];
    }
    let mut scan = Scan::default();
    scan.visit_function_body(body);
    if scan.nested {
        return vec![];
    }
    let mut out = vec![];
    for p in src.param_items() {
        if let BindingPattern::BindingIdentifier(id) = &p.pattern {
            let name = id.name.to_string();
            if scan.indexed.contains(&name) && !scan.assigned.contains(&name) && !out.contains(&name) {
                out.push(name);
            }
        }
    }
    out
}

impl<'s> Compiler<'s> {
    /// The kind of typed array `new C(...)` makes, if C is a built-in
    /// typed array constructor (not shadowed).
    pub(super) fn typed_array_kind(&self, cx: &FnCtx, e: &Expression) -> Option<u64> {
        let Expression::NewExpression(n) = e else { return None };
        let Expression::Identifier(id) = &n.callee else { return None };
        if cx.resolve(&id.name, id.span).is_some() {
            return None;
        }
        TA_NAMES.iter().position(|t| *t == id.name.as_str()).map(|k| k as u64)
    }

    /// A function body that indexes parameters `params`, compiled in
    /// versions picked on entry: when all of them are typed arrays of one
    /// kind, a copy for that kind (small functions only: there are nine);
    /// when they are typed arrays of different kinds, a copy with dynamic
    /// views; otherwise the generic copy.
    pub(super) fn versioned_body(&mut self, cx: &mut FnCtx, params: &[String], stmts: &[Statement], small: bool) -> Result<()> {
        let mut all = "true".to_string();
        let mut values = vec![];
        for name in params {
            let b = cx.lookup(name).unwrap().clone();
            let v = read_binding(&mut cx.fb, &b);
            let t = cx.fb.value(&format!("call i32 @jsos_is_typed_array(i64 {v})"));
            let t = cx.fb.value(&format!("icmp ne i32 {t}, 0"));
            all = cx.fb.value(&format!("and i1 {all}, {t}"));
            values.push(v);
        }
        let views_l = cx.fb.label("views");
        let generic = cx.fb.label("generic");
        let end = cx.fb.label("versions.end");
        cx.fb.terminate(&format!("br i1 {all}, label %{views_l}, label %{generic}"));
        cx.fb.block(&views_l);
        let views: Vec<View> = values.iter().map(|v| View::load(&mut cx.fb, v, None)).collect();
        let dynamic = cx.fb.label("views.dynamic");
        let mut versions: Vec<(String, Option<u64>)> = vec![];
        if small {
            let kind_of = |fb: &mut FunctionBuilder, v: &View| match &v.kind {
                ViewKind::Dynamic(slot) => fb.value(&format!("load i64, ptr {slot}")),
                ViewKind::Static(k) => k.to_string(),
            };
            let k0 = kind_of(&mut cx.fb, &views[0]);
            let mut same = "true".to_string();
            for v in &views[1..] {
                let k = kind_of(&mut cx.fb, v);
                let eq = cx.fb.value(&format!("icmp eq i64 {k}, {k0}"));
                same = cx.fb.value(&format!("and i1 {same}, {eq}"));
            }
            let uniform = cx.fb.label("views.uniform");
            cx.fb.terminate(&format!("br i1 {same}, label %{uniform}, label %{dynamic}"));
            cx.fb.block(&uniform);
            let labels: Vec<String> = (0..=FLOAT64).map(|k| cx.fb.label(&format!("views.kind{k}"))).collect();
            let cases: Vec<String> = (0..FLOAT64).map(|k| format!("i64 {k}, label %{}", labels[k as usize])).collect();
            cx.fb.terminate(&format!("switch i64 {k0}, label %{} [ {} ]", labels[FLOAT64 as usize], cases.join(" ")));
            versions.extend(labels.into_iter().enumerate().map(|(k, l)| (l, Some(k as u64))));
        } else {
            cx.fb.terminate(&format!("br label %{dynamic}"));
        }
        versions.push((dynamic, None));
        versions.push((generic, None));
        let n = versions.len();
        for (vi, (label, kind)) in versions.into_iter().enumerate() {
            cx.fb.block(&label);
            let with_views = vi + 1 < n;
            for (name, view) in params.iter().zip(&views) {
                let view = with_views.then(|| match kind {
                    Some(k) => View { kind: ViewKind::Static(k), ..view.clone() },
                    None => view.clone(),
                });
                cx.scopes[cx.fn_scope].get_mut(name.as_str()).unwrap().view = view;
            }
            cx.scopes.push(HashMap::new());
            self.predeclare(cx, &stmts.iter().collect::<Vec<_>>(), Init::No)?;
            for s in stmts {
                self.stmt(cx, s)?;
            }
            cx.scopes.pop();
            if !cx.fb.is_terminated() {
                cx.fb.terminate(&format!("br label %{end}"));
            }
        }
        for name in params {
            cx.scopes[cx.fn_scope].get_mut(name.as_str()).unwrap().view = None;
        }
        cx.fb.block(&end);
        Ok(())
    }

    /// The view of `obj` if it is a binding with one, and its binding.
    fn view_of(&self, cx: &FnCtx, obj: &Expression) -> Option<(View, Binding)> {
        let Expression::Identifier(id) = obj else { return None };
        let b = cx.resolve(&id.name, id.span)?;
        if b.init != Init::Yes {
            return None;
        }
        Some((b.view.clone()?, b.clone()))
    }

    /// The element index `k` names, as an i64, and whether it is one below
    /// the view's length.
    fn view_index(&mut self, cx: &mut FnCtx, view: &View, k: &Val) -> (String, String) {
        let (i, ok) = match k {
            Val::I32(x) => {
                let ok = cx.fb.value(&format!("icmp sge i32 {x}, 0"));
                (cx.fb.value(&format!("zext i32 {x} to i64")), ok)
            }
            Val::F64(d) => {
                let ge = cx.fb.value(&format!("fcmp oge double {d}, 0.0"));
                let lt = cx.fb.value(&format!("fcmp olt double {d}, 4.294967295e9"));
                let rng = cx.fb.value(&format!("and i1 {ge}, {lt}"));
                // fptoui is poison out of range: only its value under `rng` matters.
                let safe = cx.fb.value(&format!("select i1 {rng}, double {d}, double 0.0"));
                let i = cx.fb.value(&format!("fptoui double {safe} to i64"));
                let back = cx.fb.value(&format!("uitofp i64 {i} to double"));
                let exact = cx.fb.value(&format!("fcmp oeq double {back}, {d}"));
                (i, cx.fb.value(&format!("and i1 {rng}, {exact}")))
            }
            Val::Boxed(_) => unreachable!("view keys are numbers"),
        };
        let len = cx.fb.value(&format!("load i64, ptr {}", view.len));
        let inb = cx.fb.value(&format!("icmp ult i64 {i}, {len}"));
        (i, cx.fb.value(&format!("and i1 {ok}, {inb}")))
    }

    fn view_data(&mut self, cx: &mut FnCtx, view: &View) -> String {
        let d = cx.fb.value(&format!("load i64, ptr {}", view.data));
        cx.fb.value(&format!("inttoptr i64 {d} to ptr"))
    }

    /// Per kind (one for a static view, a switch over all for a dynamic
    /// one): `each(kind)` emits that kind's code in the current block and
    /// leaves it open; then they all continue at one block.
    fn per_kind(&mut self, cx: &mut FnCtx, view: &View, each: &mut dyn FnMut(&mut Self, &mut FnCtx, u64)) {
        match &view.kind {
            ViewKind::Static(k) => each(self, cx, *k),
            ViewKind::Dynamic(slot) => {
                let kind = cx.fb.value(&format!("load i64, ptr {slot}"));
                let labels: Vec<String> = (0..=FLOAT64).map(|k| cx.fb.label(&format!("kind{k}"))).collect();
                let done = cx.fb.label("kind.done");
                let cases: Vec<String> = (0..FLOAT64).map(|k| format!("i64 {k}, label %{}", labels[k as usize])).collect();
                cx.fb.terminate(&format!("switch i64 {kind}, label %{} [ {} ]", labels[FLOAT64 as usize], cases.join(" ")));
                for k in 0..=FLOAT64 {
                    cx.fb.block(&labels[k as usize]);
                    each(self, cx, k);
                    cx.fb.terminate(&format!("br label %{done}"));
                }
                cx.fb.block(&done);
            }
        }
    }

    /// `obj[key]` with a view: a double.
    fn view_read(&mut self, cx: &mut FnCtx, view: &View, b: &Binding, key: &Expression) -> Result<String> {
        let k = self.texpr(cx, key)?;
        let k = match k {
            Val::Boxed(v) => Val::F64(self.as_f64(cx, Val::Boxed(v))),
            k => k,
        };
        self.view_read_at(cx, view, b, &k)
    }

    /// Store `v` into element `i` of the view (in range), converted for its kind.
    fn view_store(&mut self, cx: &mut FnCtx, view: &View, i: &str, v: &Val) {
        let data = self.view_data(cx, view);
        self.per_kind(cx, view, &mut |this, cx, kind| {
            let (ty, _) = TA_TYPES[kind as usize];
            let x = match (kind, v) {
                (FLOAT64, _) => this.as_f64(cx, v.clone()),
                (FLOAT32, _) => {
                    let d = this.as_f64(cx, v.clone());
                    cx.fb.value(&format!("fptrunc double {d} to float"))
                }
                (UINT8_CLAMPED, _) => {
                    let d = this.as_f64(cx, v.clone());
                    let nan = cx.fb.value(&format!("fcmp uno double {d}, 0.0"));
                    let c0 = cx.fb.value(&format!("select i1 {nan}, double 0.0, double {d}"));
                    let c1 = cx.fb.value(&format!("call double @llvm.maxnum.f64(double {c0}, double 0.0)"));
                    let c2 = cx.fb.value(&format!("call double @llvm.minnum.f64(double {c1}, double 255.0)"));
                    let c3 = cx.fb.value(&format!("call double @llvm.roundeven.f64(double {c2})"));
                    cx.fb.value(&format!("fptoui double {c3} to i8"))
                }
                _ => {
                    let w = this.as_i32(cx, v.clone());
                    if ty == "i32" { w } else { cx.fb.value(&format!("trunc i32 {w} to {ty}")) }
                }
            };
            let q = cx.fb.value(&format!("getelementptr {ty}, ptr {data}, i64 {i}"));
            cx.fb.emit(&format!("store {ty} {x}, ptr {q}"));
        });
    }

    /// `obj[key] = right` / `obj[key] op= right` with a view; the value of
    /// the assignment.
    fn view_assign(&mut self, cx: &mut FnCtx, view: &View, b: &Binding, key: &Expression, op: AssignmentOperator, right: &Expression) -> Result<Val> {
        let k = self.texpr(cx, key)?;
        let k = match k {
            Val::Boxed(v) => Val::F64(self.as_f64(cx, Val::Boxed(v))),
            k => k,
        };
        let v = if op == AssignmentOperator::Assign {
            self.texpr(cx, right)?
        } else {
            let bop = op.to_binary_operator().unwrap();
            // The old value: read through the same view.
            let old = self.view_read_at(cx, view, b, &k)?;
            let r = self.texpr(cx, right)?;
            self.tbinary(cx, bop, Val::F64(old), r)
        };
        // The assignment's value is the value assigned, unconverted.
        let result = v.clone();
        // TypedArraySetElement: ToNumber once, before the index check.
        let v = match v {
            Val::Boxed(x) => Val::F64(self.as_f64(cx, Val::Boxed(x))),
            v => v,
        };
        let (i, ok) = self.view_index(cx, view, &k);
        let write = cx.fb.label("elem.write");
        let done = cx.fb.label("elem.written");
        cx.fb.terminate(&format!("br i1 {ok}, label %{write}, label %{done}"));
        cx.fb.block(&write);
        self.view_store(cx, view, &i, &v);
        cx.fb.block(&done);
        Ok(result)
    }

    /// Like `view_read` with the key already evaluated.
    fn view_read_at(&mut self, cx: &mut FnCtx, view: &View, b: &Binding, k: &Val) -> Result<String> {
        self.view_get(cx, view, b, k, false)
    }

    /// `obj[key]` with a view where the value itself is wanted: boxed, and
    /// undefined when it isn't an element.
    pub(super) fn view_read_boxed(&mut self, cx: &mut FnCtx, obj: &Expression, key: &Expression) -> Result<Option<String>> {
        if !self.is_num(cx, key) {
            return Ok(None);
        }
        let Some((view, b)) = self.view_of(cx, obj) else { return Ok(None) };
        let k = self.texpr(cx, key)?;
        let k = match k {
            Val::Boxed(v) => Val::F64(self.as_f64(cx, Val::Boxed(v))),
            k => k,
        };
        Ok(Some(self.view_get(cx, &view, &b, &k, true)?))
    }

    /// Element `k` through the view: a double (ToNumber of what isn't an
    /// element, which is undefined: NaN), or with `boxed` the boxed value.
    fn view_get(&mut self, cx: &mut FnCtx, view: &View, b: &Binding, k: &Val, boxed: bool) -> Result<String> {
        let (i, ok) = self.view_index(cx, view, k);
        let out = if boxed { cx.fb.alloca("elem") } else { cx.fb.alloca_double("elem") };
        let ty = if boxed { "i64" } else { "double" };
        let read = cx.fb.label("elem.read");
        let other = cx.fb.label("elem.other");
        let done = cx.fb.label("elem.done");
        cx.fb.terminate(&format!("br i1 {ok}, label %{read}, label %{other}"));
        cx.fb.block(&read);
        let data = self.view_data(cx, view);
        self.per_kind(cx, view, &mut |_, cx, kind| {
            let (ety, signed) = TA_TYPES[kind as usize];
            let q = cx.fb.value(&format!("getelementptr {ety}, ptr {data}, i64 {i}"));
            let l = cx.fb.value(&format!("load {ety}, ptr {q}"));
            let d = match kind {
                FLOAT64 => l,
                FLOAT32 => cx.fb.value(&format!("fpext float {l} to double")),
                _ => cx.fb.value(&format!("{} {ety} {l} to double", if signed { "sitofp" } else { "uitofp" })),
            };
            let v = if boxed { box_double(&mut cx.fb, &d) } else { d };
            cx.fb.emit(&format!("store {ty} {v}, ptr {out}"));
        });
        cx.fb.terminate(&format!("br label %{done}"));
        // Not an element (out of range, -1, 1.5): undefined, since numeric
        // keys of typed arrays never reach the prototype chain (ToNumber: NaN).
        cx.fb.block(&other);
        let _ = b;
        let v = if boxed { imm(UNDEFINED) } else { f64_const(f64::NAN) };
        cx.fb.emit(&format!("store {ty} {v}, ptr {out}"));
        cx.fb.block(&done);
        Ok(cx.fb.value(&format!("load {ty}, ptr {out}")))
    }
}

// ------------------------------------------------------------- counted loops
//
// `for (let i = a; i < b; i++) body` (or `<=`, `++i`, `i += 1`) where the
// body never assigns `i` and `b` is a literal, a local the loop doesn't
// assign, or a view's `length`: when `a` is an int32 and the bound keeps `i`
// within int32, a copy of the loop counts in an `i32` (which reads of `i`
// use: an index without conversions, and LLVM sees an integer induction
// variable); otherwise the generic loop runs. Loops inside the generic copy
// aren't versioned again, so copies grow with depth, not exponentially.

pub(super) struct Counted {
    name: String,
    bound: Bound,
    inclusive: bool,
}

enum Bound {
    Const(f64),
    Var(Binding),
    ViewLen(View),
}

impl<'s> Compiler<'s> {
    pub(super) fn counted_loop(&self, cx: &FnCtx, s: &ForStatement) -> Option<Counted> {
        if cx.no_loop_versions || s.span.size() > 3000 {
            return None;
        }
        let Some(ForStatementInit::VariableDeclaration(v)) = &s.init else { return None };
        let [d] = v.declarations.as_slice() else { return None };
        let BindingPattern::BindingIdentifier(id) = &d.id else { return None };
        let name = id.name.as_str();
        let b = cx.lookup(name)?;
        if !b.numeric || b.init != Init::Yes || v.kind != VariableDeclarationKind::Let {
            return None;
        }
        let steps = match s.update.as_ref()? {
            Expression::UpdateExpression(u) => {
                u.operator == UpdateOperator::Increment
                    && matches!(&u.argument, SimpleAssignmentTarget::AssignmentTargetIdentifier(t) if t.name == name)
            }
            Expression::AssignmentExpression(a) => {
                a.operator == AssignmentOperator::Addition
                    && matches!(&a.left, AssignmentTarget::AssignmentTargetIdentifier(t) if t.name == name)
                    && matches!(&a.right, Expression::NumericLiteral(n) if n.value == 1.0)
            }
            _ => false,
        };
        let Expression::BinaryExpression(test) = strip_parens(s.test.as_ref()?) else { return None };
        let inclusive = match test.operator {
            BinaryOperator::LessThan => false,
            BinaryOperator::LessEqualThan => true,
            _ => return None,
        };
        if !steps || !matches!(strip_parens(&test.left), Expression::Identifier(l) if l.name == name) {
            return None;
        }
        let mut assigned = vec![name.to_string()];
        let bound = match strip_parens(&test.right) {
            Expression::NumericLiteral(n) => Bound::Const(n.value),
            Expression::Identifier(r) => {
                let rb = cx.resolve(&r.name, r.span)?;
                // A local slot: not a module global (which calls could
                // change), not boxed (closures could), initialised.
                if rb.ptr.starts_with('@') || rb.boxed || rb.init != Init::Yes || rb.int_slot.is_some() {
                    return None;
                }
                assigned.push(r.name.to_string());
                Bound::Var(rb.clone())
            }
            Expression::StaticMemberExpression(m) if m.property.name == "length" => {
                let Expression::Identifier(o) = &m.object else { return None };
                Bound::ViewLen(cx.resolve(&o.name, o.span)?.view.clone()?)
            }
            _ => return None,
        };
        if assigns_any(&s.body, &assigned) {
            return None;
        }
        Some(Counted { name: name.to_string(), bound, inclusive })
    }

    pub(super) fn counted_for(&mut self, cx: &mut FnCtx, s: &ForStatement, c: Counted) -> Result<()> {
        let b = cx.lookup(&c.name).unwrap().clone();
        let start = cx.fb.value(&format!("load double, ptr {}", b.ptr));
        // The bound as a double, and whether it is a number at all (a
        // boxed local might hold an object whose valueOf must run each time).
        let (bound, is_number) = match &c.bound {
            Bound::Const(n) => (f64_const(*n), "true".to_string()),
            Bound::ViewLen(v) => {
                let len = cx.fb.value(&format!("load i64, ptr {}", v.len));
                (cx.fb.value(&format!("uitofp i64 {len} to double")), "true".to_string())
            }
            Bound::Var(rb) if rb.numeric => (cx.fb.value(&format!("load double, ptr {}", rb.ptr)), "true".to_string()),
            Bound::Var(rb) => {
                let v = read_binding(&mut cx.fb, rb);
                let t = cx.fb.value(&format!("lshr i64 {v}, 48"));
                let n = cx.fb.value(&format!("icmp ult i64 {t}, {}", crate::value::TAG_SPECIAL >> 48));
                let safe = cx.fb.value(&format!("select i1 {n}, i64 {v}, i64 0"));
                (cx.fb.value(&format!("bitcast i64 {safe} to double")), n)
            }
        };
        // i < b is i < ceil(b) for integers, i <= b is i < floor(b) + 1.
        let limit = if c.inclusive {
            let f = cx.fb.value(&format!("call double @llvm.floor.f64(double {bound})"));
            cx.fb.value(&format!("fadd double {f}, {}", f64_const(1.0)))
        } else {
            cx.fb.value(&format!("call double @llvm.ceil.f64(double {bound})"))
        };
        let in_i32 = |cx: &mut FnCtx, d: &str| {
            let lo = cx.fb.value(&format!("fcmp oge double {d}, {}", f64_const(-2147483648.0)));
            let hi = cx.fb.value(&format!("fcmp ole double {d}, {}", f64_const(2147483647.0)));
            cx.fb.value(&format!("and i1 {lo}, {hi}"))
        };
        let s_ok = in_i32(cx, &start);
        let safe_start = cx.fb.value(&format!("select i1 {s_ok}, double {start}, double 0.0"));
        let si = cx.fb.value(&format!("fptosi double {safe_start} to i32"));
        let sb = cx.fb.value(&format!("sitofp i32 {si} to double"));
        let s_int = cx.fb.value(&format!("fcmp oeq double {sb}, {start}"));
        let l_ok = in_i32(cx, &limit);
        // -0 compares equal to 0 but must stay -0.
        let bits = cx.fb.value(&format!("bitcast double {start} to i64"));
        let not_neg0 = cx.fb.value(&format!("icmp ne i64 {bits}, {}", imm(0x8000_0000_0000_0000)));
        let ok = cx.fb.value(&format!("and i1 {s_ok}, {s_int}"));
        let ok = cx.fb.value(&format!("and i1 {ok}, {not_neg0}"));
        let ok = cx.fb.value(&format!("and i1 {ok}, {l_ok}"));
        let ok = cx.fb.value(&format!("and i1 {ok}, {is_number}"));
        let fast = cx.fb.label("counted");
        let generic = cx.fb.label("counted.generic");
        let join = cx.fb.label("counted.end");
        cx.fb.terminate(&format!("br i1 {ok}, label %{fast}, label %{generic}"));
        let labels = cx.pending_labels.clone();

        cx.fb.block(&fast);
        let safe_limit = cx.fb.value(&format!("select i1 {l_ok}, double {limit}, double 0.0"));
        let lim = cx.fb.value(&format!("fptosi double {safe_limit} to i32"));
        let iv = cx.fb.alloca("iv");
        cx.fb.emit(&format!("store i32 {si}, ptr {iv}"));
        self.set_int_slot(cx, &c.name, Some(iv.clone()));
        let cond_l = cx.fb.label("counted.cond");
        let body_l = cx.fb.label("counted.body");
        let update_l = cx.fb.label("counted.update");
        cx.fb.block(&cond_l);
        let i = cx.fb.value(&format!("load i32, ptr {iv}"));
        let more = cx.fb.value(&format!("icmp slt i32 {i}, {lim}"));
        cx.fb.terminate(&format!("br i1 {more}, label %{body_l}, label %{join}"));
        cx.fb.block(&body_l);
        self.loop_body(cx, &s.body, &join, &update_l)?;
        cx.fb.block(&update_l);
        let i = cx.fb.value(&format!("load i32, ptr {iv}"));
        let next = cx.fb.value(&format!("add nsw i32 {i}, 1"));
        cx.fb.emit(&format!("store i32 {next}, ptr {iv}"));
        cx.fb.terminate(&format!("br label %{cond_l}"));
        self.set_int_slot(cx, &c.name, None);

        cx.fb.block(&generic);
        cx.pending_labels = labels;
        let outer = std::mem::replace(&mut cx.no_loop_versions, true);
        let r = self.for_rest(cx, s, &[]);
        cx.no_loop_versions = outer;
        r?;
        cx.fb.block(&join);
        Ok(())
    }

    fn set_int_slot(&self, cx: &mut FnCtx, name: &str, slot: Option<String>) {
        for scope in cx.scopes.iter_mut().rev() {
            if let Some(b) = scope.get_mut(name) {
                b.int_slot = slot;
                return;
            }
        }
    }
}

/// Whether `body` assigns any of `names` (or declares a binding with one).
fn assigns_any(body: &Statement, names: &[String]) -> bool {
    struct Scan<'n> {
        names: &'n [String],
        found: bool,
    }
    impl<'a> Visit<'a> for Scan<'_> {
        fn visit_simple_assignment_target(&mut self, t: &SimpleAssignmentTarget<'a>) {
            if let SimpleAssignmentTarget::AssignmentTargetIdentifier(id) = t {
                self.found |= self.names.iter().any(|n| n == id.name.as_str());
            }
            walk::walk_simple_assignment_target(self, t);
        }
        fn visit_assignment_target_property_identifier(&mut self, p: &AssignmentTargetPropertyIdentifier<'a>) {
            self.found |= self.names.iter().any(|n| n == p.binding.name.as_str());
        }
        fn visit_binding_identifier(&mut self, id: &BindingIdentifier<'a>) {
            self.found |= self.names.iter().any(|n| n == id.name.as_str());
        }
    }
    let mut scan = Scan { names, found: false };
    scan.visit_statement(body);
    scan.found
}
