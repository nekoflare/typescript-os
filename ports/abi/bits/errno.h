/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _BITS_ERRNO_H
#define _BITS_ERRNO_H 1

#if !defined _ERRNO_H
# error "Never include <bits/errno.h> directly; use <errno.h> instead."
#endif

#define EPERM 1
#define ENOENT 2
#define ESRCH 3
#define EINTR 4
#define EIO 5
#define ENXIO 6
#define E2BIG 7
#define ENOEXEC 8
#define EBADF 9
#define ECHILD 10
#define EAGAIN 11
#define ENOMEM 12
#define EACCES 13
#define EFAULT 14
#define ENOTBLK 15
#define EBUSY 16
#define EEXIST 17
#define EXDEV 18
#define ENODEV 19
#define ENOTDIR 20
#define EISDIR 21
#define EINVAL 22
#define ENFILE 23
#define EMFILE 24
#define ENOTTY 25
#define ETXTBSY 26
#define EFBIG 27
#define ENOSPC 28
#define ESPIPE 29
#define EROFS 30
#define EMLINK 31
#define EPIPE 32
#define EDOM 33
#define ERANGE 34
#define EADDRINUSE 35
#define EADDRNOTAVAIL 36
#define EAFNOSUPPORT 37
#define EALREADY 38
#define EBADMSG 39
#define ECANCELED 40
#define ECONNABORTED 41
#define ECONNREFUSED 42
#define ECONNRESET 43
#define EDEADLK 44
#define EDESTADDRREQ 45
#define EDQUOT 46
#define EHOSTUNREACH 47
#define EIDRM 48
#define EILSEQ 49
#define EINPROGRESS 50
#define EISCONN 51
#define ELOOP 52
#define EMSGSIZE 53
#define EMULTIHOP 54
#define ENAMETOOLONG 55
#define ENETDOWN 56
#define ENETRESET 57
#define ENETUNREACH 58
#define ENOBUFS 59
#define ENOLCK 60
#define ENOLINK 61
#define ENOMSG 62
#define ENOPROTOOPT 63
#define ENOSYS 64
#define ENOTCONN 65
#define ENOTEMPTY 66
#define ENOTRECOVERABLE 67
#define ENOTSOCK 68
#define ENOTSUP 69
#define EOPNOTSUPP 70
#define EOVERFLOW 71
#define EOWNERDEAD 72
#define EPROTO 73
#define EPROTONOSUPPORT 74
#define EPROTOTYPE 75
#define ESOCKTNOSUPPORT 76
#define ESTALE 77
#define ETIMEDOUT 78
#define EHOSTDOWN 79
#define EPFNOSUPPORT 80
#define EREMOTE 81
#define ESHUTDOWN 82
#define ETOOMANYREFS 83
#define EUSERS 84
#define ENODATA 85
#define ENOSTR 86
#define ENOSR 87
#define ETIME 88
#define EWOULDBLOCK EAGAIN
#ifdef __USE_MISC
# define EDEADLOCK EDEADLK
#endif

#endif /* _BITS_ERRNO_H */
