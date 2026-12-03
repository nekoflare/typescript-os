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
use crate::value::TAG_SPECIAL;
use oxc_ast_visit::walk;

#[derive(Clone)]
pub(super) enum Val {
    Boxed(String),
    F64(String),
    I32(String),
    /// An integer in an i64, known to lie in [lo, hi] within ±2^53, where
    /// doubles are exact: the same value the double arithmetic gives, never
    /// -0. Integer math stays in integer registers this way (the idea of
    /// SpiderMonkey's range analysis and JavaScriptCore's Int52).
    Int { v: String, lo: i64, hi: i64 },
}

/// The largest magnitude an `Int` may have: every integer up to it is a double.
const EXACT: i128 = 1 << 53;
const I32_MIN: i64 = i32::MIN as i64;
const I32_MAX: i64 = i32::MAX as i64;

fn f64_const(n: f64) -> String {
    format!("0x{:016X}", n.to_bits())
}

impl<'s> Compiler<'s> {
    /// Whether `e` is a number, with the bindings visible here.
    pub(super) fn is_num(&self, cx: &FnCtx, e: &Expression) -> bool {
        let names = crate::numeric::Names {
            num: &|id| cx.resolve(&id.name, id.span).is_some_and(|b| b.numeric && b.init == Init::Yes),
            global: &|id| cx.resolve(&id.name, id.span).is_none(),
            view: &|id| cx.resolve(&id.name, id.span).is_some_and(|b| b.has_view()),
            call: &|id| self.num_fn(cx, id),
        };
        crate::numeric::is_num(e, &names)
    }

    /// Whether `e` is never a BigInt (numeric.rs), with the bindings visible here.
    pub(super) fn never_big(&self, cx: &FnCtx, e: &Expression) -> bool {
        let names = crate::numeric::Names {
            num: &|id| cx.resolve(&id.name, id.span).is_some_and(|b| b.numeric && b.init == Init::Yes),
            global: &|id| cx.resolve(&id.name, id.span).is_none(),
            view: &|id| cx.resolve(&id.name, id.span).is_some_and(|b| b.has_view()),
            call: &|id| self.num_fn(cx, id),
        };
        crate::numeric::never_big(e, &names)
    }

    /// `num_fns`' parameter count for a call of `id`, if it's one of those
    /// functions (resolved here: not shadowed).
    pub(super) fn num_fn(&self, cx: &FnCtx, id: &IdentifierReference) -> Option<usize> {
        let b = cx.resolve(&id.name, id.span)?;
        if !matches!(b.direct, Some(Direct::Function(_))) {
            return None;
        }
        self.num_fns.get(&b.sym?).copied()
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
            Val::Int { v, .. } => {
                let f = cx.fb.value(&format!("sitofp i64 {v} to double"));
                cx.fb.value(&format!("bitcast double {f} to i64"))
            }
        }
    }

    /// `v` as an i64, for an integer slot: exact, as the range analysis
    /// proved every value stored there an integer in range.
    pub(super) fn as_i64(&mut self, cx: &mut FnCtx, v: Val) -> String {
        match v {
            Val::Int { v, .. } => v,
            Val::I32(i) => cx.fb.value(&format!("sext i32 {i} to i64")),
            v => {
                let d = self.as_f64(cx, v);
                cx.fb.value(&format!("fptosi double {d} to i64"))
            }
        }
    }

    /// A numeric binding's value.
    fn read_numeric(&mut self, cx: &mut FnCtx, b: &Binding) -> Val {
        match b.int_range {
            Some((lo, hi)) => Val::Int { v: cx.fb.value(&format!("load i64, ptr {}", b.ptr)), lo, hi },
            None => Val::F64(cx.fb.value(&format!("load double, ptr {}", b.ptr))),
        }
    }

    /// Store `v` into numeric binding `b`'s slot.
    fn write_numeric(&mut self, cx: &mut FnCtx, b: &Binding, v: Val) {
        if b.int_range.is_some() {
            let i = self.as_i64(cx, v);
            cx.fb.emit(&format!("store i64 {i}, ptr {}", b.ptr));
        } else {
            let d = self.as_f64(cx, v);
            cx.fb.emit(&format!("store double {d}, ptr {}", b.ptr));
        }
    }

    /// `v` as an integer with bounds, if it is one (an int32 is).
    fn as_int(&mut self, cx: &mut FnCtx, v: &Val) -> Option<(String, i64, i64)> {
        match v {
            Val::Int { v, lo, hi } => Some((v.clone(), *lo, *hi)),
            Val::I32(i) => Some((cx.fb.value(&format!("sext i32 {i} to i64")), I32_MIN, I32_MAX)),
            _ => None,
        }
    }

    /// ToNumber.
    pub(super) fn as_f64(&mut self, cx: &mut FnCtx, v: Val) -> String {
        match v {
            Val::F64(d) => d,
            Val::I32(i) => cx.fb.value(&format!("sitofp i32 {i} to double")),
            Val::Int { v, .. } => cx.fb.value(&format!("sitofp i64 {v} to double")),
            Val::Boxed(v) => cx.fb.value(&format!("call double @jsos.to_double(i64 {v})")),
        }
    }

    /// ToInt32.
    fn as_i32(&mut self, cx: &mut FnCtx, v: Val) -> String {
        match v {
            Val::I32(i) => i,
            Val::Int { v, .. } => cx.fb.value(&format!("trunc i64 {v} to i32")),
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
        let before = self.debug_at(cx, e.span().start);
        let r = self.try_texpr_at(cx, e);
        cx.fb.loc = before;
        r
    }

    fn try_texpr_at(&mut self, cx: &mut FnCtx, e: &Expression) -> Result<Option<Val>> {
        Ok(Some(match e {
            Expression::NumericLiteral(n) => {
                let x = n.value;
                if x.fract() == 0.0 && (x.abs() as i128) <= EXACT && !(x == 0.0 && x.is_sign_negative()) {
                    Val::Int { v: (x as i64).to_string(), lo: x as i64, hi: x as i64 }
                } else {
                    Val::F64(f64_const(x))
                }
            }
            Expression::ParenthesizedExpression(p) => return self.try_texpr(cx, &p.expression),
            Expression::Identifier(id) => match cx.resolve(&id.name, id.span).filter(|b| b.numeric && b.init == Init::Yes).cloned() {
                Some(Binding { int_slot: Some(slot), .. }) => Val::I32(cx.fb.value(&format!("load i32, ptr {slot}"))),
                Some(Binding { int_range: Some((lo, hi)), ptr, .. }) => Val::Int { v: cx.fb.value(&format!("load i64, ptr {ptr}")), lo, hi },
                Some(b) => Val::F64(cx.fb.value(&format!("load double, ptr {}", b.ptr))),
                None => return Ok(None),
            },
            // Numbers only: an operand that isn't a BigInt rules out the
            // other being one (numeric.rs); else the generic operator.
            Expression::BinaryExpression(b) if b.operator != BinaryOperator::Exponential && self.is_num(cx, e) => {
                let l = self.texpr(cx, &b.left)?;
                let r = self.texpr(cx, &b.right)?;
                self.tbinary(cx, b.operator, l, r)
            }
            Expression::UnaryExpression(u) => match u.operator {
                UnaryOperator::UnaryNegation | UnaryOperator::BitwiseNot if !self.never_big(cx, &u.argument) => return Ok(None),
                UnaryOperator::UnaryNegation => {
                    let v = self.texpr(cx, &u.argument)?;
                    // -x of an integer that can't be 0 (which would give -0).
                    if let Val::Int { v: x, lo, hi } = &v {
                        if *lo > 0 || *hi < 0 {
                            return Ok(Some(Val::Int { v: cx.fb.value(&format!("sub nsw i64 0, {x}")), lo: -hi, hi: -lo }));
                        }
                    }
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
                if let Some((lo, hi)) = b.int_range {
                    // In range by the analysis, which saw this update.
                    let old = cx.fb.value(&format!("load i64, ptr {}", b.ptr));
                    let op = if u.operator == UpdateOperator::Increment { "add" } else { "sub" };
                    let new = cx.fb.value(&format!("{op} nsw i64 {old}, 1"));
                    cx.fb.emit(&format!("store i64 {new}, ptr {}", b.ptr));
                    return Ok(Some(Val::Int { v: if u.prefix { new } else { old }, lo, hi }));
                }
                let old = cx.fb.value(&format!("load double, ptr {}", b.ptr));
                let op = if u.operator == UpdateOperator::Increment { "fadd" } else { "fsub" };
                let new = cx.fb.value(&format!("{op} double {old}, {}", f64_const(1.0)));
                cx.fb.emit(&format!("store double {new}, ptr {}", b.ptr));
                Val::F64(if u.prefix { new } else { old })
            }
            Expression::CallExpression(c) => {
                if let Some(v) = self.try_math_call(cx, c)? {
                    return Ok(Some(v));
                }
                return self.try_inline(cx, c);
            }
            Expression::ComputedMemberExpression(m) if !m.optional && self.is_num(cx, &m.expression) => {
                let Some((view, b)) = self.view_of(cx, &m.object) else { return Ok(None) };
                match self.unchecked_index(cx, m)? {
                    Some(i) => self.view_value(cx, &view, &i),
                    None => Val::F64(self.view_read(cx, &view, &b, &m.expression)?),
                }
            }
            Expression::AssignmentExpression(a) if matches!(&a.left, AssignmentTarget::ComputedMemberExpression(_)) => {
                let AssignmentTarget::ComputedMemberExpression(m) = &a.left else { unreachable!() };
                let numeric_op = match a.operator {
                    AssignmentOperator::Assign => true,
                    op => op.to_binary_operator().is_some_and(|b| {
                        (always_number(b) && b != BinaryOperator::Exponential)
                            || (b == BinaryOperator::Addition && self.never_big(cx, &a.right))
                    }),
                };
                if m.optional || !numeric_op || !self.is_num(cx, &m.expression) {
                    return Ok(None);
                }
                let Some((view, b)) = self.view_of(cx, &m.object) else { return Ok(None) };
                match self.unchecked_index(cx, m)? {
                    Some(i) => self.view_assign_at(cx, &view, &i, a.operator, &a.right)?,
                    None => self.view_assign(cx, &view, &b, &m.expression, a.operator, &a.right)?,
                }
            }
            Expression::AssignmentExpression(a) => {
                let AssignmentTarget::AssignmentTargetIdentifier(id) = &a.left else { return Ok(None) };
                let Some(b) = self.numeric_binding(cx, id) else { return Ok(None) };
                let v = match a.operator {
                    AssignmentOperator::Assign => self.texpr(cx, &a.right)?,
                    AssignmentOperator::Addition if !self.never_big(cx, &a.right) => return Ok(None),
                    op => match op.to_binary_operator() {
                        Some(bop) if always_number(bop) && bop != BinaryOperator::Exponential || bop == BinaryOperator::Addition => {
                            let old = self.read_numeric(cx, &b);
                            let r = self.texpr(cx, &a.right)?;
                            self.tbinary(cx, bop, old, r)
                        }
                        _ => return Ok(None),
                    },
                };
                self.write_numeric(cx, &b, v.clone());
                v
            }
            _ => return Ok(None),
        }))
    }

    /// A numeric binary operator on evaluated operands.
    fn tbinary(&mut self, cx: &mut FnCtx, op: BinaryOperator, l: Val, r: Val) -> Val {
        // A boxed operand is ToNumeric'd now: a BigInt meeting a number is
        // a TypeError (`>>>` has its own).
        let conv = if op == BinaryOperator::ShiftRightZeroFill { "ushr" } else { "mix" };
        let unbox = |cx: &mut FnCtx, v: Val| match v {
            Val::Boxed(b) => Val::F64(cx.fb.value(&format!("call double @jsos.to_double_{conv}(i64 {b})"))),
            v => v,
        };
        let l = unbox(cx, l);
        let r = unbox(cx, r);
        if let Some(v) = self.int_binary(cx, op, &l, &r) {
            return v;
        }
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
            // The runtime's pow: ECMAScript's cases (NaN ** 0, 1 ** Infinity) aren't C's.
            BinaryOperator::Exponential => {
                let x = self.as_f64(cx, l);
                let y = self.as_f64(cx, r);
                Val::F64(cx.fb.value(&format!("call double @jsos_pow(double {x}, double {y})")))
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

    /// `op` on two integers with bounds, in integer registers, when the
    /// result is the exact one the double arithmetic gives: within ±2^53, and
    /// (for `*`, `%`) never -0.
    fn int_binary(&mut self, cx: &mut FnCtx, op: BinaryOperator, l: &Val, r: &Val) -> Option<Val> {
        let fits = |lo: i128, hi: i128| lo >= -EXACT && hi <= EXACT;
        match op {
            BinaryOperator::Addition | BinaryOperator::Subtraction | BinaryOperator::Multiplication => {
                if !matches!(l, Val::Int { .. } | Val::I32(_)) || !matches!(r, Val::Int { .. } | Val::I32(_)) {
                    return None;
                }
                let (a, alo, ahi) = self.as_int(cx, l)?;
                let (b, blo, bhi) = self.as_int(cx, r)?;
                let (alo, ahi, blo, bhi) = (alo as i128, ahi as i128, blo as i128, bhi as i128);
                let (lo, hi, instr) = match op {
                    BinaryOperator::Addition => (alo + blo, ahi + bhi, "add"),
                    BinaryOperator::Subtraction => (alo - bhi, ahi - blo, "sub"),
                    _ => {
                        // 0 times a negative number is -0: rule it out.
                        let zero = |lo: i128, hi: i128| lo <= 0 && hi >= 0;
                        let neg = |lo: i128| lo < 0;
                        if (zero(alo, ahi) && neg(blo)) || (zero(blo, bhi) && neg(alo)) {
                            return None;
                        }
                        let p = [alo * blo, alo * bhi, ahi * blo, ahi * bhi];
                        (*p.iter().min().unwrap(), *p.iter().max().unwrap(), "mul")
                    }
                };
                if !fits(lo, hi) {
                    return None;
                }
                // A result that fits in 32 bits is computed in 32 bits (+, -
                // and * wrap modulo 2^32, so its bits are right) and then
                // extended: narrow operations LLVM vectorises in 32-bit lanes.
                let ext = if lo >= 0 && hi <= u32::MAX as i128 {
                    Some("zext")
                } else if lo >= I32_MIN as i128 && hi <= I32_MAX as i128 {
                    Some("sext")
                } else {
                    None
                };
                let v = match ext {
                    Some(ext) => {
                        let x = cx.fb.value(&format!("trunc i64 {a} to i32"));
                        let y = cx.fb.value(&format!("trunc i64 {b} to i32"));
                        let r = cx.fb.value(&format!("{instr} i32 {x}, {y}"));
                        cx.fb.value(&format!("{ext} i32 {r} to i64"))
                    }
                    None => cx.fb.value(&format!("{instr} nsw i64 {a}, {b}")),
                };
                Some(Val::Int { v, lo: lo as i64, hi: hi as i64 })
            }
            BinaryOperator::Remainder => {
                // x % y with x >= 0 and y > 0: never -0, and the integer remainder.
                let (Val::Int { lo: alo, .. }, Val::Int { lo: blo, .. }) = (l, r) else { return None };
                if *alo < 0 || *blo <= 0 {
                    return None;
                }
                let (a, _, ahi) = self.as_int(cx, l)?;
                let (b, _, bhi) = self.as_int(cx, r)?;
                Some(Val::Int { v: cx.fb.value(&format!("urem i64 {a}, {b}")), lo: 0, hi: ahi.min(bhi - 1) })
            }
            BinaryOperator::BitwiseAnd => {
                // A non-negative int32 operand bounds the result.
                let bound = |v: &Val| match v {
                    Val::Int { lo, hi, .. } if *lo >= 0 && *hi <= I32_MAX => Some(*hi),
                    _ => None,
                };
                let hi = match (bound(l), bound(r)) {
                    (Some(a), Some(b)) => a.min(b),
                    (Some(a), None) | (None, Some(a)) => a,
                    (None, None) => return None,
                };
                let x = self.as_i32(cx, l.clone());
                let y = self.as_i32(cx, r.clone());
                let a = cx.fb.value(&format!("and i32 {x}, {y}"));
                Some(Val::Int { v: cx.fb.value(&format!("zext i32 {a} to i64")), lo: 0, hi })
            }
            BinaryOperator::ShiftRightZeroFill | BinaryOperator::ShiftRight => {
                // By a constant: the result's bounds follow from the count.
                let Val::Int { lo: n, hi: n2, .. } = r else { return None };
                if n != n2 {
                    return None;
                }
                let count = (*n & 31) as u32;
                let x = self.as_i32(cx, l.clone());
                if op == BinaryOperator::ShiftRightZeroFill {
                    let sh = cx.fb.value(&format!("lshr i32 {x}, {count}"));
                    Some(Val::Int { v: cx.fb.value(&format!("zext i32 {sh} to i64")), lo: 0, hi: (u32::MAX >> count) as i64 })
                } else {
                    let sh = cx.fb.value(&format!("ashr i32 {x}, {count}"));
                    Some(Val::Int { v: cx.fb.value(&format!("sext i32 {sh} to i64")), lo: I32_MIN >> count, hi: I32_MAX >> count })
                }
            }
            _ => None,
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
        if matches!(l, Val::Int { .. } | Val::I32(_)) && matches!(r, Val::Int { .. } | Val::I32(_)) {
            let (x, _, _) = self.as_int(cx, &l).unwrap();
            let (y, _, _) = self.as_int(cx, &r).unwrap();
            let ipred = match pred {
                "olt" => "slt",
                "ogt" => "sgt",
                "ole" => "sle",
                "oge" => "sge",
                "oeq" => "eq",
                _ => "ne",
            };
            return Ok(Some(cx.fb.value(&format!("icmp {ipred} i64 {x}, {y}"))));
        }
        // A side that may be a BigInt (or an object that becomes one)
        // compares as a double only when it is a number; anything else goes
        // to the runtime's operator.
        let maybe_big = |this: &Self, cx: &FnCtx, v: &Val, e: &Expression| match v {
            Val::Boxed(b) if !this.never_big(cx, e) => Some(b.clone()),
            _ => None,
        };
        let check = [maybe_big(self, cx, &l, &b.left), maybe_big(self, cx, &r, &b.right)];
        if check.iter().all(Option::is_none) {
            let x = self.as_f64(cx, l);
            let y = self.as_f64(cx, r);
            return Ok(Some(cx.fb.value(&format!("fcmp {pred} double {x}, {y}"))));
        }
        let mut nums = "true".to_string();
        for v in check.iter().flatten() {
            let t = cx.fb.value(&format!("lshr i64 {v}, 48"));
            let n = cx.fb.value(&format!("icmp ult i64 {t}, {}", TAG_SPECIAL >> 48));
            nums = cx.fb.value(&format!("and i1 {nums}, {n}"));
        }
        let slot = cx.fb.alloca("cmp");
        let fast_l = cx.fb.label("cmp.num");
        let slow_l = cx.fb.label("cmp.generic");
        let done_l = cx.fb.label("cmp.done");
        cx.fb.terminate(&format!("br i1 {nums}, label %{fast_l}, label %{slow_l}"));
        cx.fb.block(&fast_l);
        let x = self.as_f64(cx, l.clone());
        let y = self.as_f64(cx, r.clone());
        let f = cx.fb.value(&format!("fcmp {pred} double {x}, {y}"));
        let fz = cx.fb.value(&format!("zext i1 {f} to i64"));
        cx.fb.emit(&format!("store i64 {fz}, ptr {slot}"));
        cx.fb.terminate(&format!("br label %{done_l}"));
        cx.fb.block(&slow_l);
        let lb = self.box_val(cx, l);
        let rb = self.box_val(cx, r);
        let op = binary_op(b.operator).unwrap();
        let g = cx.fb.value(&format!("call i64 @jsos_{op}(i64 {lb}, i64 {rb})"));
        let gt = cx.fb.value(&format!("icmp eq i64 {g}, {}", c(TRUE)));
        let gz = cx.fb.value(&format!("zext i1 {gt} to i64"));
        cx.fb.emit(&format!("store i64 {gz}, ptr {slot}"));
        cx.fb.terminate(&format!("br label %{done_l}"));
        cx.fb.block(&done_l);
        let v = cx.fb.value(&format!("load i64, ptr {slot}"));
        Ok(Some(cx.fb.value(&format!("trunc i64 {v} to i1"))))
    }
}

fn strip_parens<'e, 'a>(mut e: &'e Expression<'a>) -> &'e Expression<'a> {
    while let Expression::ParenthesizedExpression(p) = e {
        e = &p.expression;
    }
    e
}

/// Box a double, canonicalising NaN (kernel/runtime/src/value.h).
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

use crate::numeric::TA_NAMES;
/// LLVM element type of each kind, and whether it is a signed integer.
const TA_TYPES: &[(&str, bool)] = &[
    ("i8", true), ("i8", false), ("i8", false), ("i16", true), ("i16", false), ("i32", true), ("i32", false),
    ("float", false), ("double", false),
];
const UINT8_CLAMPED: u64 = 2;
/// The kinds a body gets a copy of its own for (`versioned_body`): not
/// Int8Array or Uint8ClampedArray, which hardly anything uses; those take
/// the copy with dynamic views.
const KIND_COPIES: &[u64] = &[1, 3, 4, 5, 6, FLOAT32, FLOAT64];
const FLOAT32: u64 = 7;
const FLOAT64: u64 = 8;
/// Byte offsets in an object cell (kernel/runtime/src/object.h).
const OBJ_LENGTH: u64 = 8 + 8 * 5;
const TA_DATA: u64 = 8 + 8 * 7;
const TA_KIND: u64 = 8 + 8 * 8;

#[derive(Clone)]
pub(super) struct View {
    /// i64 slots holding the data pointer and the length.
    data: String,
    len: String,
    kind: ViewKind,
    /// A module's typed array (`View::module`): its global and name. What
    /// isn't an element goes the generic way, through the binding as it is
    /// then (in its TDZ, or undefined, the view is empty).
    pub(super) module: Option<(String, String)>,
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
        View { data, len, kind, module: None }
    }

    /// The view of a module's `const t = new Int8Array(...)` (or a `var`
    /// nothing reassigns), from its global, in the function's entry block:
    /// that binding only ever holds that typed array, once it's
    /// initialised. Before, it holds `HOLE` (or undefined), and the view is
    /// empty (`@jsos.zero_view`).
    pub(super) fn module(fb: &mut FunctionBuilder, global: &str, name: &str, kind: u64) -> View {
        let g = fb.prelude(&format!("load i64, ptr {global}"));
        let hole = fb.prelude(&format!("icmp eq i64 {g}, {}", imm(crate::value::HOLE)));
        let undef = fb.prelude(&format!("icmp eq i64 {g}, {}", imm(UNDEFINED)));
        let none = fb.prelude(&format!("or i1 {hole}, {undef}"));
        let sh = fb.prelude(&format!("shl i64 {g}, 16"));
        let a = fb.prelude(&format!("ashr i64 {sh}, 16"));
        let p = fb.prelude(&format!("inttoptr i64 {a} to ptr"));
        let cell = fb.prelude(&format!("select i1 {none}, ptr @jsos.zero_view, ptr {p}"));
        let field = |fb: &mut FunctionBuilder, off: u64| {
            let q = fb.prelude(&format!("getelementptr i8, ptr {cell}, i64 {off}"));
            let v = fb.prelude(&format!("load i64, ptr {q}"));
            let slot = fb.alloca("view");
            fb.prelude_emit(&format!("store i64 {v}, ptr {slot}"));
            slot
        };
        let data = field(fb, TA_DATA);
        let len = field(fb, OBJ_LENGTH);
        View { data, len, kind: ViewKind::Static(kind), module: Some((global.to_string(), name.to_string())) }
    }
}

/// `@jsos.zero_view`: an empty object cell, the view of a module's typed
/// array before it's initialised (`View::module`).
pub(super) const ZERO_VIEW: &str = "@jsos.zero_view = internal constant [16 x i64] zeroinitializer";

/// Whether the body indexes one of `views` inside a loop: what copies per
/// kind pay off for (a loop over one kind's elements vectorises; a few
/// accesses outside loops cost only a switch each).
pub(super) fn indexes_in_loop(body: &FunctionBody, views: &[String]) -> bool {
    struct Scan<'v> {
        views: &'v [String],
        depth: u32,
        found: bool,
    }
    impl<'a> Visit<'a> for Scan<'_> {
        fn visit_computed_member_expression(&mut self, m: &ComputedMemberExpression<'a>) {
            if self.depth > 0 {
                if let Expression::Identifier(id) = strip_parens(&m.object) {
                    self.found |= self.views.iter().any(|v| v == id.name.as_str());
                }
            }
            walk::walk_computed_member_expression(self, m);
        }
        fn visit_for_statement(&mut self, s: &ForStatement<'a>) {
            self.depth += 1;
            walk::walk_for_statement(self, s);
            self.depth -= 1;
        }
        fn visit_for_of_statement(&mut self, s: &ForOfStatement<'a>) {
            self.depth += 1;
            walk::walk_for_of_statement(self, s);
            self.depth -= 1;
        }
        fn visit_for_in_statement(&mut self, s: &ForInStatement<'a>) {
            self.depth += 1;
            walk::walk_for_in_statement(self, s);
            self.depth -= 1;
        }
        fn visit_while_statement(&mut self, s: &WhileStatement<'a>) {
            self.depth += 1;
            walk::walk_while_statement(self, s);
            self.depth -= 1;
        }
        fn visit_do_while_statement(&mut self, s: &DoWhileStatement<'a>) {
            self.depth += 1;
            walk::walk_do_while_statement(self, s);
            self.depth -= 1;
        }
    }
    let mut scan = Scan { views, depth: 0, found: false };
    scan.visit_function_body(body);
    scan.found
}

/// The parameters a function's body never assigns that it indexes
/// (`p[k]`: views if they are typed arrays) and that it uses as numbers
/// (operands of arithmetic, bitwise operators and comparisons, keys, values
/// stored into elements), if the body has no nested functions or classes
/// (it is compiled in several copies).
pub(super) fn version_params(src: &FnSrc, body: &FunctionBody) -> (Vec<String>, Vec<String>) {
    #[derive(Default)]
    struct Scan {
        indexed: HashSet<String>,
        numeric: HashSet<String>,
        /// Passed straight to a function call (helpers taking pixels and colors).
        call_args: HashSet<String>,
        assigned: HashSet<String>,
        /// Names the body declares (shadowing a parameter somewhere).
        shadowed: HashSet<String>,
        /// Indexed, but holding objects (`p[i].x`, `p.push(x)`): not a typed array.
        objects: HashSet<String>,
        /// Locals initialised to an element (`const v = p[i]`), by the indexed name.
        elements: HashMap<String, String>,
        nested: bool,
    }
    impl Scan {
        /// The name `e` indexes (`p[i]`), or the one whose element local `e` names.
        fn element_of(&self, e: &Expression) -> Option<String> {
            match strip_parens(e) {
                Expression::ComputedMemberExpression(m) => match strip_parens(&m.object) {
                    Expression::Identifier(id) => Some(id.name.to_string()),
                    _ => None,
                },
                Expression::Identifier(id) => self.elements.get(id.name.as_str()).cloned(),
                _ => None,
            }
        }
        fn operand(&mut self, e: &Expression) {
            match strip_parens(e) {
                Expression::Identifier(id) => {
                    self.numeric.insert(id.name.to_string());
                }
                // Either branch may be the value: both are used as numbers.
                Expression::ConditionalExpression(c) => {
                    self.operand(&c.consequent);
                    self.operand(&c.alternate);
                }
                _ => {}
            }
        }
    }
    impl<'a> Visit<'a> for Scan {
        fn visit_computed_member_expression(&mut self, m: &ComputedMemberExpression<'a>) {
            if let Expression::Identifier(id) = &m.object {
                self.indexed.insert(id.name.to_string());
            }
            // A typed array's elements are numbers: indexing one isn't done.
            if let Some(p) = self.element_of(&m.object) {
                self.objects.insert(p);
            }
            self.operand(&m.expression);
            walk::walk_computed_member_expression(self, m);
        }
        fn visit_binary_expression(&mut self, b: &BinaryExpression<'a>) {
            if always_number(b.operator)
                || matches!(
                    b.operator,
                    BinaryOperator::LessThan | BinaryOperator::GreaterThan | BinaryOperator::LessEqualThan | BinaryOperator::GreaterEqualThan
                )
            {
                self.operand(&b.left);
                self.operand(&b.right);
            }
            // `+` adds numbers unless a string is involved.
            let string = |e: &Expression| matches!(strip_parens(e), Expression::StringLiteral(_) | Expression::TemplateLiteral(_));
            if b.operator == BinaryOperator::Addition && !string(&b.left) && !string(&b.right) {
                self.operand(&b.left);
                self.operand(&b.right);
            }
            walk::walk_binary_expression(self, b);
        }
        // Math.min(a, b) and friends take numbers.
        fn visit_call_expression(&mut self, c: &CallExpression<'a>) {
            if crate::numeric::math_call(c).is_some() {
                for a in &c.arguments {
                    if let Some(e) = a.as_expression() {
                        self.operand(e);
                    }
                }
            } else if matches!(c.callee, Expression::Identifier(_)) {
                for a in &c.arguments {
                    if let Some(Expression::Identifier(id)) = a.as_expression().map(strip_parens) {
                        self.call_args.insert(id.name.to_string());
                    }
                }
            }
            walk::walk_call_expression(self, c);
        }
        fn visit_unary_expression(&mut self, u: &UnaryExpression<'a>) {
            if matches!(u.operator, UnaryOperator::UnaryNegation | UnaryOperator::UnaryPlus | UnaryOperator::BitwiseNot) {
                self.operand(&u.argument);
            }
            walk::walk_unary_expression(self, u);
        }
        fn visit_assignment_expression(&mut self, a: &AssignmentExpression<'a>) {
            if matches!(a.left, AssignmentTarget::ComputedMemberExpression(_)) {
                self.operand(&a.right);
            }
            walk::walk_assignment_expression(self, a);
        }
        // `let y = y0`: y0 is likely a number if y is used as one; if it
        // isn't, only the fast copy is lost.
        fn visit_variable_declarator(&mut self, d: &VariableDeclarator<'a>) {
            if let Some(init) = &d.init {
                self.operand(init);
                if let (BindingPattern::BindingIdentifier(id), Expression::ComputedMemberExpression(_)) = (&d.id, strip_parens(init)) {
                    if let Some(p) = self.element_of(init) {
                        self.elements.insert(id.name.to_string(), p);
                    }
                }
            }
            walk::walk_variable_declarator(self, d);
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
            self.shadowed.insert(id.name.to_string());
        }
        fn visit_static_member_expression(&mut self, m: &StaticMemberExpression<'a>) {
            // Numbers have no properties worth reading (an element's), and
            // typed arrays none of an Array's that change its length.
            if let Some(p) = self.element_of(&m.object) {
                self.objects.insert(p);
            } else if let Expression::Identifier(id) = strip_parens(&m.object) {
                if matches!(m.property.name.as_str(), "push" | "pop" | "shift" | "unshift" | "splice" | "concat" | "flat" | "flatMap") {
                    self.objects.insert(id.name.to_string());
                }
            }
            walk::walk_static_member_expression(self, m);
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
        return (vec![], vec![]);
    }
    let mut scan = Scan::default();
    scan.visit_function_body(body);
    if scan.nested {
        return (vec![], vec![]);
    }
    let (mut views, mut nums) = (vec![], vec![]);
    for p in src.param_items() {
        if let BindingPattern::BindingIdentifier(id) = &p.pattern {
            let name = id.name.to_string();
            if scan.shadowed.contains(&name) || views.contains(&name) || nums.contains(&name) {
                continue;
            }
            if scan.objects.contains(&name) {
                continue;
            }
            // An assigned parameter can't be a view (it's loaded once), but
            // it can be a number if every assignment keeps it one (the
            // typed copy's numeric analysis says; versioned_body).
            if scan.indexed.contains(&name) {
                if !scan.assigned.contains(&name) {
                    views.push(name);
                }
            } else if scan.numeric.contains(&name) {
                nums.push(name);
            }
        }
    }
    // In a function over typed arrays, what it hands to helper functions
    // (a color, a coordinate) is most likely a number too; if it isn't, the
    // check at entry takes the generic copy.
    if !views.is_empty() {
        for p in src.param_items() {
            if let BindingPattern::BindingIdentifier(id) = &p.pattern {
                let name = id.name.to_string();
                if scan.call_args.contains(&name) && !scan.shadowed.contains(&name) && !scan.indexed.contains(&name) && !scan.objects.contains(&name) && !views.contains(&name) && !nums.contains(&name) {
                    nums.push(name);
                }
            }
        }
    }
    (views, nums)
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

    /// A function body that indexes parameters `views` and uses parameters
    /// `nums` as numbers, compiled in copies picked on entry. When the views
    /// are typed arrays and the numbers are numbers, a copy with views and
    /// with the numbers unboxed (and the numeric analysis redone assuming
    /// them): one per kind when all views share one (small functions only:
    /// there are seven, `KIND_COPIES`), else one with dynamic views. Otherwise the generic copy.
    pub(super) fn versioned_body(
        &mut self,
        cx: &mut FnCtx,
        src: &FnSrc,
        views: &[String],
        nums: &[String],
        stmts: &[Statement],
        small: bool,
    ) -> Result<()> {
        let mut all = "true".to_string();
        let mut view_values = vec![];
        for name in views {
            let b = cx.lookup(name).unwrap().clone();
            let v = read_binding(&mut cx.fb, &b);
            let t = cx.fb.value(&format!("call i32 @jsos_is_typed_array(i64 {v})"));
            let t = cx.fb.value(&format!("icmp ne i32 {t}, 0"));
            all = cx.fb.value(&format!("and i1 {all}, {t}"));
            view_values.push(v);
        }
        let mut num_values = vec![];
        for name in nums {
            let b = cx.lookup(name).unwrap().clone();
            let v = read_binding(&mut cx.fb, &b);
            let t = cx.fb.value(&format!("lshr i64 {v}, 48"));
            let n = cx.fb.value(&format!("icmp ult i64 {t}, {}", crate::value::TAG_SPECIAL >> 48));
            all = cx.fb.value(&format!("and i1 {all}, {n}"));
            num_values.push(v);
        }
        let fast = cx.fb.label("typed");
        let generic = cx.fb.label("generic");
        let end = cx.fb.label("versions.end");
        cx.fb.terminate(&format!("br i1 {all}, label %{fast}, label %{generic}"));
        cx.fb.block(&fast);
        let loaded: Vec<View> = view_values.iter().map(|v| View::load(&mut cx.fb, v, None)).collect();
        // The numbers, unboxed, in double slots of their own.
        let mut num_slots = vec![];
        for v in &num_values {
            let slot = cx.fb.alloca_double("param");
            let d = cx.fb.value(&format!("bitcast i64 {v} to double"));
            cx.fb.emit(&format!("store double {d}, ptr {slot}"));
            num_slots.push(slot);
        }
        let dynamic = cx.fb.label("typed.dynamic");
        let mut versions: Vec<(String, Option<u64>)> = vec![];
        if small && !loaded.is_empty() {
            let kind_of = |fb: &mut FunctionBuilder, v: &View| match &v.kind {
                ViewKind::Dynamic(slot) => fb.value(&format!("load i64, ptr {slot}")),
                ViewKind::Static(k) => k.to_string(),
            };
            let k0 = kind_of(&mut cx.fb, &loaded[0]);
            let mut same = "true".to_string();
            for v in &loaded[1..] {
                let k = kind_of(&mut cx.fb, v);
                let eq = cx.fb.value(&format!("icmp eq i64 {k}, {k0}"));
                same = cx.fb.value(&format!("and i1 {same}, {eq}"));
            }
            let uniform = cx.fb.label("typed.uniform");
            cx.fb.terminate(&format!("br i1 {same}, label %{uniform}, label %{dynamic}"));
            cx.fb.block(&uniform);
            let labels: Vec<(String, u64)> = KIND_COPIES.iter().map(|&k| (cx.fb.label(&format!("typed.kind{k}")), k)).collect();
            let cases: Vec<String> = labels.iter().map(|(l, k)| format!("i64 {k}, label %{l}")).collect();
            cx.fb.terminate(&format!("switch i64 {k0}, label %{dynamic} [ {} ]", cases.join(" ")));
            versions.extend(labels.into_iter().map(|(l, k)| (l, Some(k))));
        } else {
            cx.fb.terminate(&format!("br label %{dynamic}"));
        }
        versions.push((dynamic, None));
        versions.push((generic, None));

        let originals: Vec<Binding> = views.iter().chain(nums).map(|n| cx.lookup(n).unwrap().clone()).collect();
        let generic_numeric = cx.numeric.clone();
        let generic_ranges = cx.int_ranges.clone();
        let assumed: HashSet<SymbolId> = nums.iter().filter_map(|n| cx.lookup(n).unwrap().sym).collect();
        let mut view_syms: HashSet<SymbolId> = views.iter().filter_map(|n| cx.lookup(n).unwrap().sym).collect();
        view_syms.extend(module_view_syms(cx));
        let (typed_numeric, typed_ranges, typed_params) = if nums.is_empty() && views.is_empty() {
            (generic_numeric.clone(), generic_ranges.clone(), HashSet::new())
        } else {
            let n = super::numeric_fn(src, &|sym| self.excluded(sym), &assumed, &view_syms, self.scoping, &self.num_fns);
            (n.spans, n.ranges, n.params)
        };
        let mut param_names = HashSet::new();
        for p in src.param_items() {
            let mut names = Vec::new();
            pattern_names(&p.pattern, &mut names);
            param_names.extend(names.into_iter().map(|(_, n)| n));
        }
        if let Some(r) = src.params.and_then(|p| p.rest.as_ref()) {
            let mut names = Vec::new();
            pattern_names(&r.rest.argument, &mut names);
            param_names.extend(names.into_iter().map(|(_, n)| n));
        }
        let n = versions.len();
        // Only one copy runs per call: each gets the whole inlining budget.
        let budget_start = cx.inlined;
        let mut budget_end = budget_start;
        for (vi, (label, kind)) in versions.into_iter().enumerate() {
            cx.fb.block(&label);
            cx.inlined = budget_start;
            let typed = vi + 1 < n;
            for (name, view) in views.iter().zip(&loaded) {
                let view = typed.then(|| match kind {
                    Some(k) => View { kind: ViewKind::Static(k), ..view.clone() },
                    None => view.clone(),
                });
                cx.scopes[cx.fn_scope].get_mut(name.as_str()).unwrap().view = view;
            }
            for ((name, slot), original) in nums.iter().zip(&num_slots).zip(&originals[views.len()..]) {
                let b = cx.scopes[cx.fn_scope].get_mut(name.as_str()).unwrap();
                *b = original.clone();
                // An assigned parameter some assignment may make a non-number stays boxed.
                if typed && original.sym.is_some_and(|s| typed_params.contains(&s)) {
                    b.ptr = slot.clone();
                    b.numeric = true;
                }
            }
            cx.numeric = if typed { typed_numeric.clone() } else { generic_numeric.clone() };
            cx.int_ranges = if typed { typed_ranges.clone() } else { generic_ranges.clone() };
            cx.scopes.push(HashMap::new());
            // The body's `var`s again, as this copy's analysis has them
            // (numeric ones may index views only this copy has).
            let saved_fn_scope = cx.fn_scope;
            cx.fn_scope = cx.scopes.len() - 1;
            hoist_vars_except(cx, stmts, &param_names);
            self.predeclare(cx, &stmts.iter().collect::<Vec<_>>(), Init::No)?;
            for s in stmts {
                self.stmt(cx, s)?;
            }
            cx.scopes.pop();
            cx.fn_scope = saved_fn_scope;
            if !cx.fb.is_terminated() {
                cx.fb.terminate(&format!("br label %{end}"));
            }
            budget_end = budget_end.max(cx.inlined);
        }
        cx.inlined = budget_end;
        for (name, original) in views.iter().chain(nums).zip(originals) {
            *cx.scopes[cx.fn_scope].get_mut(name.as_str()).unwrap() = original;
        }
        cx.numeric = generic_numeric;
        cx.int_ranges = generic_ranges;
        cx.fb.block(&end);
        Ok(())
    }

    /// The view of `obj` if it is a binding with one, and its binding.
    fn view_of(&self, cx: &FnCtx, obj: &Expression) -> Option<(View, Binding)> {
        let Expression::Identifier(id) = obj else { return None };
        let b = cx.resolve(&id.name, id.span)?;
        if !b.has_view() {
            return None;
        }
        Some((b.view.clone()?, b.clone()))
    }

    /// The element index `k` names, as an i64, and whether it is one below
    /// the view's length.
    fn view_index(&mut self, cx: &mut FnCtx, view: &View, k: &Val) -> (String, String) {
        let (i, ok) = match k {
            Val::Int { v, lo, hi } => {
                let ok = if *lo >= 0 { "true".to_string() } else { cx.fb.value(&format!("icmp sge i64 {v}, 0")) };
                let _ = hi;
                (v.clone(), ok)
            }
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
        let other = if view.module.is_some() { cx.fb.label("elem.other") } else { done.clone() };
        cx.fb.terminate(&format!("br i1 {ok}, label %{write}, label %{other}"));
        cx.fb.block(&write);
        self.view_store(cx, view, &i, &v);
        if let Some((global, name)) = &view.module {
            // A module's typed array: the binding may not be one yet.
            cx.fb.terminate(&format!("br label %{done}"));
            cx.fb.block(&other);
            let o = cx.fb.value(&format!("load i64, ptr {global}"));
            self.check_hole(cx, &o, name);
            let key = self.box_val(cx, k.clone());
            let x = self.box_val(cx, v.clone());
            cx.fb.emit(&format!("call void @jsos.set_elem(i64 {o}, i64 {key}, i64 {x})"));
        }
        cx.fb.block(&done);
        Ok(result)
    }

    /// `obj[key] op= right` where the key is element `i`, known in range.
    fn view_assign_at(&mut self, cx: &mut FnCtx, view: &View, i: &str, op: AssignmentOperator, right: &Expression) -> Result<Val> {
        let v = if op == AssignmentOperator::Assign {
            self.texpr(cx, right)?
        } else {
            let old = self.view_value(cx, view, i);
            let r = self.texpr(cx, right)?;
            self.tbinary(cx, op.to_binary_operator().unwrap(), old, r)
        };
        let result = v.clone();
        let v = match v {
            Val::Boxed(x) => Val::F64(self.as_f64(cx, Val::Boxed(x))),
            v => v,
        };
        self.view_store(cx, view, i, &v);
        Ok(result)
    }

    /// Like `view_read` with the key already evaluated.
    fn view_read_at(&mut self, cx: &mut FnCtx, view: &View, b: &Binding, k: &Val) -> Result<String> {
        self.view_get(cx, view, b, k, false)
    }

    /// `obj[key]` with a view where the value itself is wanted: boxed, and
    /// undefined when it isn't an element.
    pub(super) fn view_read_boxed(
        &mut self,
        cx: &mut FnCtx,
        obj: &Expression,
        key: &Expression,
        member: Option<&ComputedMemberExpression>,
    ) -> Result<Option<String>> {
        if !self.is_num(cx, key) {
            return Ok(None);
        }
        let Some((view, b)) = self.view_of(cx, obj) else { return Ok(None) };
        if let Some(m) = member {
            if let Some(i) = self.unchecked_index(cx, m)? {
                let d = self.view_load(cx, &view, &i);
                return Ok(Some(box_double(&mut cx.fb, &d)));
            }
        }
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
        if let Some((global, name)) = &view.module {
            // A module's typed array: the binding may not be one yet.
            let o = cx.fb.value(&format!("load i64, ptr {global}"));
            self.check_hole(cx, &o, name);
            let key = self.box_val(cx, k.clone());
            let r = cx.fb.value(&format!("call i64 @jsos.get_elem(i64 {o}, i64 {key})"));
            let v = if boxed { r } else { self.as_f64(cx, Val::Boxed(r)) };
            cx.fb.emit(&format!("store {ty} {v}, ptr {out}"));
        } else {
            let v = if boxed { imm(UNDEFINED) } else { f64_const(f64::NAN) };
            cx.fb.emit(&format!("store {ty} {v}, ptr {out}"));
        }
        cx.fb.block(&done);
        Ok(cx.fb.value(&format!("load {ty}, ptr {out}")))
    }
}

// ------------------------------------------------------------- counted loops
//
// `for (let i = a; i < b; i++) body` (or `<=`, `++i`, `i += 1`) where the
// body never assigns `i` and `b` is a numeric expression of literals, locals
// the loop doesn't assign and views' lengths (or a local that might not be a
// number, checked on entry): when `a` is an int32 and the bound keeps `i`
// within int32, a copy of the loop counts in an `i32` (which reads of `i`
// use: an index without conversions, and LLVM sees an integer induction
// variable); otherwise the generic loop runs. Loops inside the generic copy
// aren't versioned again, so copies grow with depth, not exponentially.

pub(super) struct Counted<'e> {
    name: String,
    bound: Bound<'e>,
    inclusive: bool,
    /// Element accesses `v[i]`, `v[c + i]`, `v[i + c]` of views, with `c`
    /// invariant: a copy of the loop leaves them unchecked when the entry
    /// finds them in bounds for the whole range.
    accesses: Vec<Access<'e>>,
}

struct Access<'e> {
    member: Span,
    object: &'e IdentifierReference<'e>,
    offset: Option<&'e Expression<'e>>,
}

/// An unchecked copy of a counted loop being compiled (FnCtx::unchecked).
pub(super) struct Unchecked {
    counter: String,
    iv: String,
    members: HashSet<Span>,
}

/// `key` as the counter plus an offset: Some(None) for the counter alone,
/// Some(Some(c)) for `c + counter` or `counter + c` (c is checked elsewhere).
fn affine<'e>(key: &'e Expression<'e>, counter: &str) -> Option<Option<&'e Expression<'e>>> {
    let is_counter = |e: &Expression| matches!(strip_parens(e), Expression::Identifier(id) if id.name == counter);
    match strip_parens(key) {
        e if is_counter(e) => Some(None),
        Expression::BinaryExpression(b) if b.operator == BinaryOperator::Addition => {
            if is_counter(&b.left) {
                Some(Some(&b.right))
            } else if is_counter(&b.right) {
                Some(Some(&b.left))
            } else {
                None
            }
        }
        _ => None,
    }
}

/// The computed member expressions in `body`.
fn members<'e>(body: &'e Statement<'e>) -> Vec<&'e ComputedMemberExpression<'e>> {
    struct Collect<'e>(Vec<&'e ComputedMemberExpression<'e>>);
    impl<'e> Visit<'e> for Collect<'e> {
        fn visit_computed_member_expression(&mut self, m: &ComputedMemberExpression<'e>) {
            // SAFETY: the AST lives in the parser's arena, which outlives
            // code generation; the visitor only hands out shorter borrows.
            self.0.push(unsafe { &*(m as *const ComputedMemberExpression<'e>) });
            walk::walk_computed_member_expression(self, m);
        }
    }
    let mut c = Collect(vec![]);
    c.visit_statement(body);
    c.0
}

enum Bound<'e> {
    /// A local that may not hold a number (checked on entry).
    Var(Binding),
    /// A numeric expression of literals, numeric locals the loop doesn't
    /// assign and view lengths: evaluated once, with no side effects.
    Expr(&'e Expression<'e>),
}

impl<'s> Compiler<'s> {
    /// Whether `e` is a numeric expression the loop doesn't change: see
    /// `Bound::Expr`. The locals it reads go into `reads`.
    fn invariant(&self, cx: &FnCtx, e: &Expression, reads: &mut Vec<String>) -> bool {
        match e {
            Expression::NumericLiteral(_) => true,
            Expression::ParenthesizedExpression(p) => self.invariant(cx, &p.expression, reads),
            Expression::Identifier(id) => match self.exact(cx, &id.name, id.span) {
                Some(b) if b.numeric && b.init == Init::Yes && !b.boxed && !b.ptr.starts_with('@') => {
                    reads.push(id.name.to_string());
                    true
                }
                _ => false,
            },
            Expression::StaticMemberExpression(m) if m.property.name == "length" => {
                // (Not a module's typed array: its view is empty in the TDZ.)
                matches!(&m.object, Expression::Identifier(o) if self.exact(cx, &o.name, o.span).is_some_and(|b| b.view.as_ref().is_some_and(|v| v.module.is_none())))
            }
            Expression::UnaryExpression(u) => {
                matches!(u.operator, UnaryOperator::UnaryNegation | UnaryOperator::UnaryPlus | UnaryOperator::BitwiseNot)
                    && self.invariant(cx, &u.argument, reads)
            }
            Expression::BinaryExpression(b) => {
                (always_number(b.operator) || b.operator == BinaryOperator::Addition)
                    && self.invariant(cx, &b.left, reads)
                    && self.invariant(cx, &b.right, reads)
            }
            _ => false,
        }
    }

    /// The value of an invariant expression (`invariant`), as a double.
    fn invariant_value(&mut self, cx: &mut FnCtx, e: &Expression) -> Result<String> {
        if let Expression::StaticMemberExpression(m) = strip_parens(e) {
            if let Expression::Identifier(o) = &m.object {
                let view = cx.resolve(&o.name, o.span).and_then(|b| b.view.clone()).unwrap();
                let len = cx.fb.value(&format!("load i64, ptr {}", view.len));
                return Ok(cx.fb.value(&format!("uitofp i64 {len} to double")));
            }
        }
        match strip_parens(e) {
            Expression::BinaryExpression(b) if b.operator == BinaryOperator::Addition || always_number(b.operator) => {
                let l = self.invariant_value(cx, &b.left)?;
                let r = self.invariant_value(cx, &b.right)?;
                let v = self.tbinary(cx, b.operator, Val::F64(l), Val::F64(r));
                Ok(self.as_f64(cx, v))
            }
            Expression::UnaryExpression(u) if u.operator == UnaryOperator::UnaryNegation => {
                let v = self.invariant_value(cx, &u.argument)?;
                Ok(cx.fb.value(&format!("fneg double {v}")))
            }
            e => {
                let v = self.texpr(cx, e)?;
                Ok(self.as_f64(cx, v))
            }
        }
    }

    pub(super) fn counted_loop<'e>(&self, cx: &FnCtx, s: &'e ForStatement<'e>) -> Option<Counted<'e>> {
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
        let mut reads = vec![];
        let bound = match strip_parens(&test.right) {
            e if self.invariant(cx, e, &mut reads) => {
                if reads.iter().any(|r| r == name) {
                    return None;
                }
                assigned.extend(reads);
                Bound::Expr(e)
            }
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
            _ => return None,
        };
        // Accesses to leave unchecked, and what their offsets read.
        let mut accesses = vec![];
        for m in members(&s.body) {
            let Expression::Identifier(obj) = &m.object else { continue };
            let Some(offset) = affine(&m.expression, name) else { continue };
            if m.optional || !self.exact(cx, &obj.name, obj.span).is_some_and(|b| b.has_view()) {
                continue;
            }
            let mut reads = vec![];
            if let Some(e) = offset {
                if !self.invariant(cx, e, &mut reads) || reads.iter().any(|r| r == name) {
                    continue;
                }
            }
            assigned.extend(reads);
            accesses.push(Access { member: m.span, object: obj, offset });
        }
        if assigns_any(&s.body, &assigned) {
            return None;
        }
        Some(Counted { name: name.to_string(), bound, inclusive, accesses })
    }

    pub(super) fn counted_for(&mut self, cx: &mut FnCtx, s: &ForStatement, c: Counted<'_>) -> Result<()> {
        let b = cx.lookup(&c.name).unwrap().clone();
        let start = cx.fb.value(&format!("load double, ptr {}", b.ptr));
        // The bound as a double, and whether it is a number at all (a
        // boxed local might hold an object whose valueOf must run each time).
        let (bound, is_number) = match &c.bound {
            Bound::Expr(e) => (self.invariant_value(cx, e)?, "true".to_string()),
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
        if c.accesses.is_empty() {
            self.counted_copy(cx, s, &c.name, &si, &lim, &join, None)?;
        } else {
            // Every access the copy leaves unchecked is in bounds for every
            // value of the counter (or there are none).
            let none = cx.fb.value(&format!("icmp sle i32 {lim}, {si}"));
            let s64 = cx.fb.value(&format!("sext i32 {si} to i64"));
            let l64 = cx.fb.value(&format!("sext i32 {lim} to i64"));
            let last = cx.fb.value(&format!("sub i64 {l64}, 1"));
            let mut all = "true".to_string();
            for a in &c.accesses {
                let view = self.exact(cx, &a.object.name, a.object.span).and_then(|b| b.view.clone()).unwrap();
                let len = cx.fb.value(&format!("load i64, ptr {}", view.len));
                let off = match a.offset {
                    Some(e) => self.invariant_value(cx, e)?,
                    None => "0.0".to_string(),
                };
                let lo_ok = cx.fb.value(&format!("fcmp oge double {off}, {}", f64_const(-2147483648.0)));
                let hi_ok = cx.fb.value(&format!("fcmp ole double {off}, {}", f64_const(2147483647.0)));
                let rng = cx.fb.value(&format!("and i1 {lo_ok}, {hi_ok}"));
                let safe = cx.fb.value(&format!("select i1 {rng}, double {off}, double 0.0"));
                let oi = cx.fb.value(&format!("fptosi double {safe} to i64"));
                let back = cx.fb.value(&format!("sitofp i64 {oi} to double"));
                let exact = cx.fb.value(&format!("fcmp oeq double {back}, {off}"));
                let first = cx.fb.value(&format!("add i64 {s64}, {oi}"));
                let end = cx.fb.value(&format!("add i64 {last}, {oi}"));
                let ge = cx.fb.value(&format!("icmp sge i64 {first}, 0"));
                let lt = cx.fb.value(&format!("icmp slt i64 {end}, {len}"));
                for cond in [rng, exact, ge, lt] {
                    all = cx.fb.value(&format!("and i1 {all}, {cond}"));
                }
            }
            let ok = cx.fb.value(&format!("or i1 {none}, {all}"));
            let unchecked_l = cx.fb.label("counted.unchecked");
            let checked_l = cx.fb.label("counted.checked");
            cx.fb.terminate(&format!("br i1 {ok}, label %{unchecked_l}, label %{checked_l}"));
            cx.fb.block(&unchecked_l);
            let members: HashSet<Span> = c.accesses.iter().map(|a| a.member).collect();
            self.counted_copy(cx, s, &c.name, &si, &lim, &join, Some(members))?;
            cx.fb.block(&checked_l);
            cx.pending_labels = labels.clone();
            // The rare copy: loops inside it aren't versioned again.
            let outer = std::mem::replace(&mut cx.no_loop_versions, true);
            let r = self.counted_copy(cx, s, &c.name, &si, &lim, &join, None);
            cx.no_loop_versions = outer;
            r?;
        }

        cx.fb.block(&generic);
        cx.pending_labels = labels;
        let outer = std::mem::replace(&mut cx.no_loop_versions, true);
        let r = self.for_rest(cx, s, &[]);
        cx.no_loop_versions = outer;
        r?;
        cx.fb.block(&join);
        Ok(())
    }

    /// One copy of a counted loop with an `i32` counter from `si` to `lim`;
    /// `unchecked`: the element accesses (by span) it indexes without
    /// bounds checks.
    fn counted_copy(
        &mut self,
        cx: &mut FnCtx,
        s: &ForStatement,
        name: &str,
        si: &str,
        lim: &str,
        join: &str,
        unchecked: Option<HashSet<Span>>,
    ) -> Result<()> {
        let iv = cx.fb.alloca("iv");
        cx.fb.emit(&format!("store i32 {si}, ptr {iv}"));
        self.set_int_slot(cx, name, Some(iv.clone()));
        let pushed = unchecked.is_some();
        if let Some(members) = unchecked {
            cx.unchecked.push(Unchecked { counter: name.to_string(), iv: iv.clone(), members });
        }
        let cond_l = cx.fb.label("counted.cond");
        let body_l = cx.fb.label("counted.body");
        let update_l = cx.fb.label("counted.update");
        cx.fb.block(&cond_l);
        let i = cx.fb.value(&format!("load i32, ptr {iv}"));
        let more = cx.fb.value(&format!("icmp slt i32 {i}, {lim}"));
        cx.fb.terminate(&format!("br i1 {more}, label %{body_l}, label %{join}"));
        cx.fb.block(&body_l);
        let r = self.loop_body(cx, &s.body, join, &update_l);
        if pushed {
            cx.unchecked.pop();
        }
        r?;
        cx.fb.block(&update_l);
        let i = cx.fb.value(&format!("load i32, ptr {iv}"));
        let next = cx.fb.value(&format!("add nsw i32 {i}, 1"));
        cx.fb.emit(&format!("store i32 {next}, ptr {iv}"));
        cx.fb.terminate(&format!("br label %{cond_l}"));
        self.set_int_slot(cx, name, None);
        Ok(())
    }

    /// The binding the reference `name` at `span` resolves to, only if
    /// codegen has it (no fallback by name: inside a loop body not compiled
    /// yet, a name may mean a binding that doesn't exist yet).
    fn exact<'c>(&self, cx: &'c FnCtx, name: &str, span: Span) -> Option<&'c Binding> {
        match cx.symbols.reference(span) {
            Some(Some(sym)) => cx.scopes.iter().rev().find_map(|s| s.get(name).filter(|b| b.sym == Some(sym))),
            _ => None,
        }
    }

    /// The index of element access `m` in an unchecked loop copy, as an i64:
    /// the counter plus the offset, which the copy's entry checked.
    fn unchecked_index(&mut self, cx: &mut FnCtx, m: &ComputedMemberExpression) -> Result<Option<String>> {
        let Some(u) = cx.unchecked.iter().rev().find(|u| u.members.contains(&m.span)) else { return Ok(None) };
        let (counter, iv) = (u.counter.clone(), u.iv.clone());
        let Some(offset) = affine(&m.expression, &counter) else { return Ok(None) };
        let i = cx.fb.value(&format!("load i32, ptr {iv}"));
        let i = cx.fb.value(&format!("sext i32 {i} to i64"));
        Ok(Some(match offset {
            None => i,
            Some(e) => {
                let off = self.invariant_value(cx, e)?;
                let oi = cx.fb.value(&format!("fptosi double {off} to i64"));
                cx.fb.value(&format!("add nsw i64 {i}, {oi}"))
            }
        }))
    }

    /// Element `i` (in range) of the view: an integer with its type's bounds
    /// for a static integer kind, else a double.
    fn view_value(&mut self, cx: &mut FnCtx, view: &View, i: &str) -> Val {
        if let ViewKind::Static(kind) = view.kind {
            if kind < FLOAT32 {
                let (ety, signed) = TA_TYPES[kind as usize];
                let data = self.view_data(cx, view);
                let q = cx.fb.value(&format!("getelementptr {ety}, ptr {data}, i64 {i}"));
                let l = cx.fb.value(&format!("load {ety}, ptr {q}"));
                let bits = match ety { "i8" => 8, "i16" => 16, _ => 32 };
                let (lo, hi) = if signed { (-(1i64 << (bits - 1)), (1i64 << (bits - 1)) - 1) } else { (0, (1i64 << bits) - 1) };
                let v = cx.fb.value(&format!("{} {ety} {l} to i64", if signed { "sext" } else { "zext" }));
                return Val::Int { v, lo, hi };
            }
        }
        Val::F64(self.view_load(cx, view, i))
    }

    /// Element `i` (in range) of the view, as a double.
    fn view_load(&mut self, cx: &mut FnCtx, view: &View, i: &str) -> String {
        let out = cx.fb.alloca_double("elem");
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
            cx.fb.emit(&format!("store double {d}, ptr {out}"));
        });
        cx.fb.value(&format!("load double, ptr {out}"))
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

// ------------------------------------------------------------- Math
//
// `Math.sqrt(x)` and the rest of numeric::MATH_INLINE are computed inline
// while Math is as the runtime made it (jsos_math_pristine, which object.c
// clears when anything changes Math). The flag is read before the
// arguments are evaluated, as the spec gets the function first; otherwise
// the call is the generic one, and a replacement that returns something
// other than a number traps, since code may treat the result as a number.

impl<'s> Compiler<'s> {
    fn try_math_call(&mut self, cx: &mut FnCtx, call: &CallExpression) -> Result<Option<Val>> {
        let Some((math, name)) = crate::numeric::math_call(call) else { return Ok(None) };
        if cx.resolve(&math.name, math.span).is_some() {
            return Ok(None);
        }
        let unguarded = cx.math_unguarded;
        let out = if unguarded { String::new() } else { cx.fb.alloca_double("math") };
        let fast = cx.fb.label("math.inline");
        let slow = cx.fb.label("math.call");
        let done = cx.fb.label("math.done");
        if !unguarded {
            let p = cx.fb.value("load i8, ptr @jsos_math_pristine");
            let p = cx.fb.value(&format!("icmp ne i8 {p}, 0"));
            cx.fb.terminate(&format!("br i1 {p}, label %{fast}, label %{slow}"));
            cx.fb.block(&fast);
        }
        let mut args = vec![];
        for a in &call.arguments {
            args.push(self.texpr(cx, a.to_expression())?);
        }
        let arg = |i: usize| args.get(i).cloned().unwrap_or(Val::Boxed(imm(UNDEFINED)));
        let unary = |this: &mut Self, cx: &mut FnCtx, intrinsic: &str| {
            let x = this.as_f64(cx, arg(0));
            cx.fb.value(&format!("call double @llvm.{intrinsic}.f64(double {x})"))
        };
        let r = match name {
            "sqrt" => unary(self, cx, "sqrt"),
            "floor" => unary(self, cx, "floor"),
            "ceil" => unary(self, cx, "ceil"),
            "trunc" => unary(self, cx, "trunc"),
            "abs" => unary(self, cx, "fabs"),
            "fround" => {
                let x = self.as_f64(cx, arg(0));
                let f = cx.fb.value(&format!("fptrunc double {x} to float"));
                cx.fb.value(&format!("fpext float {f} to double"))
            }
            "round" => {
                // Half up, keeping -0 for -0.5 <= x <= -0 (as math.c's).
                let x = self.as_f64(cx, arg(0));
                let f = cx.fb.value(&format!("call double @llvm.floor.f64(double {x})"));
                let d = cx.fb.value(&format!("fsub double {x}, {f}"));
                let up = cx.fb.value(&format!("fcmp oge double {d}, 0.5"));
                let f1 = cx.fb.value(&format!("fadd double {f}, 1.0"));
                let r = cx.fb.value(&format!("select i1 {up}, double {f1}, double {f}"));
                let zero = cx.fb.value(&format!("fcmp oeq double {r}, 0.0"));
                let signed = cx.fb.value(&format!("call double @llvm.copysign.f64(double 0.0, double {x})"));
                cx.fb.value(&format!("select i1 {zero}, double {signed}, double {r}"))
            }
            "sign" => {
                let x = self.as_f64(cx, arg(0));
                let pos = cx.fb.value(&format!("fcmp ogt double {x}, 0.0"));
                let neg = cx.fb.value(&format!("fcmp olt double {x}, 0.0"));
                let n = cx.fb.value(&format!("select i1 {neg}, double -1.0, double {x}"));
                cx.fb.value(&format!("select i1 {pos}, double 1.0, double {n}"))
            }
            "min" | "max" => {
                // Every argument converted, in order; NaN wins, -0 < +0. As
                // compares and selects rather than llvm.minimum/maximum, which
                // x86 can't vectorise: a NaN gives a + b (NaN), equal values
                // their bits ORed (min: -0 wins) or ANDed (max: +0 wins).
                let min = name == "min";
                let mut r = f64_const(if min { f64::INFINITY } else { f64::NEG_INFINITY });
                for i in 0..args.len() {
                    let x = self.as_f64(cx, arg(i));
                    let nan = cx.fb.value(&format!("fcmp uno double {r}, {x}"));
                    let sum = cx.fb.value(&format!("fadd double {r}, {x}"));
                    let first = cx.fb.value(&format!("fcmp {} double {r}, {x}", if min { "olt" } else { "ogt" }));
                    let second = cx.fb.value(&format!("fcmp {} double {x}, {r}", if min { "olt" } else { "ogt" }));
                    let rb = cx.fb.value(&format!("bitcast double {r} to i64"));
                    let xb = cx.fb.value(&format!("bitcast double {x} to i64"));
                    let eqb = cx.fb.value(&format!("{} i64 {rb}, {xb}", if min { "or" } else { "and" }));
                    let eq = cx.fb.value(&format!("bitcast i64 {eqb} to double"));
                    let pick = cx.fb.value(&format!("select i1 {second}, double {x}, double {eq}"));
                    let pick = cx.fb.value(&format!("select i1 {first}, double {r}, double {pick}"));
                    r = cx.fb.value(&format!("select i1 {nan}, double {sum}, double {pick}"));
                }
                r
            }
            "imul" => {
                let a = self.as_i32(cx, arg(0));
                let b = self.as_i32(cx, arg(1));
                let m = cx.fb.value(&format!("mul i32 {a}, {b}"));
                cx.fb.value(&format!("sitofp i32 {m} to double"))
            }
            "clz32" => {
                let a = self.as_i32(cx, arg(0));
                let n = cx.fb.value(&format!("call i32 @llvm.ctlz.i32(i32 {a}, i1 false)"));
                cx.fb.value(&format!("uitofp i32 {n} to double"))
            }
            _ => {
                let &(_, n) = crate::numeric::MATH_LIBM.iter().find(|(m, _)| *m == name).expect("not in MATH_INLINE");
                let mut xs = vec![];
                for i in 0..n {
                    xs.push(format!("double {}", self.as_f64(cx, arg(i))));
                }
                // Arguments past the ones it takes were evaluated above, but
                // aren't converted.
                cx.fb.value(&format!("call double @jsos_libm_{name}({})", xs.join(", ")))
            }
        };
        // In a loop's copy for a pristine Math (purity.rs), nothing in the
        // loop can change it: no guard.
        if unguarded {
            return Ok(Some(Val::F64(r)));
        }
        cx.fb.emit(&format!("store double {r}, ptr {out}"));
        cx.fb.terminate(&format!("br label %{done}"));

        cx.fb.block(&slow);
        let v = self.call(cx, call)?;
        let t = cx.fb.value(&format!("lshr i64 {v}, 48"));
        let is_num = cx.fb.value(&format!("icmp ult i64 {t}, {}", crate::value::TAG_SPECIAL >> 48));
        let num_l = cx.fb.label("math.number");
        let bad_l = cx.fb.label("math.replaced");
        cx.fb.terminate(&format!("br i1 {is_num}, label %{num_l}, label %{bad_l}"));
        cx.fb.block(&bad_l);
        self.trap(cx, &format!("Math.{name} was replaced by a function that returned a non-number (not supported)"));
        cx.fb.block(&num_l);
        let d = cx.fb.value(&format!("bitcast i64 {v} to double"));
        cx.fb.emit(&format!("store double {d}, ptr {out}"));
        cx.fb.block(&done);
        Ok(Some(Val::F64(cx.fb.value(&format!("load double, ptr {out}")))))
    }
}
