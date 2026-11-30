/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _ABIBITS_SEM_H
#define _ABIBITS_SEM_H

#include <abi-bits/time.h>
#include <abi-bits/ipc.h>

#define GETPID 1
#define GETVAL 2
#define GETALL 3
#define GETNCNT 4
#define GETZCNT 5
#define SETVAL 6
#define SETALL 7

#define SEM_UNDO 0x1000

struct sembuf {
	unsigned short int sem_num;
	short int sem_op;
	short int sem_flg;
};

struct semid_ds {
	struct ipc_perm sem_perm;
	time_t sem_otime;
	time_t sem_ctime;
	unsigned long sem_nsems;
};

#endif /* _ABIBITS_SEM_H */
