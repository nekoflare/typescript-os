// A DNS stub resolver (RFC 1035): names to IPv4 addresses, those /etc/hosts
// has (../config.ts) or else asking recursive servers over UDP: /etc/resolv.conf's,
// or where it names none, 1.1.1.1 first and 8.8.8.8 second (DHCP's servers, kept on the
// interface, aren't asked). A
// query goes to the primary, then the secondary if it doesn't answer or
// fails (SERVFAIL, REFUSED, an ICMP error), for two rounds; a truncated
// answer is asked again over TCP. CNAME chains are followed through the
// answer, and answers are cached for their TTL (a name that doesn't exist
// for 30 s).
//
// It's an application of the sockets (socket.ts), like any other.
import { timeNow } from "jsos:intrinsics";
import { sleep } from "@/hw/wait";
import { formatIp, parseIp } from "./addr";
import {
  DNS_A,
  DNS_CNAME,
  DNS_HEADER,
  DNS_IN,
  DNS_NOERROR,
  DNS_NXDOMAIN,
  DNS_PORT,
  DNS_QR,
  DNS_RD,
  DNS_SOA,
  DNS_TC,
  concat,
  dnsHeader,
  dnsQuestion,
  dnsRecord,
} from "./packets";
import { NetError } from "./stack";
import { TcpSocket, UdpSocket } from "./socket";

const DEFAULT_SERVERS: readonly number[] = [
  parseIp("1.1.1.1")!,
  parseIp("8.8.8.8")!,
];
let servers = DEFAULT_SERVERS;
let hosts: ReadonlyMap<string, number> = new Map();

/** The servers asked, in order. */
export const dnsServers = (): readonly number[] => servers;
/** These are asked from now on (none: the ones that are asked by default). */
export function setServers(list: readonly number[]): void {
  servers = list.length > 0 ? list : DEFAULT_SERVERS;
}
/** Names nobody needs to be asked for, in small letters. */
export function setHosts(names: ReadonlyMap<string, number>): void {
  hosts = names;
}
/** How long each try waits for an answer (ms), and how many rounds of the servers. */
const TIMEOUT = 2000;
const ROUNDS = 2;
const NEGATIVE_TTL = 30;
/** How long an answer is kept at most (s), and how many are. */
const TTL_MAX = 86400;
const CACHED = 1024;
/** A name's length, with a byte for each label's. */
const NAME_MAX = 255;

/** What a lookup found: the addresses, the name they're really at (after CNAMEs), the server that said so. */
export type DnsAnswer = {
  name: string;
  canonical: string;
  addresses: number[];
  ttl: number;
  server: number;
};

/** Why a name didn't resolve: it doesn't exist (NXDOMAIN), it has no A records, or no server answered. */
export class DnsError extends NetError {
  constructor(
    message: string,
    readonly code: "NXDOMAIN" | "NODATA" | "SERVFAIL" | "TIMEOUT" | "BADNAME",
  ) {
    super(message);
  }
}

const cache = new Map<
  string,
  { answer: DnsAnswer | DnsError; expires: number }
>();

/** Keeps an answer, where the oldest was if there are many. */
function remember(
  key: string,
  answer: DnsAnswer | DnsError,
  ttl: number,
): void {
  cache.delete(key);
  if (cache.size >= CACHED)
    for (const oldest of cache.keys()) {
      cache.delete(oldest);
      break;
    }
  cache.set(key, {
    answer,
    expires: timeNow() + Math.min(ttl, TTL_MAX) * 1000,
  });
}

// ---------------------------------------------------------------- wire format

/** example.com -> 7 example 3 com 0. */
function encodeName(name: string): Uint8Array {
  const parts: number[] = [];
  for (const label of name.split(".")) {
    if (label === "") continue;
    const b = new TextEncoder().encode(label);
    if (b.length > 63)
      throw new DnsError(`${name}: a label is over 63 bytes`, "BADNAME");
    parts.push(b.length, ...b);
  }
  parts.push(0);
  if (parts.length > NAME_MAX)
    throw new DnsError(`${name}: over 255 bytes`, "BADNAME");
  return new Uint8Array(parts);
}

/** The name at `at` (following compression pointers) and where what follows it starts. */
function decodeName(
  msg: Uint8Array,
  at: number,
): { name: string; next: number } {
  const labels: string[] = [];
  let length = 1;
  let next = -1;
  for (let hops = 0; ; hops++) {
    if (at >= msg.length || hops > 64) throw new Error("bad name");
    const len = msg[at];
    if (len === 0) {
      if (next < 0) next = at + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (at + 1 >= msg.length) throw new Error("bad name");
      if (next < 0) next = at + 2;
      at = ((len & 0x3f) << 8) | msg[at + 1];
      continue;
    }
    length += 1 + len;
    if (len > 63 || at + 1 + len > msg.length || length > NAME_MAX)
      throw new Error("bad name");
    let s = "";
    for (let k = 0; k < len; k++) {
      // (A dot in a label would make it look like two.)
      if (msg[at + 1 + k] === 0x2e) throw new Error("bad name");
      s += String.fromCharCode(msg[at + 1 + k]);
    }
    labels.push(s);
    at += 1 + len;
  }
  return { name: labels.join("."), next };
}

function query(id: number, name: string): Uint8Array {
  return concat(
    dnsHeader.toBuffer({
      id,
      flags: DNS_RD,
      qdcount: 1,
      ancount: 0,
      nscount: 0,
      arcount: 0,
    }),
    encodeName(name),
    dnsQuestion.toBuffer({ type: DNS_A, class: DNS_IN }),
  );
}

type Rr = {
  name: string;
  type: number;
  ttl: number;
  data: Uint8Array;
  at: number;
};
type Response = {
  id: number;
  flags: number;
  rcode: number;
  question: string | null;
  answers: Rr[];
  authority: Rr[];
};

function parse(msg: Uint8Array): Response {
  if (msg.length < DNS_HEADER) throw new Error("short");
  const h = dnsHeader.fromBuffer(msg);
  let at = DNS_HEADER;
  let question: string | null = null;
  for (let k = 0; k < h.qdcount; k++) {
    const q = decodeName(msg, at);
    if (k === 0) question = q.name;
    at = q.next + 4;
  }
  const records = (count: number): Rr[] => {
    const out: Rr[] = [];
    for (let k = 0; k < count; k++) {
      const n = decodeName(msg, at);
      if (n.next + 10 > msg.length) throw new Error("short record");
      const r = dnsRecord.fromBuffer(msg.subarray(n.next, n.next + 10));
      const start = n.next + 10;
      if (start + r.length > msg.length) throw new Error("short record");
      if (r.class === DNS_IN)
        out.push({
          name: n.name,
          type: r.type,
          ttl: r.ttl,
          data: msg.subarray(start, start + r.length),
          at: start,
        });
      at = start + r.length;
    }
    return out;
  };
  const answers = records(h.ancount);
  const authority = records(h.nscount);
  return {
    id: h.id,
    flags: h.flags,
    rcode: h.flags & 15,
    question,
    answers,
    authority,
  };
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** How long a negative answer holds (RFC 2308): the SOA's TTL or its minimum, whichever is less, and at most ours. */
function negativeTtl(msg: Uint8Array, r: Response): number {
  const soa = r.authority.find((a) => a.type === DNS_SOA);
  if (soa === undefined) return NEGATIVE_TTL;
  try {
    const mname = decodeName(msg, soa.at);
    const rname = decodeName(msg, mname.next);
    const m = rname.next + 16;
    if (m + 4 > msg.length) return NEGATIVE_TTL;
    const minimum =
      ((msg[m] << 24) | (msg[m + 1] << 16) | (msg[m + 2] << 8) | msg[m + 3]) >>>
      0;
    return Math.min(NEGATIVE_TTL, soa.ttl, minimum);
  } catch {
    return NEGATIVE_TTL;
  }
}

/** The A records for `name` in a response, through the CNAMEs; a DnsError, with how long to believe it, when there are none. */
function answerOf(
  msg: Uint8Array,
  r: Response,
  name: string,
  server: number,
): DnsAnswer | DnsError {
  if (r.rcode === DNS_NXDOMAIN)
    return new DnsError(`${name}: Name or service not known`, "NXDOMAIN");
  let canonical = name;
  let ttl = Infinity;
  for (let hops = 0; hops < 16; hops++) {
    const cname = r.answers.find(
      (a) => a.type === DNS_CNAME && same(a.name, canonical),
    );
    if (cname === undefined) break;
    try {
      canonical = decodeName(msg, cname.at).name;
    } catch {
      break;
    }
    ttl = Math.min(ttl, cname.ttl);
  }
  const addresses: number[] = [];
  for (const a of r.answers) {
    if (a.type !== DNS_A || a.data.length !== 4 || !same(a.name, canonical))
      continue;
    addresses.push(
      ((a.data[0] << 24) | (a.data[1] << 16) | (a.data[2] << 8) | a.data[3]) >>>
        0,
    );
    ttl = Math.min(ttl, a.ttl);
  }
  if (!addresses.length)
    return new DnsError(
      `${name}: No address associated with hostname`,
      "NODATA",
    );
  return {
    name,
    canonical,
    addresses,
    ttl: ttl === Infinity ? 0 : ttl,
    server,
  };
}

/** Whether a message is the response to what was asked. */
const answers = (r: Response, id: number, name: string): boolean =>
  r.id === id &&
  (r.flags & DNS_QR) !== 0 &&
  r.question !== null &&
  same(r.question, name);

// ---------------------------------------------------------------- asking

/** One try with one server over UDP: its response, or null (no answer in time, or an error that says to ask another). */
async function askUdp(
  server: number,
  name: string,
  timeout: number,
): Promise<{ msg: Uint8Array; r: Response } | null> {
  const s = UdpSocket.bind();
  try {
    const id = crypto.getRandomValues(new Uint16Array(1))[0];
    await s.send(server, DNS_PORT, query(id, name));
    const until = timeNow() + timeout;
    for (;;) {
      const d = await s.receive(Math.max(0, until - timeNow()));
      if (d === null) return null;
      // Only the server's answer to this question (RFC 5452).
      if (d.from !== server || d.port !== DNS_PORT) continue;
      let r: Response;
      try {
        r = parse(d.data);
      } catch {
        continue;
      }
      if (!answers(r, id, name)) continue;
      return { msg: d.data, r };
    }
  } catch (e) {
    // No route, no ARP reply, port unreachable: another server, or the next round.
    if (e instanceof NetError) return null;
    throw e;
  } finally {
    s.close();
  }
}

/** The same over TCP (a truncated UDP answer): each message has a 2-byte length in front. */
async function askTcp(
  server: number,
  name: string,
  timeout: number,
): Promise<{ msg: Uint8Array; r: Response } | null> {
  let sock: TcpSocket | null = null;
  let finished = false;
  try {
    sock = await TcpSocket.connect(server, DNS_PORT, { timeout });
    const id = crypto.getRandomValues(new Uint16Array(1))[0];
    const q = query(id, name);
    await sock.write(
      concat(new Uint8Array([q.length >> 8, q.length & 255]), q),
    );
    let buf: Uint8Array = new Uint8Array(0);
    // A server that stops answering mid-way is dropped after the timeout too.
    const open = sock;
    void sleep(timeout).then(() => {
      if (!finished) open.abort("Connection timed out");
    });
    for (;;) {
      const b = await sock.read();
      if (b === null) break;
      buf = concat(buf, b);
      if (buf.length >= 2 && buf.length >= 2 + ((buf[0] << 8) | buf[1])) {
        const msg = buf.subarray(2, 2 + ((buf[0] << 8) | buf[1]));
        let r: Response;
        try {
          r = parse(msg);
        } catch {
          return null;
        }
        return answers(r, id, name) ? { msg, r } : null;
      }
    }
    return null;
  } catch (e) {
    if (e instanceof NetError) return null;
    throw e;
  } finally {
    finished = true;
    sock?.close();
  }
}

/**
 * The IPv4 addresses of `name` (a dotted address is its own answer).
 * Rejects with a DnsError when it doesn't exist, has none, or no server
 * answers.
 */
export async function lookup(name: string): Promise<DnsAnswer> {
  const literal = parseIp(name);
  if (literal !== null)
    return { name, canonical: name, addresses: [literal], ttl: 0, server: 0 };
  name = name.replace(/\.$/, "");
  if (name === "" || name.length > 253)
    throw new DnsError(`${name}: not a valid name`, "BADNAME");
  const key = name.toLowerCase();
  const known = hosts.get(key);
  if (known !== undefined)
    return { name, canonical: name, addresses: [known], ttl: 0, server: 0 };
  const hit = cache.get(key);
  if (hit !== undefined && hit.expires > timeNow()) {
    if (hit.answer instanceof DnsError) throw hit.answer;
    return hit.answer;
  }
  for (let round = 0; round < ROUNDS; round++) {
    for (const server of servers) {
      let got = await askUdp(server, name, TIMEOUT * (round + 1));
      if (got !== null && got.r.flags & DNS_TC)
        got = (await askTcp(server, name, TIMEOUT * 2)) ?? got;
      if (got === null) continue;
      // SERVFAIL, REFUSED, ...: the next server.
      if (got.r.rcode !== DNS_NOERROR && got.r.rcode !== DNS_NXDOMAIN) continue;
      const answer = answerOf(got.msg, got.r, name, server);
      const ttl =
        answer instanceof DnsError ? negativeTtl(got.msg, got.r) : answer.ttl;
      if (ttl > 0) remember(key, answer, ttl);
      if (answer instanceof DnsError) throw answer;
      return answer;
    }
  }
  throw new DnsError(
    `${name}: Temporary failure in name resolution (no answer from ${servers.map(formatIp).join(" or ")})`,
    "TIMEOUT",
  );
}

/** The first address of `name`. */
export async function resolve(name: string): Promise<number> {
  return (await lookup(name)).addresses[0];
}

/** What's cached, for the terminal: name, addresses, seconds left. */
export function dnsCache(): { name: string; answer: string; ttl: number }[] {
  const now = timeNow();
  const out: { name: string; answer: string; ttl: number }[] = [];
  for (const [name, e] of cache) {
    if (e.expires <= now) continue;
    out.push({
      name,
      answer:
        e.answer instanceof DnsError
          ? e.answer.code
          : e.answer.addresses.map(formatIp).join(" "),
      ttl: Math.round((e.expires - now) / 1000),
    });
  }
  return out;
}
