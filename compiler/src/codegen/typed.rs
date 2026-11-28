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
        crate::numeric::is_num(e, &|n| cx.lookup(n).is_some_and(|b| b.numeric && b.init == Init::Yes))
    }

    /// A numeric local that this code may read and write directly.
    fn numeric_binding(&self, cx: &FnCtx, name: &str) -> Option<Binding> {
        cx.lookup(name).filter(|b| b.numeric && b.init == Init::Yes && !b.constant).cloned()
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
            Expression::Identifier(id) => match cx.lookup(&id.name).filter(|b| b.numeric && b.init == Init::Yes).cloned() {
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
                let Some(b) = self.numeric_binding(cx, &id.name) else { return Ok(None) };
                let old = cx.fb.value(&format!("load double, ptr {}", b.ptr));
                let op = if u.operator == UpdateOperator::Increment { "fadd" } else { "fsub" };
                let new = cx.fb.value(&format!("{op} double {old}, {}", f64_const(1.0)));
                cx.fb.emit(&format!("store double {new}, ptr {}", b.ptr));
                Val::F64(if u.prefix { new } else { old })
            }
            Expression::AssignmentExpression(a) => {
                let AssignmentTarget::AssignmentTargetIdentifier(id) = &a.left else { return Ok(None) };
                let Some(b) = self.numeric_binding(cx, &id.name) else { return Ok(None) };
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
