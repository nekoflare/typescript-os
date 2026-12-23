// Network interface cards, whatever their driver: the one thing the network
// stack (stack.ts) knows of the hardware, after Linux's net_device. A NIC
// driver (drivers/e1000/e1000.ts) moves Ethernet frames and nothing more: it adds a
// Nic for each card it starts, with how to transmit, and hands it every
// frame the card receives and every change of the link. The stack (or
// anything else: a packet capture, a bridge) watches NICs come and go
// with onNic, and takes their frames with nic.onFrame.
//
//   const nic = addNic(dev, { mac, describe: () => "Intel 82540EM", transmit: (f) => txRing.push(f) });
//   nic.setLink(true, "1000 Mb/s full duplex");
//   nic.received(frame);   // from the interrupt handler
//
// Frames are whole Ethernet frames without the FCS (the card adds and
// checks it): destination MAC, source MAC, EtherType, payload. Short ones
// are padded to the 60-byte minimum here.
//
// A card that offloads says so (NicOps.offloads). Then a frame going out
// may come with an Offload: its TCP or UDP checksum for the card to work
// out (the field holding the pseudo-header's sum, as RFC 1071 adds it, not
// complemented), and, for a card that does TCP segmentation (TSO), may be
// a TCP segment of up to 64 KiB, which the card cuts into segments of the
// MSS the Offload says, each with its headers; a frame coming in may come
// verified, its checksum checked by the card (and, from a card that puts
// segments together, may be over the MTU). A checksum asked of a card
// without is finished here; segmentation is asked only of cards that do it.
//
// Drivers run in agents of their own (hw/agent.ts): there, a card added is
// added in agent 0 too (which names it), and frames, the link and drops go
// there as news; what agent 0 sends comes back the same way.
import { deviceAt, root } from "@/hw/device";
import type { Device } from "@/hw/device";
import { askNow, handle, isDriverAgent, onAgentEnded, tell } from "@/hw/link";
import { sleep } from "@/hw/wait";

/**
 * What's asked of the card for a frame: its transport checksum, from
 * csumStart (a byte of the frame) to its end, put at csumStart +
 * csumOffset; UDP's, where a sum of 0 goes as FFFFh (0 is none). `tso`:
 * it's a TCP segment (over IPv6: `ip6`) to cut into segments of `mss` bytes
 * of data, after `headerLength` bytes of headers (Ethernet, IP, TCP).
 */
export type Offload = {
  csumStart: number;
  csumOffset: number;
  udp?: boolean;
  tso?: { mss: number; headerLength: number; ip6: boolean };
};

/** What a card does for the stack: transport checksums, TCP segmentation (with them) over IPv4 and over IPv6. */
export type Offloads = { checksum: boolean; tso: boolean; tso6: boolean };
const NO_OFFLOADS: Offloads = { checksum: false, tso: false, tso6: false };

/** The most a frame cut into segments by the card may be: an IP packet's 64 KiB and its Ethernet header. */
export const TSO_MAX_FRAME = 65535 + 14;

/** What a NIC driver gives for each card. */
export type NicOps = {
  /** Its MAC address (6 bytes). */
  mac: Uint8Array;
  /** The largest payload a frame may carry (1500 unless the card does jumbo frames). */
  mtu?: number;
  /** What it does itself (default: nothing). */
  offloads?: Offloads;
  /**
   * Queues a frame (at least 60 bytes, no FCS) to go out, with what's
   * offloaded (only what `offloads` says). False if it couldn't (its ring
   * is full, the link is down): the frame is dropped.
   */
  transmit(frame: Uint8Array, offload?: Offload): boolean;
  /**
   * Has the card take frames to these multicast addresses, and to no others
   * that it can tell from them. A driver without it hands over all of them.
   */
  multicast?(groups: Uint8Array[]): void;
  /** What the card is: "Intel 82540EM Gigabit Ethernet". */
  describe(): string;
};

export type NicStats = {
  rxPackets: number;
  rxBytes: number;
  txPackets: number;
  txBytes: number;
  /** Frames the card had no room for, or nobody took. */
  rxDropped: number;
  /** Frames transmit() refused. */
  txDropped: number;
};

export class Nic {
  readonly mtu: number;
  readonly offloads: Offloads;
  readonly stats: NicStats = {
    rxPackets: 0,
    rxBytes: 0,
    txPackets: 0,
    txBytes: 0,
    rxDropped: 0,
    txDropped: 0,
  };
  /** Whether the link is up, and at what speed ("1000 Mb/s full duplex"). */
  link = false;
  speed = "";
  /** Who takes received frames (the stack), and whether the card checked their checksums. Frames with nobody to take them count as dropped. */
  onFrame: ((frame: Uint8Array, verified: boolean) => void) | null = null;
  /** Told when the link goes up or down. */
  onLink: ((up: boolean) => void) | null = null;
  /** Told when the card asks for the addresses on it to be announced (a virtual machine moved). */
  onAnnounce: (() => void) | null = null;

  constructor(
    /** "eth0". */
    readonly name: string,
    /** The device its driver is bound to. */
    readonly device: Device,
    private readonly ops: NicOps,
  ) {
    if (ops.mac.length !== 6)
      throw new Error(`a MAC address is 6 bytes, not ${ops.mac.length}`);
    this.mtu = ops.mtu ?? 1500;
    this.offloads = ops.offloads ?? NO_OFFLOADS;
  }

  get mac(): Uint8Array {
    return this.ops.mac;
  }

  /**
   * The link's speed in bits a second, as `speed` has it: "1000 Mb/s full
   * duplex", "2.5 Gb/s", "57,600 bps", the way down's of "50 Mb/s down,
   * 10 Mb/s up" (0: it's down, or its speed isn't known).
   */
  get bitRate(): number {
    const m = /^([\d,.]+) (k|M|G)?b(?:\/s|ps)/.exec(this.speed);
    if (m === null) return 0;
    const unit =
      m[2] === "G" ? 1e9 : m[2] === "M" ? 1e6 : m[2] === "k" ? 1e3 : 1;
    return Math.round((parseFloat(m[1].replace(/,/g, "")) || 0) * unit);
  }

  describe(): string {
    return this.ops.describe();
  }

  /** The multicast addresses whose frames are wanted, from now on. */
  multicast(groups: Uint8Array[]): void {
    this.ops.multicast?.(groups);
  }

  /** Sends a frame (padded to 60 bytes), the card working out its checksum if `offload` says so. Whether the driver took it. */
  send(frame: Uint8Array, offload?: Offload): boolean {
    const tso = offload?.tso;
    if (
      tso !== undefined &&
      !(tso.ip6 ? this.offloads.tso6 : this.offloads.tso)
    )
      throw new RangeError(`${this.name}: its card doesn't do TSO`);
    if (frame.length > (tso !== undefined ? TSO_MAX_FRAME : this.mtu + 14))
      throw new RangeError(
        `${this.name}: a ${frame.length}-byte frame is over the MTU (${this.mtu})`,
      );
    if (frame.length < 60) {
      const padded = new Uint8Array(60);
      padded.set(frame);
      frame = padded;
    }
    if (offload !== undefined && !this.offloads.checksum) {
      finishChecksum(frame, offload);
      offload = undefined;
    }
    if (!this.link || !this.ops.transmit(frame, offload)) {
      this.stats.txDropped++;
      return false;
    }
    this.stats.txPackets++;
    this.stats.txBytes += frame.length;
    return true;
  }

  // ---- for the driver

  /** A frame the card received (the driver's to give away: it isn't reused); `verified`: the card checked its TCP or UDP checksum. */
  received(frame: Uint8Array, verified = false): void {
    const take = this.onFrame;
    if (take === null) {
      this.stats.rxDropped++;
      return;
    }
    this.stats.rxPackets++;
    this.stats.rxBytes += frame.length;
    take(frame, verified);
  }

  /** The link went up (at `speed`) or down, or its speed is another. */
  setLink(up: boolean, speed = ""): void {
    const changed = up !== this.link;
    const before = this.speed;
    this.link = up;
    this.speed = up ? speed : "";
    if (changed) this.onLink?.(up);
    // (onLink is of the link alone; agent 0's Nic has the speed too.)
    else if (this.remote !== 0 && this.speed !== before)
      tell(0, "nic.link", this.remote, up, this.speed);
  }

  /**
   * The card asks for the interface to be announced to the network
   * (virtio's after a virtual machine migrated): the stack sends a
   * gratuitous ARP, so switches and neighbours learn where it is now.
   */
  announce(): void {
    if (this.onAnnounce !== null) this.onAnnounce();
  }

  /** Frames the card dropped itself (no receive descriptors left). */
  droppedByCard(n: number): void {
    this.stats.rxDropped += n;
    if (this.remote !== 0) tell(0, "nic.dropped", this.remote, n);
  }

  /** In a driver's agent: its number there, by which agent 0 knows it (0: it's here). */
  remote = 0;
}

type Watcher = { added: (nic: Nic) => void; removed: (nic: Nic) => void };

const nics: Nic[] = [];
const watchers: Watcher[] = [];

/** The NICs there are, in the order they came. */
export function allNics(): readonly Nic[] {
  return nics;
}

/** A NIC by name ("eth0"), or null. */
export function findNic(name: string): Nic | null {
  return nics.find((n) => n.name === name) ?? null;
}

/** Adds a card (from its driver, once it's ready to send): eth0, eth1, ... in that order. */
export function addNic(device: Device, ops: NicOps): Nic {
  if (isDriverAgent()) return addRemote(device, ops);
  let i = 0;
  while (nics.some((n) => n.name === `eth${i}`)) i++;
  const nic = new Nic(`eth${i}`, device, ops);
  nics.push(nic);
  for (const w of watchers) w.added(nic);
  return nic;
}

/** Takes a card away (its driver is going): watchers are told first. */
export function removeNic(nic: Nic): void {
  if (nic.remote !== 0) {
    tell(0, "nic.remove", nic.remote);
    remoteNics.delete(nic.remote);
    return;
  }
  const i = nics.indexOf(nic);
  if (i < 0) return;
  nics.splice(i, 1);
  nic.setLink(false);
  for (const w of watchers) w.removed(nic);
  nic.onFrame = null;
  nic.onLink = null;
  nic.onAnnounce = null;
}

/** Calls `added` with every NIC there is and every one that comes, `removed` with every one that goes. */
export function onNic(
  added: (nic: Nic) => void,
  removed: (nic: Nic) => void,
): void {
  watchers.push({ added, removed });
  for (const n of nics) added(n);
}

/**
 * Puts the checksum `o` asks for in `frame` (its field holding the
 * pseudo-header's sum): what a card that offloads does. False if `o` is
 * outside the frame.
 */
export function finishChecksum(frame: Uint8Array, o: Offload): boolean {
  const at = o.csumStart + o.csumOffset;
  if (o.csumStart < 0 || at + 2 > frame.length) return false;
  let sum = 0;
  const n = frame.length;
  let i = o.csumStart;
  for (; i + 1 < n; i += 2) sum += (frame[i] << 8) | frame[i + 1];
  if (i < n) sum += frame[i] << 8;
  while (sum > 0xffff) sum = (sum & 0xffff) + (sum >>> 16);
  let c = ~sum & 0xffff;
  if (c === 0 && o.udp === true) c = 0xffff;
  frame[at] = c >>> 8;
  frame[at + 1] = c & 0xff;
  return true;
}

/** "52:54:00:12:34:56". */
export function formatMac(mac: Uint8Array): string {
  let s = "";
  for (let i = 0; i < mac.length; i++)
    s += (i ? ":" : "") + (mac[i] < 16 ? "0" : "") + mac[i].toString(16);
  return s;
}

// ---------------------------------------------------------------- drivers' agents

let lastRemote = 0;
/** In a driver's agent: its cards, by their numbers. */
const remoteNics = new Map<number, Nic>();

function addRemote(device: Device, ops: NicOps): Nic {
  const id = ++lastRemote;
  const name = askNow(0, "nic.add", [
    id,
    device.path(),
    ops.mac,
    ops.mtu ?? 1500,
    ops.describe(),
    ops.offloads ?? NO_OFFLOADS,
  ]) as string;
  const nic = new Nic(name, device, ops);
  nic.remote = id;
  nic.onFrame = (frame, verified) =>
    void tell(0, "nic.rx", id, frame, verified);
  nic.onLink = (up) => void tell(0, "nic.link", id, up, nic.speed);
  nic.onAnnounce = () => void tell(0, "nic.announce", id);
  remoteNics.set(id, nic);
  return nic;
}

handle(
  "nic.multicast",
  (_from, id: number, groups: Uint8Array[]) =>
    void remoteNics.get(id)?.multicast(groups),
);
handle(
  "nic.tx",
  (_from, id: number, frame: Uint8Array, offload: Offload | undefined) => {
    const nic = remoteNics.get(id);
    if (nic !== undefined && !nic.send(frame, offload))
      refused(id, frame.length);
  },
);
/** Frames cards refused that agent 0, which counted them as sent, is still to be told of: how many, and their bytes, by card. */
const refusals = new Map<number, { frames: number; bytes: number }>();
function refused(id: number, bytes: number): void {
  const r = refusals.get(id);
  if (r !== undefined) {
    r.frames++;
    r.bytes += bytes;
    return;
  }
  const first = { frames: 1, bytes };
  refusals.set(id, first);
  // (They come many at a time: once a turn of the event loop.)
  void sleep(0).then(() => {
    refusals.delete(id);
    tell(0, "nic.refused", id, first.frames, first.bytes);
  });
}

/** Agent 0: the cards drivers' agents have, by agent and number. */
const fromAgents = new Map<string, Nic>();
const at = (from: number, id: number): Nic | undefined =>
  fromAgents.get(`${from}:${id}`);

handle(
  "nic.add",
  (
    from,
    id: number,
    path: string,
    mac: Uint8Array,
    mtu: number,
    what: string,
    offloads: Offloads,
  ) => {
    const nic = addNic(deviceAt(path) ?? root, {
      mac,
      mtu,
      offloads,
      describe: () => what,
      transmit: (frame, offload) => tell(from, "nic.tx", id, frame, offload),
      multicast: (groups) => void tell(from, "nic.multicast", id, groups),
    });
    fromAgents.set(`${from}:${id}`, nic);
    return nic.name;
  },
);
handle("nic.rx", (from, id: number, frame: Uint8Array, verified: boolean) =>
  at(from, id)?.received(frame, verified),
);
handle("nic.link", (from, id: number, up: boolean, speed: string) =>
  at(from, id)?.setLink(up, speed),
);
handle("nic.announce", (from, id: number) => at(from, id)?.announce());
handle("nic.dropped", (from, id: number, n: number) =>
  at(from, id)?.droppedByCard(n),
);
handle("nic.refused", (from, id: number, frames: number, bytes: number) => {
  const stats = at(from, id)?.stats;
  if (stats === undefined) return;
  stats.txPackets -= frames;
  stats.txBytes -= bytes;
  stats.txDropped += frames;
});
handle("nic.remove", (from, id: number) => {
  const nic = at(from, id);
  fromAgents.delete(`${from}:${id}`);
  if (nic !== undefined) removeNic(nic);
});
onAgentEnded((agent) => {
  for (const [key, x] of [...fromAgents])
    if (key.startsWith(`${agent}:`)) {
      fromAgents.delete(key);
      removeNic(x);
    }
});
