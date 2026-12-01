/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _BITS_RESOURCE_H
#define _BITS_RESOURCE_H 1

#if !defined _SYS_RESOURCE_H
# error "Never include <bits/resource.h> directly; use <sys/resource.h> instead."
#endif

#include <bits/types.h>

enum __rlimit_resource
{
  RLIMIT_CPU = 0,
#define RLIMIT_CPU RLIMIT_CPU
  RLIMIT_FSIZE = 1,
#define RLIMIT_FSIZE RLIMIT_FSIZE
  RLIMIT_DATA = 2,
#define RLIMIT_DATA RLIMIT_DATA
  RLIMIT_STACK = 3,
#define RLIMIT_STACK RLIMIT_STACK
  RLIMIT_CORE = 4,
#define RLIMIT_CORE RLIMIT_CORE
  RLIMIT_RSS = 5,
#define RLIMIT_RSS RLIMIT_RSS
  RLIMIT_MEMLOCK = 6,
#define RLIMIT_MEMLOCK RLIMIT_MEMLOCK
  RLIMIT_NPROC = 7,
#define RLIMIT_NPROC RLIMIT_NPROC
  RLIMIT_NOFILE = 8,
#define RLIMIT_NOFILE RLIMIT_NOFILE
  RLIMIT_AS = 10,
#define RLIMIT_AS RLIMIT_AS
};
#ifdef __USE_MISC
# define RLIMIT_OFILE RLIMIT_NOFILE
# define RLIMIT_NLIMITS 11
# define RLIM_NLIMITS RLIMIT_NLIMITS
#endif

#ifndef __USE_FILE_OFFSET64
# define RLIM_INFINITY ((__rlim_t) -1)
typedef __rlim_t rlim_t;
#else
# define RLIM_INFINITY 0xffffffffffffffffuLL
typedef __rlim64_t rlim_t;
#endif
#ifdef __USE_LARGEFILE64
# define RLIM64_INFINITY 0xffffffffffffffffuLL
typedef __rlim64_t rlim64_t;
#endif
#define RLIM_SAVED_MAX RLIM_INFINITY
#define RLIM_SAVED_CUR RLIM_INFINITY

struct rlimit
{
  rlim_t rlim_cur;
  rlim_t rlim_max;
};
#if defined __USE_LARGEFILE64
struct rlimit64
{
  rlim64_t rlim_cur;
  rlim64_t rlim_max;
};
#endif

enum __rusage_who
{
  RUSAGE_SELF = 0,
#define RUSAGE_SELF RUSAGE_SELF
  RUSAGE_CHILDREN = -1,
#define RUSAGE_CHILDREN RUSAGE_CHILDREN
};

#include <bits/types/struct_timeval.h>
#include <bits/types/struct_rusage.h>

#define PRIO_MIN (-20)
#define PRIO_MAX 20

enum __priority_which
{
  PRIO_PROCESS = 0,
#define PRIO_PROCESS PRIO_PROCESS
  PRIO_PGRP = 1,
#define PRIO_PGRP PRIO_PGRP
  PRIO_USER = 2,
#define PRIO_USER PRIO_USER
};

#endif /* _BITS_RESOURCE_H */
