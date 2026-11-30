/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _ABIBITS_TERMIOS_H
#define _ABIBITS_TERMIOS_H

typedef unsigned char cc_t;
typedef unsigned int speed_t;
typedef unsigned int tcflag_t;

#define NCCS 16
#define VINTR 0
#define VQUIT 1
#define VERASE 2
#define VKILL 3
#define VEOF 4
#define VEOL 5
#define VEOL2 6
#define VSTART 7
#define VSTOP 8
#define VSUSP 9
#define VMIN 10
#define VTIME 11
#define VREPRINT 12
#define VWERASE 13
#define VLNEXT 14
#define VDISCARD 15

#define BRKINT 1
#define ICRNL 2
#define IGNBRK 4
#define IGNCR 8
#define IGNPAR 16
#define INLCR 32
#define INPCK 64
#define ISTRIP 128
#define IXANY 0x100
#define IXOFF 0x200
#define IXON 0x400
#define PARMRK 0x800
#define IMAXBEL 0x1000
#define IUTF8 0x2000

#define OPOST 1
#define ONLCR 2
#define OCRNL 4
#define ONOCR 8
#define ONLRET 16
#define OFILL 32
#define OFDEL 64
#define NLDLY 0x100
#define NL0 0
#define NL1 0x100
#define CRDLY 0x600
#define CR0 0
#define CR1 0x200
#define CR2 0x400
#define CR3 0x600
#define TABDLY 0x1800
#define TAB0 0
#define TAB1 0x800
#define TAB2 0x1000
#define TAB3 0x1800
#define BSDLY 0x2000
#define BS0 0
#define BS1 0x2000
#define VTDLY 0x4000
#define VT0 0
#define VT1 0x4000
#define FFDLY 0x8000
#define FF0 0
#define FF1 0x8000

#define CSIZE 3
#define CS5 0
#define CS6 1
#define CS7 2
#define CS8 3
#define CSTOPB 4
#define CREAD 8
#define PARENB 16
#define PARODD 32
#define HUPCL 64
#define CLOCAL 128
#define CRTSCTS 0x100

#define ECHO 1
#define ECHOE 2
#define ECHOK 4
#define ECHONL 8
#define ICANON 16
#define IEXTEN 32
#define ISIG 64
#define NOFLSH 128
#define TOSTOP 0x100
#define ECHOCTL 0x200
#define ECHOKE 0x400

#define TCSANOW 0
#define TCSADRAIN 1
#define TCSAFLUSH 2
#define TCIFLUSH 0
#define TCOFLUSH 1
#define TCIOFLUSH 2
#define TCOOFF 0
#define TCOON 1
#define TCIOFF 2
#define TCION 3

#define B0 0
#define B50 50
#define B75 75
#define B110 110
#define B134 134
#define B150 150
#define B200 200
#define B300 300
#define B600 600
#define B1200 1200
#define B1800 1800
#define B2400 2400
#define B4800 4800
#define B9600 9600
#define B19200 19200
#define B38400 38400
#define B57600 57600
#define B115200 115200
#define B230400 230400
#define B460800 460800
#define B921600 921600
#if defined(_DEFAULT_SOURCE)
#define EXTA 19200
#define EXTB 38400
#define XTABS TAB3
#endif

struct termios {
	tcflag_t c_iflag;
	tcflag_t c_oflag;
	tcflag_t c_cflag;
	tcflag_t c_lflag;
	cc_t c_cc[16];
	speed_t c_ispeed;
	speed_t c_ospeed;
};

#endif /* _ABIBITS_TERMIOS_H */
