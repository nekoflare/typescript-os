// Async functions, the runtime's half: jsosc compiles them to LLVM
// switched-resume coroutines (compiler/src/codegen.rs, "async functions").
// Freestanding.
//
// A coroutine's frame is a JSOS_CELL_FRAME cell, which the collector scans
// conservatively: a header, then LLVM's frame, where the handle jsosc
// passes around points (its first word is the resume function, as the
// switched-resume ABI has it). The header is 3 words, which leaves LLVM's
// frame 16-byte aligned:
//   H_PROMISE   the promise the call returned
//   H_VALUE     what the latest await resumed with
//   H_REJECTED  raw: whether that was a rejection
// While it waits, the frame is reachable through the reactions of the
// promise it awaits: the resume functions' env holds the cell.
//
// Async function objects inherit from %AsyncFunction.prototype% (their
// descriptors have JSOS_FN_ASYNC); its constructor, %AsyncFunction%, would
// compile source text, which this runtime can't, so it throws as V8 does
// when code generation from strings is disallowed.
#include "builtins.h"
#include "exception.h"

jsval jsos_proto_async_function;

enum { H_PROMISE, H_VALUE, H_REJECTED, H_WORDS };
#define HEADER (H_WORDS * 8)

static inline jsval *header(void *hdl) { return (jsval *)((uint8_t *)hdl - HEADER); }
static inline jsos_cell *cell_of(void *hdl) { return (jsos_cell *)((uint8_t *)hdl - HEADER) - 1; }

// The frame for a coroutine whose LLVM frame needs `size` bytes (llvm.coro.size).
void *jsos_coro_alloc(uint64_t size) {
  if (size > UINT32_MAX - HEADER) jsos_trap("async function frame too large");
  jsos_cell *c = jsos_gc_alloc(JSOS_CELL_FRAME, (uint32_t)(HEADER + size));
  return jsos_cell_bytes(c) + HEADER;
}

// The call's promise, made as the ramp starts.
jsval jsos_async_start(void *hdl) {
  jsval p = jsos_promise_new();
  header(hdl)[H_PROMISE] = p;
  return p;
}

// The body returned v (resolve, so a thenable is followed) or threw e.
void jsos_async_resolve(void *hdl, jsval v) { jsos_resolve_promise(header(hdl)[H_PROMISE], v); }
void jsos_async_reject(void *hdl, jsval e) { jsos_reject_promise(header(hdl)[H_PROMISE], e); }

static void resume(jsval env, jsval v, int rejected) {
  void *hdl = jsos_cell_bytes(js_as_cell(jsos_cell_values(js_as_cell(env))[0])) + HEADER;
  header(hdl)[H_VALUE] = v;
  header(hdl)[H_REJECTED] = (jsval)rejected;
  (*(void (**)(void *))hdl)(hdl);
}

NATIVE(await_fulfilled, "", 1) {
  resume(jsos_closure_env(callee), ARG(0), 0);
  return JS_UNDEFINED;
}

NATIVE(await_rejected, "", 1) {
  resume(jsos_closure_env(callee), ARG(0), 1);
  return JS_UNDEFINED;
}

// Await(v), up to the suspension: PromiseResolve(%Promise%, v), whose
// settling resumes the coroutine from a reaction job. A throw from
// PromiseResolve (a promise's constructor getter) is the await's.
void jsos_await(void *hdl, jsval v) {
  jsval p = jsos_promise_resolve(v);
  jsval env = jsos_env_new(1);
  jsos_cell_values(js_as_cell(env))[0] = js_from_cell(cell_of(hdl));
  jsos_promise_then_native(p, jsos_closure_new(&await_fulfilled_desc, env), jsos_closure_new(&await_rejected_desc, env));
}

// After the resume: the value, or a throw of the reason.
jsval jsos_await_result(void *hdl) {
  jsval *h = header(hdl);
  jsval v = h[H_VALUE];
  h[H_VALUE] = JS_UNDEFINED;
  if (h[H_REJECTED]) jsos_throw(v);
  return v;
}

NATIVE_CTOR(async_function_call, "AsyncFunction", 1, async_function_construct) {
  jsos_throw_message("EvalError: Code generation from strings disallowed for this context");
}
static jsval async_function_construct(JSOS_UNUSED jsval f, JSOS_UNUSED jsval self, JSOS_UNUSED uint64_t argc,
                                      JSOS_UNUSED const jsval *argv) {
  jsos_throw_message("EvalError: Code generation from strings disallowed for this context");
}

JSOS_STATIC_STRING(s_constructor, "constructor");

void jsos_async_init(void) {
  extern jsval jsos_global_Function;
  jsos_gc_add_root(&jsos_proto_async_function);
  jsval proto = jsos_proto_async_function = jsos_object_create(jsos_proto_function);
  jsval ctor = jsos_make_constructor(&async_function_call_desc, proto);
  jsos_slots(ctor)[OBJ_PROTO] = jsos_global_Function;
  jsos_define(proto, JSOS_STR(s_constructor), ctor, JSOS_ATTR_CONFIGURABLE);
  jsos_to_string_tag(proto, "AsyncFunction");
}
