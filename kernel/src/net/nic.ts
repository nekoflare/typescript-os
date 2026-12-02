// Network interface cards, whatever their driver: the one thing the network
// stack (stack.ts) knows of the hardware, after Linux's net_device. A NIC
// driver (hw/net/e1000.ts) moves Ethernet frames and nothing more: it adds a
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
// Drivers run in agents of their own (hw/agent.ts): there, a card added is
// added in agent 0 too (which names it), and frames, the link and drops go
// there as news; what agent 0 sends comes back the same way.
import { deviceAt, root } from "@/hw/device";
import type { Device } from "@/hw/device";
import { askNow, handle, isDriverAgent, tell } from "@/hw/link";

/** What a NIC driver gives for each card. */
export type NicOps = {
  /** Its MAC address (6 bytes). */
  mac: Uint8Array;
  /** The largest payload a frame may carry (1500 unless the card does jumbo frames). */
  mtu?: number;
  /**
   * Queues a frame (at least 60 bytes, no FCS) to go out. False if it
   * couldn't (its ring is full, the link is down): the frame is dropped.
   */
  transmit(frame: Uint8Array): boolean;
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
  /** Who takes received frames (the stack). Frames with nobody to take them count as dropped. */
  onFrame: ((frame: Uint8Array) => void) | null = null;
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
  }

  get mac(): Uint8Array {
    return this.ops.mac;
  }

  describe(): string {
    return this.ops.describe();
  }

  /** Sends a frame (padded to 60 bytes). Whether the driver took it. */
  send(frame: Uint8Array): boolean {
    if (frame.length > this.mtu + 14)
      throw new RangeError(
        `${this.name}: a ${frame.length}-byte frame is over the MTU (${this.mtu})`,
      );
    if (frame.length < 60) {
      const padded = new Uint8Array(60);
      padded.set(frame);
      frame = padded;
    }
    if (!this.link || !this.ops.transmit(frame)) {
      this.stats.txDropped++;
      return false;
    }
    this.stats.txPackets++;
    this.stats.txBytes += frame.length;
    return true;
  }

  // ---- for the driver

  /** A frame the card received (the driver's to give away: it isn't reused). */
  received(frame: Uint8Array): void {
    const take = this.onFrame;
    if (take === null) {
      this.stats.rxDropped++;
      return;
    }
    this.stats.rxPackets++;
    this.stats.rxBytes += frame.length;
    take(frame);
  }

  /** The link went up (at `speed`) or down. */
  setLink(up: boolean, speed = ""): void {
    const changed = up !== this.link;
    this.link = up;
    this.speed = up ? speed : "";
    if (!changed) return;
    if (this.onLink !== null) this.onLink(up);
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
  ]) as string;
  const nic = new Nic(name, device, ops);
  nic.remote = id;
  nic.onFrame = (frame) => void tell(0, "nic.rx", id, frame);
  nic.onLink = (up) => void tell(0, "nic.link", id, up, nic.speed);
  nic.onAnnounce = () => void tell(0, "nic.announce", id);
  remoteNics.set(id, nic);
  return nic;
}

handle(
  "nic.tx",
  (_from, id: number, frame: Uint8Array) =>
    void remoteNics.get(id)?.send(frame),
);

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
  ) => {
    const nic = addNic(deviceAt(path) ?? root, {
      mac,
      mtu,
      describe: () => what,
      transmit: (frame) => tell(from, "nic.tx", id, frame),
    });
    fromAgents.set(`${from}:${id}`, nic);
    return nic.name;
  },
);
handle("nic.rx", (from, id: number, frame: Uint8Array) =>
  at(from, id)?.received(frame),
);
handle("nic.link", (from, id: number, up: boolean, speed: string) =>
  at(from, id)?.setLink(up, speed),
);
handle("nic.announce", (from, id: number) => at(from, id)?.announce());
handle("nic.dropped", (from, id: number, n: number) =>
  at(from, id)?.droppedByCard(n),
);
handle("nic.remove", (from, id: number) => {
  const nic = at(from, id);
  fromAgents.delete(`${from}:${id}`);
  if (nic !== undefined) removeNic(nic);
});
