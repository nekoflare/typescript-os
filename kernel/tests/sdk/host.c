// A kernel's side of a driver's file on the host, for ../sdkcompat.mjs, which
// links the file with the kernel's own linker (src/loader/elf.ts). On stdout
// this says what that needs to know:
//
//   at ADDRESS SIZE      where the file goes
//   tls END SIZE         where its thread-local variables do, from the thread pointer
//   NAME VALUE KIND      a symbol of the interface's (sdk.h, jsos_sdk_symbol), for
//                        each name abi.txt has
//   end
//
// and on stdin it gets struct placed, then what's to be at AT. It registers,
// evaluates and starts the driver, without a device, as an agent of the kernel
// does; what the driver logs is the rest of the output. The program is linked
// where 32 bits reach (-no-pie), as the kernel is where a file's 32 bits do.
//
// INTERFACE is the interface it says it has; with LATER, tsos:driver has a name more.
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <sys/mman.h>
#include "builtins.h"
#include "library.h"
#include "sdk.h"
#include "sdk_table.h"
#include "tls.h"

#define AT ((char *)0x40000000)
#define ROOM (16 << 20)
#define TLS_ROOM (256 << 10)

jsval jsos_intrinsic_print(jsval);

struct placed {
  uint64_t size, record, tls_data, tls_data_size, tls_size;
  int64_t tls_offset;
};

static _Noreturn void fail(const char *why) {
  printf("host.c: %s\n", why);
  exit(1);
}

static char *map(char *at, size_t size, int protection) {
  char *p = mmap(at, size, protection, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED_NOREPLACE, -1, 0);
  return p == at ? p : 0;
}

NATIVE(log_line, "log", 1) { return jsos_intrinsic_print(ARG(0)); }
static jsval driver = JS_UNDEFINED;
NATIVE(define_driver, "defineDriver", 1) { return driver = ARG(0), JS_UNDEFINED; }
// (What's only there to be imported.)
NATIVE(nothing, "nothing", 0) { return JS_UNDEFINED; }
NATIVE(threw, "", 1) {
  jsos_intrinsic_print(ARG(0));
  fail("the driver's start threw");
}

static void set(jsval o, const char *name, jsval v) {
  uint32_t n = 0;
  while (name[n]) n++;
  jsos_set(o, jsos_string_latin1((const uint8_t *)name, n), v);
}

static void say(const char *name) {
  uint64_t value;
  int kind = jsos_sdk_symbol(name, &value);
  if (!kind) fail("a name of the table's isn't found");
  printf("tsos_%s %lld %d\n", name, (long long)value, kind);
}

void jsos_main(void) {
  // As near the thread pointer as 32 bits reach: the collector knows of it
  // only what the library says.
  uintptr_t tp = jsos_thread_pointer();
  char *tls = 0;
  for (uintptr_t at = tp & ~(uintptr_t)0xFFFFF; !tls && tp - at < 1u << 30; at -= 1 << 20) tls = map((char *)at - TLS_ROOM, TLS_ROOM, PROT_READ | PROT_WRITE);
  char *code = map(AT, ROOM, PROT_READ | PROT_WRITE | PROT_EXEC);
  if (!tls || !code) fail("there's no room for the driver");
  printf("at %llu %d\n", (unsigned long long)(uintptr_t)AT, ROOM);
  printf("tls %lld %d\n", (long long)((uintptr_t)tls + TLS_ROOM - tp), TLS_ROOM);
#define F(name, function) say(name);
  JSOS_SDK_FUNCTIONS(F)
  JSOS_SDK_VARIABLES(F)
  printf("end\n");
  fflush(stdout);

  struct placed p;
  if (fread(&p, sizeof p, 1, stdin) != 1) exit(0);
  if (p.size > ROOM || fread(code, 1, p.size, stdin) != p.size) fail("a file that's cut off");
  static struct jsos_library library;
  library = (struct jsos_library){.name = "driver", .tls_data = (const void *)p.tls_data, .tls_data_size = p.tls_data_size, .tls_size = p.tls_size, .tls_offset = p.tls_offset};

  jsos_runtime_init();
  jsos_gc_add_root(&driver);
  jsval module = jsos_object_new();
  set(module, "kernelInterface", js_from_double(INTERFACE));
  set(module, "log", jsos_closure_new(&log_line_desc, JS_UNDEFINED));
  set(module, "defineDriver", jsos_closure_new(&define_driver_desc, JS_UNDEFINED));
  static const char *const others[] = {"now", "sleep", "timer", "barrier", "addNetwork", "addSound"};
  for (size_t i = 0; i < sizeof others / sizeof *others; i++) set(module, others[i], jsos_closure_new(&nothing_desc, JS_UNDEFINED));
#ifdef LATER
  set(module, "later", jsos_closure_new(&nothing_desc, JS_UNDEFINED));
#endif
  if (!jsos_library_register(&library) || !jsos_library_attach(&library)) fail("the library isn't taken");
  jsos_sdk_run((const struct tsos_driver_file *)p.record, module);
  if (!js_is_object(driver)) fail("it doesn't call defineDriver");
  JSOS_STATIC_STRING(s_start, "start");
  jsval started = jsos_call(jsos_get(driver, JSOS_STR(s_start)), JS_UNDEFINED, 0, 0);
  jsos_promise_then_native(jsos_promise_resolve(started), jsos_closure_new(&nothing_desc, JS_UNDEFINED), jsos_closure_new(&threw_desc, JS_UNDEFINED));
  jsos_run_jobs_at_exit();
}
