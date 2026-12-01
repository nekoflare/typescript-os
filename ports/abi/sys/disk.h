/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _SYS_DISK_H
#define _SYS_DISK_H 1

#include <sys/ioccom.h>
#include <sys/types.h>

/* How big a sector is (unsigned int); how many bytes there are (off_t); what it keeps in a cache is written. */
#define DIOCGSECTORSIZE 0x40046480UL
#define DIOCGMEDIASIZE 0x40086481UL
#define DIOCGFLUSH 0x20006487UL

#endif /* _SYS_DISK_H */
