// The wire formats the stack speaks, declared with restructure (npm): one
// Struct per header, fields in order, big-endian as networks are. Decoding
// reads a header off the front of a packet (its payload is the rest, cut
// by the length the header or the layer below says); encoding writes one,
// payload included where the Struct has it. IPv4 addresses are 32-bit
// numbers here (10.0.2.15 is 0x0a00020f); addr.ts turns them into text.
//
//   const eth = ethernet.fromBuffer(frame);           // { dst, src, type }
//   const frame = concat(ethernet.toBuffer({ dst, src, type: ETH_IPV4 }), packet);
import * as r from "restructure";
import type { DecodeStream, EncodeStream, Type } from "restructure";

const mac = new r.Buffer(6);

// ---------------------------------------------------------------- Ethernet II

export const ETH_IPV4 = 0x0800;
export const ETH_ARP = 0x0806;
export const ETH_HEADER = 14;

export const ethernet = new r.Struct({
  dst: mac,
  src: mac,
  type: r.uint16,
});

// ---------------------------------------------------------------- ARP (RFC 826), Ethernet and IPv4's

export const ARP_REQUEST = 1;
export const ARP_REPLY = 2;

export const arp = new r.Struct({
  htype: r.uint16, // 1: Ethernet
  ptype: r.uint16, // 0x0800: IPv4
  hlen: r.uint8,
  plen: r.uint8,
  op: r.uint16,
  sha: mac,
  spa: r.uint32,
  tha: mac,
  tpa: r.uint32,
});

// ---------------------------------------------------------------- IPv4 (RFC 791)

export const IP_ICMP = 1;
export const IP_TCP = 6;
export const IP_UDP = 17;
export const IP_HEADER = 20;
/** Flags and fragment offset: more fragments, and the offset (in 8 bytes). */
export const IP_MF = 0x2000;
export const IP_OFFSET = 0x1fff;
export const IP_DF = 0x4000;

/** The fixed 20 bytes; options (IHL > 5) and the payload follow. */
export const ipv4 = new r.Struct({
  versionIhl: r.uint8, // 0x45: version 4, 5 words
  tos: r.uint8,
  totalLength: r.uint16,
  id: r.uint16,
  flagsFragment: r.uint16,
  ttl: r.uint8,
  protocol: r.uint8,
  checksum: r.uint16,
  src: r.uint32,
  dst: r.uint32,
});

// ---------------------------------------------------------------- ICMP (RFC 792)

export const ICMP_ECHO_REPLY = 0;
export const ICMP_UNREACHABLE = 3;
export const ICMP_ECHO_REQUEST = 8;
export const ICMP_TIME_EXCEEDED = 11;

/** Every message's first 8 bytes: type, code, checksum and 4 bytes that depend on the type. */
export const icmp = new r.Struct({
  type: r.uint8,
  code: r.uint8,
  checksum: r.uint16,
  rest: r.uint32,
});

/** Echo request and reply: an identifier and a sequence number, and data the reply echoes (decodeWhole). */
export const icmpEcho = new r.Struct({
  type: r.uint8,
  code: r.uint8,
  checksum: r.uint16,
  id: r.uint16,
  seq: r.uint16,
  data: new r.Buffer(function (this: { _length: number }) {
    return this._length - 8;
  }),
});

// ---------------------------------------------------------------- UDP (RFC 768)

export const udp = new r.Struct({
  srcPort: r.uint16,
  dstPort: r.uint16,
  length: r.uint16, // header and data
  checksum: r.uint16,
  data: new r.Buffer(function (this: { length: number }) {
    return this.length - 8;
  }),
});

/** UDP's and TCP's checksums cover this pseudo-header too. */
export const ipPseudo = new r.Struct({
  src: r.uint32,
  dst: r.uint32,
  zero: r.uint8,
  protocol: r.uint8,
  length: r.uint16,
});

// ---------------------------------------------------------------- TCP (RFC 9293)

export const TCP_HEADER = 20;
export const TCP_FIN = 0x01;
export const TCP_SYN = 0x02;
export const TCP_RST = 0x04;
export const TCP_PSH = 0x08;
export const TCP_ACK = 0x10;
export const TCP_URG = 0x20;
/** Option kinds: end of list, no-op, maximum segment size. */
export const TCPOPT_END = 0;
export const TCPOPT_NOP = 1;
export const TCPOPT_MSS = 2;

/** The fixed 20 bytes; options (data offset > 5 words) and the data follow. */
export const tcp = new r.Struct({
  srcPort: r.uint16,
  dstPort: r.uint16,
  seq: r.uint32,
  ack: r.uint32,
  offsetFlags: r.uint16, // data offset (4 bits, in words), reserved, flags (TCP_*)
  window: r.uint16,
  checksum: r.uint16,
  urgent: r.uint16,
});

// ---------------------------------------------------------------- DNS (RFC 1035)

export const DNS_PORT = 53;
export const DNS_HEADER = 12;
/** Flags: a response, recursion desired, recursion available, truncated; the response code is the low 4 bits. */
export const DNS_QR = 0x8000;
export const DNS_TC = 0x0200;
export const DNS_RD = 0x0100;
export const DNS_RA = 0x0080;
export const DNS_NOERROR = 0;
export const DNS_SERVFAIL = 2;
export const DNS_NXDOMAIN = 3;
export const DNS_A = 1;
export const DNS_CNAME = 5;
export const DNS_SOA = 6;
export const DNS_IN = 1;

export const dnsHeader = new r.Struct({
  id: r.uint16,
  flags: r.uint16,
  qdcount: r.uint16,
  ancount: r.uint16,
  nscount: r.uint16,
  arcount: r.uint16,
});

/** What follows a question's name. */
export const dnsQuestion = new r.Struct({
  type: r.uint16,
  class: r.uint16,
});

/** What follows a resource record's name; `length` bytes of data come next. */
export const dnsRecord = new r.Struct({
  type: r.uint16,
  class: r.uint16,
  ttl: r.uint32,
  length: r.uint16,
});

// ---------------------------------------------------------------- DHCP (RFC 2131, 2132)

export const DHCP_SERVER_PORT = 67;
export const DHCP_CLIENT_PORT = 68;
export const DHCP_MAGIC = 0x63825363;
export const BOOTREQUEST = 1;
export const BOOTREPLY = 2;
export const DHCP_BROADCAST = 0x8000;

export const DHCPDISCOVER = 1;
export const DHCPOFFER = 2;
export const DHCPREQUEST = 3;
export const DHCPDECLINE = 4;
export const DHCPACK = 5;
export const DHCPNAK = 6;
export const DHCPRELEASE = 7;

// Option codes.
export const OPT_SUBNET_MASK = 1;
export const OPT_ROUTER = 3;
export const OPT_DNS = 6;
export const OPT_HOSTNAME = 12;
export const OPT_DOMAIN = 15;
export const OPT_REQUESTED_IP = 50;
export const OPT_LEASE_TIME = 51;
export const OPT_MESSAGE_TYPE = 53;
export const OPT_SERVER_ID = 54;
export const OPT_PARAMETERS = 55;
export const OPT_RENEWAL_TIME = 58;
export const OPT_REBINDING_TIME = 59;
export const OPT_CLIENT_ID = 61;

/** Options, by code, as their raw bytes; codecs below read the ones that have a type. */
export type DhcpOptions = Map<number, Uint8Array>;

/** The options field: code, length, value, ... up to End (255); Pad (0) skipped. */
const dhcpOptionList: Type<DhcpOptions> = {
  decode(stream: DecodeStream): DhcpOptions {
    const out: DhcpOptions = new Map();
    while (stream.pos < stream.length) {
      const code = stream.readUInt8();
      if (code === 0) continue;
      if (code === 255 || stream.pos >= stream.length) break;
      const len = stream.readUInt8();
      if (stream.pos + len > stream.length) break;
      // RFC 3396: an option that comes more than once is the concatenation.
      const value = stream.readBuffer(len);
      const before = out.get(code);
      if (before === undefined) out.set(code, value);
      else {
        const joined = new Uint8Array(before.length + len);
        joined.set(before);
        joined.set(value, before.length);
        out.set(code, joined);
      }
    }
    return out;
  },
  encode(stream: EncodeStream, opts: DhcpOptions): void {
    for (const [code, value] of opts) {
      if (value.length > 255)
        throw new RangeError(
          `DHCP option ${code} is ${value.length} bytes (255 at most)`,
        );
      stream.writeUInt8(code);
      stream.writeUInt8(value.length);
      stream.writeBuffer(value);
    }
    stream.writeUInt8(255);
  },
  size(opts?: DhcpOptions): number {
    let n = 1;
    if (opts !== undefined) for (const v of opts.values()) n += 2 + v.length;
    return n;
  },
};

/** A BOOTP message with DHCP's magic cookie and options. */
export const dhcp = new r.Struct({
  op: r.uint8,
  htype: r.uint8,
  hlen: r.uint8,
  hops: r.uint8,
  xid: r.uint32,
  secs: r.uint16,
  flags: r.uint16,
  ciaddr: r.uint32,
  yiaddr: r.uint32,
  siaddr: r.uint32,
  giaddr: r.uint32,
  chaddr: new r.Buffer(16),
  sname: new r.Buffer(64),
  file: new r.Buffer(128),
  magic: r.uint32,
  options: dhcpOptionList,
});

/** What options hold: one address, a list of them, a number of seconds, a byte, a list of bytes, text. */
export const optAddress = r.uint32;
export const optAddresses = new r.Array(r.uint32);
export const optSeconds = r.uint32;
export const optByte = r.uint8;
export const optBytes = new r.Array(r.uint8);
export const optText = new r.String(undefined, "ascii");

// ---------------------------------------------------------------- helpers

/** The Internet checksum (RFC 1071) of the pieces, one after the other (each but the last of even length). */
export function checksum(...parts: Uint8Array[]): number {
  let sum = 0;
  for (const b of parts) {
    const n = b.length;
    let i = 0;
    for (; i + 1 < n; i += 2) sum += (b[i] << 8) | b[i + 1];
    if (i < n) sum += b[i] << 8;
  }
  while (sum > 0xffff) sum = (sum & 0xffff) + (sum >>> 16);
  return ~sum & 0xffff;
}

/** The UDP or TCP checksum of `segment` (its checksum field 0 to compute it, as it came to check it: 0 if right). */
export function pseudoChecksum(
  src: number,
  dst: number,
  protocol: number,
  segment: Uint8Array,
): number {
  return checksum(
    ipPseudo.toBuffer({ src, dst, zero: 0, protocol, length: segment.length }),
    segment,
  );
}

/**
 * The pseudo-header's sum for a UDP or TCP segment of `length` bytes, folded
 * and not complemented: what its checksum field holds when a card (or
 * nic.ts's finishChecksum) works out the rest.
 */
export function pseudoSum(
  src: number,
  dst: number,
  protocol: number,
  length: number,
): number {
  return (
    ~checksum(ipPseudo.toBuffer({ src, dst, zero: 0, protocol, length })) &
    0xffff
  );
}

/** `buf` decoded as a whole by `type`: a Struct whose last field takes the rest (its `_length` is the buffer's). */
export function decodeWhole<T>(type: Type<T>, buf: Uint8Array): T {
  return type.decode(new r.DecodeStream(buf), undefined, buf.length);
}

/** The pieces in one array. */
export function concat(...parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
