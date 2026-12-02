// Promises and the job queue (microtasks). Freestanding.
//
// A Promise object has, after the ordinary slots:
//   P_STATE      raw: PENDING, FULFILLED or REJECTED
//   P_RESULT     its value or reason once settled
//   P_REACTIONS  while pending: an array of reaction records, or undefined
//   P_HANDLED    raw: a then() has been attached ([[PromiseIsHandled]]; see below)
//
// A reaction record (a VALUES cell) is what then() leaves for when the
// promise settles: the capability to settle with the handler's outcome (its
// promise, resolve and reject; resolve and reject are JS_HOLE when the
// promise is our own and nothing outside can see its resolving functions,
// so they aren't made, and undefined when there's no capability at all:
// await's reactions), then the two handlers.
//
// Jobs run in the order they were queued, from a ring of 4-slot entries:
// reaction jobs (a record, which handler, the argument), thenable jobs (a
// promise to resolve by calling a thenable's then) and queueMicrotask's
// callbacks share one queue, as in V8, so they interleave as in node. The
// host runs them: runMicrotasks() empties the queue (the kernel's event loop
// calls it after each task), and jsosc's jsos_main calls
// jsos_run_jobs_at_exit when the program's top level is done.
//
// Rejections nobody handled (HostPromiseRejectionTracker) are collected
// while jobs run; once the queue is empty, they're what
// takeUnhandledRejections() returns, or, at exit, a trap: "Uncaught (in
// promise) <reason>", as node would end the process.
#include "builtins.h"
#include "exception.h"

extern JSOS_AGENT jsval jsos_global_TypeError;

// P_HANDLED: 1 once it has a handler; else 0, or, while it's rejected and
// in `unhandled`, its index there plus UNHANDLED_AT.
enum { P_STATE = OBJ_SLOTS, P_RESULT, P_REACTIONS, P_HANDLED, P_SLOTS };
#define UNHANDLED_AT 2
enum { PENDING, FULFILLED, REJECTED };
enum { R_PROMISE, R_RESOLVE, R_REJECT, R_ON_FULFILLED, R_ON_REJECTED, R_SLOTS };
enum { JOB_FULFILL, JOB_REJECT, JOB_THENABLE, JOB_CALLBACK };

static JSOS_AGENT jsval proto_promise;
JSOS_AGENT jsval jsos_global_Promise;
static JSOS_AGENT jsval jobs;          // VALUES cell: a ring of [kind, a, b, c]
static JSOS_AGENT uint32_t job_head, job_count;
static JSOS_AGENT jsval unhandled;     // array of rejected promises without a handler yet (holes once handled)

JSOS_STATIC_STRING(s_then, "then");
JSOS_STATIC_STRING(s_constructor, "constructor");
JSOS_STATIC_STRING(s_resolve, "resolve");
JSOS_STATIC_STRING(s_reject, "reject");
JSOS_STATIC_STRING(s_promise, "promise");
JSOS_STATIC_STRING(s_status, "status");
JSOS_STATIC_STRING(s_value, "value");
JSOS_STATIC_STRING(s_reason, "reason");
JSOS_STATIC_STRING(s_fulfilled, "fulfilled");
JSOS_STATIC_STRING(s_rejected, "rejected");
JSOS_STATIC_STRING(s_name, "name");
JSOS_STATIC_STRING(s_code, "code");
JSOS_STATIC_STRING(s_message, "message");
JSOS_STATIC_STRING(s_to_string, "toString");
JSOS_STATIC_STRING(s_an_instance_of, "an instance of ");
JSOS_STATIC_STRING(s_null_prototype, "[Object: null prototype] {}");
JSOS_STATIC_STRING(s_ellipsis, "...");
JSOS_STATIC_STRING(s_squote, "'");
JSOS_STATIC_STRING(s_minus_zero, "-0");
JSOS_STATIC_STRING(s_type, "type ");
JSOS_STATIC_STRING(s_open_paren, " (");
JSOS_STATIC_STRING(s_close_paren, ")");
JSOS_STATIC_STRING(s_space_bracket, " [");
JSOS_STATIC_STRING(s_bracket_colon, "]: ");
JSOS_STATIC_STRING(s_callback_message, "The \"callback\" argument must be of type function. Received ");
JSOS_STATIC_STRING(s_invalid_arg_type, "ERR_INVALID_ARG_TYPE");

JSOS_STATIC_STRING(s_object_array, "[object Array]");

// What V8's messages here show for a value (NoSideEffectsToString): as
// jsos_describe, but an array is "[object Array]", not its elements.
static jsval shown(jsval v) { return js_is_object(v) && jsos_class(v) == JSOS_CLASS_ARRAY ? JSOS_STR(s_object_array) : v; }

JSOS_STATIC_STRING(s_dquote, "\"");

// How V8 names a value it can't call or iterate when there's no source text
// to quote: its type, then the value for most primitives ("number 42",
// "object null", "string \"s\"", "undefined"), only the type for objects
// and symbols.
static jsval typed(jsval v) {
  if (v == JS_UNDEFINED) return jsos_to_string(v);
  jsval type = jsos_typeof(v);
  if (js_is_object(v) || js_is_symbol(v)) return type;
  jsval shown = js_is_string(v) ? jsos_string_concat(jsos_string_concat(JSOS_STR(s_dquote), v), JSOS_STR(s_dquote)) : jsos_to_string(v);
  return jsos_string_concat(jsos_string_concat(type, jsos_string_latin1((const uint8_t *)" ", 1)), shown);
}

jsval jsos_v8_typed(jsval v) { return typed(v); }

// Call(f, this, args) where f came from user code without a call site.
static jsval call_value(jsval f, jsval self, uint64_t argc, const jsval *argv) {
  if (!js_is_function(f)) jsos_throw_with("TypeError: ", typed(f), " is not a function");
  return jsos_call(f, self, argc, argv);
}

static inline jsval *values(jsval cell) { return jsos_cell_values(js_as_cell(cell)); }
static inline jsval *pslots(jsval p) { return jsos_slots(p); }

int jsos_is_promise(jsval v) { return js_is_object(v) && jsos_class(v) == JSOS_CLASS_PROMISE; }

static int is_constructor(jsval f) {
  if (!js_is_function(f)) return 0;
  const jsos_fn_desc *d = jsos_fn_desc_of(f);
  return d->construct || (d->flags & JSOS_FN_CONSTRUCTOR);
}

static jsval cell2(jsval a, jsval b) {
  jsval c = jsos_env_new(2);
  values(c)[0] = a;
  values(c)[1] = b;
  return c;
}

// ---------------------------------------------------------------- the job queue

static void enqueue(uint64_t kind, jsval a, jsval b, jsval c) {
  uint32_t cap = js_as_cell(jobs)->count / 4;
  if (job_count == cap) {
    jsval bigger = js_from_cell(jsos_gc_alloc(JSOS_CELL_VALUES, cap * 8));
    for (uint32_t i = 0; i < job_count * 4; i++) values(bigger)[i] = values(jobs)[(job_head * 4 + i) % (cap * 4)];
    for (uint32_t i = job_count * 4; i < cap * 8; i++) values(bigger)[i] = JS_UNDEFINED;
    jobs = bigger;
    job_head = 0;
    cap *= 2;
  }
  jsval *j = values(jobs) + ((job_head + job_count) % cap) * 4;
  j[0] = kind;
  j[1] = a;
  j[2] = b;
  j[3] = c;
  jsos_gc_barrier(js_as_cell(jobs));
  job_count++;
}

// ---------------------------------------------------------------- settling

static void track_rejection(jsval p) {
  pslots(p)[P_HANDLED] = UNHANDLED_AT + jsos_array_length_raw(unhandled);
  jsos_array_push(unhandled, p);
}

// Where it was (unless takeUnhandledRejections has taken it since), not a
// search: a chain of many rejections, each then handled, stays linear.
static void track_handled(jsval p) {
  uint64_t i = pslots(p)[P_HANDLED] - UNHANDLED_AT;
  if (i < jsos_array_length_raw(unhandled) && jsos_array_elem_raw(unhandled, i) == p) jsos_array_init(unhandled, i, JS_UNDEFINED);
}

static void settle(jsval p, uint64_t state, jsval result) {
  jsval reactions = pslots(p)[P_REACTIONS];
  pslots(p)[P_STATE] = state;
  jsos_slot_set(p, P_RESULT, result);
  pslots(p)[P_REACTIONS] = JS_UNDEFINED;
  if (state == REJECTED && !pslots(p)[P_HANDLED]) track_rejection(p);
  if (reactions == JS_UNDEFINED) return;
  uint64_t n = jsos_array_length_raw(reactions);
  for (uint64_t i = 0; i < n; i++)
    enqueue(state == FULFILLED ? JOB_FULFILL : JOB_REJECT, jsos_array_elem_raw(reactions, i), result, JS_UNDEFINED);
}

static void reject_promise(jsval p, jsval reason) {
  if (pslots(p)[P_STATE] == PENDING) settle(p, REJECTED, reason);
}

// The resolve function's algorithm (27.2.1.3.2), once "already resolved"
// has been checked: fulfil, reject, or follow a thenable in a later job.
static void resolve_promise(jsval p, jsval x) {
  if (pslots(p)[P_STATE] != PENDING) return;
  if (x == p) {
    jsval e;
    jsos_handler h;
    if (JSOS_TRY(&h)) {
      e = jsos_caught();
    } else {
      jsos_throw_message("TypeError: Chaining cycle detected for promise #<Promise>");
    }
    reject_promise(p, e);
    return;
  }
  if (!js_is_object(x)) {
    settle(p, FULFILLED, x);
    return;
  }
  volatile jsval then = JS_UNDEFINED;
  jsos_handler h;
  if (JSOS_TRY(&h)) {
    reject_promise(p, jsos_caught());
    return;
  }
  then = jsos_get(x, JSOS_STR(s_then));
  JSOS_TRY_END(&h);
  if (!js_is_function(then)) {
    settle(p, FULFILLED, x);
    return;
  }
  enqueue(JOB_THENABLE, p, x, then);
}

// The resolving functions: both share an env [promise, already resolved].
NATIVE(resolve_fn, "", 1) {
  jsval *e = values(jsos_closure_env(callee));
  if (e[1] == JS_TRUE) return JS_UNDEFINED;
  e[1] = JS_TRUE;
  resolve_promise(e[0], ARG(0));
  return JS_UNDEFINED;
}

NATIVE(reject_fn, "", 1) {
  jsval *e = values(jsos_closure_env(callee));
  if (e[1] == JS_TRUE) return JS_UNDEFINED;
  e[1] = JS_TRUE;
  reject_promise(e[0], ARG(0));
  return JS_UNDEFINED;
}

static void resolving_functions(jsval p, jsval *resolve, jsval *reject) {
  jsval env = cell2(p, JS_FALSE);
  *resolve = jsos_closure_new(&resolve_fn_desc, env);
  *reject = jsos_closure_new(&reject_fn_desc, env);
}

static jsval promise_new(void) {
  jsval p = jsos_new_object(JSOS_CLASS_PROMISE, P_SLOTS, proto_promise);
  pslots(p)[P_STATE] = PENDING;
  pslots(p)[P_RESULT] = JS_UNDEFINED;
  pslots(p)[P_REACTIONS] = JS_UNDEFINED;
  pslots(p)[P_HANDLED] = 0;
  return p;
}

// ---------------------------------------------------------------- capabilities

typedef struct {
  jsval promise, resolve, reject;
} capability;

NATIVE(capability_executor, "", 2) {
  jsval *e = values(jsos_closure_env(callee));
  if (e[0] != JS_UNDEFINED || e[1] != JS_UNDEFINED)
    jsos_throw_message("TypeError: Promise executor has already been invoked with non-undefined arguments");
  e[0] = ARG(0);
  e[1] = ARG(1);
  jsos_gc_barrier(js_as_cell(jsos_closure_env(callee)));
  return JS_UNDEFINED;
}

// NewPromiseCapability(C). For %Promise% itself, no resolving functions
// are made until something needs them (capability_functions).
static capability new_capability(jsval c) {
  if (c == jsos_global_Promise) return (capability){promise_new(), JS_HOLE, JS_HOLE};
  if (!is_constructor(c)) jsos_throw_with("TypeError: ", c, " is not a constructor");
  jsval env = cell2(JS_UNDEFINED, JS_UNDEFINED);
  jsval executor = jsos_closure_new(&capability_executor_desc, env);
  jsval p = jsos_construct(c, 1, &executor, 0);
  if (!js_is_function(values(env)[0]) || !js_is_function(values(env)[1]))
    jsos_throw_message("TypeError: Promise resolve or reject function is not callable");
  return (capability){p, values(env)[0], values(env)[1]};
}

static void capability_functions(capability *c) {
  if (c->resolve == JS_HOLE) resolving_functions(c->promise, &c->resolve, &c->reject);
}

static void capability_resolve(capability c, jsval v) {
  if (c.resolve == JS_HOLE) resolve_promise(c.promise, v);
  else jsos_call(c.resolve, JS_UNDEFINED, 1, &v);
}

static void capability_reject(capability c, jsval v) {
  if (c.reject == JS_HOLE) reject_promise(c.promise, v);
  else jsos_call(c.reject, JS_UNDEFINED, 1, &v);
}

// PerformPromiseThen. `c.promise` undefined: no capability (await's).
static void perform_then(jsval p, jsval on_fulfilled, jsval on_rejected, capability c) {
  jsval r = jsos_env_new(R_SLOTS);
  values(r)[R_PROMISE] = c.promise;
  values(r)[R_RESOLVE] = c.resolve;
  values(r)[R_REJECT] = c.reject;
  values(r)[R_ON_FULFILLED] = js_is_function(on_fulfilled) ? on_fulfilled : JS_UNDEFINED;
  values(r)[R_ON_REJECTED] = js_is_function(on_rejected) ? on_rejected : JS_UNDEFINED;
  uint64_t state = pslots(p)[P_STATE];
  if (state == PENDING) {
    if (pslots(p)[P_REACTIONS] == JS_UNDEFINED) jsos_slot_set(p, P_REACTIONS, jsos_array_new(0));
    jsos_array_push(pslots(p)[P_REACTIONS], r);
  } else if (state == FULFILLED) {
    enqueue(JOB_FULFILL, r, pslots(p)[P_RESULT], JS_UNDEFINED);
  } else {
    if (pslots(p)[P_HANDLED] >= UNHANDLED_AT) track_handled(p);
    enqueue(JOB_REJECT, r, pslots(p)[P_RESULT], JS_UNDEFINED);
  }
  pslots(p)[P_HANDLED] = 1;
}

void jsos_promise_then_into(jsval p, jsval on_fulfilled, jsval on_rejected, jsval result) {
  perform_then(p, on_fulfilled, on_rejected, (capability){result, JS_HOLE, JS_HOLE});
}

void jsos_promise_then_native(jsval p, jsval on_fulfilled, jsval on_rejected) {
  perform_then(p, on_fulfilled, on_rejected, (capability){JS_UNDEFINED, JS_UNDEFINED, JS_UNDEFINED});
}

// SpeciesConstructor(o, %Promise%).
static jsval species_constructor(jsval o) {
  jsval c = jsos_get(o, JSOS_STR(s_constructor));
  if (c == JS_UNDEFINED) return jsos_global_Promise;
  if (!js_is_object(c)) jsos_throw_message("TypeError: The .constructor property is not an object");
  static JSOS_AGENT jsval species;
  if (!species) species = jsos_well_known_symbol("species");
  jsval s = jsos_get(c, species);
  if (js_is_nullish(s)) return jsos_global_Promise;
  if (!is_constructor(s)) jsos_throw_message("TypeError: object.constructor[Symbol.species] is not a constructor");
  return s;
}

// PromiseResolve(C, x).
static jsval promise_resolve(jsval c, jsval x) {
  if (jsos_is_promise(x) && jsos_get(x, JSOS_STR(s_constructor)) == c) return x;
  capability cap = new_capability(c);
  capability_resolve(cap, x);
  return cap.promise;
}

jsval jsos_promise_resolve(jsval x) { return promise_resolve(jsos_global_Promise, x); }
jsval jsos_promise_new(void) { return promise_new(); }
void jsos_resolve_promise(jsval p, jsval x) { resolve_promise(p, x); }
void jsos_reject_promise(jsval p, jsval reason) { reject_promise(p, reason); }

// ---------------------------------------------------------------- running jobs

static void reaction_job(jsval r, int rejected, jsval arg) {
  jsval handler = values(r)[rejected ? R_ON_REJECTED : R_ON_FULFILLED];
  volatile jsval result = arg;
  volatile int threw = rejected;
  if (handler != JS_UNDEFINED) {
    jsos_handler h;
    if (JSOS_TRY(&h)) {
      result = jsos_caught();
      threw = 1;
    } else {
      threw = 0;
      result = jsos_call(handler, JS_UNDEFINED, 1, &arg);
      JSOS_TRY_END(&h);
    }
  }
  if (values(r)[R_PROMISE] == JS_UNDEFINED) return;
  capability c = {values(r)[R_PROMISE], values(r)[R_RESOLVE], values(r)[R_REJECT]};
  if (threw) capability_reject(c, result);
  else capability_resolve(c, result);
}

static void thenable_job(jsval p, jsval thenable, jsval then) {
  jsval fns[2];
  resolving_functions(p, &fns[0], &fns[1]);
  jsos_handler h;
  if (JSOS_TRY(&h)) {
    jsval e = jsos_caught();
    jsos_call(fns[1], JS_UNDEFINED, 1, &e);
    return;
  }
  jsos_call(then, thenable, 2, fns);
  JSOS_TRY_END(&h);
}

static void run_jobs(void) {
  while (job_count) {
    uint32_t cap = js_as_cell(jobs)->count / 4;
    jsval *j = values(jobs) + job_head * 4;
    uint64_t kind = j[0];
    jsval a = j[1], b = j[2], c = j[3];
    j[1] = j[2] = j[3] = JS_UNDEFINED;
    job_head = (job_head + 1) % cap;
    job_count--;
    switch (kind) {
      case JOB_FULFILL: reaction_job(a, 0, b); break;
      case JOB_REJECT: reaction_job(a, 1, b); break;
      case JOB_THENABLE: thenable_job(a, b, c); break;
      default: jsos_call(a, JS_UNDEFINED, 0, 0); break;  // a throw goes to whoever ran the jobs
    }
  }
}

// runMicrotasks(): runs jobs until there are none. A queueMicrotask
// callback's throw comes out of it; the jobs after it stay queued.
jsval jsos_intrinsic_runMicrotasks(void) {
  run_jobs();
  return JS_UNDEFINED;
}

// takeUnhandledRejections(): the reasons of the rejected promises that
// still have no handler, oldest first (and forgets them).
jsval jsos_intrinsic_takeUnhandledRejections(void) {
  jsval out = jsos_array_new(0);
  uint64_t n = jsos_array_length_raw(unhandled);
  for (uint64_t i = 0; i < n; i++) {
    jsval p = jsos_array_elem_raw(unhandled, i);
    if (jsos_is_promise(p)) jsos_array_push(out, pslots(p)[P_RESULT]);
  }
  unhandled = jsos_array_new(0);
  return out;
}

// The end of the program's top level: the jobs it queued run, and a
// rejection nobody handled ends it, as node would.
void jsos_run_jobs_at_exit(void) {
  run_jobs();
  uint64_t n = jsos_array_length_raw(unhandled);
  for (uint64_t i = 0; i < n; i++) {
    jsval p = jsos_array_elem_raw(unhandled, i);
    if (jsos_is_promise(p)) jsos_trap_uncaught("Uncaught (in promise) ", pslots(p)[P_RESULT]);
  }
}

// node's ERR_INVALID_ARG_TYPE, which queueMicrotask throws: what was
// received, as node's message names it ("type number (1)", "an instance of
// Map", "undefined").
static jsval received(jsval v) {
  if (js_is_nullish(v)) return jsos_to_string(v);
  if (js_is_object(v)) {
    jsval c = jsos_get(v, JSOS_STR(s_constructor));
    jsval name = js_is_function(c) ? jsos_get(c, JSOS_STR(s_name)) : JS_UNDEFINED;
    if (js_is_string(name) && jsos_string_length(name))
      return jsos_string_concat(JSOS_STR(s_an_instance_of), name);
    return JSOS_STR(s_null_prototype);
  }
  jsval shown;
  if (js_is_symbol(v)) {
    shown = jsos_symbol_string(v);
  } else if (js_is_string(v)) {
    jsval body = jsos_string_length(v) > 28 ? jsos_string_concat(jsos_substring(v, 0, 25), JSOS_STR(s_ellipsis)) : v;
    shown = jsos_string_concat(jsos_string_concat(JSOS_STR(s_squote), body), JSOS_STR(s_squote));
  } else if (js_is_number(v) && js_as_double(v) == 0 && 1 / js_as_double(v) < 0) {
    shown = JSOS_STR(s_minus_zero);
  } else {
    shown = jsos_to_string(v);
  }
  jsval out = jsos_string_concat(JSOS_STR(s_type), jsos_typeof(v));
  out = jsos_string_concat(jsos_string_concat(out, JSOS_STR(s_open_paren)), shown);
  return jsos_string_concat(out, JSOS_STR(s_close_paren));
}

// String(e) for node's errors: "TypeError [ERR_INVALID_ARG_TYPE]: message".
NATIVE(node_error_to_string, "toString", 0) {
  jsval out = jsos_to_string(jsos_get(self, JSOS_STR(s_name)));
  out = jsos_string_concat(jsos_string_concat(out, JSOS_STR(s_space_bracket)), jsos_to_string(jsos_get(self, JSOS_STR(s_code))));
  out = jsos_string_concat(out, JSOS_STR(s_bracket_colon));
  return jsos_string_concat(out, jsos_to_string(jsos_get(self, JSOS_STR(s_message))));
}

_Noreturn static void invalid_callback(jsval v) {
  jsval msg = jsos_string_concat(JSOS_STR(s_callback_message), received(v));
  jsval e = jsos_construct(jsos_global_TypeError, 1, &msg, 0);
  jsos_set(e, JSOS_STR(s_code), JSOS_STR(s_invalid_arg_type));
  jsos_define(e, JSOS_STR(s_to_string), jsos_closure_new(&node_error_to_string_desc, JS_UNDEFINED), JSOS_ATTR_BUILTIN);
  jsos_throw(e);
}

NATIVE(queue_microtask, "queueMicrotask", 1) {
  jsval f = ARG(0);
  if (!js_is_function(f)) invalid_callback(f);
  enqueue(JOB_CALLBACK, f, JS_UNDEFINED, JS_UNDEFINED);
  return JS_UNDEFINED;
}

// ---------------------------------------------------------------- the constructor and prototype

NATIVE_CTOR(promise_call, "Promise", 1, promise_construct) {
  jsos_throw_message("TypeError: Promise constructor cannot be invoked without 'new'");
}

static jsval promise_construct(JSOS_UNUSED jsval f, JSOS_UNUSED jsval new_target, uint64_t argc, const jsval *argv) {
  jsval executor = ARG(0);
  if (!js_is_function(executor)) jsos_throw_with("TypeError: Promise resolver ", shown(executor), " is not a function");
  jsval p = promise_new();
  jsval fns[2];
  resolving_functions(p, &fns[0], &fns[1]);
  jsos_handler h;
  if (JSOS_TRY(&h)) {
    jsval e = jsos_caught();
    jsos_call(fns[1], JS_UNDEFINED, 1, &e);
    return p;
  }
  jsos_call(executor, JS_UNDEFINED, 2, fns);
  JSOS_TRY_END(&h);
  return p;
}

NATIVE(promise_then, "then", 2) {
  if (!jsos_is_promise(self)) jsos_throw_with("TypeError: Method Promise.prototype.then called on incompatible receiver ", shown(self), "");
  capability c = new_capability(species_constructor(self));
  perform_then(self, ARG(0), ARG(1), c);
  return c.promise;
}

// Invoke(o, "then", args).
static jsval invoke_then(jsval o, uint64_t argc, const jsval *argv) {
  return call_value(jsos_get(o, JSOS_STR(s_then)), o, argc, argv);
}

NATIVE(promise_catch, "catch", 1) {
  jsval args[2] = {JS_UNDEFINED, ARG(0)};
  return invoke_then(self, 2, args);
}

// finally's helpers: env [C, onFinally] for the two, [value] for the thunks.
NATIVE(return_value, "", 0) { return values(jsos_closure_env(callee))[0]; }
NATIVE(throw_value, "", 0) { jsos_throw(values(jsos_closure_env(callee))[0]); }

static jsval finally_step(jsval callee, jsval v, const jsos_fn_desc *thunk) {
  jsval *e = values(jsos_closure_env(callee));
  jsval result = jsos_call(e[1], JS_UNDEFINED, 0, 0);
  jsval p = promise_resolve(e[0], result);
  jsval f = jsos_closure_new(thunk, cell2(v, JS_UNDEFINED));
  return invoke_then(p, 1, &f);
}

NATIVE(then_finally, "", 1) { return finally_step(callee, ARG(0), &return_value_desc); }
NATIVE(catch_finally, "", 1) { return finally_step(callee, ARG(0), &throw_value_desc); }

NATIVE(promise_finally, "finally", 1) {
  if (!js_is_object(self)) jsos_throw_message("TypeError: Promise.prototype.finally called on non-object");
  jsval c = species_constructor(self);
  jsval on_finally = ARG(0);
  jsval args[2] = {on_finally, on_finally};
  if (js_is_function(on_finally)) {
    jsval env = cell2(c, on_finally);
    args[0] = jsos_closure_new(&then_finally_desc, env);
    args[1] = jsos_closure_new(&catch_finally_desc, env);
  }
  return invoke_then(self, 2, args);
}

// ---------------------------------------------------------------- statics

NATIVE(promise_resolve_static, "resolve", 1) {
  if (!js_is_object(self)) jsos_throw_message("TypeError: PromiseResolve called on non-object");
  return promise_resolve(self, ARG(0));
}

NATIVE(promise_reject_static, "reject", 1) {
  if (!js_is_object(self)) jsos_throw_message("TypeError: PromiseReject called on non-object");
  capability c = new_capability(self);
  capability_reject(c, ARG(0));
  return c.promise;
}

NATIVE(promise_with_resolvers, "withResolvers", 0) {
  if (!js_is_object(self)) jsos_throw_message("TypeError: Promise.withResolvers called on non-object");
  capability c = new_capability(self);
  capability_functions(&c);
  jsval o = jsos_object_new();
  jsos_set(o, JSOS_STR(s_promise), c.promise);
  jsos_set(o, JSOS_STR(s_resolve), c.resolve);
  jsos_set(o, JSOS_STR(s_reject), c.reject);
  return o;
}

NATIVE(promise_try, "try", 1) {
  if (!js_is_object(self)) jsos_throw_message("TypeError: Promise.try called on non-object");
  capability c = new_capability(self);
  volatile jsval result = JS_UNDEFINED;
  jsos_handler h;
  if (JSOS_TRY(&h)) {
    capability_reject(c, jsos_caught());
    return c.promise;
  }
  result = call_value(ARG(0), JS_UNDEFINED, argc > 1 ? argc - 1 : 0, argc > 1 ? argv + 1 : 0);
  JSOS_TRY_END(&h);
  capability_resolve(c, result);
  return c.promise;
}

NATIVE(promise_species, "get [Symbol.species]", 0) { return self; }

// Promise.all, allSettled, any and race share their loop. The element
// functions of one call share a state cell; each pair has its own
// [state, index, already called].
enum { COMB_ALL, COMB_ALL_SETTLED, COMB_ANY, COMB_RACE };
enum { S_VALUES, S_REMAINING, S_RESOLVE, S_REJECT, S_SLOTS };
enum { E_STATE, E_INDEX, E_CALLED, E_SLOTS };

static jsval settled_record(jsval status, jsval key, jsval v) {
  jsval o = jsos_object_new();
  jsos_set(o, JSOS_STR(s_status), status);
  jsos_set(o, key, v);
  return o;
}

// One element settled with `v`: record it, and settle the whole when it was the last.
static jsval element_settled(jsval callee, jsval v, int kind, int rejected) {
  jsval *e = values(jsos_closure_env(callee));
  if (e[E_CALLED] == JS_TRUE) return JS_UNDEFINED;
  e[E_CALLED] = JS_TRUE;
  jsval *s = values(e[E_STATE]);
  if (kind == COMB_ALL_SETTLED) v = rejected ? settled_record(JSOS_STR(s_rejected), JSOS_STR(s_reason), v) : settled_record(JSOS_STR(s_fulfilled), JSOS_STR(s_value), v);
  jsos_set(s[S_VALUES], e[E_INDEX], v);
  double left = js_as_double(s[S_REMAINING]) - 1;
  s[S_REMAINING] = jsos_num(left);
  if (left != 0) return JS_UNDEFINED;
  if (kind == COMB_ANY) {
    jsval err = jsos_aggregate_error(s[S_VALUES], "All promises were rejected");
    return jsos_call(s[S_REJECT], JS_UNDEFINED, 1, &err);
  }
  return jsos_call(s[S_RESOLVE], JS_UNDEFINED, 1, &s[S_VALUES]);
}

NATIVE(all_resolve_element, "", 1) { return element_settled(callee, ARG(0), COMB_ALL, 0); }
NATIVE(settled_resolve_element, "", 1) { return element_settled(callee, ARG(0), COMB_ALL_SETTLED, 0); }
NATIVE(settled_reject_element, "", 1) { return element_settled(callee, ARG(0), COMB_ALL_SETTLED, 1); }
NATIVE(any_reject_element, "", 1) { return element_settled(callee, ARG(0), COMB_ANY, 1); }

static jsval combinator(jsval c, jsval iterable, int kind) {
  capability cap = new_capability(c);
  capability_functions(&cap);
  volatile jsval it = JS_UNDEFINED;
  volatile int stepping = 1;  // a throw now came from the iterator itself: don't close it
  jsos_handler h;
  if (JSOS_TRY(&h)) {
    jsval e = jsos_caught();
    if (!stepping && js_is_object(it)) jsos_iterator_close_quietly(it);
    capability_reject(cap, e);
    return cap.promise;
  }
  jsval resolve = jsos_get(c, JSOS_STR(s_resolve));
  if (!js_is_function(resolve)) jsos_throw_message("TypeError: resolve is not a function");
  static JSOS_AGENT jsval iterator_symbol;
  if (!iterator_symbol) iterator_symbol = jsos_well_known_symbol("iterator");
  if (js_is_nullish(iterable) || !js_is_function(jsos_get(iterable, iterator_symbol)))
    jsos_throw_with("TypeError: ", typed(iterable), " is not iterable (cannot read property Symbol(Symbol.iterator))");
  it = jsos_get_iterator(iterable, "");
  jsval next = jsos_iterator_next_method(it);
  jsval state = jsos_env_new(S_SLOTS);
  jsval list = jsos_array_new(0);
  values(state)[S_VALUES] = list;
  values(state)[S_REMAINING] = jsos_num(1);
  values(state)[S_RESOLVE] = cap.resolve;
  values(state)[S_REJECT] = cap.reject;
  jsos_gc_barrier(js_as_cell(state));  // making the list may have made it old
  for (uint64_t index = 0;; index++) {
    stepping = 1;
    jsval v = jsos_iterator_next(it, next);
    if (v == JS_HOLE) break;
    stepping = 0;
    if (kind != COMB_RACE) jsos_array_push(values(state)[S_VALUES], JS_UNDEFINED);
    jsval p = call_value(resolve, c, 1, &v);
    jsval args[2] = {cap.resolve, cap.reject};
    if (kind != COMB_RACE) {
      jsval env = jsos_env_new(E_SLOTS);
      values(env)[E_STATE] = state;
      values(env)[E_INDEX] = jsos_num((double)index);
      values(env)[E_CALLED] = JS_FALSE;
      values(state)[S_REMAINING] = jsos_num(js_as_double(values(state)[S_REMAINING]) + 1);
      if (kind == COMB_ALL) args[0] = jsos_closure_new(&all_resolve_element_desc, env);
      if (kind == COMB_ALL_SETTLED) {
        args[0] = jsos_closure_new(&settled_resolve_element_desc, env);
        args[1] = jsos_closure_new(&settled_reject_element_desc, env);
      }
      if (kind == COMB_ANY) args[1] = jsos_closure_new(&any_reject_element_desc, env);
    }
    invoke_then(p, 2, args);
  }
  // The iterator is done. What settling the whole throws (a capability's
  // resolve can) rejects it, as a throw in the loop does, without closing.
  stepping = 1;
  if (kind != COMB_RACE) {
    double left = js_as_double(values(state)[S_REMAINING]) - 1;
    values(state)[S_REMAINING] = jsos_num(left);
    if (left == 0) {
      jsval all = values(state)[S_VALUES];
      if (kind == COMB_ANY) capability_reject(cap, jsos_aggregate_error(all, "All promises were rejected"));
      else capability_resolve(cap, all);
    }
  }
  JSOS_TRY_END(&h);
  return cap.promise;
}

NATIVE(promise_all, "all", 1) {
  if (!js_is_object(self)) jsos_throw_message("TypeError: Promise.all called on non-object");
  return combinator(self, ARG(0), COMB_ALL);
}
NATIVE(promise_all_settled, "allSettled", 1) {
  if (!js_is_object(self)) jsos_throw_message("TypeError: Promise.allSettled called on non-object");
  return combinator(self, ARG(0), COMB_ALL_SETTLED);
}
NATIVE(promise_any, "any", 1) {
  if (!js_is_object(self)) jsos_throw_message("TypeError: Promise.any called on non-object");
  return combinator(self, ARG(0), COMB_ANY);
}
NATIVE(promise_race, "race", 1) {
  if (!js_is_object(self)) jsos_throw_message("TypeError: Promise.race called on non-object");
  return combinator(self, ARG(0), COMB_RACE);
}

void jsos_promise_init(void) {
  jsos_gc_add_root(&proto_promise);
  jsos_gc_add_root(&jsos_global_Promise);
  jsos_gc_add_root(&jobs);
  jsos_gc_add_root(&unhandled);
  jobs = js_from_cell(jsos_gc_alloc(JSOS_CELL_VALUES, 64 * 4));
  for (uint32_t i = 0; i < 64 * 4; i++) values(jobs)[i] = JS_UNDEFINED;
  job_head = job_count = 0;
  unhandled = jsos_array_new(0);
  jsval pp = proto_promise = jsos_object_new();
  jsos_method(pp, &promise_then_desc);
  jsos_method(pp, &promise_catch_desc);
  jsos_method(pp, &promise_finally_desc);
  jsos_to_string_tag(pp, "Promise");
  jsval ctor = jsos_global_Promise = jsos_make_constructor(&promise_call_desc, pp);
  jsos_method(ctor, &promise_resolve_static_desc);
  jsos_method(ctor, &promise_reject_static_desc);
  jsos_method(ctor, &promise_all_desc);
  jsos_method(ctor, &promise_all_settled_desc);
  jsos_method(ctor, &promise_any_desc);
  jsos_method(ctor, &promise_race_desc);
  jsos_method(ctor, &promise_with_resolvers_desc);
  jsos_method(ctor, &promise_try_desc);
  jsos_define_getter(ctor, jsos_well_known_symbol("species"), jsos_closure_new(&promise_species_desc, JS_UNDEFINED),
                     JSOS_ATTR_CONFIGURABLE);
}

jsval jsos_queue_microtask_function(void) { return jsos_closure_new(&queue_microtask_desc, JS_UNDEFINED); }
