// Host (Linux userspace) platform layer: entry point, intrinsics, traps.
// The kernel will provide its own version of this file.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "number.h"
#include "value.h"

void jsos_main(void);

int main(void) {
  jsos_main();
  return 0;
}

_Noreturn void jsos_trap(const char *msg) {
  fflush(stdout);
  fprintf(stderr, "jsos trap: %s\n", msg);
  abort();
}

jsval jsos_intrinsic_print(jsval v) {
  char buf[64];
  if (js_is_number(v)) jsos_number_to_string(js_as_double(v), buf);
  else if (v == JS_UNDEFINED) strcpy(buf, "undefined");
  else if (v == JS_NULL) strcpy(buf, "null");
  else if (v == JS_TRUE) strcpy(buf, "true");
  else if (v == JS_FALSE) strcpy(buf, "false");
  else snprintf(buf, sizeof buf, "<value 0x%016llx>", (unsigned long long)v);
  puts(buf);
  return JS_UNDEFINED;
}
