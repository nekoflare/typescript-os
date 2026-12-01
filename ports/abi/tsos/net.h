/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts: for <netinet/tcp.h> and <net/if.h>. */
#ifndef _TSOS_NET_H
#define _TSOS_NET_H 1

#define __TCP_NODELAY 1
#define __TCP_KEEPIDLE 0x100
#define __TCP_KEEPINTVL 0x200
#define __TCP_KEEPCNT 0x400

#define __IFF_UP 1
#define __IFF_BROADCAST 2
#define __IFF_DEBUG 4
#define __IFF_LOOPBACK 8
#define __IFF_POINTOPOINT 16
#define __IFF_RUNNING 64
#define __IFF_NOARP 128
#define __IFF_PROMISC 0x100
#define __IFF_ALLMULTI 0x200
#define __IFF_MULTICAST 0x8000

#endif /* _TSOS_NET_H */
