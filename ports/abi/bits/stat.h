/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _BITS_STAT_H
#define _BITS_STAT_H 1

#if !defined _SYS_STAT_H && !defined _FCNTL_H
# error "Never include <bits/stat.h> directly; use <sys/stat.h> instead."
#endif

#include <bits/types.h>
#include <bits/types/struct_timespec.h>

#ifdef __USE_XOPEN2K8
# define __ST_TIME(name) struct timespec st_##name##tim;
# define st_atime st_atim.tv_sec
# define st_mtime st_mtim.tv_sec
# define st_ctime st_ctim.tv_sec
#else
# define __ST_TIME(name) __time_t st_##name##time; unsigned long int st_##name##timensec;
#endif

struct stat
{
  __dev_t st_dev;
  __ino_t st_ino;
  __mode_t st_mode;
  __nlink_t st_nlink;
  __uid_t st_uid;
  __gid_t st_gid;
  __dev_t st_rdev;
  __off_t st_size;
  __ST_TIME (a)
  __ST_TIME (m)
  __ST_TIME (c)
  __blksize_t st_blksize;
  __blkcnt_t st_blocks;
};

#ifdef __USE_LARGEFILE64
struct stat64
{
  __dev_t st_dev;
  __ino64_t st_ino;
  __mode_t st_mode;
  __nlink_t st_nlink;
  __uid_t st_uid;
  __gid_t st_gid;
  __dev_t st_rdev;
  __off64_t st_size;
  __ST_TIME (a)
  __ST_TIME (m)
  __ST_TIME (c)
  __blksize_t st_blksize;
  __blkcnt64_t st_blocks;
};
#endif
#undef __ST_TIME

#define _STATBUF_ST_BLKSIZE
#define _STATBUF_ST_RDEV
#define _STATBUF_ST_NSEC

#define __S_IFMT 0170000
#define __S_IFIFO 010000
#define __S_IFCHR 020000
#define __S_IFDIR 040000
#define __S_IFBLK 060000
#define __S_IFREG 0100000
#define __S_IFLNK 0120000
#define __S_IFSOCK 0140000
#define __S_ISUID 04000
#define __S_ISGID 02000
#define __S_ISVTX 01000
#define __S_IREAD 0400
#define __S_IWRITE 0200
#define __S_IEXEC 0100

/* There are no files of these types. */
#define __S_TYPEISMQ(buf) ((buf)->st_mode - (buf)->st_mode)
#define __S_TYPEISSEM(buf) ((buf)->st_mode - (buf)->st_mode)
#define __S_TYPEISSHM(buf) ((buf)->st_mode - (buf)->st_mode)

#if defined __USE_ATFILE
/* What's in tv_nsec. */
# define UTIME_NOW (-1L)
# define UTIME_OMIT (-2L)
#endif

#endif /* _BITS_STAT_H */
