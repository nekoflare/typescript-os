// Async generators and async iteration, the runtime's half. Freestanding.
//
// An async generator is a coroutine (coro.h) that both awaits (as async
// functions do, through async.c's jsos_await) and yields. next, return and
// throw return promises: each request is queued, and the generator runs
// while there are requests and it isn't already running (27.6.3,
// AsyncGeneratorEnqueue/Resume/CompleteStep/DrainQueue/AwaitReturn). A
// yield settles the oldest request and, if another is waiting, carries on
// without suspending.
//
// The frame's header: H_GEN the generator object; H_VALUE and H_KIND what it
// was resumed with (a value and NEXT, THROW or RETURN; or an await's value
// and whether it was a rejection). The generator object
// (JSOS_CLASS_ASYNC_GENERATOR) holds the frame, its state and its queue, a
// linked list of requests (VALUES cells: mode, value, promise, next).
//
// Also here: what `for await` and async yield* need (GetIterator(async),
// stepping and closing), and %AsyncFromSyncIteratorPrototype%, which makes
// a sync iterator async (awaiting its values).
#include "coro.h"
#include "exception.h"

enum { H_GEN = CORO_H0, H_VALUE = CORO_H1, H_KIND = CORO_H2 };
enum { START, YIELDED, RUNNING, AWAITING_RETURN, DONE };
enum { NEXT, THROW, RETURN };
enum { AG_FRAME = OBJ_SLOTS, AG_STATE, AG_HEAD, AG_TAIL, AG_SLOTS };
enum { R_MODE, R_VALUE, R_PROMISE, R_NEXT, R_SLOTS };
enum { AS_SYNC = OBJ_SLOTS, AS_NEXT, AS_SLOTS };  // an async-from-sync iterator: the sync one and its next

JSOS_AGENT jsval jsos_proto_async_generator_function;
static JSOS_AGENT jsval proto_async_generator, proto_async_iterator, proto_async_from_sync;

JSOS_STATIC_STRING(s_prototype, "prototype");
JSOS_STATIC_STRING(s_constructor, "constructor");
JSOS_STATIC_STRING(s_return, "return");
JSOS_STATIC_STRING(s_throw, "throw");
JSOS_STATIC_STRING(s_done, "done");
JSOS_STATIC_STRING(s_value, "value");

static inline jsval *values(jsval cell) { return jsos_cell_values(js_as_cell(cell)); }
static inline void *frame_of(jsval g) { return coro_handle(js_as_cell(jsos_slots(g)[AG_FRAME])); }
static inline int is_async_generator(jsval v) { return js_is_object(v) && jsos_class(v) == JSOS_CLASS_ASYNC_GENERATOR; }

jsval jsos_async_generator_prototype_for(void) { return jsos_object_create(proto_async_generator); }

// ---------------------------------------------------------------- the queue

static void enqueue(jsval g, uint64_t mode, jsval value, jsval promise) {
  jsval r = jsos_env_new(R_SLOTS);
  values(r)[R_MODE] = mode;
  values(r)[R_VALUE] = value;
  values(r)[R_PROMISE] = promise;
  values(r)[R_NEXT] = JS_UNDEFINED;
  jsval tail = jsos_slots(g)[AG_TAIL];
  if (tail == JS_UNDEFINED) jsos_slot_set(g, AG_HEAD, r);
  else jsos_cell_set(js_as_cell(tail), R_NEXT, r);
  jsos_slot_set(g, AG_TAIL, r);
}

// AsyncGeneratorCompleteStep: the oldest request is settled.
static void complete_step(jsval g, int threw, jsval value, int done) {
  jsval *s = jsos_slots(g);
  jsval r = s[AG_HEAD];
  jsos_slot_set(g, AG_HEAD, values(r)[R_NEXT]);
  if (s[AG_HEAD] == JS_UNDEFINED) s[AG_TAIL] = JS_UNDEFINED;
  jsval p = values(r)[R_PROMISE];
  if (threw) jsos_reject_promise(p, value);
  else jsos_resolve_promise(p, jsos_iter_result(value, done));
}

static void drain_queue(jsval g);

NATIVE(await_return_fulfilled, "", 1) {
  jsval g = values(jsos_closure_env(callee))[0];
  jsos_slots(g)[AG_STATE] = DONE;
  complete_step(g, 0, ARG(0), 1);
  drain_queue(g);
  return JS_UNDEFINED;
}

NATIVE(await_return_rejected, "", 1) {
  jsval g = values(jsos_closure_env(callee))[0];
  jsos_slots(g)[AG_STATE] = DONE;
  complete_step(g, 1, ARG(0), 1);
  drain_queue(g);
  return JS_UNDEFINED;
}

// AsyncGeneratorAwaitReturn: a return request on a generator that isn't
// running settles once its value is awaited.
static void await_return(jsval g) {
  jsval v = values(jsos_slots(g)[AG_HEAD])[R_VALUE];
  volatile jsval p = JS_UNDEFINED;
  jsos_handler h;
  if (JSOS_TRY(&h)) {
    jsos_slots(g)[AG_STATE] = DONE;
    complete_step(g, 1, jsos_caught(), 1);
    drain_queue(g);
    return;
  }
  p = jsos_promise_resolve(v);
  JSOS_TRY_END(&h);
  jsval env = jsos_env_new(1);
  values(env)[0] = g;
  jsos_promise_then_native(p, jsos_closure_new(&await_return_fulfilled_desc, env), jsos_closure_new(&await_return_rejected_desc, env));
}

// AsyncGeneratorDrainQueue: the generator is done; what's still queued is answered.
static void drain_queue(jsval g) {
  jsval *s = jsos_slots(g);
  while (s[AG_HEAD] != JS_UNDEFINED) {
    jsval r = s[AG_HEAD];
    uint64_t mode = values(r)[R_MODE];
    if (mode == RETURN) {
      s[AG_STATE] = AWAITING_RETURN;
      await_return(g);
      return;
    }
    complete_step(g, mode == THROW, mode == THROW ? values(r)[R_VALUE] : JS_UNDEFINED, 1);
  }
}

static void resume(jsval g, uint64_t mode, jsval value) {
  void *hdl = frame_of(g);
  jsos_slots(g)[AG_STATE] = RUNNING;
  coro_header(hdl)[H_VALUE] = value;
  coro_header(hdl)[H_KIND] = mode;
  coro_resume(hdl);
}

// ---------------------------------------------------------------- the compiled code's side

jsval jsos_async_generator_start(void *hdl, jsval callee) {
  jsval proto = jsos_get(callee, JSOS_STR(s_prototype));
  jsval g = jsos_new_object(JSOS_CLASS_ASYNC_GENERATOR, AG_SLOTS, js_is_object(proto) ? proto : proto_async_generator);
  jsval *s = jsos_slots(g);
  s[AG_FRAME] = js_from_cell(coro_cell(hdl));
  s[AG_STATE] = START;
  s[AG_HEAD] = s[AG_TAIL] = JS_UNDEFINED;
  coro_header(hdl)[H_GEN] = g;
  return g;
}

// AsyncGeneratorYield of v (already awaited): 1 if the generator must
// suspend now; 0 if a request was already waiting, which is then what it
// resumes with (jsos_resume_mode, jsos_resume_value).
int32_t jsos_async_generator_yield(void *hdl, jsval v) {
  jsval g = coro_header(hdl)[H_GEN];
  complete_step(g, 0, v, 0);
  jsval r = jsos_slots(g)[AG_HEAD];
  if (r != JS_UNDEFINED) {
    coro_header(hdl)[H_VALUE] = values(r)[R_VALUE];
    coro_header(hdl)[H_KIND] = values(r)[R_MODE];
    return 0;
  }
  jsos_slots(g)[AG_STATE] = YIELDED;
  return 1;
}

// The body returned v (awaited already) or threw e.
void jsos_async_generator_complete(void *hdl, jsval v) {
  jsval g = coro_header(hdl)[H_GEN];
  jsos_slots(g)[AG_STATE] = DONE;
  complete_step(g, 0, v, 1);
  drain_queue(g);
}

void jsos_async_generator_fail(void *hdl, jsval e) {
  jsval g = coro_header(hdl)[H_GEN];
  jsos_slots(g)[AG_STATE] = DONE;
  complete_step(g, 1, e, 1);
  drain_queue(g);
}

// ---------------------------------------------------------------- next, return, throw

static int valid(jsval self, const char *method, jsval p) {
  if (is_async_generator(self)) return 1;
  jsos_handler h;
  if (JSOS_TRY(&h)) {
    jsos_reject_promise(p, jsos_caught());
    return 0;
  }
  static JSOS_AGENT char buf[112];
  const char *parts[] = {"TypeError: Method [AsyncGenerator].prototype.", method, " called on incompatible receiver "};
  size_t n = 0;
  for (int i = 0; i < 3; i++)
    for (const char *c = parts[i]; *c && n < sizeof buf - 1; c++) buf[n++] = *c;
  buf[n] = 0;
  jsos_throw_with(buf, self, "");
}

NATIVE(async_generator_next, "next", 1) {
  jsval p = jsos_promise_new();
  if (!valid(self, "next", p)) return p;
  uint64_t state = jsos_slots(self)[AG_STATE];
  if (state == DONE) {
    jsos_resolve_promise(p, jsos_iter_result(JS_UNDEFINED, 1));
    return p;
  }
  enqueue(self, NEXT, ARG(0), p);
  if (state == START || state == YIELDED) resume(self, NEXT, ARG(0));
  return p;
}

NATIVE(async_generator_return, "return", 1) {
  jsval p = jsos_promise_new();
  if (!valid(self, "return", p)) return p;
  enqueue(self, RETURN, ARG(0), p);
  uint64_t state = jsos_slots(self)[AG_STATE];
  if (state == START || state == DONE) {
    jsos_slots(self)[AG_STATE] = AWAITING_RETURN;
    await_return(self);
  } else if (state == YIELDED) {
    resume(self, RETURN, ARG(0));
  }
  return p;
}

NATIVE(async_generator_throw, "throw", 1) {
  jsval p = jsos_promise_new();
  if (!valid(self, "throw", p)) return p;
  uint64_t state = jsos_slots(self)[AG_STATE];
  if (state == START) jsos_slots(self)[AG_STATE] = state = DONE;
  if (state == DONE) {
    jsos_reject_promise(p, ARG(0));
    return p;
  }
  enqueue(self, THROW, ARG(0), p);
  if (state == YIELDED) resume(self, THROW, ARG(0));
  return p;
}

// ---------------------------------------------------------------- async iteration

jsval jsos_v8_typed(jsval v);  // promise.c

static jsval call_checked(jsval f, jsval self, uint64_t argc, jsval *argv) {
  jsval r = jsos_call(f, self, argc, argv);
  if (!js_is_object(r)) jsos_throw_with("TypeError: Iterator result ", r, " is not an object");
  return r;
}

// AsyncFromSyncIteratorContinuation's handlers: [done] for unwrap, [sync iterator] for close.
NATIVE(async_from_sync_unwrap, "", 1) { return jsos_iter_result(ARG(0), values(jsos_closure_env(callee))[0] == JS_TRUE); }
NATIVE(async_from_sync_close, "", 1) {
  jsos_iterator_close_quietly(values(jsos_closure_env(callee))[0]);
  jsos_throw(ARG(0));
}

// AsyncFromSyncIteratorContinuation(result, promise, sync iterator, closeOnRejection).
static void continuation(jsval result, jsval p, jsval sync, int close_on_rejection) {
  volatile int done = 0;
  jsos_handler h;
  if (JSOS_TRY(&h)) {
    jsos_reject_promise(p, jsos_caught());
    return;
  }
  done = jsos_truthy(jsos_get(result, JSOS_STR(s_done)));
  jsval value = jsos_get(result, JSOS_STR(s_value));
  JSOS_TRY_END(&h);
  volatile jsval wrapper = JS_UNDEFINED;
  if (JSOS_TRY(&h)) {
    jsval e = jsos_caught();
    if (!done && close_on_rejection) jsos_iterator_close_quietly(sync);
    jsos_reject_promise(p, e);
    return;
  }
  wrapper = jsos_promise_resolve(value);
  JSOS_TRY_END(&h);
  jsval unwrap = jsos_closure_new(&async_from_sync_unwrap_desc, jsos_env_new(1));
  values(jsos_closure_env(unwrap))[0] = done ? JS_TRUE : JS_FALSE;
  jsval on_rejected = JS_UNDEFINED;
  if (!done && close_on_rejection) {
    on_rejected = jsos_closure_new(&async_from_sync_close_desc, jsos_env_new(1));
    jsos_cell_set(js_as_cell(jsos_closure_env(on_rejected)), 0, sync);  // the env may be old by now
  }
  jsos_promise_then_into(wrapper, unwrap, on_rejected, p);
}

static jsval async_from_sync_new(jsval sync, jsval next) {
  jsval o = jsos_new_object(JSOS_CLASS_ASYNC_FROM_SYNC, AS_SLOTS, proto_async_from_sync);
  jsos_slot_set(o, AS_SYNC, sync);
  jsos_slot_set(o, AS_NEXT, next);
  return o;
}

NATIVE(async_from_sync_next, "next", 1) {
  jsval p = jsos_promise_new();
  jsval sync = jsos_slots(self)[AS_SYNC];
  volatile jsval result = JS_UNDEFINED;
  jsos_handler h;
  if (JSOS_TRY(&h)) {
    jsos_reject_promise(p, jsos_caught());
    return p;
  }
  jsval arg = ARG(0);
  result = call_checked(jsos_slots(self)[AS_NEXT], sync, argc ? 1 : 0, &arg);
  JSOS_TRY_END(&h);
  continuation(result, p, sync, 1);
  return p;
}

NATIVE(async_from_sync_return, "return", 1) {
  jsval p = jsos_promise_new();
  jsval sync = jsos_slots(self)[AS_SYNC];
  volatile jsval result = JS_UNDEFINED;
  jsos_handler h;
  if (JSOS_TRY(&h)) {
    jsos_reject_promise(p, jsos_caught());
    return p;
  }
  jsval method = jsos_get(sync, JSOS_STR(s_return));
  if (js_is_nullish(method)) {
    JSOS_TRY_END(&h);
    jsos_resolve_promise(p, jsos_iter_result(ARG(0), 1));
    return p;
  }
  jsval arg = ARG(0);
  result = call_checked(method, sync, argc ? 1 : 0, &arg);
  JSOS_TRY_END(&h);
  continuation(result, p, sync, 0);
  return p;
}

NATIVE(async_from_sync_throw, "throw", 1) {
  jsval p = jsos_promise_new();
  jsval sync = jsos_slots(self)[AS_SYNC];
  volatile jsval result = JS_UNDEFINED;
  jsos_handler h;
  if (JSOS_TRY(&h)) {
    jsos_reject_promise(p, jsos_caught());
    return p;
  }
  jsval method = jsos_get(sync, JSOS_STR(s_throw));
  if (js_is_nullish(method)) {
    // No throw: close the sync iterator, then it's a protocol violation.
    jsos_iterator_close(sync);
    jsos_throw_message("TypeError: The iterator does not provide a 'throw' method.");
  }
  jsval arg = ARG(0);
  result = call_checked(method, sync, 1, &arg);
  JSOS_TRY_END(&h);
  continuation(result, p, sync, 1);
  return p;
}

// GetIterator(v, async), for `for await` (`what` is the iterable's source,
// for V8's message) and async yield* (what is empty).
jsval jsos_async_iterator(jsval v, const char *what) {
  static JSOS_AGENT jsval async_symbol, iterator_symbol;
  if (!async_symbol) async_symbol = jsos_well_known_symbol("asyncIterator");
  if (!iterator_symbol) iterator_symbol = jsos_well_known_symbol("iterator");
  if (js_is_nullish(v))
    jsos_throw_with("TypeError: Cannot read properties of ", v, " (reading 'Symbol(Symbol.asyncIterator)')");
  jsval method = jsos_get(v, async_symbol);
  if (js_is_nullish(method)) {
    jsval sync_method = jsos_get(v, iterator_symbol);
    if (!js_is_function(sync_method)) {
      if (what && what[0]) {
        static JSOS_AGENT char buf[128];
        size_t n = 0;
        for (const char *c = "TypeError: "; *c; c++) buf[n++] = *c;
        for (const char *c = what; *c && n < 90; c++) buf[n++] = *c;
        for (const char *c = " is not async iterable"; *c; c++) buf[n++] = *c;
        buf[n] = 0;
        jsos_throw_message(buf);
      }
      jsos_throw_message("TypeError: undefined is not a function");
    }
    jsval sync = jsos_call(sync_method, v, 0, 0);
    if (!js_is_object(sync)) jsos_throw_message("TypeError: Result of the Symbol.iterator method is not an object");
    return async_from_sync_new(sync, jsos_iterator_next_method(sync));
  }
  if (!js_is_function(method)) jsos_throw_with("TypeError: ", jsos_v8_typed(method), " is not a function");
  jsval it = jsos_call(method, v, 0, 0);
  if (!js_is_object(it)) jsos_throw_message("TypeError: Result of the Symbol.asyncIterator method is not an object");
  return it;
}

// for await's step: Call(next, iterator).
jsval jsos_async_next_call(jsval it, jsval next) { return jsos_call(next, it, 0, 0); }

// The awaited result of a step: its value, or JS_HOLE once done.
jsval jsos_async_iter_value(jsval r) {
  if (!js_is_object(r)) jsos_throw_with("TypeError: Iterator result ", r, " is not an object");
  if (jsos_truthy(jsos_get(r, JSOS_STR(s_done)))) return JS_HOLE;
  return jsos_get(r, JSOS_STR(s_value));
}

// AsyncIteratorClose, before the await: the iterator's return() result, or
// JS_HOLE if it has none. Quietly: any throw is dropped (JS_HOLE too), as
// when the loop is left by a throw.
jsval jsos_async_close_start(jsval it) {
  jsval method = jsos_get(it, JSOS_STR(s_return));
  if (js_is_nullish(method)) return JS_HOLE;
  return jsos_call(method, it, 0, 0);
}
jsval jsos_async_close_quietly_start(jsval it) {
  volatile jsval r = JS_HOLE;
  jsos_handler h;
  if (JSOS_TRY(&h)) {
    jsos_caught();
    return JS_HOLE;
  }
  r = jsos_async_close_start(it);
  JSOS_TRY_END(&h);
  return r;
}
// ...and after it: the awaited result must be an object.
void jsos_async_close_check(jsval r) {
  if (!js_is_object(r)) jsos_throw_with("TypeError: Iterator result ", r, " is not an object");
}

// Async yield*'s inner call for how the generator was resumed: next(v),
// throw(v) or return(v); JS_HOLE if the iterator has no throw or return.
jsval jsos_async_star_call(jsval it, jsval next, uint64_t mode, jsval received) {
  if (mode == NEXT) return jsos_call(next, it, 1, &received);
  jsval method = jsos_get(it, mode == THROW ? JSOS_STR(s_throw) : JSOS_STR(s_return));
  if (js_is_nullish(method)) return JS_HOLE;
  return jsos_call(method, it, 1, &received);
}

// An awaited inner result of async yield*: whether it's done (it must be an object).
int32_t jsos_iter_result_done(jsval r) {
  if (!js_is_object(r)) jsos_throw_with("TypeError: Iterator result ", r, " is not an object");
  return jsos_truthy(jsos_get(r, JSOS_STR(s_done)));
}
jsval jsos_iter_result_value(jsval r) { return jsos_get(r, JSOS_STR(s_value)); }

_Noreturn void jsos_throw_no_throw_method(void) { jsos_throw_message("TypeError: The iterator does not provide a 'throw' method."); }

// ---------------------------------------------------------------- set up

NATIVE(async_iterator_self, "[Symbol.asyncIterator]", 0) { return self; }

NATIVE_CTOR(async_generator_function_call, "AsyncGeneratorFunction", 1, async_generator_function_construct) {
  jsos_throw_message("EvalError: Code generation from strings disallowed for this context");
}
static jsval async_generator_function_construct(JSOS_UNUSED jsval f, JSOS_UNUSED jsval self, JSOS_UNUSED uint64_t argc,
                                                JSOS_UNUSED const jsval *argv) {
  jsos_throw_message("EvalError: Code generation from strings disallowed for this context");
}

void jsos_async_generator_init(void) {
  extern JSOS_AGENT jsval jsos_global_Function;
  jsos_gc_add_root(&jsos_proto_async_generator_function);
  jsos_gc_add_root(&proto_async_generator);
  jsos_gc_add_root(&proto_async_iterator);
  jsos_gc_add_root(&proto_async_from_sync);
  // %AsyncIteratorPrototype%: [Symbol.asyncIterator]() { return this }.
  jsval ai = proto_async_iterator = jsos_object_new();
  jsos_define(ai, jsos_well_known_symbol("asyncIterator"), jsos_closure_new(&async_iterator_self_desc, JS_UNDEFINED), JSOS_ATTR_BUILTIN);
  // %AsyncGeneratorPrototype% and %AsyncGeneratorFunction.prototype%.
  jsval gp = proto_async_generator = jsos_object_create(ai);
  jsos_method(gp, &async_generator_next_desc);
  jsos_method(gp, &async_generator_return_desc);
  jsos_method(gp, &async_generator_throw_desc);
  jsos_to_string_tag(gp, "AsyncGenerator");
  jsval fp = jsos_proto_async_generator_function = jsos_object_create(jsos_proto_function);
  jsos_define(fp, JSOS_STR(s_prototype), gp, JSOS_ATTR_CONFIGURABLE);
  jsos_define(gp, JSOS_STR(s_constructor), fp, JSOS_ATTR_CONFIGURABLE);
  jsos_to_string_tag(fp, "AsyncGeneratorFunction");
  jsval ctor = jsos_make_constructor(&async_generator_function_call_desc, fp);
  jsos_slot_set(ctor, OBJ_PROTO, jsos_global_Function);
  jsos_define(fp, JSOS_STR(s_constructor), ctor, JSOS_ATTR_CONFIGURABLE);
  // %AsyncFromSyncIteratorPrototype%.
  jsval as = proto_async_from_sync = jsos_object_create(ai);
  jsos_method(as, &async_from_sync_next_desc);
  jsos_method(as, &async_from_sync_return_desc);
  jsos_method(as, &async_from_sync_throw_desc);
}
