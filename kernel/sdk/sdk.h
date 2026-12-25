// What drivers from outside this repository have of the kernel, whichever
// kernel it is (packages/driver-sdk/): functions named tsos_*, whose meaning is
// a promise, abi.txt's. A driver's file finds them by name; everything else,
// the runtime's structures included, may change. See sdk.c. Freestanding.
#ifndef JSOS_SDK_H
#define JSOS_SDK_H

#include <stdint.h>
#include "../runtime/src/value.h"

// A driver's file says what it is in its section .tsos_driver (tsos.h writes
// one, packages/driver-sdk/c/).
struct tsos_driver_file {
  char magic[8];              // "TSOSDRV", NUL
  uint32_t size, arch;        // of this; 1: x86-64
  uint32_t interface, imports;
  const char *const *names;   // what it imports of tsos:driver, `imports` of them
  void (*run)(const jsval *imports);  // evaluates it, given their values
};

// What tsos_view says of a typed array.
struct tsos_view {
  void *data;
  uint64_t length;
  uint32_t kind;
};

// The function or variable abi.txt has by that name (without tsos_): 0 if
// there's none, 1 and its address, or 2 and its offset from the thread pointer.
int jsos_sdk_symbol(const char *name, uint64_t *value);

// Evaluates a driver's file in the current agent, which has its variables
// (jsos_library_attach): its imports are `module`'s properties.
void jsos_sdk_run(const struct tsos_driver_file *file, jsval module);

#endif
