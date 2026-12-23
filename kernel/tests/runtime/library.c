// Libraries (library.h): modules registered while the program runs, made of
// what jsosc writes for a module, by hand: their thread-local variables, in
// memory only the library says is a root; their string literals, second cells
// of strings the program has, and of ones a heap string came first for;
// their evaluation, namespace objects and import() of them.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "../../runtime/src/builtins.h"
#include "../../runtime/src/library.h"
#include "../../runtime/src/tls.h"

static int failures;
#define CHECK(cond)                                                     \
  do {                                                                  \
    if (!(cond)) {                                                      \
      printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);            \
      failures++;                                                       \
    }                                                                   \
  } while (0)

jsval jsos_get_ic(jsval o, jsval key, jsval *ic);
jsval jsos_intrinsic_setImportHook(jsval f);

static jsval str(const char *s) { return jsos_string_latin1((const uint8_t *)s, (uint32_t)strlen(s)); }
static int is(jsval v, const char *want) { return js_is_string(v) && jsos_string_eq(v, str(want)); }
#define ADDRESS(s) ((uint64_t)(uintptr_t)&(s))

__attribute__((noinline)) static void churn(void) {
  for (int i = 0; i < 300000; i++) jsos_array_new(8);
  jsos_gc_collect_minor();
  jsos_gc_collect();
}

// ------------------------------------------------------------ the program's module

JSOS_STATIC_STRING(p_shared, "sharedName");
static const uint64_t p_literals[] __attribute__((aligned(8))) = {1, ADDRESS(p_shared)};
static int p_runs;
static void p_inst(void) {}
static void p_init(void) { p_runs++; }
static const struct jsos_module p_module __attribute__((section("jsos_modules"), used, aligned(8))) = {
    p_literals, p_inst, p_init, "program"};

// ------------------------------------------------------------ the library

struct vars {
  jsval initialized;  // .tdata
  jsval heap, tdz, ns, f;  // .tbss
  struct jsos_evaluation done, bad;
};
static const jsval image[] = {0x4045000000000000ull};  // 42
static uint8_t *room;
static struct vars *vars(void) { return (struct vars *)room; }

JSOS_STATIC_STRING(l_shared, "sharedName");  // the program's module has it
JSOS_STATIC_STRING(l_heap, "heapFirst");     // a heap string is canonical
JSOS_STATIC_STRING(l_own, "onlyTheLibrarys");
JSOS_STATIC_STRING(l_tdz, "tdz");
static const uint64_t l_literals[] __attribute__((aligned(8))) = {4, ADDRESS(l_shared), ADDRESS(l_heap), ADDRESS(l_own), ADDRESS(l_tdz)};
static const uint64_t l_no_literals[] = {0};
static int l_insts, l_runs, l_bad_runs;

NATIVE(l_f, "f", 0) { return str("called"); }
static void l_inst(void) {
  l_insts++;
  vars()->f = jsos_closure_new(&l_f_desc, JS_UNDEFINED);
}
static void l_body(void) {
  l_runs++;
  vars()->heap = str("a string of the heap");
}
static void l_init(void) {
  static void (*const imports[])(void) = {p_init};
  jsos_module_evaluate(&vars()->done, imports, 1, l_body);
}
static void l_bad_inst(void) {}
static void l_bad_body(void) {
  l_bad_runs++;
  jsos_throw_message("RangeError: evaluated badly");
}
static void l_bad_init(void) { jsos_module_evaluate(&vars()->bad, 0, 0, l_bad_body); }
static jsval *l_binding(uint32_t i) {
  switch (i) {
  case 0: return &vars()->heap;
  case 1: return &vars()->f;
  case 2: return &vars()->initialized;
  case 3: return &vars()->tdz;
  }
  return &vars()->ns;
}
static const uint64_t l_names[] = {4, ADDRESS(l_heap), ADDRESS(l_own), ADDRESS(l_shared), ADDRESS(l_tdz)};
static const struct jsos_module l_modules[] = {{l_literals, l_inst, l_init, "lib/m"}, {l_no_literals, l_bad_inst, l_bad_init, "lib/bad"}};
static const struct jsos_namespace l_namespaces[] = {{l_init, l_names, l_binding}};
static struct jsos_library library = {"library", l_modules, l_modules + 2, l_namespaces, l_namespaces + 1, image, sizeof image, sizeof(struct vars), 0};

static const struct jsos_module same_id[] = {{l_no_literals, l_bad_inst, l_bad_init, "program"}};
static const struct jsos_library clash = {"clash", same_id, same_id + 1, 0, 0, 0, 0, 0, 0};

// ------------------------------------------------------------ import()

static jsval got, reason;
NATIVE(on_got, "", 1) { return got = ARG(0); }
NATIVE(on_reason, "", 1) { return reason = ARG(0); }
static void settle(jsval p) {
  got = reason = JS_UNDEFINED;
  jsos_promise_then_native(p, jsos_closure_new(&on_got_desc, JS_UNDEFINED), jsos_closure_new(&on_reason_desc, JS_UNDEFINED));
  jsos_intrinsic_runMicrotasks();
}
// The hook: "=ID" is ID, "~ID" a promise of it, "!" throws.
NATIVE(hook, "hook", 1) {
  jsval s = ARG(0);
  if (jsos_string_at(s, 0) == '!') jsos_throw_message("EvalError: the hook's");
  jsval id = jsos_substring(s, 1, jsos_string_length(s));
  return jsos_string_at(s, 0) == '~' ? jsos_promise_resolve(id) : id;
}
static int error_is(jsval e, const char *want) { return js_is_object(e) && is(jsos_to_string(e), want); }

void jsos_main(void) {
  jsos_modules_start();
  // A heap string is made canonical before the library comes, on an object
  // that keeps it.
  static jsval o;
  jsos_gc_add_root(&o);
  o = jsos_object_new();
  jsos_set(o, str("heapFirst"), js_from_double(1));
  jsos_set(o, JSOS_STR(p_shared), js_from_double(2));
  // As once another agent has started.
  jsos_intern_freeze();

  size_t bytes = 4096;
  room = jsos_platform_alloc(bytes, 4096);
  memset(room, 0xAB, bytes);  // attaching writes all it needs
  library.tls_offset = (intptr_t)((uintptr_t)room - jsos_thread_pointer());

  CHECK(jsos_module_init("lib/m", 5) == 0);
  CHECK(!jsos_library_attach(&library));
  CHECK(jsos_library_register(&library));
  CHECK(!jsos_library_register(&library));  // its modules' IDs are taken
  CHECK(!jsos_library_register(&clash));
  CHECK(jsos_module_init("lib/m", 5) == l_init);
  CHECK(jsos_module_init("lib/", 4) == 0);
  CHECK(jsos_module_init("lib/mm", 6) == 0);
  CHECK(jsos_module_init("program", 7) == p_init);
  CHECK(!strcmp(jsos_module_id(l_bad_init), "lib/bad"));
  CHECK(jsos_library_of(l_init) == &library);
  CHECK(jsos_library_of(p_init) == 0);

  CHECK(jsos_library_attach(&library));
  CHECK(l_insts == 1 && l_runs == 0);
  CHECK(js_as_double(vars()->initialized) == 42);
  CHECK(vars()->heap == 0 && vars()->done.state == 0);
  CHECK(js_is_function(vars()->f));
  CHECK(room[sizeof(struct vars)] == 0xAB);
  vars()->initialized = js_from_double(43);
  CHECK(jsos_library_attach(&library));  // again: nothing
  CHECK(l_insts == 1 && js_as_double(vars()->initialized) == 43);

  // Its literals find what's named by other cells, and are none of them
  // flagged as canonical in every agent.
  CHECK(js_as_double(jsos_get(o, JSOS_STR(l_shared))) == 2);
  CHECK(js_as_double(jsos_get(o, JSOS_STR(l_heap))) == 1);
  CHECK(!jsos_is_interned(JSOS_STR(l_shared)) && !jsos_is_interned(JSOS_STR(l_heap)) && !jsos_is_interned(JSOS_STR(l_own)));
  CHECK(jsos_interned(JSOS_STR(l_shared)) == JSOS_STR(p_shared));
  CHECK(jsos_interned(str("onlyTheLibrarys")) == 0);  // nothing has a property of that name yet
  static jsval ic[6], ic2[6];
  for (int i = 0; i < 3; i++) {
    CHECK(js_as_double(jsos_get_ic(o, JSOS_STR(l_heap), ic)) == 1);
    CHECK(js_as_double(jsos_get_ic(o, JSOS_STR(l_shared), ic2)) == 2);
  }
  jsos_set(o, JSOS_STR(l_shared), js_from_double(3));
  CHECK(js_as_double(jsos_get(o, JSOS_STR(p_shared))) == 3);
  jsos_set(o, JSOS_STR(l_own), js_from_double(4));
  CHECK(jsos_interned(str("onlyTheLibrarys")) == JSOS_STR(l_own));
  CHECK(js_as_double(jsos_get(o, str("onlyTheLibrarys"))) == 4);
  CHECK(jsos_prop_count(o) == 3);
  CHECK(jsos_strict_eq(JSOS_STR(l_shared), JSOS_STR(p_shared)) == JS_TRUE);
  CHECK(jsos_strict_eq(JSOS_STR(l_shared), JSOS_STR(l_own)) == JS_FALSE);

  // import() of it, by a hook.
  settle(jsos_import(str("=lib/m"), JS_UNDEFINED));
  CHECK(error_is(reason, "TypeError: Cannot find module '=lib/m'"));
  jsos_intrinsic_setImportHook(jsos_closure_new(&hook_desc, JS_UNDEFINED));
  jsval p = jsos_import(str("=lib/m"), JS_UNDEFINED);
  CHECK(l_runs == 0);  // in a job, not inside import()
  settle(p);
  CHECK(l_runs == 1 && p_runs == 1);
  static jsval ns;
  jsos_gc_add_root(&ns);
  ns = got;
  CHECK(js_is_object(ns) && jsos_class(ns) == JSOS_CLASS_NAMESPACE);
  settle(jsos_import(str("~lib/m"), JS_UNDEFINED));  // a promise of the ID
  CHECK(got == ns && l_runs == 1);
  settle(jsos_import_module(l_init, JS_UNDEFINED));
  CHECK(got == ns && l_runs == 1);
  settle(jsos_import(str("!"), JS_UNDEFINED));
  CHECK(error_is(reason, "TypeError: Cannot find module '!'"));
  CHECK(js_is_object(reason) && error_is(jsos_get(reason, str("cause")), "EvalError: the hook's"));

  // The library's variables are roots (nothing else has what they hold).
  ns = got = JS_UNDEFINED;
  churn();
  CHECK(is(vars()->heap, "a string of the heap"));
  CHECK(is(jsos_call(vars()->f, JS_UNDEFINED, 0, 0), "called"));
  vars()->heap = str("another, after a collection");
  churn();
  ns = vars()->ns;
  CHECK(is(jsos_get(ns, str("heapFirst")), "another, after a collection"));
  CHECK(is(jsos_get_ic(ns, JSOS_STR(l_heap), ic), "another, after a collection"));
  vars()->heap = JS_NULL;
  CHECK(jsos_get_ic(ns, JSOS_STR(l_heap), ic) == JS_NULL);
  CHECK(js_as_double(jsos_get(ns, str("sharedName"))) == 43);

  // A binding whose declaration hasn't run.
  vars()->tdz = JS_HOLE;
  CHECK(jsos_has_property(ns, str("tdz")));
  CHECK(jsos_array_length_raw(jsos_own_property_keys(ns, JSOS_KEYS_STRINGS)) == 4);
  jsos_handler h;
  if (JSOS_TRY(&h)) {
    CHECK(error_is(jsos_caught(), "ReferenceError: Cannot access 'tdz' before initialization"));
  } else {
    jsos_get(ns, JSOS_STR(l_tdz));
    CHECK(!"no TDZ error from jsos_get");
  }
  if (JSOS_TRY(&h)) {
    CHECK(error_is(jsos_caught(), "ReferenceError: tdz is not defined"));
  } else {
    jsos_has_own(ns, str("tdz"));
    CHECK(!"no TDZ error from jsos_has_own");
  }
  if (JSOS_TRY(&h)) {
    CHECK(error_is(jsos_caught(), "ReferenceError: Cannot access 'tdz' before initialization"));
  } else {
    jsos_own_keys(ns);
    CHECK(!"no TDZ error from Object.keys");
  }

  // A module that throws, the same error each time; and one that has no
  // record of what it exports.
  settle(jsos_import(str("=lib/bad"), JS_UNDEFINED));
  jsval first = reason;
  CHECK(error_is(first, "RangeError: evaluated badly"));
  settle(jsos_import(str("=lib/bad"), JS_UNDEFINED));
  CHECK(reason == first && l_bad_runs == 1);
  settle(jsos_import(str("=program"), JS_UNDEFINED));
  CHECK(error_is(reason, "TypeError: Cannot import module 'program': it wasn't compiled for import()"));

  if (failures) exit(1);
  printf("library: ok\n");
}
