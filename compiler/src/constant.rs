//! Conditions known at compile time, so codegen compiles only the branch
//! that can run (`if`, `?:`, `&&`/`||`/`??`, `switch`). Nothing in the other
//! one is referenced, which is what lets code for another architecture sit
//! behind `if (__JSOS_ARCH__ === "...")`: esbuild's `--define` turns the
//! test into `"x86_64" === "aarch64"`, and its intrinsics need not exist.
//!
//! Only expressions without side effects that are constant by themselves:
//! literals, `undefined`, and `!`, `void`, `typeof`, `-`, `===`/`!==`,
//! `==`/`!=` (when no conversion is involved), `&&`/`||`/`??` of them.
//! Not bindings: a `var` (what esbuild makes of a module's `const`) reads
//! as undefined until its initialiser has run, which code may see.

use oxc_ast::ast::*;
use oxc_span::Span;
use oxc_syntax::operator::{BinaryOperator, LogicalOperator, UnaryOperator};

#[derive(Debug, Clone, PartialEq)]
pub enum Const<'a> {
    Undefined,
    Null,
    Bool(bool),
    Number(f64),
    Str(&'a str),
}

impl Const<'_> {
    pub fn truthy(&self) -> bool {
        match *self {
            Const::Undefined | Const::Null => false,
            Const::Bool(b) => b,
            Const::Number(n) => n != 0.0 && !n.is_nan(),
            Const::Str(s) => !s.is_empty(),
        }
    }

    fn nullish(&self) -> bool {
        matches!(self, Const::Undefined | Const::Null)
    }

    fn type_of(&self) -> &'static str {
        match self {
            Const::Undefined => "undefined",
            Const::Null => "object",
            Const::Bool(_) => "boolean",
            Const::Number(_) => "number",
            Const::Str(_) => "string",
        }
    }


    /// `==`, when it needs no conversion: values of one type, or
    /// null/undefined against anything.
    fn loose_eq(&self, other: &Const) -> Option<bool> {
        if self.nullish() || other.nullish() {
            return Some(self.nullish() && other.nullish());
        }
        (std::mem::discriminant(self) == std::mem::discriminant(other)).then(|| strict_eq(self, other))
    }
}

/// The value of `e`, if it is a constant. `is_global(name, span)` says
/// whether a reference to `name` there is the global object's (so
/// `undefined` isn't a local of that name).
pub fn value<'a>(e: &'a Expression, is_global: &dyn Fn(&str, Span) -> bool) -> Option<Const<'a>> {
    Some(match e {
        Expression::BooleanLiteral(b) => Const::Bool(b.value),
        Expression::NullLiteral(_) => Const::Null,
        Expression::NumericLiteral(n) => Const::Number(n.value),
        Expression::StringLiteral(s) => Const::Str(s.value.as_str()?),
        Expression::TemplateLiteral(t) if t.expressions.is_empty() => Const::Str(t.quasis[0].value.cooked.as_ref()?.as_str()?),
        Expression::Identifier(id) if id.name == "undefined" && is_global("undefined", id.span) => Const::Undefined,
        Expression::ParenthesizedExpression(p) => return value(&p.expression, is_global),
        Expression::UnaryExpression(u) => {
            let v = value(&u.argument, is_global)?;
            match u.operator {
                UnaryOperator::LogicalNot => Const::Bool(!v.truthy()),
                UnaryOperator::Void => Const::Undefined,
                UnaryOperator::Typeof => Const::Str(v.type_of()),
                UnaryOperator::UnaryNegation => match v {
                    Const::Number(n) => Const::Number(-n),
                    _ => return None,
                },
                _ => return None,
            }
        }
        Expression::BinaryExpression(b) => {
            let l = value(&b.left, is_global)?;
            let r = value(&b.right, is_global)?;
            Const::Bool(match b.operator {
                BinaryOperator::StrictEquality => strict_eq(&l, &r),
                BinaryOperator::StrictInequality => !strict_eq(&l, &r),
                BinaryOperator::Equality => l.loose_eq(&r)?,
                BinaryOperator::Inequality => !l.loose_eq(&r)?,
                _ => return None,
            })
        }
        Expression::LogicalExpression(l) => {
            let left = value(&l.left, is_global)?;
            if takes_left(l.operator, &left) { left } else { value(&l.right, is_global)? }
        }
        _ => return None,
    })
}

/// Whether `e` is a constant, and if so whether it is truthy. Also when only
/// the left side of `&&`/`||` is constant but decides (`false && f()`).
pub fn truthiness(e: &Expression, is_global: &dyn Fn(&str, Span) -> bool) -> Option<bool> {
    match e {
        Expression::ParenthesizedExpression(p) => truthiness(&p.expression, is_global),
        Expression::LogicalExpression(l) if l.operator != LogicalOperator::Coalesce => {
            let left = value(&l.left, is_global)?;
            if takes_left(l.operator, &left) { Some(left.truthy()) } else { truthiness(&l.right, is_global) }
        }
        Expression::UnaryExpression(u) if u.operator == UnaryOperator::LogicalNot => {
            truthiness(&u.argument, is_global).map(|t| !t)
        }
        _ => value(e, is_global).map(|v| v.truthy()),
    }
}

/// `===` (numbers compare as doubles: NaN is unequal, -0 equals 0).
pub fn strict_eq(a: &Const, b: &Const) -> bool {
    match (a, b) {
        (Const::Number(a), Const::Number(b)) => a == b,
        (a, b) => a == b,
    }
}

/// Whether `left op right` is `left` (without evaluating `right`).
pub fn takes_left(op: LogicalOperator, left: &Const) -> bool {
    match op {
        LogicalOperator::Or => left.truthy(),
        LogicalOperator::And => !left.truthy(),
        LogicalOperator::Coalesce => !left.nullish(),
    }
}
