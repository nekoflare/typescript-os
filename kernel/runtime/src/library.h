// Libraries: compiled modules that aren't in the kernel's image, but in a
// file it loads while it runs (a driver's, /boot/drivers). See global.c,
// "modules". Freestanding.
//
// A library is the C jsosc wrote of some modules, linked into one
// relocatable object. Whoever loads it (agent 0) puts it in memory,
// relocates it, and says where its parts are in a `struct jsos_library`,
// which stays there, and unchanged, for as long as the system runs: nothing
// is unloaded.
//
// 1. Once, in agent 0: jsos_library_register. From then on every agent
//    finds the library's modules by ID (jsos_module_init, `import()`).
// 2. In each agent that runs any of its modules, after jsos_modules_start
//    and before the first of them: jsos_library_attach, which makes the
//    agent's copy of the library's thread-local variables and its modules'
//    functions. (`import()` of a library's module attaches it by itself; an
//    agent whose entry is a library's module, whoever starts it; and what
//    imports one of its modules from outside it, below.)
//
// Late binding. The program may import a library's modules as it does its
// own (compiler/src/late.ts): it has a `struct jsos_late` for each, which
// jsos_library_register fills in, and the variables of what they export, in
// its own thread-local block, HOLE until the library is attached in the
// agent and the module evaluated. An importer calls jsos_library_evaluate
// where it would call the module's init function: so an agent attaches the
// libraries its modules need as they're evaluated, and no others.
//
// String literals. Compiled code names properties by a literal's cell,
// `jsstr_LENGTH_HASH`, and objects find them by the address of the one
// string that's canonical for its contents (jsstring.c, "interning"). Those
// cells are weak: the modules of one link share them, but a library is
// linked by itself, and defines all it uses. So, in this order:
//
//  - The loader, relocating a library: for each `jsstr_*` it defines, if
//    jsstring.c's shared table has a string with these contents
//    (jsos_interned_shared), every relocation that names the symbol gets
//    that cell's address, the literals' tables' too. So what the kernel's
//    literals and the runtime have is the same cell in the library, and
//    canonical in every agent. If a library loaded earlier has the symbol,
//    that one's cell is used.
//  - What's left is strings no agent has a canonical static cell of. They
//    are never flagged JSOS_CELL_INTERNED once a second agent has started
//    (jsos_intern_freeze), since the flag would hold in all agents at once,
//    and one of them may have a string of its heap that's canonical there.
//    Nor does jsos_library_attach put them in the agent's own table: that's
//    a hash of each one's text, and what looks a property up interns it.
//  - So a literal's cell needn't be the canonical one, in a library, and
//    nothing may take it to be: what looks properties up goes through
//    stored_key (object.c), and === compares contents unless both strings
//    are flagged. That's so for all code there is, the runtime's own
//    constants being such cells already. An inline cache is filled from
//    what the lookup found, so it costs a lookup, not each access.
#ifndef JSOS_LIBRARY_H
#define JSOS_LIBRARY_H

#include <stddef.h>
#include <stdint.h>
#include "value.h"

// One compiled module: jsosc writes one for each (compiler/src/codegen.ts,
// moduleFunctionsOf), in the section `jsos_modules`. Keep them in sync.
struct jsos_module {
  const uint64_t *literals;  // {count, cells...}: its string literals
  void (*instantiate)(void);  // makes its top-level functions' objects
  void (*init)(void);         // evaluates it, once, after what it imports
  const char *id;             // NUL-terminated
};

// What a module that `import()` may give has besides (jsosc --dynamic), in
// the section `jsos_namespaces`: what its namespace object is made of.
struct jsos_namespace {
  void (*init)(void);     // whose: that of its struct jsos_module
  const uint64_t *names;  // {count, cells...}: what it exports, sorted by code units
  // The current agent's binding of names' i-th; of i == count, where the
  // agent keeps the namespace object itself.
  jsval *(*binding)(uint32_t i);
};

struct jsos_library {
  const char *name;  // the file's, for messages; NUL-terminated
  // Its section `jsos_modules`.
  const struct jsos_module *modules_start, *modules_stop;
  // Its section `jsos_namespaces`; both 0 if it has none (then none of its
  // modules can be had by `import()`, only run).
  const struct jsos_namespace *namespaces_start, *namespaces_stop;
  // Its thread-local variables: an image (.tdata) of tls_data_size bytes,
  // relocated, then zeros (.tbss) up to tls_size, alignment included.
  // The first tls_caches of them are inline caches (.tdata.jsos_ics), which
  // the collector scans only where they were written.
  const void *tls_data;
  size_t tls_data_size, tls_size, tls_caches;
  // Where they are in each agent: from the thread pointer to the first byte
  // (negative on x86-64), the same for all. Aligned as the image needs, a
  // multiple of 8 at least, within the room every agent has for them, and
  // nobody else's. There's memory there in the agents that have the library
  // (platform.h, jsos_platform_tls_room).
  intptr_t tls_offset;
};

// The program's record of a library's module that something outside that
// library imports, in the section `jsos_late` (compiler/src/late.ts writes them).
struct jsos_late {
  const char *id;
  const char *file;  // where the library is, for messages and the import hook
  // Of the library's module, once it's registered; init is written last.
  const struct jsos_library *library;
  void (*init)(void);
};

// As many as there can be.
#define JSOS_LIBRARIES 256

// Agent 0's to call, once for each library. 0 if it can't be: there are too
// many, or one of its modules' IDs is taken (nothing is registered then).
int jsos_library_register(const struct jsos_library *lib);

// Makes `lib`, a registered one, usable in the current agent. Called again,
// it does nothing. 0 if it isn't registered. Out of memory, it ends as
// every allocation does (jsos_out_of_memory).
int jsos_library_attach(const struct jsos_library *lib);

// The library whose module has this init function (jsos_module_init's), or
// 0: it's the kernel's own.
const struct jsos_library *jsos_library_of(void (*init)(void));

#endif
