// What main.ts needs of the machine, on Linux.
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include "../../runtime/src/jsstring.h"
#include "../../runtime/src/object.h"
#include "../../runtime/src/platform.h"
#include "../../runtime/src/value.h"

JSOS_STATIC_STRING(s_bytes, "bytes");
JSOS_STATIC_STRING(s_lo, "lo");
JSOS_STATIC_STRING(s_hi, "hi");

static char *text(jsval v) {
  jsval s = jsos_to_string(v);
  size_t n = jsos_string_to_utf8(s, 0);
  char *b = malloc(n + 1);
  jsos_string_to_utf8(s, b);
  b[n] = 0;
  return b;
}

static jsval memory(jsval bytes, int prot) {
  uint64_t n = ((uint64_t)js_to_number(bytes) + 4095) & ~4095ull;
  void *p = mmap(0, n, prot, MAP_PRIVATE | MAP_ANONYMOUS | MAP_NORESERVE, -1, 0);
  if (p == MAP_FAILED) return JS_UNDEFINED;
  jsval o = jsos_object_new();
  jsos_define(o, JSOS_STR(s_bytes), jsos_typed_array_external(JSOS_TA_UINT8, p, n), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_lo), js_from_double((double)(uint32_t)(uintptr_t)p), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_hi), js_from_double((double)(uint32_t)((uintptr_t)p >> 32)), JSOS_ATTR_DEFAULT);
  return o;
}
jsval jsos_intrinsic_rawMemory(jsval bytes) { return memory(bytes, PROT_READ | PROT_WRITE); }
jsval jsos_intrinsic_execMemory(jsval bytes) { return memory(bytes, PROT_READ | PROT_WRITE | PROT_EXEC); }

jsval jsos_intrinsic_execCall(jsval lo, jsval hi, jsval arg_lo, jsval arg_hi) {
  uint64_t f = (uint64_t)jsos_to_uint32(hi) << 32 | jsos_to_uint32(lo);
  uint64_t a = (uint64_t)jsos_to_uint32(arg_hi) << 32 | jsos_to_uint32(arg_lo);
  return js_from_double((double)((int32_t (*)(void *))(uintptr_t)f)((void *)(uintptr_t)a));
}

jsval jsos_intrinsic_timeNow(void) { return js_from_double(jsos_platform_time_ms()); }
jsval jsos_intrinsic_wallClock(void) { return js_from_double(jsos_platform_wall_ms()); }

// An environment variable.
jsval jsos_intrinsic_bootOption(jsval name) {
  char *n = text(name), *v = getenv(n);
  free(n);
  return v ? jsos_string_latin1((const uint8_t *)v, (uint32_t)strlen(v)) : JS_UNDEFINED;
}

// A file's bytes.
jsval jsos_intrinsic_imageFile(jsval name) {
  char *n = text(name);
  FILE *f = fopen(n, "rb");
  free(n);
  if (!f) return JS_UNDEFINED;
  size_t room = 1 << 20;
  uint8_t *b = malloc(room);
  size_t got = fread(b, 1, room, f);
  fclose(f);
  return jsos_typed_array_external(JSOS_TA_UINT8, b, got);
}
