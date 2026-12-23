// RNDIS ([MS-RNDIS] v20130118): Microsoft's network functions over USB, as
// Windows' and Android's tethering and Linux's gadgets have them, QEMU's
// usb-net among them. A function is a control interface (CDC ACM's codes
// with a vendor protocol, or the Wireless Controller or Miscellaneous
// classes' RNDIS codes) and a data interface with a bulk endpoint each way,
// which a union or call management descriptor names, else the next one. It
// shares with CDC's functions what doesn't depend on the protocol
// (cdcnet.ts: the pipes, the Nic).
//
// Control messages go by SEND_ENCAPSULATED_COMMAND and come back by
// GET_ENCAPSULATED_RESPONSE (CDC 1.2 6.2.1, 6.2.2), one exchange at a time:
// a request, then reads until its completion comes (straight away, then
// every 10 ms while there's nothing, for at most 8 s: Windows'
// ControlTimeoutTimer), what else comes meanwhile handled as if it came
// unasked. A device says it has something with a notification
// (RESPONSE_AVAILABLE, or the 8-byte record some send instead), and it's
// read then. What it says unasked: the medium connected or disconnected
// (INDICATE_STATUS: the link; connected, its speed is asked for again), a
// keepalive (answered), that it halted (it's stopped). Every message's
// length is checked against what came and its type's fields before it's
// used.
//
// Starting ([MS-RNDIS] 3.1.3): the data interface's setting, INITIALIZE
// (version 1.0, transfers of up to 16 KiB from it; it says how many
// messages, how many bytes and at what alignment it takes in a transfer;
// only 802.3 adapters are taken), its permanent address (else its current
// one), the biggest frame, the link and its speed (what it doesn't say of
// these is assumed), and the packet filter: frames to it, broadcasts and
// multicasts. After 5 s with nothing from it (Windows'
// KeepAliveTimer), a KEEPALIVE; one that fails resets it (RESET), and the
// packet filter is set again if it says it lost it. Unbound, it's halted.
//
// Frames go in PACKET messages (a 44-byte header each) on the bulk pipes,
// several transfers queued each way: as many messages in a transfer as it
// takes and as have queued up, each but the last padded to its alignment.
// Those that come in are checked before they're used: each message's
// lengths and offsets lie within it and the transfer, its frame is an
// Ethernet frame's size, and one that's malformed ends the transfer's.
//
// Parts are derived from FreeBSD's and OpenBSD's (ISC: kernel/src/usb/NOTICES.md).
import { print, timeNow } from "jsos:intrinsics";
import type { Device, Driver, DriverInstance } from "@/hw/device";
import { hex } from "@/hw/io";
import { sleep, timer } from "@/hw/wait";
import {
  CLASS_COMM,
  ETH_FRAME,
  ETH_HEADER,
  FD_CALL_MANAGEMENT,
  FD_UNION,
  UsbNet,
  bindNet,
  dataSetting,
  functional,
  netQuirks,
  usableMac,
} from "./cdcnet";
import type { UsbDevice } from "@/usb/core";
import type { Interface } from "@/usb/descriptors";
import { UsbError } from "@/usb/hcd";

// Messages ([MS-RNDIS] 2.2), and the bit their completions have.
const PACKET_MSG = 0x00000001;
const INITIALIZE_MSG = 0x00000002;
const HALT_MSG = 0x00000003;
const QUERY_MSG = 0x00000004;
const SET_MSG = 0x00000005;
const RESET_MSG = 0x00000006;
const INDICATE_STATUS_MSG = 0x00000007;
const KEEPALIVE_MSG = 0x00000008;
/** Added to a request's type (not ORed: that would make it negative), its completion's. */
const COMPLETION = 0x80000000;
const NAMES: Record<number, string> = {
  [INITIALIZE_MSG]: "INITIALIZE",
  [QUERY_MSG]: "QUERY",
  [SET_MSG]: "SET",
  [RESET_MSG]: "RESET",
  [KEEPALIVE_MSG]: "KEEPALIVE",
};

// NDIS's statuses, OIDs, medium and packet filter bits.
const STATUS_SUCCESS = 0x00000000;
const STATUS_MEDIA_CONNECT = 0x4001000b;
const STATUS_MEDIA_DISCONNECT = 0x4001000c;
const OID_GEN_MAXIMUM_FRAME_SIZE = 0x00010106;
const OID_GEN_LINK_SPEED = 0x00010107;
const OID_GEN_CURRENT_PACKET_FILTER = 0x0001010e;
const OID_GEN_MEDIA_CONNECT_STATUS = 0x00010114;
const OID_802_3_PERMANENT_ADDRESS = 0x01010101;
const OID_802_3_CURRENT_ADDRESS = 0x01010102;
const MEDIUM_802_3 = 0x00000000;
const PACKET_TYPE_DIRECTED = 0x01;
const PACKET_TYPE_ALL_MULTICAST = 0x04;
const PACKET_TYPE_BROADCAST = 0x08;

// CDC 1.2 6.2.1, 6.2.2.
const SEND_ENCAPSULATED_COMMAND = 0x00;
const GET_ENCAPSULATED_RESPONSE = 0x01;

/** A PACKET message's header ([MS-RNDIS] 2.2.14): its data right after, at DataOffset 36. */
const PACKET_HEADER = 44;
/** What a transfer from the device may be at most, as INITIALIZE says (Windows' size), and what one to it is made at most. */
const MAX_TRANSFER = 16384;
/** The biggest frame taken in (FreeBSD's), and what OID_GEN_MAXIMUM_FRAME_SIZE is taken as at least. */
const MAX_FRAME = 2046;
const MIN_FRAME = 64;
/** What a response is read into. */
const RESPONSE = 1024;
/** How long a request's completion is waited for, read for how often, and how quiet the device may be before a keepalive (ms). */
const TIMEOUT_MS = 8000;
const REREAD_MS = 10;
const KEEPALIVE_MS = 5000;
/** How long the answer to a query it can do without is waited for (ms). */
const OPTIONAL_MS = 2000;
/** Transfers queued each way, at most. */
const DEPTH = 8;
/** Messages read after a notification, at most. */
const POLL_MAX = 16;

/** The shortest a message of each type from the device is, by its fields ([MS-RNDIS] 2.2). */
function minLength(type: number): number {
  switch (type) {
    case HALT_MSG:
    case KEEPALIVE_MSG:
      return 12;
    case INDICATE_STATUS_MSG:
      return 20;
    case COMPLETION + QUERY_MSG:
      return 24;
    // Through PacketAlignmentFactor (2.2.9 says 0x30, but lists 52 bytes).
    case COMPLETION + INITIALIZE_MSG:
      return 44;
    case COMPLETION + SET_MSG:
    case COMPLETION + RESET_MSG:
    case COMPLETION + KEEPALIVE_MSG:
      return 16;
    default:
      return 8;
  }
}

const view = (b: Uint8Array): DataView =>
  new DataView(b.buffer, b.byteOffset, b.length);

/** A completion's Status (a reset's has no RequestID before it). */
const statusOf = (m: DataView): number =>
  m.getUint32(m.getUint32(0, true) === COMPLETION + RESET_MSG ? 8 : 12, true);

const message = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

/**
 * The frames of the PACKET messages back to back in a transfer
 * ([MS-RNDIS] 2.2.14), each a copy. A tail shorter than a header is
 * padding. A message that's malformed (its lengths or offset not within it
 * or the transfer, DataOffset not a multiple of 4, its frame shorter than
 * an Ethernet header or longer than `largest`) ends the walk, as what
 * follows can't be found.
 */
export function parsePackets(
  b: Uint8Array,
  largest: number,
): { frames: Uint8Array[]; malformed: boolean } {
  const v = view(b);
  const frames: Uint8Array[] = [];
  for (let off = 0; b.length - off >= PACKET_HEADER;) {
    const length = v.getUint32(off + 4, true);
    // DataOffset counts from its own field.
    const dataOffset = v.getUint32(off + 8, true);
    const dataLength = v.getUint32(off + 12, true);
    if (
      v.getUint32(off, true) !== PACKET_MSG ||
      length < PACKET_HEADER ||
      length > b.length - off ||
      dataOffset % 4 !== 0 ||
      dataOffset > length - 8 ||
      dataLength > length - 8 - dataOffset ||
      dataLength < ETH_HEADER ||
      dataLength > largest
    )
      return { frames, malformed: true };
    const at = off + 8 + dataOffset;
    frames.push(b.slice(at, at + dataLength));
    off += length;
  }
  return { frames, malformed: false };
}

/**
 * A transfer of PACKET messages ([MS-RNDIS] 2.2.14) for the frames at the
 * front of `queue`, at most `most` of them and `room` bytes, which are
 * taken off it; each but the last is padded so that the next starts at a
 * multiple of `align` (its MessageLength counts the padding). Null
 * (nothing taken) if even the first doesn't fit.
 */
export function packPackets(
  queue: Uint8Array[],
  most: number,
  room: number,
  align: number,
): Uint8Array | null {
  const starts: number[] = [];
  let end = 0;
  while (starts.length < queue.length && starts.length < most) {
    const start = Math.ceil(end / align) * align;
    const next = start + PACKET_HEADER + queue[starts.length].length;
    if (next > room) break;
    starts.push(start);
    end = next;
  }
  if (starts.length === 0) return null;
  const b = new Uint8Array(end);
  const v = view(b);
  const frames = queue.splice(0, starts.length);
  for (let i = 0; i < frames.length; i++) {
    const s = starts[i];
    v.setUint32(s, PACKET_MSG, true);
    v.setUint32(s + 4, (i + 1 < starts.length ? starts[i + 1] : end) - s, true);
    v.setUint32(s + 8, PACKET_HEADER - 8, true);
    v.setUint32(s + 12, frames[i].length, true);
    b.set(frames[i], s + PACKET_HEADER);
  }
  return b;
}

class Rndis extends UsbNet {
  private nextId = 1;
  /** What a transfer to it may hold: messages, bytes, and their alignment. */
  private maxPackets = 1;
  private maxTransfer = PACKET_HEADER + 60;
  private align = 1;
  /** When it last said anything (a transfer in, a message), for keepalives. */
  private heard = 0;
  /** Exchanges on the control channel, one after another, and how many are queued or under way. */
  private channel: Promise<unknown> = Promise.resolve();
  private busy = 0;
  /** A read for what a notification said there is, queued. */
  private polling = false;
  /** The link's speed is being asked for, as the medium was connected. */
  private asking = false;
  /** A keepalive of the device's to answer (its RequestID). */
  private answering: number | null = null;
  private keepalive: { cancel(): void } | null = null;
  /** It said it halted (it isn't halted again). */
  private deviceHalted = false;
  /** Transfers in that had a malformed message. */
  private malformed = 0;

  constructor(
    dev: Device,
    usb: UsbDevice,
    control: Interface,
    data: Interface,
    dataNode: Device,
    /** The data interface's setting with the bulk endpoints. */
    private readonly setting: Interface,
  ) {
    super("rndis", dev, usb, control, data, dataNode, "RNDIS");
  }

  protected async setUp(): Promise<void> {
    await this.useData(this.setting);
    // Version 1.0, as Windows sends it, and transfers of up to 16 KiB from it ([MS-RNDIS] 2.2.2).
    const init = new Uint8Array(12);
    const iv = view(init);
    iv.setUint32(0, 1, true);
    iv.setUint32(8, MAX_TRANSFER, true);
    const c = await this.request(INITIALIZE_MSG, init);
    if (statusOf(c) !== STATUS_SUCCESS)
      throw new Error(`INITIALIZE failed (status ${hex(statusOf(c), 8)})`);
    if (c.getUint32(28, true) !== MEDIUM_802_3)
      throw new Error(`its medium is ${c.getUint32(28, true)}, not 802.3`);
    const transfer = c.getUint32(36, true);
    if (transfer < PACKET_HEADER + 60)
      throw new Error(`it takes transfers of ${transfer} bytes at most`);
    this.maxPackets = Math.max(1, c.getUint32(32, true));
    this.maxTransfer = Math.min(transfer, MAX_TRANSFER);
    const factor = c.getUint32(40, true);
    this.align = factor > 7 ? 1 : 1 << factor;
    const mac =
      (await this.address(OID_802_3_PERMANENT_ADDRESS)) ??
      (await this.address(OID_802_3_CURRENT_ADDRESS));
    if (mac === null) throw new Error("it has no station address");
    this.mac = mac;
    // The biggest payload (an Ethernet header besides), within what's taken in and what a transfer to it holds.
    const payload = await this.queryNumber(OID_GEN_MAXIMUM_FRAME_SIZE);
    let frame = ETH_FRAME;
    if (payload !== null)
      frame =
        payload > MAX_FRAME - ETH_HEADER
          ? MAX_FRAME
          : Math.max(payload + ETH_HEADER, MIN_FRAME);
    this.txLimit = Math.min(frame, this.maxTransfer - PACKET_HEADER);
    this.rxLimit = MAX_FRAME;
    this.rxSize = MAX_TRANSFER;
    this.rxDepth = this.txDepth = DEPTH;
    // The link: 0 is connected; without an answer it's taken to be (phones have no medium to lose).
    const media = await this.queryNumber(OID_GEN_MEDIA_CONNECT_STATUS);
    this.setLink(media === null || media === 0);
    if (this.up) await this.askSpeed();
    // Frames to it, and broadcasts: then it moves data (RNDIS_DATA_INITIALIZED, 3.1.3).
    if (!(await this.setFilter()))
      throw new Error("it refused the packet filter");
    this.heard = timeNow();
  }

  protected running(): void {
    void this.keepAlive();
  }

  protected halted(): void {
    this.keepalive?.cancel();
    if (this.deviceHalted || this.usb.gone) return;
    const halt = this.header(HALT_MSG, 12, this.id());
    void this.exclusive(() => this.send(halt)).catch(() => {});
  }

  protected unwrap(data: Uint8Array): void {
    this.heard = timeNow();
    const r = parsePackets(data, this.rxLimit);
    if (r.malformed) this.malformed++;
    for (const f of r.frames) this.deliver(f);
  }

  protected wrap(
    queue: Uint8Array[],
  ): { data: Uint8Array; zeroPacket: boolean } | null {
    const b = packPackets(queue, this.maxPackets, this.maxTransfer, this.align);
    return b === null ? null : { data: b, zeroPacket: true };
  }

  protected notified(data: Uint8Array): void {
    if (data.length > 0) this.poll();
  }

  protected details(): string {
    return this.malformed > 0
      ? `, ${this.malformed} malformed transfer${this.malformed === 1 ? "" : "s"}`
      : "";
  }

  // ---- the control channel

  /** The next RequestID: never 0 ([MS-RNDIS] 2.2.2). */
  private id(): number {
    const id = this.nextId;
    this.nextId = id >= 0xffffffff ? 1 : id + 1;
    return id;
  }

  /** A message of `length` bytes, its type, length and RequestID (or Reserved) filled in. */
  private header(type: number, length: number, id: number): Uint8Array {
    const b = new Uint8Array(length);
    const v = view(b);
    v.setUint32(0, type, true);
    v.setUint32(4, length, true);
    v.setUint32(8, id, true);
    return b;
  }

  /** Runs `f` once the exchanges before it are done. */
  private exclusive<T>(f: () => Promise<T>): Promise<T> {
    this.busy++;
    const run = this.channel.then(f).finally(() => {
      this.busy--;
    });
    this.channel = run.catch(() => undefined);
    return run;
  }

  private send(msg: Uint8Array): Promise<void> {
    return this.classOut(SEND_ENCAPSULATED_COMMAND, 0, msg);
  }

  /** A message from the device, if there's one ("malformed": one that's shorter than its type's fields, or than it says). */
  private async read(): Promise<DataView | "malformed" | null> {
    let b: Uint8Array;
    try {
      b = await this.classIn(GET_ENCAPSULATED_RESPONSE, 0, RESPONSE);
    } catch (e) {
      if (
        !(e instanceof UsbError) ||
        e.status === "gone" ||
        this.usb.gone ||
        this.stopped
      )
        throw e;
      return null;
    }
    if (b.length < 8) return null;
    const v = view(b);
    const length = v.getUint32(4, true);
    this.heard = timeNow();
    if (length > b.length || length < minLength(v.getUint32(0, true)))
      return "malformed";
    return new DataView(b.buffer, b.byteOffset, length);
  }

  /**
   * A request of `type`, with `fields` after its header ([MS-RNDIS] 3.1.5):
   * its completion, whatever its status. A reset's has no RequestID, and is
   * known by its type. Throws if none comes within `ms`, whatever else does.
   */
  private request(
    type: number,
    fields = new Uint8Array(0),
    ms = TIMEOUT_MS,
  ): Promise<DataView> {
    return this.exclusive(async () => {
      const id = type === RESET_MSG ? 0 : this.id();
      const msg = this.header(type, 12 + fields.length, id);
      msg.set(fields, 12);
      await this.send(msg);
      const until = timeNow() + ms;
      for (;;) {
        const m = await this.read();
        if (this.stopped) throw new Error("it stopped");
        if (m !== null && m !== "malformed") {
          if (
            m.getUint32(0, true) === COMPLETION + type &&
            (type === RESET_MSG || m.getUint32(8, true) === id)
          )
            return m;
          this.unasked(m);
        }
        if (timeNow() >= until)
          throw new Error(`no answer to ${NAMES[type] ?? hex(type)}`);
        if (m === null) await sleep(REREAD_MS);
      }
    });
  }

  /** A notification said there's something to read: it's read once what's under way is done, until there's nothing. */
  private poll(): void {
    if (this.polling || this.stopped) return;
    this.polling = true;
    void this.exclusive(async () => {
      this.polling = false;
      for (let n = 0; n < POLL_MAX && !this.stopped; n++) {
        const m = await this.read();
        if (m === null) return;
        if (m !== "malformed") this.unasked(m);
      }
    }).catch(() => {});
  }

  /** What the device says unasked ([MS-RNDIS] 2.2.7, 3.1.5.7, 3.1.5.9). */
  private unasked(m: DataView): void {
    switch (m.getUint32(0, true)) {
      case INDICATE_STATUS_MSG: {
        const status = m.getUint32(8, true);
        if (status === STATUS_MEDIA_CONNECT) {
          this.setLink(true);
          // Its speed may be another now. (Not awaited: this may be in an exchange, which the query waits for.)
          if (!this.asking) {
            this.asking = true;
            void this.askSpeed()
              .catch(() => {})
              .finally(() => {
                this.asking = false;
              });
          }
        } else if (status === STATUS_MEDIA_DISCONNECT) this.setLink(false);
        break;
      }
      case KEEPALIVE_MSG:
        this.answer(m.getUint32(8, true));
        break;
      case HALT_MSG:
        this.deviceHalted = true;
        this.fail(new Error("it halted"));
        break;
    }
  }

  /** Answers a keepalive of the device's, once what's under way is done (one answer pending at most: the latest). */
  private answer(id: number): void {
    const pending = this.answering !== null;
    this.answering = id;
    if (pending) return;
    void this.exclusive(async () => {
      const msg = this.header(
        COMPLETION + KEEPALIVE_MSG,
        16,
        this.answering ?? id,
      );
      this.answering = null;
      view(msg).setUint32(12, STATUS_SUCCESS, true);
      await this.send(msg);
    }).catch(() => {});
  }

  /**
   * QUERY ([MS-RNDIS] 2.2.4, 2.2.10): the answer's data, if it succeeded and
   * its data lies within it. Null too if the device stalls it or doesn't
   * answer within `ms`; throws only if it's gone or stopped.
   */
  private async query(oid: number, ms: number): Promise<Uint8Array | null> {
    const fields = new Uint8Array(16);
    view(fields).setUint32(0, oid, true);
    let m: DataView;
    try {
      m = await this.request(QUERY_MSG, fields, ms);
    } catch (e) {
      if (
        this.stopped ||
        this.usb.gone ||
        (e instanceof UsbError && e.status === "gone")
      )
        throw e;
      return null;
    }
    if (statusOf(m) !== STATUS_SUCCESS) return null;
    // InformationBufferOffset counts from RequestID.
    const length = m.getUint32(16, true);
    const offset = m.getUint32(20, true);
    if (offset > m.byteLength - 8 || length > m.byteLength - 8 - offset)
      return null;
    return new Uint8Array(m.buffer, m.byteOffset + 8 + offset, length).slice();
  }

  /** A number it can do without. */
  private async queryNumber(oid: number): Promise<number | null> {
    const d = await this.query(oid, OPTIONAL_MS);
    return d !== null && d.length >= 4 ? view(d).getUint32(0, true) : null;
  }

  /** Asks for the link's speed, in 100 b/s (the link may go down meanwhile). */
  private async askSpeed(): Promise<void> {
    const speed = await this.queryNumber(OID_GEN_LINK_SPEED);
    if (speed !== null && !this.stopped)
      this.setLink(this.up, speed * 100, speed * 100);
  }

  /** An address OID's answer, if it's 6 bytes of a station's address. */
  private async address(oid: number): Promise<Uint8Array | null> {
    const d = await this.query(oid, TIMEOUT_MS);
    return d !== null && d.length === 6 && usableMac(d) ? d : null;
  }

  /** SET ([MS-RNDIS] 2.2.5), its data right after the fields: whether it succeeded. */
  private async set(oid: number, data: Uint8Array): Promise<boolean> {
    const fields = new Uint8Array(16 + data.length);
    const v = view(fields);
    v.setUint32(0, oid, true);
    v.setUint32(4, data.length, true);
    // InformationBufferOffset, from RequestID.
    v.setUint32(8, data.length > 0 ? 20 : 0, true);
    fields.set(data, 16);
    return statusOf(await this.request(SET_MSG, fields)) === STATUS_SUCCESS;
  }

  private setFilter(): Promise<boolean> {
    const d = new Uint8Array(4);
    view(d).setUint32(
      0,
      PACKET_TYPE_DIRECTED | PACKET_TYPE_ALL_MULTICAST | PACKET_TYPE_BROADCAST,
      true,
    );
    return this.set(OID_GEN_CURRENT_PACKET_FILTER, d);
  }

  /**
   * Windows' KeepAliveTimer ([MS-RNDIS] 3.1.2, 3.1.6): a KEEPALIVE once the
   * device has said nothing for KEEPALIVE_MS, unless an exchange is under
   * way; one that fails, or isn't a success, resets it (3.1.5.4).
   */
  private async keepAlive(): Promise<void> {
    let wait = KEEPALIVE_MS;
    while (!this.stopped) {
      const t = timer(wait);
      this.keepalive = t;
      await t.done;
      this.keepalive = null;
      if (this.stopped) return;
      const quiet = timeNow() - this.heard;
      wait = quiet < KEEPALIVE_MS ? KEEPALIVE_MS - quiet : KEEPALIVE_MS;
      if (quiet < KEEPALIVE_MS || this.busy > 0) continue;
      let ok = false;
      try {
        ok = statusOf(await this.request(KEEPALIVE_MSG)) === STATUS_SUCCESS;
      } catch {
        if (this.stopped || this.usb.gone) return;
      }
      if (!ok) await this.reset();
    }
  }

  /** RESET ([MS-RNDIS] 2.2.6, 3.1.5.5): the packet filter set again if it says it lost it (AddressingReset). */
  private async reset(): Promise<void> {
    print(`rndis ${this.dev.name}: its keepalive failed; resetting it`);
    try {
      const m = await this.request(RESET_MSG);
      if (statusOf(m) !== STATUS_SUCCESS)
        throw new Error(`status ${hex(statusOf(m), 8)}`);
      if (m.getUint32(12, true) === 1 && !(await this.setFilter()))
        throw new Error("it refused the packet filter after");
    } catch (e) {
      if (!this.stopped && !this.usb.gone)
        print(`rndis ${this.dev.name}: resetting it: ${message(e)}`);
    }
  }
}

/** RNDIS control interfaces' class, subclass and protocol, as FreeBSD's and OpenBSD's match them. */
const CODES: readonly [number, number, number][] = [
  [CLASS_COMM, 0x02, 0xff], // CDC ACM, a vendor's protocol
  [0xe0, 0x01, 0x03], // Wireless Controller, RF, RNDIS
  [0xef, 0x01, 0x01], // Miscellaneous, Sync, ActiveSync
  [0xef, 0x04, 0x01], // Miscellaneous, RNDIS, Ethernet
  [0xef, 0xef, 0x03], // Novatel's
];

/** The number of an RNDIS function's data interface: the union descriptor's, the call management descriptor's, else the next one. */
function dataInterfaceOf(control: Interface): number | null {
  const fd =
    functional(control, FD_UNION, 5) ??
    functional(control, FD_CALL_MANAGEMENT, 5);
  const n = fd !== null ? fd[4] : control.number + 1;
  return n === control.number || n > 0xff ? null : n;
}

export const rndisDriver: Driver = {
  name: "rndis",
  matches: CODES.map(([cls, subclass, protocol]) => ({
    usb: { class: cls, subclass, protocol },
  })),
  about: {
    title: "USB Ethernet Adapter (RNDIS)",
    manufacturer: "(Standard USB network adapters)",
    class: "Net",
  },
  probe(dev): DriverInstance | null {
    const link = dev.usb;
    if (link === null || link.interface === null) return null;
    const { device: usb, interface: control } = link;
    if (netQuirks(usb).has("norndis")) return null;
    const number = dataInterfaceOf(control);
    if (number === null) return null;
    const setting = dataSetting(usb, number);
    const data = usb.interfaces().find((i) => i.number === number);
    const dataNode = usb.interfaceNode(number);
    if (setting === null || data === undefined || dataNode === null)
      return null;
    return bindNet(
      rndisDriver,
      new Rndis(dev, usb, control, data, dataNode, setting),
    );
  },
};
