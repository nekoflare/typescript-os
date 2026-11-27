// Host (Linux userspace) platform layer: entry point, intrinsics, traps.
// The kernel will provide its own version of this file.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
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

// Approximation of Number::toString: shortest representation that round-trips.
// TODO: exact ECMAScript formatting (exponent rules for |x| >= 1e21, < 1e-6).
static void format_number(double d, char *buf, size_t n) {
  if (d != d) { snprintf(buf, n, "NaN"); return; }
  if (d == __builtin_inf()) { snprintf(buf, n, "Infinity"); return; }
  if (d == -__builtin_inf()) { snprintf(buf, n, "-Infinity"); return; }
  if (d == 0) { snprintf(buf, n, "0"); return; }  // also -0
  if (d == (double)(long long)d && d < 1e21 && d > -1e21) { snprintf(buf, n, "%lld", (long long)d); return; }
  for (int p = 1; p <= 17; p++) {
    snprintf(buf, n, "%.*g", p, d);
    if (strtod(buf, NULL) == d) return;
  }
}

jsval jsos_intrinsic_print(jsval v) {
  char buf[64];
  if (js_is_number(v)) format_number(js_as_double(v), buf, sizeof buf);
  else if (v == JS_UNDEFINED) strcpy(buf, "undefined");
  else if (v == JS_NULL) strcpy(buf, "null");
  else if (v == JS_TRUE) strcpy(buf, "true");
  else if (v == JS_FALSE) strcpy(buf, "false");
  else snprintf(buf, sizeof buf, "<value 0x%016llx>", (unsigned long long)v);
  puts(buf);
  return JS_UNDEFINED;
}
