// Drivers from outside this repository (runtime/src/sdk.h), for what loads
// them, which is TypeScript (src/loader/sdk.ts) as it is for libraries
// (library.c). A file of theirs is a library without modules: what's in it is
// its record, whose `run` each agent that has the file calls.
#include <stddef.h>
#include <stdint.h>
#include <memory.h>
#include "../../runtime/src/jsstring.h"
#include "../../runtime/src/library.h"
#include "../../runtime/src/object.h"
#include "../../runtime/src/platform.h"
#include "../../runtime/src/sdk.h"
#include "../agent.h"
#include "../libc.h"

// The files there are: agent 0 adds to them, and one that's there stays.
struct file {
  struct file *next;
  struct jsos_library library;
  const struct tsos_driver_file *record;
  char name[];
};
static struct file *files;

JSOS_STATIC_STRING(s_value, "value");
JSOS_STATIC_STRING(s_tls, "tls");

// sdkSymbol(name): what abi.txt has by that name ("tsos_add"), {value, tls}, or
// undefined.
jsval jsos_intrinsic_sdkSymbol(jsval vname) {
  char name[64];
  if (!js_is_string(vname) || jsos_string_length(vname) >= sizeof name) return JS_UNDEFINED;
  uint32_t n = jsos_string_length(vname);
  for (uint32_t i = 0; i < n; i++) {
    uint32_t c = jsos_string_at(vname, i);
    if (c == 0 || c > 0x7F) return JS_UNDEFINED;
    name[i] = (char)c;
  }
  name[n] = 0;
  uint64_t value;
  if (memcmp(name, "tsos_", 5) != 0) return JS_UNDEFINED;
  int kind = jsos_sdk_symbol(name + 5, &value);
  if (!kind) return JS_UNDEFINED;
  jsval o = jsos_object_new();
  jsos_define(o, JSOS_STR(s_value), js_from_double((double)(int64_t)value), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_tls), js_bool(kind == 2), JSOS_ATTR_DEFAULT);
  return o;
}

// sdkRegister(file, where, record): a file that's in its place now, for every
// agent. `where`: a Float64Array, struct jsos_library's tls_data, tls_data_size,
// tls_size and tls_offset. False if there's no room for another.
jsval jsos_intrinsic_sdkRegister(jsval vname, jsval vwhere, jsval vrecord) {
  if (jsos_agent_id() != 0 || !js_is_string(vname) || !jsos_is_typed_array(vwhere) || jsos_slots(vwhere)[TA_KIND] != JSOS_TA_FLOAT64 ||
      jsos_ta_length(vwhere) != 4)
    jsos_trap("sdkRegister: bad arguments");
  const double *w = jsos_ta_data(vwhere);
  size_t n = jsos_string_to_utf8(vname, 0);
  struct file *f = malloc(sizeof *f + n + 1);
  if (!f) return JS_FALSE;
  jsos_string_to_utf8(vname, f->name);
  f->name[n] = 0;
  f->record = (const struct tsos_driver_file *)(uintptr_t)(int64_t)js_to_number(vrecord);
  f->library = (struct jsos_library){
      .name = f->name,
      .tls_data = (const void *)(uintptr_t)(int64_t)w[0],
      .tls_data_size = (size_t)w[1],
      .tls_size = (size_t)w[2],
      .tls_offset = (intptr_t)w[3],
  };
  if (!jsos_library_register(&f->library)) {
    free(f);
    return JS_FALSE;
  }
  f->next = files;
  __atomic_store_n(&files, f, __ATOMIC_RELEASE);
  return JS_TRUE;
}

// sdkRun(file, module): evaluates that file in the current agent, once, with
// `module` for its tsos:driver.
jsval jsos_intrinsic_sdkRun(jsval vname, jsval module) {
  if (!js_is_string(vname) || !js_is_object(module)) jsos_trap("sdkRun: bad arguments");
  for (struct file *f = __atomic_load_n(&files, __ATOMIC_ACQUIRE); f; f = f->next) {
    size_t n = 0;
    while (f->name[n]) n++;
    if (!jsos_string_eq(vname, jsos_string_latin1((const uint8_t *)f->name, (uint32_t)n))) continue;
    jsos_library_attach(&f->library);
    jsos_sdk_run(f->record, module);
    return JS_UNDEFINED;
  }
  jsos_throw_message("Error: sdkRun: there's no such file");
}
