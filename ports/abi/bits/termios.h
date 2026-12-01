/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _BITS_TERMIOS_H
#define _BITS_TERMIOS_H 1

#if !defined _TERMIOS_H
# error "Never include <bits/termios.h> directly; use <termios.h> instead."
#endif

#include <bits/termios-baud.h>

typedef unsigned int tcflag_t;
typedef unsigned char cc_t;
typedef unsigned int speed_t;

#define NCCS 20
struct termios {
	tcflag_t c_iflag;
	tcflag_t c_oflag;
	tcflag_t c_cflag;
	tcflag_t c_lflag;
	cc_t c_cc[NCCS];
	__extension__ union {
		speed_t __ispeed;
		speed_t c_ispeed;
	};
	__extension__ union {
		speed_t __ospeed;
		speed_t c_ospeed;
	};
};
#define _HAVE_STRUCT_TERMIOS_C_ISPEED 1
#define _HAVE_STRUCT_TERMIOS_C_OSPEED 1

#define VEOF 0
#define VEOL 1
#define VEOL2 2
#define VERASE 3
#define VWERASE 4
#define VKILL 5
#define VREPRINT 6
#define VINTR 8
#define VQUIT 9
#define VSUSP 10
#define VSTART 12
#define VSTOP 13
#define VLNEXT 14
#define VDISCARD 15
#define VMIN 16
#define VTIME 17

#define IGNBRK 1
#define BRKINT 2
#define IGNPAR 4
#define PARMRK 8
#define INPCK 16
#define ISTRIP 32
#define INLCR 64
#define IGNCR 128
#define ICRNL 0x100
#define IXON 0x200
#define IXOFF 0x400
#define IXANY 0x800
#define IMAXBEL 0x2000
#define IUTF8 0x4000

#define OPOST 1
#define ONLCR 2
#define OCRNL 16
#define ONOCR 32
#define ONLRET 64
#define NLDLY 0x300
#define NL0 0
#define NL1 0x100
#define TABDLY 0xc04
#define TAB0 0
#define TAB1 0x400
#define TAB2 0x800
#define TAB3 4
#define CRDLY 0x3000
#define CR0 0
#define CR1 0x1000
#define CR2 0x2000
#define CR3 0x3000
#define FFDLY 0x4000
#define FF0 0
#define FF1 0x4000
#define BSDLY 0x8000
#define BS0 0
#define BS1 0x8000
#define VTDLY 0x10000
#define VT0 0
#define VT1 0x10000
#define OFILL 0x40000
#define OFDEL 0x80000
#ifdef __USE_MISC
# define OXTABS TAB3
# define XTABS TAB3
#endif

#define CSIZE 0x300
#define CS5 0
#define CS6 0x100
#define CS7 0x200
#define CS8 0x300
#define CSTOPB 0x400
#define CREAD 0x800
#define PARENB 0x1000
#define PARODD 0x2000
#define HUPCL 0x4000
#define CLOCAL 0x8000
#define CRTSCTS 0x30000

#define ECHOKE 1
#define ECHOE 2
#define ECHOK 4
#define ECHO 8
#define ECHONL 16
#define ECHOCTL 64
#define ISIG 128
#define ICANON 0x100
#define IEXTEN 0x400
#define TOSTOP 0x400000
#define NOFLSH 0x80000000

#define TCSANOW 0
#define TCSADRAIN 1
#define TCSAFLUSH 2
#define TCIFLUSH 1
#define TCOFLUSH 2
#define TCIOFLUSH 3
#define TCOOFF 1
#define TCOON 2
#define TCIOFF 3
#define TCION 4

#endif /* _BITS_TERMIOS_H */
