// Exceptions: `throw`, `try`, and the Error objects. See exception.c.
#ifndef JSOS_EXCEPTION_H
#define JSOS_EXCEPTION_H

#include <stddef.h>
#include <stdint.h>
#include "value.h"

// A registered exception handler: the callee-saved registers, stack pointer
// and resume address of a jsos_setjmp, and the handler registered before it.
// Compiled `try` blocks keep one in their frame (on the stack, or a
// coroutine's on the heap).
#if defined(__x86_64__)
#define JSOS_HANDLER_REGS 8  // rbx, rbp, r12-r15, rsp, rip
#elif defined(__aarch64__)
#define JSOS_HANDLER_REGS 21  // x19-x28, x29, x30 (lr), sp, d8-d15
#elif defined(__riscv) && __riscv_xlen == 64
#define JSOS_HANDLER_REGS 26  // s0-s11, ra, sp, fs0-fs11
#elif defined(__loongarch__) && __loongarch_grlen == 64
#define JSOS_HANDLER_REGS 20  // s0-s8, fp, ra, sp, fs0-fs7
#else
#error "jsos_handler: the registers jsos_setjmp saves on this architecture"
#endif
typedef struct jsos_handler {
  uint64_t regs[JSOS_HANDLER_REGS];
#ifdef JSOS_SCRAMBLE  // (object.h)
  uint64_t scrambled[7];
#endif
  struct jsos_handler *prev;
} jsos_handler;
#ifndef JSOS_SCRAMBLE
_Static_assert(offsetof(jsos_handler, prev) == JSOS_HANDLER_REGS * 8, "compiled code finds prev after the registers");
_Static_assert(sizeof(jsos_handler) == (JSOS_HANDLER_REGS + 1) * 8, "compiled code allocates this many words");
#endif

// The innermost registered handler, or 0.
extern JSOS_AGENT jsos_handler *jsos_handler_top;

// Saves the registers into h and returns 0; returns again with 1 when
// something jumps to h with jsos_longjmp.
__attribute__((returns_twice)) int jsos_setjmp(jsos_handler *h);
_Noreturn void jsos_longjmp(jsos_handler *h);

// A for...of loop's record, in its frame (jsosc's, for loops outside
// coroutines), in place of a handler: the loop closes its iterator when its
// body throws, without a jsos_setjmp in the function (which would keep every
// variable live across it in memory). jsos_throw closes the iterators of the
// records it leaves before it jumps: those that `handler`, the innermost
// handler when their loop started, is the one it jumps to (or none). The
// loop pops its record itself on every other way out.
typedef struct jsos_closer {
  jsval it;                 // what jsos_for_of_start gave, and its position
  uint64_t *pos;
  uint64_t in_body;         // the body runs (a throw by `next` doesn't close it)
  jsos_handler *handler;
  struct jsos_closer *prev;
} jsos_closer;
extern JSOS_AGENT jsos_closer *jsos_closer_top;

// Throws v: the innermost handler is unregistered and resumed (its
// jsos_setjmp returns 1), or, with none left, the program traps with
// "Uncaught <ToString(v)>". The for...of loops it leaves close their
// iterators first (jsos_closer).
_Noreturn void jsos_throw(jsval v);
// The exception being handled (after jsos_setjmp returned 1).
jsval jsos_caught(void);

// Try blocks in C, for code that must undo something when an exception
// passes through it:
//   jsos_handler h;
//   if (JSOS_TRY(&h)) { undo(); jsos_throw(jsos_caught()); }
//   ... code that may throw ...
//   JSOS_TRY_END(&h);
// Locals changed between JSOS_TRY and the throw must be volatile.
#define JSOS_TRY(h) ((h)->prev = jsos_handler_top, jsos_handler_top = (h), jsos_setjmp(h))
#define JSOS_TRY_END(h) (jsos_handler_top = (h)->prev)

// Throws a new error from a message "TypeError: ..." (the constructor name,
// ": ", then the message as UTF-8). Traps if the name isn't a native error.
_Noreturn void jsos_throw_message(const char *msg);

// Running out of stack. Compiled functions compare the stack pointer with
// jsos_stack_limit when they start, and the runtime's own recursions
// (jsos_call, JSON, ...) with jsos_stack_check; below it, they throw
// "RangeError: Maximum call stack size exceeded" (jsos_stack_overflow).
// The limit is JSOS_STACK_RESERVE above the lowest address the stack may
// reach, which the platform tells each agent's runtime (jsos_stack_floor,
// before it runs code): room for making the error and for the C and the
// compiled frame between two checks. 0: no limit.
#define JSOS_STACK_RESERVE (128 * 1024)
extern JSOS_AGENT uintptr_t jsos_stack_limit;
void jsos_stack_floor(void *lowest);
__attribute__((cold)) _Noreturn void jsos_stack_overflow(void);
static inline void jsos_stack_check(void) {
  if ((uintptr_t)__builtin_frame_address(0) < jsos_stack_limit) jsos_stack_overflow();
}

// Traps with prefix + ToString(v) ("Uncaught ", "Uncaught (in promise) ").
_Noreturn void jsos_trap_uncaught(const char *prefix, jsval v);

// new AggregateError(errors, msg).
jsval jsos_aggregate_error(jsval errors, const char *msg);

void jsos_error_init(void);  // called by jsos_runtime_init

#endif
