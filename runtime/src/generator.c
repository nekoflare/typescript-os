// Generators, the runtime's half: jsosc compiles a generator function to an
// LLVM coroutine (compiler/src/codegen.rs, "generators"), as it does async
// functions. Calling one runs its parameters, makes the generator object
// (jsos_generator_start) and suspends; next/return/throw resume it, and it
// runs to its next yield or its end. Freestanding.
//
// The frame's header (coro.h):
//   H_STATE  raw: START (not run yet), YIELDED (suspended at a yield),
//            RUNNING, DONE
//   H_VALUE  what it yielded or returned; what it is resumed with
//   H_KIND   raw: as it suspends, YIELD_WRAP (next() makes {value, done:
//            false} of H_VALUE) or YIELD_RAW (H_VALUE is the result object
//            itself: yield* hands the inner iterator's on); as it resumes,
//            NEXT, THROW or RETURN
// A generator object (JSOS_CLASS_GENERATOR) holds its frame cell.
//
// A resumption with THROW throws at the yield; with RETURN, the compiled
// code returns from there, so finally blocks run (and may yield again). A
// throw out of the body marks the generator DONE and passes out through
// next(), throw() or return().
#include "coro.h"
#include "exception.h"

enum { H_STATE = CORO_H0, H_VALUE = CORO_H1, H_KIND = CORO_H2 };
enum { START, YIELDED, RUNNING, DONE };
enum { NEXT, THROW, RETURN, YIELD_WRAP, YIELD_RAW };
enum { G_FRAME = OBJ_SLOTS, G_SLOTS };
// What one step of yield* came to (jsos_yield_star_step).
enum { STAR_YIELD, STAR_DONE, STAR_RETURN };

JSOS_AGENT jsval jsos_proto_generator_function;
static JSOS_AGENT jsval proto_generator;  // %GeneratorPrototype%

JSOS_STATIC_STRING(s_prototype, "prototype");
JSOS_STATIC_STRING(s_constructor, "constructor");
JSOS_STATIC_STRING(s_throw, "throw");
JSOS_STATIC_STRING(s_return, "return");
JSOS_STATIC_STRING(s_done, "done");
JSOS_STATIC_STRING(s_value, "value");

jsval jsos_generator_prototype_for(void) { return jsos_object_create(proto_generator); }

// The call made its frame and ran its parameters: the generator object.
jsval jsos_generator_start(void *hdl, jsval callee) {
  jsval proto = jsos_get(callee, JSOS_STR(s_prototype));
  jsval g = jsos_new_object(JSOS_CLASS_GENERATOR, G_SLOTS, js_is_object(proto) ? proto : proto_generator);
  jsos_slot_set(g, G_FRAME, js_from_cell(coro_cell(hdl)));
  coro_header(hdl)[H_STATE] = START;
  return g;
}

void jsos_yield(void *hdl, jsval v) {
  coro_header(hdl)[H_VALUE] = v;
  coro_header(hdl)[H_KIND] = YIELD_WRAP;
}

// After a resume: how (NEXT, THROW, RETURN), and with what.
uint64_t jsos_resume_mode(void *hdl) { return coro_header(hdl)[H_KIND]; }
jsval jsos_resume_value(void *hdl) {
  jsval v = coro_header(hdl)[H_VALUE];
  coro_header(hdl)[H_VALUE] = JS_UNDEFINED;
  return v;
}

// The body returned v, or threw e.
void jsos_generator_return(void *hdl, jsval v) {
  coro_header(hdl)[H_STATE] = DONE;
  coro_header(hdl)[H_VALUE] = v;
}
_Noreturn void jsos_generator_throw(void *hdl, jsval e) {
  coro_header(hdl)[H_STATE] = DONE;
  coro_header(hdl)[H_VALUE] = JS_UNDEFINED;
  jsos_throw(e);
}

jsval jsos_v8_typed(jsval v);  // promise.c

static jsval call_checked(jsval f, jsval self, jsval arg) {
  jsval r = jsos_call(f, self, 1, &arg);
  if (!js_is_object(r)) jsos_throw_with("TypeError: Iterator result ", r, " is not an object");
  return r;
}

// One step of `yield* iterable`, given how the generator was resumed (NEXT
// the first time): the inner iterator's next, throw or return is called
// (14.4.14). STAR_YIELD: the inner result is to be yielded as is (it's set
// up); STAR_DONE: the inner iterator is done and jsos_resume_value has the
// yield* expression's value; STAR_RETURN: the generator returns with that.
uint64_t jsos_yield_star_step(void *hdl, jsval it, jsval next, uint64_t mode, jsval received) {
  jsval *h = coro_header(hdl);
  jsval r;
  if (mode == NEXT) {
    r = call_checked(next, it, received);
  } else if (mode == THROW) {
    jsval thrower = jsos_get(it, JSOS_STR(s_throw));
    if (js_is_nullish(thrower)) {
      jsos_iterator_close(it);
      jsos_throw_message("TypeError: The iterator does not provide a 'throw' method.");
    }
    r = call_checked(thrower, it, received);
  } else {
    jsval returner = jsos_get(it, JSOS_STR(s_return));
    if (js_is_nullish(returner)) {
      h[H_VALUE] = received;
      return STAR_RETURN;
    }
    r = call_checked(returner, it, received);
    if (jsos_truthy(jsos_get(r, JSOS_STR(s_done)))) {
      h[H_VALUE] = jsos_get(r, JSOS_STR(s_value));
      return STAR_RETURN;
    }
    h[H_VALUE] = r;
    h[H_KIND] = YIELD_RAW;
    return STAR_YIELD;
  }
  if (jsos_truthy(jsos_get(r, JSOS_STR(s_done)))) {
    h[H_VALUE] = jsos_get(r, JSOS_STR(s_value));
    return STAR_DONE;
  }
  h[H_VALUE] = r;
  h[H_KIND] = YIELD_RAW;
  return STAR_YIELD;
}

// GetIterator(v, sync) for yield*, with V8's message for what isn't iterable.
jsval jsos_yield_star_iterator(jsval v) {
  static JSOS_AGENT jsval iterator_symbol;
  if (!iterator_symbol) iterator_symbol = jsos_well_known_symbol("iterator");
  if (js_is_nullish(v) || !js_is_function(jsos_get(v, iterator_symbol)))
    jsos_throw_with("TypeError: ", jsos_v8_typed(v), " is not iterable (cannot read property Symbol(Symbol.iterator))");
  return jsos_get_iterator(v, "");
}

// ---------------------------------------------------------------- next, return, throw

static void *frame_of(jsval self, const char *method) {
  if (!js_is_object(self) || jsos_class(self) != JSOS_CLASS_GENERATOR) {
    static JSOS_AGENT char buf[96];
    const char *parts[] = {"TypeError: Method [Generator].prototype.", method, " called on incompatible receiver "};
    size_t n = 0;
    for (int p = 0; p < 3; p++)
      for (const char *c = parts[p]; *c && n < sizeof buf - 1; c++) buf[n++] = *c;
    buf[n] = 0;
    jsos_throw_with(buf, self, "");
  }
  return coro_handle(js_as_cell(jsos_slots(self)[G_FRAME]));
}

static jsval resume(void *hdl, uint64_t mode, jsval v) {
  jsval *h = coro_header(hdl);
  if (h[H_STATE] == RUNNING) jsos_throw_message("TypeError: Generator is already running");
  if (h[H_STATE] == START && mode != NEXT) h[H_STATE] = DONE;  // return/throw before it ever ran
  if (h[H_STATE] == DONE) {
    if (mode == THROW) jsos_throw(v);
    return jsos_iter_result(mode == RETURN ? v : JS_UNDEFINED, 1);
  }
  h[H_VALUE] = v;
  h[H_KIND] = mode;
  h[H_STATE] = RUNNING;
  coro_resume(hdl);  // a throw out of the body passes through here, the generator DONE
  jsval out = h[H_VALUE];
  h[H_VALUE] = JS_UNDEFINED;
  if (h[H_STATE] == DONE) return jsos_iter_result(out, 1);
  h[H_STATE] = YIELDED;
  return h[H_KIND] == YIELD_RAW ? out : jsos_iter_result(out, 0);
}

NATIVE(generator_next, "next", 1) { return resume(frame_of(self, "next"), NEXT, ARG(0)); }
NATIVE(generator_return, "return", 1) { return resume(frame_of(self, "return"), RETURN, ARG(0)); }
NATIVE(generator_throw, "throw", 1) { return resume(frame_of(self, "throw"), THROW, ARG(0)); }

NATIVE_CTOR(generator_function_call, "GeneratorFunction", 1, generator_function_construct) {
  jsos_throw_message("EvalError: Code generation from strings disallowed for this context");
}
static jsval generator_function_construct(JSOS_UNUSED jsval f, JSOS_UNUSED jsval self, JSOS_UNUSED uint64_t argc,
                                          JSOS_UNUSED const jsval *argv) {
  jsos_throw_message("EvalError: Code generation from strings disallowed for this context");
}

void jsos_generator_init(void) {
  extern JSOS_AGENT jsval jsos_global_Function;
  jsos_gc_add_root(&jsos_proto_generator_function);
  jsos_gc_add_root(&proto_generator);
  // %GeneratorFunction.prototype%, its `prototype` %GeneratorPrototype%.
  jsval fp = jsos_proto_generator_function = jsos_object_create(jsos_proto_function);
  jsval gp = proto_generator = jsos_object_create(jsos_proto_iterator);
  jsos_method(gp, &generator_next_desc);
  jsos_method(gp, &generator_return_desc);
  jsos_method(gp, &generator_throw_desc);
  jsos_to_string_tag(gp, "Generator");
  jsos_define(fp, JSOS_STR(s_prototype), gp, JSOS_ATTR_CONFIGURABLE);
  jsos_define(gp, JSOS_STR(s_constructor), fp, JSOS_ATTR_CONFIGURABLE);
  jsos_to_string_tag(fp, "GeneratorFunction");
  jsval ctor = jsos_make_constructor(&generator_function_call_desc, fp);
  jsos_slot_set(ctor, OBJ_PROTO, jsos_global_Function);
  jsos_define(fp, JSOS_STR(s_constructor), ctor, JSOS_ATTR_CONFIGURABLE);
}
