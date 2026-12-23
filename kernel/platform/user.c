// What running programs (src/posix/) takes of the machine: big pieces of
// memory whose addresses are known, and entering user mode. Everything above
// that is TypeScript: the page tables, what comes of calls and faults, and
// whose turn it is.
#include <stdint.h>
#include "../runtime/src/jsstring.h"
#include "../runtime/src/object.h"
#include "../runtime/src/platform.h"
#include "../runtime/src/value.h"
#include "agent.h"
#include "arch.h"
#include "bootinfo.h"
#include "hw.h"
#include "machine.h"
#include "user.h"

JSOS_STATIC_STRING(s_bytes, "bytes");
JSOS_STATIC_STRING(s_lo, "lo");
JSOS_STATIC_STRING(s_hi, "hi");
JSOS_STATIC_STRING(s_phys, "phys");

// {bytes, lo, hi, phys}: `n` bytes at `p` as a Uint8Array, that address in
// two unsigned halves, and the physical one.
static jsval memory(void *p, uint64_t n) {
  uint64_t at = (uint64_t)p;
  jsval o = jsos_object_new();
  jsos_define(o, JSOS_STR(s_bytes), jsos_typed_array_external(JSOS_TA_UINT8, p, n), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_lo), js_from_double((double)(uint32_t)at), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_hi), js_from_double((double)(uint32_t)(at >> 32)), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_phys), js_from_double((double)(at - jsos_boot.hhdm)), JSOS_ATTR_DEFAULT);
  return o;
}

static uint64_t pages(jsval v) {
  uint64_t n = jsos_to_phys(v);
  if (n == 0) jsos_trap("rawMemory: size must be at least a byte");
  return (n + 4095) & ~4095ull;
}
static uint64_t address(jsval lo, jsval hi) { return (uint64_t)jsos_to_uint32(hi) << 32 | jsos_to_uint32(lo); }

// rawMemory(bytes): page-aligned, contiguous memory that's never freed, or
// undefined if there isn't that much. What's in it is whatever was there: the
// filesystem's is gigabytes, which took long to zero as the system starts.
jsval jsos_intrinsic_rawMemory(jsval vbytes) {
  uint64_t n = pages(vbytes);
  void *p = jsos_memory_take(n, 4096);
  return p ? memory(p, n) : JS_UNDEFINED;
}

// rawMemoryAt(lo, hi, bytes): what another agent's rawMemory gave it.
jsval jsos_intrinsic_rawMemoryAt(jsval lo, jsval hi, jsval vbytes) { return memory((void *)address(lo, hi), pages(vbytes)); }

// userBegin(): programs can be run from now on, by this agent; what a
// thread's context takes (platform/user.h), or 0 if the CPU can't run them.
jsval jsos_intrinsic_userBegin(void) {
  static int64_t bytes = -1;
  if (bytes < 0) bytes = jsos_arch_user_init();
  return js_from_double((double)bytes);
}

// userRoot(lo, hi): the page there is the top table of a program's.
jsval jsos_intrinsic_userRoot(jsval lo, jsval hi) {
  jsos_arch_user_root((uint64_t *)address(lo, hi));
  return JS_UNDEFINED;
}

// userForget(lo, hi): it isn't any more.
jsval jsos_intrinsic_userForget(jsval lo, jsval hi) {
  jsos_arch_user_forget(address(lo, hi) - jsos_boot.hhdm);
  return JS_UNDEFINED;
}

// userFlush(address): what the CPU knows of where that address of the
// program that ran last is goes; userFlushAll(): of all of them.
jsval jsos_intrinsic_userFlush(jsval at) {
  jsos_arch_user_flush(jsos_to_phys(at));
  return JS_UNDEFINED;
}
jsval jsos_intrinsic_userFlushAll(void) {
  jsos_arch_user_flush_all();
  return JS_UNDEFINED;
}

// userCode(lo, hi): the page there was written, and may be run.
jsval jsos_intrinsic_userCode(jsval lo, jsval hi) {
  jsos_arch_user_code(address(lo, hi));
  return JS_UNDEFINED;
}

// userRun(lo, hi, rootLo, rootHi, until): runs the thread whose struct
// jsos_user is there with the tables whose top one is at the other address
// (both as this kernel sees them) until something stops it, or `until`
// (timeNow() ms; Infinity: nothing does): why (JSOS_USER_*).
jsval jsos_intrinsic_userRun(jsval lo, jsval hi, jsval rlo, jsval rhi, jsval vuntil) {
  struct jsos_user *u = (struct jsos_user *)address(lo, hi);
  uint64_t root = address(rlo, rhi) - jsos_boot.hhdm;
  double until = js_to_number(vuntil);
  uint64_t at = until < 1e300 ? jsos_ticks_at(until) : 0;
  if (at == 0 && until < 1e300) at = 1;
  uint64_t flags = jsos_irq_save();
  jsos_agent_user(at);
  jsos_arch_user_run(u, root);
  jsos_irq_restore(flags);
  return js_from_double(u->reason);
}
