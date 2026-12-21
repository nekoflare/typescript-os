// NetBIOS's name and datagram services (RFC 1002), as a B node on every interface:
// how machines on a LAN know each other's names, as Windows 95's Network
// Neighborhood did, without a name server or a master browser.
//
// - Names: we answer queries for ours (the host name, upper case), as a workstation
//   and as a server, and node status queries; other names are found by asking the
//   LAN (a broadcast query) or from what was announced.
// - Browsing: while we serve files we send Host Announcements to \MAILSLOT\BROWSE
//   (more often at first, then every 12 minutes), and answer Announcement Requests
//   with one. What others announce is kept, as long as they keep announcing it: that
//   is the list of computers in Network Neighborhood.
//
// What comes from the network is checked, and only so many computers are kept.
import { print, timeNow } from "jsos:intrinsics";
import { useHostname } from "@/config";
import { realTime } from "@/globals";
import { formatIp, isIp6, sameSubnet, subnetBroadcast } from "@/net/addr";
import { allIfaces, udpBind, udpSend, watchIfaces } from "@/net/stack";
import type { Iface, UdpSource } from "@/net/stack";
import {
  BROWSE_ANNOUNCEMENT_REQUEST,
  BROWSE_HOST_ANNOUNCEMENT,
  BROWSE_MAILSLOT,
  DGM_DIRECT_GROUP,
  DGM_FIRST,
  DGM_HEADER,
  FLAGS_REPLY,
  In,
  NAME_ACTIVE,
  NAME_BROWSERS,
  NAME_MASTER,
  NAME_SERVER,
  NAME_WORKSTATION,
  NBDGM_PORT,
  NBNS_AUTHORITATIVE,
  NBNS_BROADCAST,
  NBNS_HEADER,
  NBNS_IN,
  NBNS_NB,
  NBNS_NBSTAT,
  NBNS_OPCODE,
  NBNS_PORT,
  NBNS_RCODE,
  NBNS_RECURSION,
  NBNS_RESPONSE,
  Out,
  SMB_HEADER,
  SMB_MAGIC,
  SMB_TRANSACTION,
  SV_TYPE_SERVER,
  SV_TYPE_WINDOWS,
  SV_TYPE_WORKSTATION,
  TRANS_MAILSLOT_WRITE,
  TRANS_REQUEST,
  WireError,
  block,
  bytesAt,
  dgmHeader,
  decodeName,
  encodeName,
  hostAnnouncement,
  latin1,
  message,
  nbAddress,
  nbnsHeader,
  nbnsQuestion,
  nbnsRecord,
  netbiosName,
  params,
  transRequest,
} from "./wire";

export const WORKGROUP = "WORKGROUP";
/** Computers kept, at the most. */
const COMPUTERS_MAX = 256;
/** How long a name we've found is believed (ms), and how long a query waits for an answer, and how often it's asked. */
const NAME_LIFETIME = 5 * 60 * 1000;
const QUERY_WAIT = 750;
const QUERY_TRIES = 3;
/** Announcements: the first ones a minute apart, doubling up to 12 minutes. A computer is forgotten after three of its periods without one. */
const ANNOUNCE_FIRST = 60 * 1000;
const ANNOUNCE_MAX = 12 * 60 * 1000;
/** An Announcement Request is answered within this long (ms), at random. */
const ANSWER_DELAY = 2000;
/** What we say we are, in announcements. */
const COMMENT = "TypeScriptOS";

/** A computer on the LAN, as it announced itself. */
export type Computer = {
  name: string;
  ip: number;
  comment: string;
  serves: boolean;
};

const computers = new Map<string, Computer & { until: number }>();
const names = new Map<string, { ip: number; until: number }>();
const watchers = new Set<() => void>();
const queries = new Map<
  number,
  { name: string; answer: (ip: number) => void }
>();
let started = false;
let serving = false;
let announceTimer: ReturnType<typeof setTimeout> | null = null;
let period = ANNOUNCE_FIRST;
let updates = 0;
let nextQuery = 1;

/** Our NetBIOS name. */
export const ourName = (): string => netbiosName(useHostname.getState().name);

/** Takes the name and datagram ports (once). */
export function startNetbios(): void {
  if (started) return;
  started = true;
  try {
    udpBind(NBNS_PORT, nameService);
    udpBind(NBDGM_PORT, datagramService);
  } catch (e) {
    print(`netbios: ${e instanceof Error ? e.message : String(e)}`);
  }
  // (A new name is announced at once, and so are we on an interface that has an address now.)
  useHostname.subscribe(() => {
    if (serving) restartAnnouncing();
  });
  watchIfaces({
    configured: () => {
      if (serving && announceTimer === null) restartAnnouncing();
    },
  });
}

/** The computers that were announced (ours aside), by name. */
export function knownComputers(): Computer[] {
  const now = timeNow();
  for (const [k, c] of computers) if (c.until < now) computers.delete(k);
  return [...computers.values()]
    .map(({ name, ip, comment, serves }) => ({ name, ip, comment, serves }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}
/** Calls `f` when the computers there are change; the function stops that. */
export function watchComputers(f: () => void): () => void {
  watchers.add(f);
  return () => watchers.delete(f);
}
function changed(): void {
  for (const w of watchers) w();
}

/** Whether we announce ourselves (we serve files). */
export function setServing(on: boolean): void {
  startNetbios();
  if (on === serving) return;
  serving = on;
  if (on) restartAnnouncing();
  else if (announceTimer !== null) {
    clearTimeout(announceTimer);
    announceTimer = null;
  }
}
function restartAnnouncing(): void {
  period = ANNOUNCE_FIRST;
  if (announceTimer !== null) clearTimeout(announceTimer);
  const tick = (): void => {
    // (With no address to say it from, nothing: until an interface has one. Nor on the scripted
    // session's virtual clock, whose network isn't real, and whose timers would never end.)
    if (liveIfaces().length === 0 || !realTime()) {
      announceTimer = null;
      return;
    }
    announce();
    period = Math.min(ANNOUNCE_MAX, period * 2);
    announceTimer = setTimeout(tick, period);
  };
  tick();
}

/** Asks every computer on the LAN to announce itself soon. */
export function askForAnnouncements(): void {
  startNetbios();
  const data = new Out(0, false)
    .u8(BROWSE_ANNOUNCEMENT_REQUEST)
    .u8(0)
    .str(ourName(), false)
    .done();
  for (const i of liveIfaces())
    void sendDatagram(i, WORKGROUP, NAME_BROWSERS, data).catch(() => {});
}

/** The address of a computer by its NetBIOS name (or its address, as text): from what we know, or by asking the LAN. Null: nobody answered. */
export async function resolveName(text: string): Promise<number | null> {
  startNetbios();
  const literal = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (literal !== null) {
    const o = literal.slice(1).map(Number);
    if (o.every((x) => x <= 255))
      return ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0;
  }
  const name = netbiosName(text);
  const now = timeNow();
  const known = names.get(name);
  if (known !== undefined && known.until > now) return known.ip;
  const c = computers.get(name);
  if (c !== undefined && c.until > now) return c.ip;
  for (let t = 0; t < QUERY_TRIES; t++) {
    const id = nextQuery++ & 0xffff;
    const got = new Promise<number | null>((resolve) => {
      queries.set(id, { name, answer: resolve });
      setTimeout(() => resolve(null), QUERY_WAIT);
    });
    const q = new Out(0, false)
      .bytes(
        nbnsHeader.toBuffer({
          id,
          flags: NBNS_RECURSION | NBNS_BROADCAST,
          questions: 1,
          answers: 0,
          authority: 0,
          additional: 0,
        }),
      )
      .bytes(encodeName(name, NAME_SERVER))
      .bytes(nbnsQuestion.toBuffer({ type: NBNS_NB, class: NBNS_IN }))
      .done();
    for (const i of liveIfaces())
      void udpSend(subnetBroadcast(i.ip, i.prefix), NBNS_PORT, NBNS_PORT, q, {
        iface: i,
      }).catch(() => {});
    const ip = await got;
    queries.delete(id);
    if (ip !== null) {
      names.set(name, { ip, until: timeNow() + NAME_LIFETIME });
      return ip;
    }
  }
  return null;
}

function liveIfaces(): Iface[] {
  return allIfaces().filter(
    (i) => i.ip !== 0 && i.nic.link && i.prefix > 0 && i.prefix < 31,
  );
}

// ------------------------------------------------------------ the name service

function nameService(data: Uint8Array, from: UdpSource): void {
  try {
    if (data.length < NBNS_HEADER || isIp6(from.src)) return;
    const h = nbnsHeader.fromBuffer(data);
    if ((h.flags & NBNS_OPCODE) >> 11 !== 0) return; // (Only queries; not registrations, releases, ...)
    if (h.flags & NBNS_RESPONSE)
      return answered(data, h.id, h.flags, h.answers);
    if (h.questions !== 1) return;
    const q = decodeName(data, NBNS_HEADER);
    if (q.end + 4 > data.length) return;
    const { type } = nbnsQuestion.fromBuffer(data.subarray(q.end, q.end + 4));
    const mine = q.name === ourName();
    if (
      type === NBNS_NB &&
      mine &&
      (q.suffix === NAME_WORKSTATION || q.suffix === NAME_SERVER) &&
      from.iface.ip !== 0
    ) {
      const answer = new Out(0, false)
        .bytes(
          nbnsHeader.toBuffer({
            id: h.id,
            flags: NBNS_RESPONSE | NBNS_AUTHORITATIVE | NBNS_RECURSION,
            questions: 0,
            answers: 1,
            authority: 0,
            additional: 0,
          }),
        )
        .bytes(encodeName(q.name, q.suffix))
        .bytes(
          nbnsRecord.toBuffer({
            type: NBNS_NB,
            class: NBNS_IN,
            ttl: 300,
            length: 6,
          }),
        )
        .bytes(nbAddress.toBuffer({ flags: 0, ip: from.iface.ip }))
        .done();
      void udpSend(from.src, NBNS_PORT, from.srcPort, answer, {
        iface: from.iface,
      }).catch(() => {});
    } else if (
      type === NBNS_NBSTAT &&
      (mine || q.name === "*") &&
      from.dst === from.iface.ip
    ) {
      // A node status: the names we have, and (unused) statistics.
      const ours: [string, number][] = [
        [ourName(), NAME_WORKSTATION],
        [ourName(), NAME_SERVER],
      ];
      const body = new Out(0, false).u8(ours.length);
      for (const [n, suffix] of ours)
        body
          .bytes(new TextEncoder().encode(n.padEnd(15, " ").slice(0, 15)))
          .u8(suffix)
          .bytes(new Uint8Array([NAME_ACTIVE >> 8, 0]));
      body.bytes(from.iface.nic.mac).zeros(40);
      const rdata = body.done();
      const answer = new Out(0, false)
        .bytes(
          nbnsHeader.toBuffer({
            id: h.id,
            flags: NBNS_RESPONSE | NBNS_AUTHORITATIVE,
            questions: 0,
            answers: 1,
            authority: 0,
            additional: 0,
          }),
        )
        .bytes(encodeName(q.name, q.suffix))
        .bytes(
          nbnsRecord.toBuffer({
            type: NBNS_NBSTAT,
            class: NBNS_IN,
            ttl: 0,
            length: rdata.length,
          }),
        )
        .bytes(rdata)
        .done();
      void udpSend(from.src, NBNS_PORT, from.srcPort, answer, {
        iface: from.iface,
      }).catch(() => {});
    }
  } catch (e) {
    if (!(e instanceof WireError)) throw e;
  }
}
function answered(
  data: Uint8Array,
  id: number,
  flags: number,
  answers: number,
): void {
  const q = queries.get(id);
  if (q === undefined || (flags & NBNS_RCODE) !== 0 || answers < 1) return;
  const a = decodeName(data, NBNS_HEADER);
  if (a.name !== q.name || a.end + 10 + 6 > data.length) return;
  const rr = nbnsRecord.fromBuffer(data.subarray(a.end, a.end + 10));
  if (rr.type !== NBNS_NB || rr.length < 6) return;
  const { ip } = nbAddress.fromBuffer(data.subarray(a.end + 10, a.end + 16));
  if (ip === 0) return;
  queries.delete(id);
  q.answer(ip);
}

// ------------------------------------------------------------ the datagram service

/** Sends a mailslot write to everybody on the interface's LAN, as datagrams to a group name. */
function sendDatagram(
  i: Iface,
  to: string,
  suffix: number,
  data: Uint8Array,
): Promise<void> {
  // An SMB TRANSACTION, a mailslot write: setup is the opcode, a priority and a class (2: unreliable).
  const setup = [TRANS_MAILSLOT_WRITE, 1, 2];
  const at = bytesAt(TRANS_REQUEST + 2 * setup.length);
  const bytes = new Out(at, false).str(BROWSE_MAILSLOT, false);
  const dataOffset = at + bytes.length;
  bytes.bytes(data);
  const words = new Out().bytes(
    transRequest.toBuffer({
      totalParameters: 0,
      totalData: data.length,
      maxParameters: 0,
      maxData: 0,
      maxSetup: 0,
      reserved1: 0,
      flags: 0,
      timeout: 0,
      reserved2: 0,
      parameterCount: 0,
      parameterOffset: dataOffset,
      dataCount: data.length,
      dataOffset,
      setupCount: setup.length,
      reserved3: 0,
    }),
  );
  for (const s of setup) words.u16(s);
  const smb = message(
    {
      protocol: SMB_MAGIC,
      command: SMB_TRANSACTION,
      status: 0,
      flags: 0,
      flags2: 0,
      pidHigh: 0,
      signature: new Uint8Array(8),
      reserved: 0,
      tid: 0,
      pidLow: 0,
      uid: 0,
      mid: 0,
    },
    [{ words: words.done(), bytes: bytes.done() }],
  );
  const body = new Out(0, false)
    .bytes(encodeName(ourName(), NAME_WORKSTATION))
    .bytes(encodeName(to, suffix))
    .bytes(smb)
    .done();
  const head = dgmHeader.toBuffer({
    type: DGM_DIRECT_GROUP,
    flags: DGM_FIRST,
    id: nextQuery++ & 0xffff,
    ip: i.ip,
    port: NBDGM_PORT,
    length: body.length,
    offset: 0,
  });
  const packet = new Uint8Array(head.length + body.length);
  packet.set(head);
  packet.set(body, head.length);
  return udpSend(
    subnetBroadcast(i.ip, i.prefix),
    NBDGM_PORT,
    NBDGM_PORT,
    packet,
    { iface: i },
  );
}

/** Says who we are, to everybody. */
function announce(): void {
  const name = new Uint8Array(16);
  name.set(new TextEncoder().encode(ourName()).subarray(0, 15));
  const data = new Out(0, false)
    .bytes(
      hostAnnouncement.toBuffer({
        opcode: BROWSE_HOST_ANNOUNCEMENT,
        updateCount: updates++ & 0xff,
        periodicity: period,
        name,
        versionMajor: 4,
        versionMinor: 0,
        serverType: SV_TYPE_WORKSTATION | SV_TYPE_SERVER | SV_TYPE_WINDOWS,
        browserMajor: 15,
        browserMinor: 1,
        signature: 0xaa55,
      }),
    )
    .str(COMMENT, false)
    .done();
  for (const i of liveIfaces())
    void sendDatagram(i, WORKGROUP, NAME_MASTER, data).catch(() => {});
}

function datagramService(data: Uint8Array, from: UdpSource): void {
  try {
    if (data.length < DGM_HEADER) return;
    const h = dgmHeader.fromBuffer(data);
    if (h.type !== DGM_DIRECT_GROUP && h.type !== 0x10 && h.type !== 0x12)
      return;
    // (Only whole datagrams: a browser's never are more.)
    if ((h.flags & 3) !== DGM_FIRST) return;
    const end = Math.min(data.length, DGM_HEADER + h.length);
    const src = decodeName(data, DGM_HEADER);
    const dst = decodeName(data, src.end);
    const smb = data.subarray(dst.end, end);
    if (
      smb.length < SMB_HEADER ||
      smb[0] !== 0xff ||
      smb[4] !== SMB_TRANSACTION ||
      smb[9] & FLAGS_REPLY
    )
      return;
    const b = block(smb, SMB_HEADER);
    const t = params(transRequest, b.words);
    if (t.setupCount < 1 || b.words.length < TRANS_REQUEST + 2) return;
    const slot = new In(b.bytes, b.bytesAt, false).str(false);
    if (slot.toUpperCase() !== BROWSE_MAILSLOT) return;
    if (t.dataOffset + t.dataCount > smb.length || t.dataCount < 1) return;
    const payload = smb.subarray(t.dataOffset, t.dataOffset + t.dataCount);
    // The computer is where the datagram came from, not where it says it is (that may be anywhere).
    const ip = from.src;
    if (isIp6(ip) || !sameSubnet(ip, from.iface.ip, from.iface.prefix)) return;
    if (
      payload[0] === BROWSE_HOST_ANNOUNCEMENT &&
      payload.length >= hostAnnouncement.size()
    )
      heard(payload, ip, src.name);
    else if (payload[0] === BROWSE_ANNOUNCEMENT_REQUEST && serving)
      setTimeout(announce, Math.random() * ANSWER_DELAY);
  } catch (e) {
    if (!(e instanceof WireError)) throw e;
  }
}
function heard(payload: Uint8Array, ip: number, sender: string): void {
  const a = hostAnnouncement.fromBuffer(payload);
  const name = netbiosName(
    latin1(a.name).replace(/\0.*$/, "").trim() || sender,
  );
  if (name === ourName()) return;
  const comment = new In(payload.subarray(hostAnnouncement.size()), 0, false)
    .str(false)
    .slice(0, 64);
  const lasts =
    3 * Math.min(Math.max(a.periodicity, ANNOUNCE_FIRST), ANNOUNCE_MAX) +
    60 * 1000;
  // (A server that stops: its type isn't a server's.)
  const serves = (a.serverType & SV_TYPE_SERVER) !== 0 && a.periodicity !== 0;
  const had = computers.get(name);
  if (!had && computers.size >= COMPUTERS_MAX) return;
  computers.set(name, { name, ip, comment, serves, until: timeNow() + lasts });
  names.set(name, { ip, until: timeNow() + NAME_LIFETIME });
  if (
    had === undefined ||
    had.ip !== ip ||
    had.comment !== comment ||
    had.serves !== serves
  ) {
    if (had === undefined) print(`netbios: ${name} is at ${formatIp(ip)}`);
    changed();
  }
}
