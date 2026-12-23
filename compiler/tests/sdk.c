// Runs a driver's code (jsosc --sdk) on the host: the runtime's sdk.c evaluates
// it as the kernel does, with a tsos:driver that has what the test cases import
// of jsos:intrinsics, which run.ts makes imports of tsos:driver.
#include "builtins.h"
#include "sdk.h"

jsval jsos_intrinsic_print(jsval);
jsval jsos_intrinsic_gc(void);

NATIVE(print, "print", 1) { return jsos_intrinsic_print(ARG(0)); }
NATIVE(gc, "gc", 0) { return jsos_intrinsic_gc(); }

// The file's record, which is its own only until run.ts makes it global.
extern const struct tsos_driver_file jsosc_file;

void jsos_main(void) {
  jsos_runtime_init();
  jsval module = jsos_object_new();
  jsos_method(module, &print_desc);
  jsos_method(module, &gc_desc);
  // (One that no code that runs calls.)
  JSOS_STATIC_STRING(s_phys_write, "physWrite");
  jsos_define(module, JSOS_STR(s_phys_write), JS_UNDEFINED, JSOS_ATTR_DEFAULT);
  jsos_sdk_run(&jsosc_file, module);
  jsos_run_jobs_at_exit();
}
