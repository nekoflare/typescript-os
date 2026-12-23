// Libraries (runtime/src/library.h: compiled modules in files, drivers'),
// for what loads them, which is TypeScript (src/loader/): it reads a file,
// checks it, and links it for where it will be; from here it has what's the
// machine's: where that is, what the kernel has for libraries (the section
// jsos_exports, which tools/ makes from what they need), and the pages.
//
// Addresses are numbers here as they are in src/loader/elf.ts: signed, as
// the kernel's are the top 2 GiB of the address space.
#include <stddef.h>
#include <stdint.h>
#include <memory.h>
#include "../../runtime/src/builtins.h"
#include "../../runtime/src/jsstring.h"
#include "../../runtime/src/library.h"
#include "../../runtime/src/object.h"
#include "../../runtime/src/tls.h"
#include "../agent.h"
#include "../arch.h"
#include "../bootinfo.h"
#include "../cpu.h"
#include "../hw.h"
#include "../libc.h"
#include "../machine.h"
#include "x86.h"

// Where libraries go: half a GiB, 1 GiB above where the kernel is linked
// (linker-scripts/x86_64.lds), within reach of everything in it.
#define AREA 0xffffffffc0000000ull
#define AREA_BYTES (512ull << 20)

// Sorted by name (strcmp's order). None in a kernel that loads no libraries.
struct jsos_export {
  const char *name;
  uint64_t value;  // an address, or an offset from the thread pointer
  uint32_t kind;   // 1: that
  uint32_t zero;
};
extern const struct jsos_export __start_jsos_exports[] __attribute__((weak));
extern const struct jsos_export __stop_jsos_exports[] __attribute__((weak));
// Which compiled code goes with this kernel.
extern const char jsos_abi[] __attribute__((weak));
// The image every agent's variables start as (sections.lds).
extern const uint8_t __tdata_start[], __tbss_end[], __tls_align[];

static jsval signed_number(uint64_t v) { return js_from_double((double)(int64_t)v); }

JSOS_STATIC_STRING(s_abi, "abi");
JSOS_STATIC_STRING(s_at, "at");
JSOS_STATIC_STRING(s_room, "room");
JSOS_STATIC_STRING(s_tls_end, "tlsEnd");
JSOS_STATIC_STRING(s_tls_room, "tlsRoom");
JSOS_STATIC_STRING(s_tls_align, "tlsAlign");
JSOS_STATIC_STRING(s_value, "value");
JSOS_STATIC_STRING(s_tls, "tls");

static jsval latin1(const char *s) {
  uint32_t n = 0;
  while (s[n]) n++;
  return jsos_string_latin1((const uint8_t *)s, n);
}

// libraryArea(): {abi, at, room, tlsEnd, tlsRoom, tlsAlign}: the kernel's
// jsos_abi ("" if it has none), and the room there is for libraries, before
// any is loaded: from the address `at` on; and below each agent's TLS block,
// the `tlsRoom` bytes that end at `tlsEnd` from the thread pointer.
jsval jsos_intrinsic_libraryArea(void) {
  size_t align = (size_t)__tls_align, image = (size_t)(__tbss_end - __tdata_start);
  jsval o = jsos_object_new();
  jsos_define(o, JSOS_STR(s_abi), latin1(jsos_abi ? jsos_abi : ""), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_at), signed_number(AREA), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_room), js_from_double((double)AREA_BYTES), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_tls_end), signed_number(-(uint64_t)((image + align - 1) & ~(align - 1))), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_tls_room), js_from_double((double)JSOS_LIBRARY_TLS), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_tls_align), js_from_double((double)align), JSOS_ATTR_DEFAULT);
  return o;
}

// libraryImport(name): what the kernel has by that name for libraries,
// {value, tls}, or null.
jsval jsos_intrinsic_libraryImport(jsval vname) {
  char name[1025];
  if (!js_is_string(vname) || jsos_string_length(vname) >= sizeof name) return JS_NULL;
  uint32_t n = jsos_string_length(vname);
  for (uint32_t i = 0; i < n; i++) {
    uint32_t c = jsos_string_at(vname, i);
    if (c == 0 || c > 0x7F) return JS_NULL;
    name[i] = (char)c;
  }
  name[n] = 0;
  size_t lo = 0, hi = __start_jsos_exports ? (size_t)(__stop_jsos_exports - __start_jsos_exports) : 0;
  while (lo < hi) {
    size_t mid = lo + (hi - lo) / 2;
    const struct jsos_export *e = &__start_jsos_exports[mid];
    size_t i = 0;
    while (name[i] && name[i] == e->name[i]) i++;
    int d = (int)(uint8_t)name[i] - (int)(uint8_t)e->name[i];
    if (d == 0) {
      if (e->kind == 0 && e->value == 0) return JS_NULL;  // (a weak one that this kernel hasn't)
      jsval o = jsos_object_new();
      jsos_define(o, JSOS_STR(s_value), signed_number(e->value), JSOS_ATTR_DEFAULT);
      jsos_define(o, JSOS_STR(s_tls), js_bool(e->kind == 1), JSOS_ATTR_DEFAULT);
      return o;
    }
    if (d < 0) hi = mid;
    else lo = mid + 1;
  }
  return JS_NULL;
}

// libraryString(text): the address of the static cell that's canonical for
// that string in every agent (jsos_interned_shared), or null.
jsval jsos_intrinsic_libraryString(jsval text) {
  jsval s = js_is_string(text) ? jsos_interned_shared(text) : 0;
  return s ? signed_number((uint64_t)js_as_cell(s)) : JS_NULL;
}

static uint64_t in_area(double v, uint64_t bytes) {
  uint64_t a = (uint64_t)(int64_t)v;
  if (!(v < 0 && v >= -2147483648.0) || a < AREA || bytes > AREA_BYTES || a - AREA > AREA_BYTES - bytes)
    jsos_trap("a library's address isn't in its area");
  return a;
}

// libraryMap(address, phys, bytes, kind): a library's pages, which were
// written already through the direct map, where they were linked for: its
// text (kind 0: executable), read-only data (1) or data (2: writable). What
// isn't to be written isn't there in the direct map any more either.
jsval jsos_intrinsic_libraryMap(jsval vaddress, jsval vphys, jsval vbytes, jsval vkind) {
  uint64_t phys = jsos_to_phys(vphys), bytes = jsos_to_phys(vbytes);
  uint32_t kind = jsos_to_uint32(vkind);
  uint64_t at = in_area(js_to_number(vaddress), bytes);
  if (jsos_agent_id() != 0 || ((at | phys | bytes) & 4095) || kind > 2) jsos_trap("libraryMap: bad arguments");
  uint64_t flags = jsos_irq_save();
  for (uint64_t o = 0; o < bytes; o += 4096) {
    if (kind != 2) jsos_arch_guard_page((void *)(phys + o + jsos_boot.hhdm));
    jsos_x86_map_library_page(at + o, phys + o, kind == 0, kind == 2);
  }
  jsos_irq_restore(flags);
  return JS_UNDEFINED;
}

// libraryRegister(name, where): the library that's there now, for every
// agent (jsos_library_register): `where` is a Float64Array, struct
// jsos_library's fields after its name. False if it can't be.
jsval jsos_intrinsic_libraryRegister(jsval vname, jsval vwhere) {
  if (jsos_agent_id() != 0 || !js_is_string(vname) || !jsos_is_typed_array(vwhere) ||
      jsos_slots(vwhere)[TA_KIND] != JSOS_TA_FLOAT64 || jsos_ta_length(vwhere) != 9)
    jsos_trap("libraryRegister: bad arguments");
  const double *w = jsos_ta_data(vwhere);
  size_t n = jsos_string_to_utf8(vname, 0);
  struct jsos_library *lib = malloc(sizeof *lib + n + 1);
  if (!lib) return js_bool(0);
  char *name = (char *)(lib + 1);
  jsos_string_to_utf8(vname, name);
  name[n] = 0;
  uint64_t modules = in_area(w[0], 0), modules_stop = in_area(w[1], 0);
  *lib = (struct jsos_library){
      .name = name,
      .modules_start = (const struct jsos_module *)modules,
      .modules_stop = (const struct jsos_module *)modules_stop,
      .namespaces_start = w[2] == 0 ? 0 : (const struct jsos_namespace *)in_area(w[2], 0),
      .namespaces_stop = w[3] == 0 ? 0 : (const struct jsos_namespace *)in_area(w[3], 0),
      .tls_data = w[4] == 0 ? 0 : (const void *)in_area(w[4], (uint64_t)w[5]),
      .tls_data_size = (size_t)w[5],
      .tls_size = (size_t)w[6],
      .tls_offset = (intptr_t)w[7],
      .tls_caches = (size_t)w[8],
  };
  if (jsos_library_register(lib)) return js_bool(1);
  free(lib);
  return js_bool(0);
}
