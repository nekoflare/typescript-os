// Agents, for TypeScript (src/globals.ts: Worker, postMessage, the event
// loop): spawning, ending, messages, waiting. The scheduling is agent.c's.
#include <memory.h>
#include "../../runtime/src/builtins.h"
#include "../../runtime/src/jsstring.h"
#include "../../runtime/src/object.h"
#include "agent.h"
#include "libc.h"
#include "machine.h"

// agentSpawn(id, priority, app): a new agent running module `id` (a worker's
// entry; tools/modules.mjs puts its ID where `new Worker(new URL(...))`
// names it), with a worker's priority (0), a service's (1) or a driver's
// (2), an app's or not: its number, -1 when there's no such module, -2 when
// there's no memory for it.
jsval jsos_intrinsic_agentSpawn(jsval vid, jsval vpriority, jsval vapp) {
  jsval s = jsos_to_string(vid);
  uint32_t n = jsos_string_length(s);
  char id[256];
  if (n >= sizeof id) return js_from_double(-1);
  for (uint32_t i = 0; i < n; i++) {
    uint32_t c = jsos_string_at(s, i);
    if (c > 0x7F) return js_from_double(-1);
    id[i] = (char)c;
  }
  return js_from_double(jsos_agent_spawn(id, n, (int)js_to_number(vpriority), jsos_truthy(vapp)));
}

// agentAlive(n): whether agent n is still running.
jsval jsos_intrinsic_agentAlive(jsval vn) { return js_bool(jsos_agent_alive((int)js_to_number(vn))); }

// agentKill(n): ends agent n (the current one: never returns); false if
// there's no such agent.
jsval jsos_intrinsic_agentKill(jsval vn) { return js_bool(jsos_agent_kill((int)js_to_number(vn))); }

// agentId(), agentParent(): the current agent's number (0: the main
// program) and its parent's (-1 for the main program).
jsval jsos_intrinsic_agentId(void) { return js_from_double(jsos_agent_id()); }
jsval jsos_intrinsic_agentParent(void) { return js_from_double(jsos_agent_parent()); }

// agentLoop(fn): what the current agent runs once its module (and the jobs
// that queued) are done: its event loop.
jsval jsos_intrinsic_agentLoop(jsval fn) {
  jsos_agent_set_loop(fn);
  return JS_UNDEFINED;
}

// agentPost(n, kind, bytes): queues a copy of `bytes` (a Uint8Array) for
// agent n; false if there's no such agent.
jsval jsos_intrinsic_agentPost(jsval vn, jsval vkind, jsval vbytes) {
  if (!jsos_is_typed_array(vbytes) || jsos_slots(vbytes)[TA_KIND] != JSOS_TA_UINT8)
    jsos_throw_message("TypeError: agentPost: not a Uint8Array");
  uint64_t len = jsos_ta_length(vbytes);
  if (len > 0xFFFFFFFFull) jsos_throw_message("RangeError: agentPost: message too big");
  return js_bool(jsos_agent_post((int)js_to_number(vn), (int)js_to_number(vkind), jsos_ta_data(vbytes), (uint32_t)len));
}

JSOS_STATIC_STRING(s_from, "from");
JSOS_STATIC_STRING(s_kind, "kind");
JSOS_STATIC_STRING(s_data, "data");

// agentReceive(): the oldest message for the current agent, {from, kind,
// data: Uint8Array}, or null.
jsval jsos_intrinsic_agentReceive(void) {
  jsos_message *m = jsos_agent_take();
  if (!m) return JS_NULL;
  jsval data = jsos_typed_array_new(JSOS_TA_UINT8, m->len);
  memcpy(jsos_ta_data(data), m->bytes, m->len);
  jsval o = jsos_object_new();
  jsos_define(o, JSOS_STR(s_from), js_from_double(m->from), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_kind), js_from_double(m->kind), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_data), data, JSOS_ATTR_DEFAULT);
  free(m);
  return o;
}

// agentMail(): whether there's a message for the current agent.
jsval jsos_intrinsic_agentMail(void) { return js_bool(jsos_agent_has_mail()); }

// agentWait(until): gives the CPU up until a message arrives or `until`
// (timeNow() milliseconds; Infinity: no deadline).
jsval jsos_intrinsic_agentWait(jsval vuntil) {
  double until = js_to_number(vuntil);
  uint64_t at = 0;
  if (until < 1e300) {
    at = jsos_ticks_at(until);
    if (!at) at = 1;
  }
  jsos_agent_wait(at, 0);
  return JS_UNDEFINED;
}

// agentsQuiet(): whether every other agent waits for a message, with none
// queued and no deadline (the scripted boot's virtual clock waits for that).
jsval jsos_intrinsic_agentsQuiet(void) { return js_bool(jsos_agents_quiet()); }

// clockVirtual(): whether the scripted boot's virtual clock is in use (then
// workers' timers follow it); clockNow(): where it is (ms); clockSet(ms):
// agent 0 moves it, waking agents whose next timer is due.
jsval jsos_intrinsic_clockVirtual(void) { return js_bool(jsos_clock_virtual()); }
jsval jsos_intrinsic_clockNow(void) { return js_from_double((double)jsos_clock_now() / 1000.0); }
jsval jsos_intrinsic_clockSet(jsval vms) {
  double ms = js_to_number(vms);
  // To the nearest µs (ms * 1000 isn't exact: 33370.06 gives 33370059.99...).
  if (ms >= 0 && ms < 1e15) jsos_clock_set((int64_t)(ms * 1000.0 + 0.5));
  return JS_UNDEFINED;
}

// agentNextTimer(ms): when the current agent's next timer is due on the
// virtual clock (Infinity: none), rounded up to the µs the clock counts in,
// so moving the clock there makes it due; agentsNextTimer(): the earliest
// of the other agents' (Infinity: none).
jsval jsos_intrinsic_agentNextTimer(jsval vms) {
  double ms = js_to_number(vms);
  jsos_agent_next_timer(ms >= 0 && ms < 1e15 ? (int64_t)__builtin_ceil(ms * 1000.0) : -1);
  return JS_UNDEFINED;
}
jsval jsos_intrinsic_agentsNextTimer(void) {
  int64_t at = jsos_agents_next_timer();
  return js_from_double(at < 0 ? __builtin_inf() : (double)at / 1000.0);
}

// agentsBusy(): the numbers of the other agents that aren't quiet (running,
// waiting for a deadline, or with messages queued).
jsval jsos_intrinsic_agentsBusy(void) {
  int ids[64];
  int n = jsos_agents_busy(ids, 64);
  jsval a = jsos_array_new(0);
  for (int i = 0; i < n; i++) jsos_array_push(a, js_from_double(ids[i]));
  return a;
}
