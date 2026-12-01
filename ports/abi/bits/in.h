/* Made by kernel/tools/abi.mjs from kernel/src/posix/abi.ts. */
#ifndef _BITS_IN_H
#define _BITS_IN_H 1

#if !defined _NETINET_IN_H
# error "Never include <bits/in.h> directly; use <netinet/in.h> instead."
#endif

#define __USE_KERNEL_IPV6_DEFS 0

#define SOL_IP 0
#define SOL_IPV6 41
#define SOL_ICMPV6 58

#define IP_TOS 3
#define IP_TTL 4
#define IP_MULTICAST_IF 9
#define IP_MULTICAST_TTL 10
#define IP_MULTICAST_LOOP 11
#define IP_ADD_MEMBERSHIP 12
#define IP_DROP_MEMBERSHIP 13

#define IPV6_UNICAST_HOPS 4
#define IPV6_MULTICAST_IF 9
#define IPV6_MULTICAST_HOPS 10
#define IPV6_MULTICAST_LOOP 11
#define IPV6_JOIN_GROUP 12
#define IPV6_LEAVE_GROUP 13
#define IPV6_V6ONLY 27
#ifdef __USE_MISC
#define IPV6_RECVPKTINFO 36
#define IPV6_RECVHOPLIMIT 37
#define IPV6_RECVRTHDR 38
#define IPV6_RECVHOPOPTS 39
#define IPV6_RECVDSTOPTS 40
#define IPV6_PKTINFO 46
#define IPV6_HOPLIMIT 47
#define IPV6_NEXTHOP 48
#define IPV6_HOPOPTS 49
#define IPV6_DSTOPTS 50
#define IPV6_RTHDR 51
#define IPV6_RECVTCLASS 57
#define IPV6_TCLASS 61
#define IPV6_DONTFRAG 62
#define IPV6_RTHDR_TYPE_0 0
#define IPV6_RTHDR_LOOSE 0
#define IPV6_RTHDR_STRICT 1
# define IPV6_ADD_MEMBERSHIP IPV6_JOIN_GROUP
# define IPV6_DROP_MEMBERSHIP IPV6_LEAVE_GROUP
#endif

#endif /* _BITS_IN_H */
