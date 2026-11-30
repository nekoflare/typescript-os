/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _ABIBITS_SOCKET_H
#define _ABIBITS_SOCKET_H

#include <abi-bits/sa_family_t.h>
#include <abi-bits/socklen_t.h>
#include <abi-bits/sockaddr_storage.h>
#include <bits/size_t.h>
#include <bits/ssize_t.h>
#include <bits/posix/iovec.h>

#define AF_UNSPEC 0
#define AF_UNIX 1
#define AF_INET 2
#define AF_INET6 3
#define SOCK_STREAM 1
#define SOCK_DGRAM 2
#define SOCK_RAW 3
#define SOCK_SEQPACKET 4
#define SHUT_RD 0
#define SHUT_WR 1
#define SHUT_RDWR 2
#define SCM_RIGHTS 1
#define SOCK_NONBLOCK 0x200
#define SOCK_CLOEXEC 0x4000
#define SOCK_CLOFORK 0x8000
#define AF_LOCAL AF_UNIX
#define PF_UNSPEC AF_UNSPEC
#define PF_UNIX AF_UNIX
#define PF_LOCAL AF_UNIX
#define PF_INET AF_INET
#define PF_INET6 AF_INET6

#define MSG_OOB 1
#define MSG_PEEK 2
#define MSG_DONTROUTE 4
#define MSG_CTRUNC 8
#define MSG_TRUNC 16
#define MSG_EOR 32
#define MSG_WAITALL 64
#define MSG_NOSIGNAL 128
#define MSG_CMSG_CLOEXEC 0x100
#define MSG_CMSG_CLOFORK 0x200
#define MSG_DONTWAIT 0x400

#define SOL_SOCKET 0xffff
#define SO_ACCEPTCONN 1
#define SO_BROADCAST 2
#define SO_DEBUG 3
#define SO_DOMAIN 4
#define SO_DONTROUTE 5
#define SO_ERROR 6
#define SO_KEEPALIVE 7
#define SO_LINGER 8
#define SO_OOBINLINE 9
#define SO_PROTOCOL 10
#define SO_RCVBUF 11
#define SO_RCVLOWAT 12
#define SO_RCVTIMEO 13
#define SO_REUSEADDR 14
#define SO_SNDBUF 15
#define SO_SNDLOWAT 16
#define SO_SNDTIMEO 17
#define SO_TYPE 18
#define SO_REUSEPORT 19
#define SOMAXCONN 4096

#ifdef __cplusplus
extern "C" {
#endif

struct msghdr {
	void *msg_name;
	socklen_t msg_namelen;
	int msg_iovlen;
	struct iovec *msg_iov;
	void *msg_control;
	socklen_t msg_controllen;
	int msg_flags;
};

struct cmsghdr {
	socklen_t cmsg_len;
	int cmsg_level;
	int cmsg_type;
};

#ifdef __cplusplus
}
#endif

#endif /* _ABIBITS_SOCKET_H */
