// Exceptions and Error objects. Freestanding.
//
// A `try` registers a handler (jsos_handler) on a stack of them, a linked
// list through the frames of the code that is in a try block: jsos_setjmp
// saves the registers the C ABI preserves across calls into the handler.
// `throw` unregisters the innermost handler and jumps back into its
// jsos_setjmp, which returns a second time; the code there then runs the
// catch (or finally) block. Leaving a try block any other way (falling off
// its end, return, break, continue) unregisters its handler. Nothing is
// unwound frame by frame and frames in between need no unwind tables, so
// exceptions pass through native code (Array.prototype.forEach and the
// like) too; the few natives with state to restore use JSOS_TRY.
//
// Each jsos_setjmp costs a few stores, so entering a try block is cheap and
// throwing costs one jump, however many frames it skips.
#include "builtins.h"
#include "exception.h"

// ---------------------------------------------------------------- setjmp/longjmp

// Our own, for the host and the kernel alike (no libc there), and without
// glibc's signal mask and pointer mangling. They save what each ABI has
// callees preserve, the stack pointer and where to resume, in the order of
// jsos_handler's slots (exception.h; the compiler lays it out too). The GC
// uses jsos_setjmp to spill those registers where it scans (gc.c).
#if defined(__x86_64__)
// x86-64 System V: rbx, rbp and r12-r15 are callee-saved; no vector register is.
__attribute__((naked, returns_twice)) int jsos_setjmp(JSOS_UNUSED jsos_handler *h) {
  __asm__(
      "movq %rbx, 0(%rdi)\n"
      "movq %rbp, 8(%rdi)\n"
      "movq %r12, 16(%rdi)\n"
      "movq %r13, 24(%rdi)\n"
      "movq %r14, 32(%rdi)\n"
      "movq %r15, 40(%rdi)\n"
      "leaq 8(%rsp), %rdx\n"  // the stack pointer after our return
      "movq %rdx, 48(%rdi)\n"
      "movq (%rsp), %rdx\n"  // our return address
      "movq %rdx, 56(%rdi)\n"
      "xorl %eax, %eax\n"
      "ret\n");
}

__attribute__((naked, noreturn)) void jsos_longjmp(JSOS_UNUSED jsos_handler *h) {
  __asm__(
      "movq 0(%rdi), %rbx\n"
      "movq 8(%rdi), %rbp\n"
      "movq 16(%rdi), %r12\n"
      "movq 24(%rdi), %r13\n"
      "movq 32(%rdi), %r14\n"
      "movq 40(%rdi), %r15\n"
      "movq 48(%rdi), %rsp\n"
      "movl $1, %eax\n"
      "jmpq *56(%rdi)\n");
}
#elif defined(__aarch64__)
// AAPCS64: x19-x28, x29 (fp), x30 (lr: where to resume), sp, and the low
// halves of v8-v15 (d8-d15) are callee-saved.
__attribute__((naked, returns_twice)) int jsos_setjmp(JSOS_UNUSED jsos_handler *h) {
  __asm__(
      "stp x19, x20, [x0, #0]\n"
      "stp x21, x22, [x0, #16]\n"
      "stp x23, x24, [x0, #32]\n"
      "stp x25, x26, [x0, #48]\n"
      "stp x27, x28, [x0, #64]\n"
      "stp x29, x30, [x0, #80]\n"
      "mov x16, sp\n"
      "str x16, [x0, #96]\n"
      "stp d8, d9, [x0, #104]\n"
      "stp d10, d11, [x0, #120]\n"
      "stp d12, d13, [x0, #136]\n"
      "stp d14, d15, [x0, #152]\n"
      "mov w0, #0\n"
      "ret\n");
}

__attribute__((naked, noreturn)) void jsos_longjmp(JSOS_UNUSED jsos_handler *h) {
  __asm__(
      "ldp x19, x20, [x0, #0]\n"
      "ldp x21, x22, [x0, #16]\n"
      "ldp x23, x24, [x0, #32]\n"
      "ldp x25, x26, [x0, #48]\n"
      "ldp x27, x28, [x0, #64]\n"
      "ldp x29, x30, [x0, #80]\n"
      "ldr x16, [x0, #96]\n"
      "mov sp, x16\n"
      "ldp d8, d9, [x0, #104]\n"
      "ldp d10, d11, [x0, #120]\n"
      "ldp d12, d13, [x0, #136]\n"
      "ldp d14, d15, [x0, #152]\n"
      "mov w0, #1\n"
      "ret\n");  // to x30: just after the jsos_setjmp call
}
#elif defined(__riscv) && __riscv_xlen == 64
// RISC-V LP64: s0-s11, ra (where to resume), sp, and with the D extension
// fs0-fs11 are callee-saved (without F/D there are no FP registers; their
// slots go unused).
#if defined(__riscv_flen) && __riscv_flen != 64
#error "jsos_setjmp: fs0-fs11 with an FP register width other than 64 bits"
#endif
#if defined(__riscv_flen)
#define JSOS_FS(op)                                                                                   \
  op " fs0, 112(a0)\n" op " fs1, 120(a0)\n" op " fs2, 128(a0)\n" op " fs3, 136(a0)\n" op              \
     " fs4, 144(a0)\n" op " fs5, 152(a0)\n" op " fs6, 160(a0)\n" op " fs7, 168(a0)\n" op " fs8, 176(a0)\n" \
     op " fs9, 184(a0)\n" op " fs10, 192(a0)\n" op " fs11, 200(a0)\n"
#else
#define JSOS_FS(op) ""
#endif
__attribute__((naked, returns_twice)) int jsos_setjmp(JSOS_UNUSED jsos_handler *h) {
  __asm__(
      "sd s0, 0(a0)\n"
      "sd s1, 8(a0)\n"
      "sd s2, 16(a0)\n"
      "sd s3, 24(a0)\n"
      "sd s4, 32(a0)\n"
      "sd s5, 40(a0)\n"
      "sd s6, 48(a0)\n"
      "sd s7, 56(a0)\n"
      "sd s8, 64(a0)\n"
      "sd s9, 72(a0)\n"
      "sd s10, 80(a0)\n"
      "sd s11, 88(a0)\n"
      "sd ra, 96(a0)\n"
      "sd sp, 104(a0)\n" JSOS_FS("fsd")
      "li a0, 0\n"
      "ret\n");
}

__attribute__((naked, noreturn)) void jsos_longjmp(JSOS_UNUSED jsos_handler *h) {
  __asm__(
      "ld s0, 0(a0)\n"
      "ld s1, 8(a0)\n"
      "ld s2, 16(a0)\n"
      "ld s3, 24(a0)\n"
      "ld s4, 32(a0)\n"
      "ld s5, 40(a0)\n"
      "ld s6, 48(a0)\n"
      "ld s7, 56(a0)\n"
      "ld s8, 64(a0)\n"
      "ld s9, 72(a0)\n"
      "ld s10, 80(a0)\n"
      "ld s11, 88(a0)\n"
      "ld ra, 96(a0)\n"
      "ld sp, 104(a0)\n" JSOS_FS("fld")
      "li a0, 1\n"
      "ret\n");  // to ra: just after the jsos_setjmp call
}
#undef JSOS_FS
#elif defined(__loongarch__) && __loongarch_grlen == 64
// LoongArch LP64D: s0-s8 ($r23-$r31), fp ($r22), ra (where to resume), sp
// and fs0-fs7 ($f24-$f31) are callee-saved. ($r21 is reserved: nobody's.)
#if !defined(__loongarch_double_float)
#error "jsos_setjmp: LoongArch without 64-bit FP registers"
#endif
__attribute__((naked, returns_twice)) int jsos_setjmp(JSOS_UNUSED jsos_handler *h) {
  __asm__(
      "st.d $s0, $a0, 0\n"
      "st.d $s1, $a0, 8\n"
      "st.d $s2, $a0, 16\n"
      "st.d $s3, $a0, 24\n"
      "st.d $s4, $a0, 32\n"
      "st.d $s5, $a0, 40\n"
      "st.d $s6, $a0, 48\n"
      "st.d $s7, $a0, 56\n"
      "st.d $s8, $a0, 64\n"
      "st.d $fp, $a0, 72\n"
      "st.d $ra, $a0, 80\n"
      "st.d $sp, $a0, 88\n"
      "fst.d $fs0, $a0, 96\n"
      "fst.d $fs1, $a0, 104\n"
      "fst.d $fs2, $a0, 112\n"
      "fst.d $fs3, $a0, 120\n"
      "fst.d $fs4, $a0, 128\n"
      "fst.d $fs5, $a0, 136\n"
      "fst.d $fs6, $a0, 144\n"
      "fst.d $fs7, $a0, 152\n"
      "move $a0, $zero\n"
      "jr $ra\n");
}

__attribute__((naked, noreturn)) void jsos_longjmp(JSOS_UNUSED jsos_handler *h) {
  __asm__(
      "ld.d $s0, $a0, 0\n"
      "ld.d $s1, $a0, 8\n"
      "ld.d $s2, $a0, 16\n"
      "ld.d $s3, $a0, 24\n"
      "ld.d $s4, $a0, 32\n"
      "ld.d $s5, $a0, 40\n"
      "ld.d $s6, $a0, 48\n"
      "ld.d $s7, $a0, 56\n"
      "ld.d $s8, $a0, 64\n"
      "ld.d $fp, $a0, 72\n"
      "ld.d $ra, $a0, 80\n"
      "ld.d $sp, $a0, 88\n"
      "fld.d $fs0, $a0, 96\n"
      "fld.d $fs1, $a0, 104\n"
      "fld.d $fs2, $a0, 112\n"
      "fld.d $fs3, $a0, 120\n"
      "fld.d $fs4, $a0, 128\n"
      "fld.d $fs5, $a0, 136\n"
      "fld.d $fs6, $a0, 144\n"
      "fld.d $fs7, $a0, 152\n"
      "addi.d $a0, $zero, 1\n"
      "jr $ra\n");  // just after the jsos_setjmp call
}
#else
#error "jsos_setjmp/jsos_longjmp: save and restore the callee-saved registers for this architecture"
#endif

// ---------------------------------------------------------------- throw

JSOS_AGENT jsos_handler *jsos_handler_top;
// The value being thrown, from jsos_throw until the handler takes it.
static JSOS_AGENT jsval exception = JS_UNDEFINED;

static JSOS_AGENT char report[512];

_Noreturn void jsos_trap_uncaught(const char *prefix, jsval v) {
  // ToString may run JS (toString methods), which may throw again: then the
  // value is described without running anything.
  jsos_handler h;
  jsval s;
  if (!JSOS_TRY(&h)) {
    s = jsos_to_string(v);
    JSOS_TRY_END(&h);
  } else {
    jsos_caught();
    s = jsos_describe(v);
  }
  size_t n = 0;
  while (prefix[n] && n < 64) {
    report[n] = prefix[n];
    n++;
  }
  size_t len = jsos_string_to_utf8(s, 0);
  if (n + len < sizeof report) {
    jsos_string_to_utf8(s, report + n);
    n += len;
  } else {
    static const char cut[] = "(message too long)";
    __builtin_memcpy(report + n, cut, sizeof cut - 1);
    n += sizeof cut - 1;
  }
  report[n] = 0;
  jsos_trap(report);
}

_Noreturn void jsos_throw(jsval v) {
  jsos_handler *h = jsos_handler_top;
  if (!h) jsos_trap_uncaught("Uncaught ", v);
  exception = v;
  jsos_handler_top = h->prev;
  jsos_longjmp(h);
}

jsval jsos_caught(void) {
  jsval v = exception;
  exception = JS_UNDEFINED;
  return v;
}

// ---------------------------------------------------------------- Error objects

// AggregateError is last: its constructor takes the errors first, and
// jsos_throw_message doesn't make it (it has no errors to give).
enum { ERR_ERROR, ERR_TYPE, ERR_RANGE, ERR_REFERENCE, ERR_SYNTAX, ERR_EVAL, ERR_URI, ERR_AGGREGATE, ERR_KINDS };
static const char *const error_names[ERR_KINDS] = {
    "Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError", "EvalError", "URIError", "AggregateError",
};
static JSOS_AGENT jsval error_protos[ERR_KINDS];

// Global constructors; the compiler loads these for unbound names.
JSOS_AGENT jsval jsos_global_Error, jsos_global_TypeError, jsos_global_RangeError, jsos_global_ReferenceError,
    jsos_global_SyntaxError, jsos_global_EvalError, jsos_global_URIError, jsos_global_AggregateError;
static jsval *error_global(int k) {
  jsval *const globals[ERR_KINDS] = {
      &jsos_global_Error,       &jsos_global_TypeError, &jsos_global_RangeError, &jsos_global_ReferenceError,
      &jsos_global_SyntaxError, &jsos_global_EvalError, &jsos_global_URIError,   &jsos_global_AggregateError,
  };
  return globals[k];
}

JSOS_STATIC_STRING(s_message, "message");
JSOS_STATIC_STRING(s_errors, "errors");
JSOS_STATIC_STRING(s_cause, "cause");
JSOS_STATIC_STRING(s_name, "name");
JSOS_STATIC_STRING(s_empty, "");
JSOS_STATIC_STRING(s_colon, ": ");

static jsval cstr(const char *s) {
  uint32_t n = 0;
  while (s[n]) n++;
  return jsos_string_latin1((const uint8_t *)s, n);
}

// The Error constructors, with or without `new` (no subclasses yet, so the
// prototype is always the constructor's own).
static jsval make_error(int kind, uint64_t argc, const jsval *argv) {
  jsval o = jsos_new_object(JSOS_CLASS_ERROR, OBJ_SLOTS, error_protos[kind]);
  if (ARG(0) != JS_UNDEFINED) jsos_define(o, JSOS_STR(s_message), jsos_to_string(ARG(0)), JSOS_ATTR_BUILTIN);
  // InstallErrorCause.
  jsval options = ARG(1);
  if (js_is_object(options) && jsos_has_property(options, JSOS_STR(s_cause)))
    jsos_define(o, JSOS_STR(s_cause), jsos_get(options, JSOS_STR(s_cause)), JSOS_ATTR_BUILTIN);
  return o;
}

#define ERROR_TYPE(id, kind)                                                                     \
  NATIVE_CTOR(id##_call, #id, 1, id##_construct) { return make_error(kind, argc, argv); }       \
  static jsval id##_construct(JSOS_UNUSED jsval f, JSOS_UNUSED jsval self, uint64_t argc,       \
                              const jsval *argv) {                                               \
    return make_error(kind, argc, argv);                                                         \
  }
ERROR_TYPE(Error, ERR_ERROR)
ERROR_TYPE(TypeError, ERR_TYPE)
ERROR_TYPE(RangeError, ERR_RANGE)
ERROR_TYPE(ReferenceError, ERR_REFERENCE)
ERROR_TYPE(SyntaxError, ERR_SYNTAX)
ERROR_TYPE(EvalError, ERR_EVAL)
ERROR_TYPE(URIError, ERR_URI)

// AggregateError(errors, message, options): the errors iterable becomes an array.
static jsval make_aggregate(uint64_t argc, const jsval *argv) {
  jsval o = make_error(ERR_AGGREGATE, argc > 1 ? argc - 1 : 0, argc > 1 ? argv + 1 : argv);
  jsval list = jsos_array_new(0);
  jsos_spread_into(list, ARG(0), "");
  jsos_define(o, JSOS_STR(s_errors), list, JSOS_ATTR_BUILTIN);
  return o;
}
NATIVE_CTOR(AggregateError_call, "AggregateError", 2, AggregateError_construct) { return make_aggregate(argc, argv); }
static jsval AggregateError_construct(JSOS_UNUSED jsval f, JSOS_UNUSED jsval self, uint64_t argc, const jsval *argv) {
  return make_aggregate(argc, argv);
}

jsval jsos_aggregate_error(jsval errors, const char *msg) {
  jsval args[2] = {errors, cstr(msg)};
  return make_aggregate(2, args);
}

static const jsos_fn_desc *const error_descs[ERR_KINDS] = {
    &Error_call_desc,       &TypeError_call_desc, &RangeError_call_desc, &ReferenceError_call_desc,
    &SyntaxError_call_desc, &EvalError_call_desc, &URIError_call_desc,   &AggregateError_call_desc,
};

NATIVE(error_to_string, "toString", 0) {
  if (!js_is_object(self))
    jsos_throw_with("TypeError: Method Error.prototype.toString called on incompatible receiver ", self, "");
  jsval name = jsos_get(self, JSOS_STR(s_name));
  name = name == JS_UNDEFINED ? cstr("Error") : jsos_to_string(name);
  jsval msg = jsos_get(self, JSOS_STR(s_message));
  msg = msg == JS_UNDEFINED ? JSOS_STR(s_empty) : jsos_to_string(msg);
  if (!jsos_string_length(name)) return msg;
  if (!jsos_string_length(msg)) return name;
  return jsos_string_concat(jsos_string_concat(name, JSOS_STR(s_colon)), msg);
}

void jsos_error_init(void) {
  jsos_gc_add_root(&exception);
  for (int k = 0; k < ERR_KINDS; k++) {
    error_protos[k] = *error_global(k) = JS_UNDEFINED;
    jsos_gc_add_root(&error_protos[k]);
    jsos_gc_add_root(error_global(k));
  }
  for (int k = 0; k < ERR_KINDS; k++) {
    // The native errors' prototypes inherit from Error.prototype, and their
    // constructors from Error.
    jsval proto = error_protos[k] = jsos_object_create(k ? error_protos[ERR_ERROR] : jsos_proto_object);
    jsval ctor = *error_global(k) = jsos_make_constructor(error_descs[k], proto);
    if (k) jsos_slot_set(ctor, OBJ_PROTO, jsos_global_Error);
    jsos_define(proto, JSOS_STR(s_name), cstr(error_names[k]), JSOS_ATTR_BUILTIN);
    jsos_define(proto, JSOS_STR(s_message), JSOS_STR(s_empty), JSOS_ATTR_BUILTIN);
  }
  jsos_method(error_protos[ERR_ERROR], &error_to_string_desc);
}

// UTF-8 (from messages put together in C) to a JS string. Malformed input
// doesn't occur: it comes from jsos_string_to_utf8 and C literals.
static jsval utf8_string(const char *s) {
  uint16_t units[512];
  uint32_t n = 0;
  const uint8_t *p = (const uint8_t *)s;
  while (*p && n < sizeof units / sizeof units[0] - 1) {
    uint32_t c = *p++;
    int more = c >= 0xF0 ? 3 : c >= 0xE0 ? 2 : c >= 0xC0 ? 1 : 0;
    if (more) c &= 0x3F >> more;
    for (; more && (*p & 0xC0) == 0x80; more--) c = (c << 6) | (*p++ & 0x3F);
    if (c >= 0x10000) {
      units[n++] = (uint16_t)(0xD800 + ((c - 0x10000) >> 10));
      c = 0xDC00 + ((c - 0x10000) & 0x3FF);
    }
    units[n++] = (uint16_t)c;
  }
  return jsos_string_utf16(units, n);
}

JSOS_AGENT uintptr_t jsos_stack_limit;

void jsos_stack_floor(void *lowest) { jsos_stack_limit = lowest ? (uintptr_t)lowest + JSOS_STACK_RESERVE : 0; }

_Noreturn void jsos_stack_overflow(void) {
  // Making the error takes some of the reserve, without checks: they'd
  // throw again. The handler it goes to is further up, where the limit is
  // as it was.
  uintptr_t limit = jsos_stack_limit;
  jsos_stack_limit = 0;
  jsval m = utf8_string("Maximum call stack size exceeded");
  jsval e = make_error(ERR_RANGE, 1, &m);
  jsos_stack_limit = limit;
  jsos_throw(e);
}

_Noreturn void jsos_throw_message(const char *msg) {
  for (int k = 0; k < ERR_AGGREGATE; k++) {
    const char *name = error_names[k];
    size_t i = 0;
    while (name[i] && msg[i] == name[i]) i++;
    if (name[i] || msg[i] != ':' || msg[i + 1] != ' ') continue;
    jsval m = utf8_string(msg + i + 2);
    jsos_throw(make_error(k, 1, &m));
  }
  jsos_trap(msg);  // not a JS error: something unsupported
}
