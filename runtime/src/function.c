// Functions: closures, calls, construction. Freestanding.
//
// A function is an object of class FUNCTION whose FN_DESC slot points to a
// static jsos_fn_desc (code, name, length, source) and whose FN_ENV slot
// holds what it captured: a VALUES cell of boxes, one per captured variable,
// in the order the compiler chose. A box is a one-slot VALUES cell; every
// closure that captures a variable shares its box. Compiled code and natives
// are called the same way:
//   jsval code(jsval callee, jsval this, uint64_t argc, const jsval *argv)
#include "object.h"
#include "jsstring.h"
#include "platform.h"

jsval jsos_closure_new(const jsos_fn_desc *d, jsval env) {
  jsval f = jsos_new_object(JSOS_CLASS_FUNCTION, FN_SLOTS, jsos_proto_function);
  jsos_slots(f)[FN_DESC] = (uint64_t)(uintptr_t)d;
  jsos_slots(f)[FN_ENV] = env;
  return f;
}

jsval jsos_closure_env(jsval f) { return jsos_slots(f)[FN_ENV]; }

jsval jsos_class_new(const jsos_fn_desc *d, jsval env, jsval fields) {
  jsval f = jsos_new_object(JSOS_CLASS_FUNCTION, CLS_SLOTS, jsos_proto_function);
  jsos_slots(f)[FN_DESC] = (uint64_t)(uintptr_t)d;
  jsos_slots(f)[FN_ENV] = env;
  jsos_slots(f)[CLS_FIELDS] = fields;
  return f;
}

jsval jsos_env_new(uint64_t n) { return js_from_cell(jsos_gc_alloc(JSOS_CELL_VALUES, (uint32_t)n)); }

jsval jsos_box_new(void) {
  jsos_cell *c = jsos_gc_alloc(JSOS_CELL_VALUES, 1);
  jsos_cell_values(c)[0] = JS_HOLE;
  return js_from_cell(c);
}

// "TypeError: o.f is not a function" (V8 names the callee expression).
_Noreturn static void not_callable(const char *what, jsval f, const char *suffix) {
  if (what) {
    static char buf[160];
    size_t n = 0;
    const char *parts[] = {"TypeError: ", what, suffix};
    for (int p = 0; p < 3; p++)
      for (const char *s = parts[p]; *s && n < sizeof buf - 1; s++) buf[n++] = *s;
    buf[n] = 0;
    jsos_throw_message(buf);
  }
  jsos_throw_with("TypeError: ", f, suffix);
}

jsos_code jsos_callee_code(jsval f, const char *what) {
  if (!js_is_function(f)) not_callable(what, f, " is not a function");
  const jsos_fn_desc *d = jsos_fn_desc_of(f);
  if (d->flags & JSOS_FN_CLASS)
    jsos_throw_with("TypeError: Class constructor ", js_from_cell((jsos_cell *)d->name), " cannot be invoked without 'new'");
  return d->call;
}

jsval jsos_call(jsval f, jsval self, uint64_t argc, const jsval *argv) {
  return jsos_callee_code(f, 0)(f, self, argc, argv);
}

JSOS_STATIC_STRING(s_prototype, "prototype");

jsval jsos_construct(jsval f, uint64_t argc, const jsval *argv, const char *what) {
  if (!js_is_function(f)) not_callable(what, f, " is not a constructor");
  const jsos_fn_desc *d = jsos_fn_desc_of(f);
  if (d->construct) return d->construct(f, JS_UNDEFINED, argc, argv);
  if (!(d->flags & JSOS_FN_CONSTRUCTOR)) not_callable(what, f, " is not a constructor");
  jsval proto = jsos_get(f, JSOS_STR(s_prototype));
  jsval obj = jsos_object_create(js_is_object(proto) ? proto : jsos_proto_object);
  // InitializeInstanceElements (base classes: before the constructor body).
  if (d->flags & JSOS_FN_CLASS) {
    jsval fields = jsos_slots(f)[CLS_FIELDS];
    if (js_is_function(fields)) jsos_fn_desc_of(fields)->call(fields, obj, 0, 0);
  }
  jsval r = d->call(f, obj, argc, argv);
  return js_is_object(r) ? r : obj;
}

// OrdinaryHasInstance (no Symbol.hasInstance, no bound functions here yet).
jsval jsos_instanceof(jsval v, jsval f) {
  if (!js_is_function(f)) jsos_throw_message("TypeError: Right-hand side of 'instanceof' is not callable");
  if (!js_is_object(v)) return JS_FALSE;
  jsval proto = jsos_get(f, JSOS_STR(s_prototype));
  if (!js_is_object(proto)) jsos_throw_message("TypeError: Function has non-object prototype in instanceof check");
  for (jsval p = jsos_slots(v)[OBJ_PROTO]; js_is_object(p); p = jsos_slots(p)[OBJ_PROTO])
    if (p == proto) return JS_TRUE;
  return JS_FALSE;
}

JSOS_STATIC_STRING(s_native_pre, "function ");
JSOS_STATIC_STRING(s_native_post, "() { [native code] }");

// Function.prototype.toString: the source text, as V8 gives it.
jsval jsos_function_to_string(jsval f) {
  const jsos_fn_desc *d = jsos_fn_desc_of(f);
  if (d->source) return js_from_cell((jsos_cell *)d->source);
  jsval s = jsos_string_concat(JSOS_STR(s_native_pre), js_from_cell((jsos_cell *)d->name));
  return jsos_string_concat(s, JSOS_STR(s_native_post));
}
