/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _MACHINE_SYSARCH_H
#define _MACHINE_SYSARCH_H 1

#include <features.h>
#include <machine/segments.h>

#define I386_GET_LDT 0
#define I386_SET_LDT 1
#define AMD64_GET_FSBASE 128
#define AMD64_SET_FSBASE 129
#define AMD64_GET_GSBASE 130
#define AMD64_SET_GSBASE 131

struct i386_ldt_args {
	unsigned int start;
	unsigned int num;
	struct user_segment_descriptor *descs;
};

__BEGIN_DECLS

extern int sysarch (int __op, void *__parms) __THROW;
extern int amd64_get_fsbase (void **__base) __THROW;
extern int amd64_set_fsbase (void *__base) __THROW;
extern int amd64_get_gsbase (void **__base) __THROW;
extern int amd64_set_gsbase (void *__base) __THROW;

__END_DECLS

#endif /* _MACHINE_SYSARCH_H */
