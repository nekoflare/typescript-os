/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _ABIBITS_UTMPX_H
#define _ABIBITS_UTMPX_H

#include <abi-bits/pid_t.h>
#include <bits/timeval.h>

#define __UT_HOSTSIZE 256
#define __UT_NAMESIZE 32
#define __UT_LINESIZE 32

struct utmpx {
	short ut_type;
	pid_t ut_pid;
	char ut_line[__UT_LINESIZE];
	char ut_id[4];
	char ut_user[__UT_NAMESIZE];
	char ut_host[__UT_HOSTSIZE];
	int ut_session;
	struct timeval ut_tv;
};

#define ut_name ut_user

#define UTMPX_FILE "/var/run/utmp"
#define WTMPX_FILE "/var/log/wtmp"

#endif /* _ABIBITS_UTMPX_H */
