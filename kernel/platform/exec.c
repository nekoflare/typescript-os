// What the emulator of userland's programs (src/riscv/, src/posix/) needs of
// the machine: big pieces of memory it knows the addresses of, memory that
// generated code can run from, calling that code, and the initramfs the
// bootloader loaded. Everything above that is TypeScript.
#include <stdint.h>
#include "../../runtime/src/jsstring.h"
#include "../../runtime/src/object.h"
#include "../../runtime/src/platform.h"
#include "../../runtime/src/value.h"
#include "arch.h"
#include "bootinfo.h"
#include "hw.h"

JSOS_STATIC_STRING(s_bytes, "bytes");
JSOS_STATIC_STRING(s_lo, "lo");
JSOS_STATIC_STRING(s_hi, "hi");

// {bytes, lo, hi}: `n` bytes at `p` as a Uint8Array, and the address the
// code that uses them has for them (`seen`), in two unsigned halves.
static jsval memory(void *p, uint64_t n, uint64_t seen) {
  jsval o = jsos_object_new();
  jsos_define(o, JSOS_STR(s_bytes), jsos_typed_array_external(JSOS_TA_UINT8, p, n), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_lo), js_from_double((double)(uint32_t)seen), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_hi), js_from_double((double)(uint32_t)(seen >> 32)), JSOS_ATTR_DEFAULT);
  return o;
}

static uint64_t pages(jsval v) {
  uint64_t n = jsos_to_phys(v);
  if (n == 0 || n > 0xfffff000ull) jsos_trap("rawMemory: size must be between 1 byte and 4 GiB");
  return (n + 4095) & ~4095ull;
}

// rawMemory(bytes): page-aligned, zeroed, contiguous memory that's never
// freed, or undefined if there isn't that much.
jsval jsos_intrinsic_rawMemory(jsval vbytes) {
  uint64_t n = pages(vbytes);
  void *p = jsos_platform_alloc(n, 4096);
  return p ? memory(p, n, (uint64_t)p) : JS_UNDEFINED;
}

// rawMemoryAt(lo, hi, bytes): what another agent's rawMemory gave it.
jsval jsos_intrinsic_rawMemoryAt(jsval vlo, jsval vhi, jsval vbytes) {
  uint64_t p = (uint64_t)jsos_to_uint32(vhi) << 32 | jsos_to_uint32(vlo);
  return memory((void *)(uintptr_t)p, pages(vbytes), p);
}

// execMemory(bytes): the same, where code written to it can be run (at the
// address given, which isn't the one it's written through); undefined where
// the architecture has no such thing yet.
jsval jsos_intrinsic_execMemory(jsval vbytes) {
  uint64_t n = pages(vbytes);
  void *p = jsos_platform_alloc(n, n >= 0x200000 ? 0x200000 : 4096);  // for large pages
  if (!p) return JS_UNDEFINED;
  uint64_t seen = jsos_arch_exec_alias((uint64_t)p - jsos_boot.hhdm, n);
  if (!seen) {
    jsos_platform_free(p, n);
    return JS_UNDEFINED;
  }
  return memory(p, n, seen);
}

// execSync(lo, hi, bytes): the code at hi:lo was written: what's run there is
// what was, from now on.
jsval jsos_intrinsic_execSync(jsval vlo, jsval vhi, jsval vbytes) {
  jsos_arch_exec_sync((uint64_t)jsos_to_uint32(vhi) << 32 | jsos_to_uint32(vlo), jsos_to_uint32(vbytes));
  return JS_UNDEFINED;
}

// execCall(lo, hi, argLo, argHi): calls the code at hi:lo as
// int32_t f(void *arg); what it returned.
jsval jsos_intrinsic_execCall(jsval vlo, jsval vhi, jsval alo, jsval ahi) {
  uint64_t f = (uint64_t)jsos_to_uint32(vhi) << 32 | jsos_to_uint32(vlo);
  uint64_t a = (uint64_t)jsos_to_uint32(ahi) << 32 | jsos_to_uint32(alo);
  return js_from_double((double)((int32_t (*)(void *))(uintptr_t)f)((void *)(uintptr_t)a));
}

// initramfs(): the archive the bootloader loaded (never write it), or undefined.
jsval jsos_intrinsic_initramfs(void) {
  if (!jsos_boot.initramfs_size) return JS_UNDEFINED;
  return jsos_typed_array_external(JSOS_TA_UINT8, (void *)(jsos_boot.initramfs_phys + jsos_boot.hhdm), jsos_boot.initramfs_size);
}
