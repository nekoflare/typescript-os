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
  jsval proto = (d->flags & (JSOS_FN_GENERATOR | JSOS_FN_ASYNC)) == (JSOS_FN_GENERATOR | JSOS_FN_ASYNC) ? jsos_proto_async_generator_function
                : d->flags & JSOS_FN_GENERATOR ? jsos_proto_generator_function
                : d->flags & JSOS_FN_ASYNC   ? jsos_proto_async_function
                                             : jsos_proto_function;
  jsval f = jsos_new_object(JSOS_CLASS_FUNCTION, FN_SLOTS, proto);
  jsos_slot_set(f, FN_DESC, (uint64_t)(uintptr_t)d);
  jsos_slot_set(f, FN_ENV, env);
  return f;
}

jsval jsos_closure_env(jsval f) { return jsos_slots(f)[FN_ENV]; }

jsval jsos_class_new(const jsos_fn_desc *d, jsval env, jsval fields) {
  jsval f = jsos_new_object(JSOS_CLASS_FUNCTION, CLS_SLOTS, jsos_proto_function);
  jsos_slot_set(f, FN_DESC, (uint64_t)(uintptr_t)d);
  jsos_slot_set(f, FN_ENV, env);
  jsos_slot_set(f, CLS_FIELDS, fields);
  jsos_slot_set(f, CLS_PROTO, JS_UNDEFINED);
  jsos_slot_set(f, CLS_PROPS, 0);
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
    static JSOS_AGENT char buf[160];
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
  jsos_stack_check();  // natives calling natives: no compiled prologue checks
  return jsos_callee_code(f, 0)(f, self, argc, argv);
}

JSOS_STATIC_STRING(s_prototype, "prototype");
JSOS_STATIC_STRING(s_of, " of ");
JSOS_STATIC_STRING(s_null, "null");

int jsos_is_constructor(jsval f) {
  if (!js_is_function(f)) return 0;
  const jsos_fn_desc *d = jsos_fn_desc_of(f);
  return d->construct || (d->flags & JSOS_FN_CONSTRUCTOR);
}

// InitializeInstanceElements: the class's field initialiser, run on `obj`.
static void init_fields(jsval cls, jsval obj) {
  jsval fields = jsos_slots(cls)[CLS_FIELDS];
  if (js_is_function(fields)) jsos_fn_desc_of(fields)->call(fields, obj, 0, 0);
}

// f.prototype. A class's is defined read-only and non-configurable as the
// class is made (expr.ts), so it's kept in the class once read.
static jsval prototype_of(jsval f) {
  if (!(jsos_fn_desc_of(f)->flags & JSOS_FN_CLASS)) return jsos_get(f, JSOS_STR(s_prototype));
  jsval p = jsos_slots(f)[CLS_PROTO];
  if (js_is_object(p)) return p;
  p = jsos_get(f, JSOS_STR(s_prototype));
  if (js_is_object(p)) jsos_slot_set(f, CLS_PROTO, p);
  return p;
}

// Instances of a class are given room for this many named properties at
// most, however many one has had (a class whose instances are maps).
#define MAX_PROPS_SEEN 32

// Class cls made obj: its later instances get room for what obj has.
static void props_seen(jsval cls, jsval obj) {
  uint64_t n = jsos_prop_count(obj);
  if (n > MAX_PROPS_SEEN) n = MAX_PROPS_SEEN;
  if (n > jsos_slots(cls)[CLS_PROPS]) jsos_slots(cls)[CLS_PROPS] = n;
}

// [[Construct]](argc, argv, newTarget). Natives get newTarget as `this`
// and return an object we then give newTarget's prototype (for subclasses
// of Error, Map, ...). Derived class constructors get it as `this` too:
// they make no object, super() does.
jsval jsos_construct_new(jsval f, uint64_t argc, const jsval *argv, jsval new_target, const char *what) {
  jsos_stack_check();
  if (!js_is_function(f)) not_callable(what, f, " is not a constructor");
  const jsos_fn_desc *d = jsos_fn_desc_of(f);
  if (d->construct) {
    jsval r = d->construct(f, new_target, argc, argv);
    if (new_target != f && js_is_object(r)) {
      jsval proto = prototype_of(new_target);
      if (js_is_object(proto)) jsos_slot_set(r, OBJ_PROTO, proto);
    }
    return r;
  }
  if (!(d->flags & JSOS_FN_CONSTRUCTOR)) not_callable(what, f, " is not a constructor");
  if (d->flags & JSOS_FN_DERIVED) {
    jsval r = d->call(f, new_target, argc, argv);
    if (js_is_object(r) && f == new_target) props_seen(f, r);
    return r;
  }
  jsval proto = prototype_of(new_target);
  proto = js_is_object(proto) ? proto : jsos_proto_object;
  if (!(d->flags & JSOS_FN_CLASS)) {
    jsval obj = jsos_object_create(proto);
    jsval r = d->call(f, obj, argc, argv);
    return js_is_object(r) ? r : obj;
  }
  // A class's instances get room at once for as many properties as one has
  // had when constructed (new_target's: a subclass's adds its own after
  // super(), and records them itself, above).
  int sized = jsos_fn_desc_of(new_target)->flags & JSOS_FN_CLASS;
  jsval obj = jsos_object_create_sized(proto, sized ? jsos_slots(new_target)[CLS_PROPS] : 0);
  // Base classes initialise their fields before the constructor body.
  init_fields(f, obj);
  jsval r = d->call(f, obj, argc, argv);
  if (r == obj || !js_is_object(r)) {
    if (sized) props_seen(new_target, obj);
    return obj;
  }
  return r;
}

jsval jsos_construct(jsval f, uint64_t argc, const jsval *argv, const char *what) {
  return jsos_construct_new(f, argc, argv, f, what);
}

// ClassDefinitionEvaluation with `extends parent`: the constructor
// inherits from parent, the prototype from parent.prototype.
void jsos_class_extend(jsval cls, jsval proto, jsval parent) {
  jsval cls_parent = parent, proto_parent = JS_NULL;
  if (parent == JS_NULL) {
    cls_parent = jsos_proto_function;
  } else {
    if (!jsos_is_constructor(parent)) jsos_throw_with("TypeError: Class extends value ", parent, " is not a constructor or null");
    proto_parent = jsos_get(parent, JSOS_STR(s_prototype));
    if (!js_is_object(proto_parent) && proto_parent != JS_NULL)
      jsos_throw_with("TypeError: Class extends value does not have valid prototype property ", proto_parent, "");
  }
  jsos_slot_set(cls, OBJ_PROTO, cls_parent);
  jsos_slot_set(proto, OBJ_PROTO, proto_parent);
  jsos_protos_changed();
}

// Binds `this` after super(): `old_this` is the binding's value after the
// parent constructor returned (HOLE unless super() already ran).
jsval jsos_super_bind(jsval cls, jsval obj, jsval old_this) {
  if (old_this != JS_HOLE) jsos_throw_message("ReferenceError: Super constructor may only be called once");
  init_fields(cls, obj);
  return obj;
}

static jsval super_parent(jsval cls) {
  jsval parent = jsos_slots(cls)[OBJ_PROTO];
  if (!jsos_is_constructor(parent)) {
    // V8 names a function parent by its name ("null" if it has none).
    jsval what = jsos_describe(parent);
    if (js_is_function(parent)) {
      what = js_from_cell((jsos_cell *)jsos_fn_desc_of(parent)->name);
      if (jsos_string_length(what) == 0) what = JSOS_STR(s_null);
    }
    jsval name = js_from_cell((jsos_cell *)jsos_fn_desc_of(cls)->name);
    if (jsos_string_length(name) == 0) jsos_throw_with("TypeError: Super constructor ", what, " of anonymous class is not a constructor");
    // "Super constructor null of A is not a constructor"
    jsos_throw_with("TypeError: Super constructor ", jsos_string_concat(what, jsos_string_concat(JSOS_STR(s_of), name)),
                    " is not a constructor");
  }
  return parent;
}

// super(...args) in the derived constructor `cls`: constructs its parent
// with the same newTarget (then the code calls jsos_super_bind).
jsval jsos_super_construct(jsval cls, jsval new_target, uint64_t argc, const jsval *argv) {
  return jsos_construct_new(super_parent(cls), argc, argv, new_target, 0);
}

jsval jsos_super_construct_spread(jsval cls, jsval new_target, jsval args) {
  uint64_t n = jsos_length_of(args);
  jsval *argv = jsos_cell_values(jsos_gc_alloc(JSOS_CELL_VALUES, (uint32_t)n));
  for (uint64_t i = 0; i < n; i++) argv[i] = jsos_array_at_raw(args, i);
  return jsos_construct_new(super_parent(cls), n, argv, new_target, 0);
}

// What a derived constructor returns: an object it returned, else `this`.
jsval jsos_derived_return(jsval v, jsval this_value) {
  if (js_is_object(v)) return v;
  if (v != JS_UNDEFINED) jsos_throw_message("TypeError: Derived constructors may only return object or undefined");
  if (this_value == JS_HOLE)
    jsos_throw_message(
        "ReferenceError: Must call super constructor in derived class before accessing 'this' or returning from derived constructor");
  return this_value;
}

// super[key] in a method whose home object is `home`, read with `receiver` as this.
jsval jsos_super_get(jsval home, jsval key, jsval receiver) {
  jsval base = jsos_slots(home)[OBJ_PROTO];
  if (!js_is_object(base)) jsos_throw_with("TypeError: Cannot read properties of ", base, "");
  return jsos_get_with_receiver(base, key, receiver);
}

// OrdinaryHasInstance (no Symbol.hasInstance, no bound functions here yet).
jsval jsos_instanceof(jsval v, jsval f) {
  if (!js_is_function(f)) jsos_throw_message("TypeError: Right-hand side of 'instanceof' is not callable");
  if (!js_is_object(v)) return JS_FALSE;
  jsval proto = prototype_of(f);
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
