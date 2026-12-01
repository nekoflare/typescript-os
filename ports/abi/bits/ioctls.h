/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _SYS_IOCTL_H
# error "Never use <bits/ioctls.h> directly; include <sys/ioctl.h> instead."
#endif

#include <sys/ioccom.h>

/* Of terminals and files. */
#define TIOCGSID 0x40047463UL
#define TIOCSCTTY 0x20007461UL
#define TIOCSWINSZ 0x80087467UL
#define TIOCGWINSZ 0x40087468UL
#define TIOCNOTTY 0x20007471UL
#define TIOCOUTQ 0x40047473UL
#define TIOCSPGRP 0x80047476UL
#define TIOCGPGRP 0x40047477UL
#define FIOCLEX 0x20006601UL
#define FIONCLEX 0x20006602UL
#define FIONBIO 0x8004667eUL
#define FIONREAD 0x4004667fUL
#define SIOCATMARK 0x40047307UL
#define TIOCINQ FIONREAD
