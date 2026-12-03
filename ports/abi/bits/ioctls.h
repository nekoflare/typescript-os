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
#define TIOCMGET 0x4004746aUL
#define TIOCMBIC 0x8004746bUL
#define TIOCMBIS 0x8004746cUL
#define TIOCMSET 0x8004746dUL
#define TIOCCDTR 0x20007478UL
#define TIOCSDTR 0x20007479UL
#define TIOCCBRK 0x2000747aUL
#define TIOCSBRK 0x2000747bUL
#define FIOCLEX 0x20006601UL
#define FIONCLEX 0x20006602UL
#define FIONBIO 0x8004667eUL
#define FIONREAD 0x4004667fUL
#define SIOCATMARK 0x40047307UL
#define TIOCINQ FIONREAD

/* A terminal's modem lines (TIOCMGET, TIOCMSET, TIOCMBIS and TIOCMBIC). */
#define TIOCM_LE 01
#define TIOCM_DTR 02
#define TIOCM_RTS 04
#define TIOCM_ST 010
#define TIOCM_SR 020
#define TIOCM_CTS 040
#define TIOCM_CAR 0100
#define TIOCM_CD 0100
#define TIOCM_RNG 0200
#define TIOCM_RI 0200
#define TIOCM_DSR 0400
