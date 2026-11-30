/* Made by kernel/tools/abi.mjs. ioctl() is no system call: the libc knows these, for programs that use no POSIX function for them. */
#ifndef _ASM_IOCTLS_H
#define _ASM_IOCTLS_H

#define TIOCGWINSZ 1
#define TIOCSWINSZ 2
#define TIOCGPGRP 3
#define TIOCSPGRP 4
#define TIOCGSID 5
#define TIOCSCTTY 6
#define TIOCNOTTY 7
#define TIOCOUTQ 8
#define FIONREAD 9
#define FIONBIO 10
#define FIOCLEX 11
#define FIONCLEX 12
#define SIOCATMARK 13
#define TIOCINQ FIONREAD

#endif /* _ASM_IOCTLS_H */
