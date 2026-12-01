/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef __idtype_t_defined
#define __idtype_t_defined

typedef enum
{
  P_ALL = 0,
#define P_ALL P_ALL
  P_PID = 1,
#define P_PID P_PID
  P_PGID = 2,
#define P_PGID P_PGID
} idtype_t;

#endif
