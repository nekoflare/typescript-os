/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _ABIBITS_IN_H
#define _ABIBITS_IN_H

#include <mlibc-config.h>
#include <abi-bits/sa_family_t.h>
#include <abi-bits/sockaddr_storage.h>
#include <bits/posix/in_addr_t.h>
#include <bits/posix/in_port_t.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

struct in_addr {
	in_addr_t s_addr;
};

struct sockaddr_in {
	sa_family_t sin_family;
	in_port_t sin_port;
	struct in_addr sin_addr;
	uint8_t sin_zero[8];
};

struct in6_addr {
	union {
		uint8_t __s6_addr[16];
		uint16_t __s6_addr16[8];
		uint32_t __s6_addr32[4];
	} __in6_union;
};
#define s6_addr __in6_union.__s6_addr
#define s6_addr16 __in6_union.__s6_addr16
#define s6_addr32 __in6_union.__s6_addr32

struct sockaddr_in6 {
	sa_family_t sin6_family;
	in_port_t sin6_port;
	uint32_t sin6_flowinfo;
	struct in6_addr sin6_addr;
	uint32_t sin6_scope_id;
};

struct ipv6_mreq {
	struct in6_addr ipv6mr_multiaddr;
	unsigned ipv6mr_interface;
};

#if defined(_DEFAULT_SOURCE)
struct ip_mreq {
	struct in_addr imr_multiaddr;
	struct in_addr imr_interface;
};
#endif

#ifdef __cplusplus
}
#endif

#define INADDR_ANY ((in_addr_t) 0x00000000)
#define INADDR_BROADCAST ((in_addr_t) 0xffffffff)
#define INADDR_NONE ((in_addr_t) 0xffffffff)
#define INADDR_LOOPBACK ((in_addr_t) 0x7f000001)
#define INADDR_UNSPEC_GROUP ((in_addr_t) 0xe0000000)
#define INADDR_ALLHOSTS_GROUP ((in_addr_t) 0xe0000001)

#define IN6ADDR_ANY_INIT { { { 0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0 } } }
#define IN6ADDR_LOOPBACK_INIT { { { 0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,1 } } }

#define INET_ADDRSTRLEN 16
#define INET6_ADDRSTRLEN 46
#define IPPORT_RESERVED 1024

#define IPPROTO_IP 0
#define IPPROTO_ICMP 1
#define IPPROTO_TCP 6
#define IPPROTO_UDP 17
#define IPPROTO_IPV6 41
#define IPPROTO_RAW 255
#define IPPROTO_ICMPV6 58
#define IPPROTO_IGMP 2
#define IP_TOS 1
#define IP_TTL 2
#define IP_MULTICAST_IF 3
#define IP_MULTICAST_TTL 4
#define IP_MULTICAST_LOOP 5
#define IP_ADD_MEMBERSHIP 6
#define IP_DROP_MEMBERSHIP 7
#define IPV6_UNICAST_HOPS 1
#define IPV6_MULTICAST_IF 2
#define IPV6_MULTICAST_HOPS 3
#define IPV6_MULTICAST_LOOP 4
#define IPV6_JOIN_GROUP 5
#define IPV6_LEAVE_GROUP 6
#define IPV6_V6ONLY 7

#endif /* _ABIBITS_IN_H */
