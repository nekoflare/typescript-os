/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _SYS_MOUNT_H
#define _SYS_MOUNT_H 1

#include <features.h>

__BEGIN_DECLS

#define MNT_RDONLY 1
#define MNT_NOSUID 8
#define MNT_NODEV 16
#define MOUNT_EXT2FS "ext2"
#define MOUNT_MSDOSFS "vfat"
#define MOUNT_TMPFS "tmpfs"

/* mount()'s data: the device, or what it's to be called (NULL: the type), and the type's own options, as "name=value,name" (NULL: none). */
struct mount_args {
	const char *fspec;
	const char *options;
};

extern int mount (const char *__type, const char *__dir, int __flags, void *__data) __THROW;
extern int unmount (const char *__dir, int __flags) __THROW;

__END_DECLS

#endif /* _SYS_MOUNT_H */
