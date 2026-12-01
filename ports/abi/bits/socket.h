/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _BITS_SOCKET_H
#define _BITS_SOCKET_H 1

#if !defined _SYS_SOCKET_H
# error "Never include <bits/socket.h> directly; use <sys/socket.h> instead."
#endif

#define __need_size_t
#include <stddef.h>
#include <sys/types.h>

#ifndef __socklen_t_defined
typedef __socklen_t socklen_t;
# define __socklen_t_defined
#endif

enum __socket_type
{
  SOCK_STREAM = 1,
#define SOCK_STREAM SOCK_STREAM
  SOCK_DGRAM = 2,
#define SOCK_DGRAM SOCK_DGRAM
  SOCK_RAW = 3,
#define SOCK_RAW SOCK_RAW
  SOCK_SEQPACKET = 5,
#define SOCK_SEQPACKET SOCK_SEQPACKET
  SOCK_CLOEXEC = 0x10000000,
#define SOCK_CLOEXEC SOCK_CLOEXEC
  SOCK_NONBLOCK = 0x20000000,
#define SOCK_NONBLOCK SOCK_NONBLOCK
  SOCK_CLOFORK = 0x40000000,
#define SOCK_CLOFORK SOCK_CLOFORK
};

#define AF_UNSPEC 0
#define PF_UNSPEC AF_UNSPEC
#define AF_UNIX 1
#define PF_UNIX AF_UNIX
#define AF_INET 2
#define PF_INET AF_INET
#define AF_INET6 24
#define PF_INET6 AF_INET6
#define AF_LOCAL AF_UNIX
#define PF_LOCAL AF_UNIX
#define AF_MAX 25
#define PF_MAX AF_MAX

#define SOMAXCONN 4096

#include <bits/sockaddr.h>

struct __attribute_struct_may_alias__ sockaddr
{
  __SOCKADDR_COMMON (sa_);
  char sa_data[14];
};

#define __ss_aligntype unsigned long int
#define _SS_PADSIZE (_SS_SIZE - __SOCKADDR_COMMON_SIZE - sizeof (__ss_aligntype))
struct __attribute_struct_may_alias__ sockaddr_storage
{
  __SOCKADDR_COMMON (ss_);
  char __ss_padding[_SS_PADSIZE];
  __ss_aligntype __ss_align;
};

enum
{
  MSG_OOB = 1,
#define MSG_OOB MSG_OOB
  MSG_PEEK = 2,
#define MSG_PEEK MSG_PEEK
  MSG_DONTROUTE = 4,
#define MSG_DONTROUTE MSG_DONTROUTE
  MSG_EOR = 8,
#define MSG_EOR MSG_EOR
  MSG_TRUNC = 16,
#define MSG_TRUNC MSG_TRUNC
  MSG_CTRUNC = 32,
#define MSG_CTRUNC MSG_CTRUNC
  MSG_WAITALL = 64,
#define MSG_WAITALL MSG_WAITALL
  MSG_DONTWAIT = 128,
#define MSG_DONTWAIT MSG_DONTWAIT
  MSG_NOSIGNAL = 0x400,
#define MSG_NOSIGNAL MSG_NOSIGNAL
  MSG_CMSG_CLOEXEC = 0x800,
#define MSG_CMSG_CLOEXEC MSG_CMSG_CLOEXEC
  MSG_CMSG_CLOFORK = 0x1000,
#define MSG_CMSG_CLOFORK MSG_CMSG_CLOFORK
};

struct msghdr
{
  void *msg_name;
  socklen_t msg_namelen;
  int msg_iovlen;
  struct iovec *msg_iov;
  void *msg_control;
  socklen_t msg_controllen;
  int msg_flags;
};

struct cmsghdr
{
  socklen_t cmsg_len;
  int cmsg_level;
  int cmsg_type;
};

#define CMSG_DATA(cmsg) ((unsigned char *) (cmsg) + CMSG_ALIGN (sizeof (struct cmsghdr)))
#define CMSG_NXTHDR(mhdr, cmsg) __cmsg_nxthdr (mhdr, cmsg)
#define CMSG_FIRSTHDR(mhdr) \
  ((size_t) (mhdr)->msg_controllen >= sizeof (struct cmsghdr) ? (struct cmsghdr *) (mhdr)->msg_control : (struct cmsghdr *) 0)
#define CMSG_ALIGN(len) (((len) + sizeof (size_t) - 1) & (size_t) ~(sizeof (size_t) - 1))
#define CMSG_SPACE(len) (CMSG_ALIGN (len) + CMSG_ALIGN (sizeof (struct cmsghdr)))
#define CMSG_LEN(len) (CMSG_ALIGN (sizeof (struct cmsghdr)) + (len))
#define __CMSG_PADDING(len) ((sizeof (size_t) - ((len) & (sizeof (size_t) - 1))) & (sizeof (size_t) - 1))

extern struct cmsghdr *__cmsg_nxthdr (struct msghdr *__mhdr, struct cmsghdr *__cmsg) __THROW;

enum
{
  SCM_RIGHTS = 1,
#define SCM_RIGHTS SCM_RIGHTS
};

#define SOL_SOCKET 0xffff
enum
{
  SO_DEBUG = 1,
#define SO_DEBUG SO_DEBUG
  SO_ACCEPTCONN = 2,
#define SO_ACCEPTCONN SO_ACCEPTCONN
  SO_REUSEADDR = 4,
#define SO_REUSEADDR SO_REUSEADDR
  SO_KEEPALIVE = 8,
#define SO_KEEPALIVE SO_KEEPALIVE
  SO_DONTROUTE = 16,
#define SO_DONTROUTE SO_DONTROUTE
  SO_BROADCAST = 32,
#define SO_BROADCAST SO_BROADCAST
  SO_LINGER = 128,
#define SO_LINGER SO_LINGER
  SO_OOBINLINE = 0x100,
#define SO_OOBINLINE SO_OOBINLINE
  SO_REUSEPORT = 0x200,
#define SO_REUSEPORT SO_REUSEPORT
  SO_SNDBUF = 0x1001,
#define SO_SNDBUF SO_SNDBUF
  SO_RCVBUF = 0x1002,
#define SO_RCVBUF SO_RCVBUF
  SO_SNDLOWAT = 0x1003,
#define SO_SNDLOWAT SO_SNDLOWAT
  SO_RCVLOWAT = 0x1004,
#define SO_RCVLOWAT SO_RCVLOWAT
  SO_SNDTIMEO = 0x1005,
#define SO_SNDTIMEO SO_SNDTIMEO
  SO_RCVTIMEO = 0x1006,
#define SO_RCVTIMEO SO_RCVTIMEO
  SO_ERROR = 0x1007,
#define SO_ERROR SO_ERROR
  SO_TYPE = 0x1008,
#define SO_TYPE SO_TYPE
  SO_PROTOCOL = 0x1016,
#define SO_PROTOCOL SO_PROTOCOL
  SO_DOMAIN = 0x1019,
#define SO_DOMAIN SO_DOMAIN
};

struct linger {
	int l_onoff;
	int l_linger;
};

#endif /* _BITS_SOCKET_H */
