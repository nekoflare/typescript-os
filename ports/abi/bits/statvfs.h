/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _BITS_STATVFS_H
#define _BITS_STATVFS_H 1

#if !defined _SYS_STATVFS_H
# error "Never include <bits/statvfs.h> directly; use <sys/statvfs.h> instead."
#endif

#include <bits/types.h>

struct statvfs
{
  unsigned long f_bsize;
  unsigned long f_frsize;
  __fsblkcnt_t f_blocks;
  __fsblkcnt_t f_bfree;
  __fsblkcnt_t f_bavail;
  __fsfilcnt_t f_files;
  __fsfilcnt_t f_ffree;
  __fsfilcnt_t f_favail;
  unsigned long f_fsid;
  unsigned long f_flag;
  unsigned long f_namemax;
  char f_basetype[16];
};

#ifdef __USE_LARGEFILE64
struct statvfs64
{
  unsigned long f_bsize;
  unsigned long f_frsize;
  __fsblkcnt64_t f_blocks;
  __fsblkcnt64_t f_bfree;
  __fsblkcnt64_t f_bavail;
  __fsfilcnt64_t f_files;
  __fsfilcnt64_t f_ffree;
  __fsfilcnt64_t f_favail;
  unsigned long f_fsid;
  unsigned long f_flag;
  unsigned long f_namemax;
  char f_basetype[16];
};
#endif

/* For f_flag. */
enum
{
  ST_RDONLY = 1,
#define ST_RDONLY ST_RDONLY
  ST_NOSUID = 2,
#define ST_NOSUID ST_NOSUID
};

#endif /* _BITS_STATVFS_H */
