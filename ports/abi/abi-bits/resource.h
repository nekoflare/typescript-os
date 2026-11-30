/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _ABIBITS_RESOURCE_H
#define _ABIBITS_RESOURCE_H

#include <mlibc-config.h>
#include <bits/timeval.h>

#define PRIO_PROCESS 0
#define PRIO_PGRP 1
#define PRIO_USER 2
#if defined(_DEFAULT_SOURCE)
#define PRIO_MIN (-20)
#define PRIO_MAX 20
#endif

#define RUSAGE_SELF 0
#define RUSAGE_CHILDREN (-1)

#define RLIMIT_CORE 0
#define RLIMIT_CPU 1
#define RLIMIT_DATA 2
#define RLIMIT_FSIZE 3
#define RLIMIT_NOFILE 4
#define RLIMIT_STACK 5
#define RLIMIT_AS 6
#define RLIMIT_NPROC 7
#define RLIMIT_RSS 8
#define RLIMIT_MEMLOCK 9
#define RLIMIT_NLIMITS 10

#ifdef __cplusplus
extern "C" {
#endif

struct rusage {
	struct timeval ru_utime;
	struct timeval ru_stime;
	long ru_maxrss;
	long ru_ixrss;
	long ru_idrss;
	long ru_isrss;
	long ru_minflt;
	long ru_majflt;
	long ru_nswap;
	long ru_inblock;
	long ru_oublock;
	long ru_msgsnd;
	long ru_msgrcv;
	long ru_nsignals;
	long ru_nvcsw;
	long ru_nivcsw;
};

#ifdef __cplusplus
}
#endif

#endif /* _ABIBITS_RESOURCE_H */
