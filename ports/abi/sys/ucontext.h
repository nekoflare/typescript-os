/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _SYS_UCONTEXT_H
#define _SYS_UCONTEXT_H 1

#include <features.h>
#include <bits/types/sigset_t.h>
#include <bits/types/stack_t.h>

#if defined __x86_64__
typedef struct __mcontext {
	unsigned long __gregs[16];
	unsigned long __pc;
	unsigned long __flags;
	void *__fpregs;
	unsigned long __fpsize;
	unsigned long __trapno;
	unsigned long __err;
	unsigned long __cs;
	unsigned long __ss;
	unsigned long __ds;
	unsigned long __es;
	unsigned long __fs;
	unsigned long __gs;
	unsigned long __fsbase;
	unsigned long __gsbase;
} mcontext_t;
#elif defined __aarch64__
typedef struct __mcontext {
	unsigned long __gregs[31];
	unsigned long __sp;
	unsigned long __pc;
	unsigned long __pstate;
	unsigned long __fpregs[64];
	unsigned long __fpcr;
	unsigned long __fpsr;
} mcontext_t;
#endif

typedef struct __ucontext {
	struct __ucontext *uc_link;
	sigset_t uc_sigmask;
	stack_t uc_stack;
	mcontext_t uc_mcontext;
} ucontext_t;

#endif /* _SYS_UCONTEXT_H */
