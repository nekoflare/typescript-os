// NVM Express (1.4's base specification): the SSDs on M.2 and PCIe cards,
// and QEMU's -device nvme. PCI class 01/08/02, registers in BAR 0: the
// controller's (CAP, VS, CC, CSTS, the admin queues' AQA, ASQ and ACQ),
// then a doorbell per queue from 0x1000, CAP.DSTRD apart.
//
// Commands go in submission queues (64-byte entries) and their answers come
// back in completion queues (16 bytes each), both rings in memory: writing
// a queue's tail doorbell gives the controller what was put in; an entry
// whose phase bit is the one expected this time round is a new answer, and
// writing the completion queue's head doorbell gives the controller its
// room back. Queue 0 is the admin queue (Identify, creating queues, logs);
// this makes one I/O queue pair besides, on the one interrupt vector. Where
// the controller has shadow doorbells (Doorbell Buffer Config, which
// emulated ones do), the I/O queues' doorbells are written to memory, and
// the register only when the controller's event index says it's waiting.
//
// Bring-up: the controller is disabled (CC.EN) and waited for (CSTS.RDY),
// given the admin queues, enabled with 4 KiB pages and 64/16-byte entries,
// and waited for again (CAP.TO). Identify says what the controller is
// (model, serial, MDTS: the most one command moves, whether it has a
// volatile write cache) and which namespaces are active; each one is
// identified, and its LBA format says its sector size. Each is a Disk
// (block/disk.ts): nvme0n1, nvme0n2, ..., and nvme1n1 for the next
// controller. A namespace whose sectors carry metadata is driven too: with
// protection information alone (8 bytes), the controller inserts and strips
// it (PRACT); otherwise the metadata goes to a buffer of its own (zeroes
// written, in which the controller puts the protection information; what's
// read ignored). One that interleaves metadata that isn't
// only protection information with its data (extended LBAs) isn't.
//
// Each I/O command has a slot: a bounce buffer (the transfer's PRP1, and
// PRP2 or a PRP list for what's past its first page) and a command
// identifier, so as many go at once as there are slots. A command that
// times out (30 s) is aborted (Abort), and tried again; if the abort doesn't
// end it, the controller is reset (its queues are made again) first. A
// command is the controller's, and so are its slot and its identifier, until
// it's completed or the controller has stopped: only then does it fail. One
// that failed without Do Not Retry is tried again too, up to three times.
//
// The controller says what happens with asynchronous events (an Asynchronous
// Event Request is always waiting): health warnings (the SMART log's
// critical warnings, also read at start) are printed, and namespaces that
// were attached, detached or changed are looked at again: their disks come,
// go, or go and come again; after a reset too, as an event may have been
// lost. At power-down the disks are flushed, and then each controller, one
// without disks too, is told it is being shut down (CC.SHN), so it can put
// away what it keeps.
import { print } from "jsos:intrinsics";
import { Device, addDevice, removeDevice } from "@/hw/device";
import type { Driver, DriverInstance } from "@/hw/device";
import { dmaBarrier, dmaChunk, dmaPages } from "@/hw/dma";
import type { DmaBuffer } from "@/hw/dma";
import type { Phys } from "@/hw/io";
import { interruptsRunning } from "@/hw/irq/irq";
import { describeVectors, pciVectors } from "@/hw/pci/msi";
import type { PciVectors } from "@/hw/pci/msi";
import { sleep, timer } from "@/hw/wait";
import {
  BlockError,
  addDisk,
  diskLog,
  formatSize,
  onDisksStopped,
  removeDisk,
} from "./disk";
import type { BlockFault, Disk } from "./disk";

// Controller registers.
const CAP = 0x00;
const VS = 0x08;
const CC = 0x14;
const CSTS = 0x1c;
const AQA = 0x24;
const ASQ = 0x28;
const ACQ = 0x30;
const DOORBELLS = 0x1000;

const CC_EN = 1 << 0;
const CC_SHN_NORMAL = 1 << 14;
const CC_SHN = 3 << 14;
const CC_IOSQES = 6 << 16; // 2^6 = 64-byte submission entries
const CC_IOCQES = 4 << 20; // 2^4 = 16-byte completion entries
const CSTS_RDY = 1 << 0;
const CSTS_CFS = 1 << 1;
const CSTS_SHST = 3 << 2;
const CSTS_SHST_DONE = 2 << 2;

// Admin commands.
const ADMIN_CREATE_SQ = 0x01;
const ADMIN_GET_LOG = 0x02;
const ADMIN_CREATE_CQ = 0x05;
const ADMIN_IDENTIFY = 0x06;
const ADMIN_ABORT = 0x08;
const ADMIN_SET_FEATURES = 0x09;
const ADMIN_GET_FEATURES = 0x0a;
const ADMIN_EVENT_REQUEST = 0x0c;
const ADMIN_DOORBELL_BUFFER = 0x7c;
const FEATURE_WRITE_CACHE = 0x06;
const FEATURE_QUEUES = 0x07;
const FEATURE_EVENTS = 0x0b;
const CNS_NAMESPACE = 0;
const CNS_CONTROLLER = 1;
const CNS_ACTIVE_NAMESPACES = 2;
const LOG_ERRORS = 0x01;
const LOG_HEALTH = 0x02;
const LOG_CHANGED_NAMESPACES = 0x04;
// I/O commands.
const IO_FLUSH = 0x00;
const IO_WRITE = 0x01;
const IO_READ = 0x02;
const RW_PRACT = 1 << 29;

// Status code types, and the generic codes this says something of.
const SCT_GENERIC = 0;
const SCT_COMMAND = 1;
const SCT_MEDIA = 2;
const SC_ABORTED = 0x07;
const SC_INVALID_NAMESPACE = 0x0b;
const SC_WRITE_PROTECTED = 0x20;
const SC_LBA_RANGE = 0x80;
const SC_NOT_READY = 0x82;
const SC_READ_ONLY_RANGE = 0x82; // command specific

// Asynchronous event types.
const EVENT_ERROR = 0;
const EVENT_HEALTH = 1;
const EVENT_NOTICE = 2;
const NOTICE_NAMESPACES = 0;

const PAGE = 4096;
const ADMIN_ENTRIES = 32;
const IO_ENTRIES = 64;
const SLOTS = 16;
const MAX_BYTES = 128 * 1024;
const COMMAND_MS = 30000;
const ADMIN_MS = 60000;
const FLUSH_MS = 60000;
const ABORT_MS = 5000;
const RETRIES = 3;
/** How long after a failed look at the namespaces the next is. */
const RESCAN_MS = 1000;
/** Controllers (vendor, device) that may never come back if CSTS is read right after they're disabled, and how long they're left alone then: Seagate's Nytro, HGST's SN100 and SN200, Memblaze's PBlaze4, Samsung's PM1725 and PM1725a. */
const SLOW_TO_STOP = [
  0x1bb10100, 0x1c580003, 0x1c580023, 0x1c5f0540, 0x144da821, 0x144da822,
];
const SLOW_TO_STOP_MS = 2300;
const TWO_32 = 4294967296;
const ALL_NAMESPACES = 0xffffffff;

const WARNINGS = [
  "its spare capacity is below the threshold",
  "its temperature is out of range",
  "its reliability is degraded",
  "it is read-only",
  "its volatile memory backup failed",
  "its persistent memory region is read-only",
];

/** A command that failed: its status (type, code, Do Not Retry), or a timeout, reset or stop. */
export class NvmeError extends Error {
  readonly sct: number;
  readonly sc: number;
  readonly dnr: boolean;
  /** It didn't finish in time (the controller is done with it all the same: it was aborted, or the controller reset). */
  readonly timeout: boolean;

  constructor(
    o: {
      sct?: number;
      sc?: number;
      dnr?: boolean;
      timeout?: boolean;
    },
    message?: string,
  ) {
    const sct = o.sct ?? 0,
      sc = o.sc ?? 0;
    super(message ?? describeStatus(sct, sc));
    this.name = "NvmeError";
    this.sct = sct;
    this.sc = sc;
    this.dnr = o.dnr ?? false;
    this.timeout = o.timeout ?? false;
  }
}

/** Whether `e` is the controller's answer to a command, not that there was none (a timeout, reset or stop). */
const refused = (e: unknown): e is NvmeError =>
  e instanceof NvmeError && !e.timeout && (e.sct !== 0 || e.sc !== 0);

/** What `p` gives, or `otherwise` where the controller refuses the command. */
async function unlessRefused<T>(p: Promise<T>, otherwise: T): Promise<T> {
  try {
    return await p;
  } catch (e) {
    if (!refused(e)) throw e;
    return otherwise;
  }
}

const GENERIC: Record<number, string> = {
  0x01: "invalid command opcode",
  0x02: "invalid field in command",
  0x04: "data transfer error",
  0x05: "aborted: power loss notification",
  0x06: "internal error",
  0x07: "aborted by request",
  0x0b: "invalid namespace or format",
  0x20: "namespace is write protected",
  0x80: "LBA out of range",
  0x81: "capacity exceeded",
  0x82: "namespace not ready",
};
const MEDIA: Record<number, string> = {
  0x80: "write fault",
  0x81: "unrecovered read error",
  0x82: "end-to-end guard check error",
  0x83: "end-to-end application tag check error",
  0x84: "end-to-end reference tag check error",
  0x85: "compare failure",
  0x86: "access denied",
};

/** "unrecovered read error (2/81)", after the specification's names. */
export function describeStatus(sct: number, sc: number): string {
  const name =
    sct === SCT_GENERIC
      ? GENERIC[sc]
      : sct === SCT_MEDIA
        ? MEDIA[sc]
        : sct === SCT_COMMAND && sc === SC_READ_ONLY_RANGE
          ? "write to a read-only range"
          : undefined;
  return `${name ?? "status"} (${sct}/${sc.toString(16).padStart(2, "0")})`;
}

/** Polls `done` every millisecond for up to `ms`: whether it came true. */
async function until(done: () => boolean, ms: number): Promise<boolean> {
  for (let i = 0; i <= ms; i++) {
    if (done()) return true;
    await sleep(1);
  }
  return done();
}

/** A command's 16 dwords. */
function command(opcode: number, nsid = 0): Uint32Array {
  const c = new Uint32Array(16);
  c[0] = opcode;
  c[1] = nsid;
  return c;
}

function setPrp(c: Uint32Array, prp1: number, prp2: number): void {
  c[6] = prp1 % TWO_32;
  c[7] = Math.floor(prp1 / TWO_32);
  c[8] = prp2 % TWO_32;
  c[9] = Math.floor(prp2 / TWO_32);
}

const le32 = (b: Uint8Array, at: number): number =>
  (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;

/** A submission queue and its completion queue: rings in memory, and where they are in them. */
class QueuePair {
  readonly sq: DmaBuffer;
  readonly cq: DmaBuffer;
  private tail = 0;
  private head = 0;
  private phase = 1;

  constructor(
    private readonly ctl: Nvme,
    readonly id: number,
    readonly entries: number,
  ) {
    this.sq = dmaPages(entries * 64);
    this.cq = dmaPages(entries * 16);
  }

  /** Empty again (the controller forgot them: a reset). */
  clear(): void {
    this.sq.clear();
    this.cq.clear();
    this.tail = this.head = 0;
    this.phase = 1;
  }

  submit(c: Uint32Array): void {
    this.sq.u32.set(c, this.tail * 16);
    this.tail = (this.tail + 1) % this.entries;
    dmaBarrier();
    this.ctl.doorbell(2 * this.id, this.tail);
  }

  /** Hands each new completion to `done(cid, status, result)`; gives the controller the entries back. */
  reap(done: (cid: number, status: number, result: number) => void): void {
    const q = this.cq.u32;
    let any = false;
    for (;;) {
      dmaBarrier();
      const at = this.head * 4;
      const dw3 = q[at + 3];
      if (((dw3 >>> 16) & 1) !== this.phase) break;
      // (The result isn't read before the phase that says it's there.)
      dmaBarrier();
      done(dw3 & 0xffff, dw3 >>> 17, q[at]);
      if (++this.head === this.entries) {
        this.head = 0;
        this.phase ^= 1;
      }
      any = true;
    }
    if (any) this.ctl.doorbell(2 * this.id + 1, this.head);
  }
}

type Pending = {
  resolve: (result: number) => void;
  reject: (e: Error) => void;
  /** What it is, for messages. */
  what: string;
  /** It didn't finish in time. */
  late: boolean;
  aborted: boolean;
};

/** What an I/O command moves its data through: a bounce buffer, its PRP list, metadata's buffer, and its command identifier. */
type Slot = {
  cid: number;
  buf: DmaBuffer;
  list: DmaBuffer;
  meta: DmaBuffer | null;
};

/** What Identify Namespace says of one, as far as this uses it. */
type NamespaceInfo = {
  nsid: number;
  /** Its NGUID and EUI64, in hexadecimal ("": it has neither). */
  id: string;
  sectors: number;
  sectorSize: number;
  readOnly: boolean;
  /** Metadata bytes per sector, and its protection information's type (0: none). */
  ms: number;
  pi: number;
  /** Whether the controller inserts and strips the protection information (PRACT), all the metadata there is. */
  pract: boolean;
  /** Metadata bytes per sector that go to a buffer of their own (0: none). */
  meta: number;
};

const sameInfo = (a: NamespaceInfo, b: NamespaceInfo): boolean =>
  a.sectors === b.sectors &&
  a.sectorSize === b.sectorSize &&
  a.readOnly === b.readOnly &&
  a.ms === b.ms &&
  a.pi === b.pi &&
  (a.id === b.id || a.id === "" || b.id === "");

class Namespace {
  disk: Disk | null = null;
  node: Device | null = null;

  constructor(
    private readonly ctl: Nvme,
    readonly info: NamespaceInfo,
  ) {}

  get name(): string {
    return `nvme${this.ctl.number}n${this.info.nsid}`;
  }

  attach(node: Device): void {
    const c = this.ctl,
      ns = this.info;
    this.node = node;
    const disk = addDisk(
      node,
      `nvme${c.number}n`,
      {
        sectorSize: ns.sectorSize,
        sectors: ns.sectors,
        readOnly: ns.readOnly,
        // A command moves at most 65536 blocks (NLB is 16 bits).
        maxSectors: Math.min(Math.floor(c.maxBytes / ns.sectorSize), 65536),
        depth: c.slotCount,
        model: c.model,
        serial: c.serial,
        read: (lba, count, into) => this.transfer(false, lba, count, into),
        write: (lba, count, data) => this.transfer(true, lba, count, data),
        flush: () => this.flush(),
        // Before the power goes; the controller is shut down once all disks are stopped.
        stop: () => this.flush(),
        describe: () => `NVMe ${c.model}, nvme${c.number} namespace ${ns.nsid}`,
      },
      ns.nsid,
    );
    this.disk = disk;
    const features = [
      c.writeCache ? `write cache ${c.writeCacheOn ? "on" : "off"}` : "",
      ns.ms
        ? `${ns.ms} bytes of metadata${ns.pi ? `, protection type ${ns.pi}` : ""}`
        : "",
      ns.readOnly ? "write protected" : "",
    ].filter((x) => x);
    diskLog(
      disk.name,
      `NVMe ${c.model}, ${formatSize(disk.size)} (${ns.sectors} sectors of ${ns.sectorSize} bytes)${features.length ? `, ${features.join(", ")}` : ""}, nvme${c.number}`,
    );
  }

  /** Its disk goes (the controller stopped, or the namespace went). */
  detach(): void {
    if (this.disk !== null) removeDisk(this.disk);
    this.disk = null;
  }

  status(): string {
    return this.disk !== null
      ? `${this.disk.name}, ${formatSize(this.disk.size)}`
      : "identified";
  }

  private fail(e: unknown, lba: number): never {
    throw new BlockError(
      this.disk !== null ? this.disk.name : this.name,
      faultOf(e),
      lba,
      e instanceof Error ? e.message : String(e),
    );
  }

  private async transfer(
    writing: boolean,
    lba: number,
    count: number,
    buf: Uint8Array,
  ): Promise<void> {
    const bytes = count * this.info.sectorSize;
    try {
      await this.ctl.retried(() =>
        this.ctl.io(
          writing ? IO_WRITE : IO_READ,
          this.info,
          lba,
          count,
          buf.subarray(0, bytes),
        ),
      );
    } catch (e) {
      this.fail(e, lba);
    }
  }

  private async flush(): Promise<void> {
    if (!this.ctl.writeCacheOn) return;
    try {
      await this.ctl.retried(() => this.ctl.flush(this.info.nsid));
    } catch (e) {
      this.fail(e, -1);
    }
  }
}

/** The fault a failed command is. */
function faultOf(e: unknown): BlockFault {
  if (e instanceof NvmeError) {
    if (e.timeout) return "timeout";
    if (e.sct === SCT_MEDIA) return "media";
    if (e.sct === SCT_GENERIC && e.sc === SC_LBA_RANGE) return "range";
    if (e.sct === SCT_GENERIC && e.sc === SC_WRITE_PROTECTED) return "readonly";
    if (e.sct === SCT_COMMAND && e.sc === SC_READ_ONLY_RANGE) return "readonly";
  }
  return "io";
}

let nextController = 0;
/** Those there are. */
const controllers = new Set<Nvme>();

class Nvme {
  readonly regs: Phys;
  readonly number = nextController++;
  private stride = 4;
  private readyMs = 500;
  private admin: QueuePair | null = null;
  private ioq: QueuePair | null = null;
  /** Commands under way, by queue and command identifier. */
  private readonly pending = new Map<number, Pending>();
  private adminBuf: DmaBuffer | null = null;
  private adminTurn: Promise<void> = Promise.resolve();
  private nextAdminCid = 0;
  private slots: Slot[] = [];
  private free: Slot[] = [];
  private waiting: (() => void)[] = [];
  /** While the controller is being reset: what new commands wait for. */
  private resetting: Promise<void> | null = null;
  /** The first part of that: the controller is being stopped, and what was under way is still its. */
  private disabling = false;
  /** It was set up once: what doesn't answer from now on has it reset. */
  private up = false;
  private vectors: PciVectors | null = null;
  readonly namespaces: Namespace[] = [];
  model = "";
  serial = "";
  firmware = "";
  version = "";
  /** That as VS has it: 0x10400 is 1.4. */
  private vs = 0;
  writeCache = false;
  writeCacheOn = false;
  maxBytes = MAX_BYTES;
  slotCount = SLOTS;
  private shutdownMs = 5000;
  /** Optional admin commands and asynchronous events it has (Identify's OACS, OAES), and how many aborts may be under way (ACL). */
  private oacs = 0;
  private oaes = 0;
  private abortLimit = 1;
  private aborts = 0;
  /** Shadow doorbells and event indices (Doorbell Buffer Config), when it has them. */
  private shadow: DmaBuffer | null = null;
  private eventIndex: DmaBuffer | null = null;
  private shadowOn = false;
  /** Asynchronous events are handled one at a time, in order, and so is looking at the namespaces. */
  private events: Promise<void> = Promise.resolve();
  private stopped = false;
  private off = false;
  private started = false;
  problem: string | null = null;

  constructor(private readonly dev: Device) {
    dev.pciEnable(true);
    this.regs = dev.memBar(0);
  }

  private r(off: number): number {
    return this.regs.u32(off) >>> 0;
  }
  private w(off: number, v: number): void {
    this.regs.w32(off, v >>> 0);
  }
  private w64(off: number, v: number): void {
    this.w(off, v % TWO_32);
    this.w(off + 4, Math.floor(v / TWO_32));
  }

  /** Doorbell `index` (2 * queue for its tail, 2 * queue + 1 for its head) set to `value`. */
  doorbell(index: number, value: number): void {
    const at = index * this.stride;
    if (this.shadowOn && index >= 2) {
      // The controller reads the shadow; the register is written only when
      // the new value passes its event index (as virtio's do).
      const shadow = this.shadow!,
        ei = this.eventIndex!;
      const old = shadow.r32(at);
      shadow.w32(at, value);
      dmaBarrier();
      const event = ei.r32(at);
      if (((value - event - 1) & 0xffff) >= ((value - old) & 0xffff)) return;
    }
    this.w(DOORBELLS + at, value);
  }

  /** Whether the controller is still there (a removed or dead device reads all ones). */
  private present(): boolean {
    return this.r(CSTS) !== 0xffffffff;
  }

  async start(): Promise<void> {
    const capLo = this.r(CAP),
      capHi = this.r(CAP + 4);
    if (capLo === 0xffffffff && capHi === 0xffffffff)
      throw new Error("the controller doesn't answer");
    const mqes = (capLo & 0xffff) + 1;
    this.readyMs = Math.max(500, ((capLo >>> 24) & 0xff) * 500);
    this.stride = 4 << (capHi & 0xf);
    const mpsMin = (capHi >>> 16) & 0xf;
    if (mpsMin > 0)
      throw new Error(`its smallest memory page is ${4 << mpsMin} KiB`);
    // CAP.CSS bit 0: the NVM command set.
    if (((capHi >>> 5) & 1) === 0)
      throw new Error("it doesn't have the NVM command set");
    const vs = (this.vs = this.r(VS));
    this.version = `${vs >>> 16}.${(vs >>> 8) & 0xff}${vs & 0xff ? `.${vs & 0xff}` : ""}`;
    if (mqes < 2) throw new Error(`queues of ${mqes} entries`);

    this.admin = new QueuePair(this, 0, Math.min(ADMIN_ENTRIES, mqes));
    this.ioq = new QueuePair(this, 1, Math.min(IO_ENTRIES, mqes));
    this.adminBuf = dmaPages(PAGE);
    this.vectors = pciVectors(this.dev, "nvme", () => this.service(), {
      max: 1,
    });
    await this.disable();
    await this.enable();

    // The controller: who it is, how much a command moves, its write cache, what it has.
    const id = await this.identify(CNS_CONTROLLER, 0);
    const text = (from: number, to: number): string =>
      String.fromCharCode(...id.subarray(from, to))
        .replace(/[\0 ]+$/, "")
        .replace(/^ +/, "");
    this.serial = text(4, 24);
    this.model = text(24, 64);
    this.firmware = text(64, 72);
    const mdts = id[77];
    if (mdts !== 0) this.maxBytes = Math.min(MAX_BYTES, PAGE * 2 ** mdts);
    this.oaes = le32(id, 92);
    this.shutdownMs = Math.min(
      60000,
      Math.max(5000, Math.ceil(le32(id, 88) / 1000)),
    );
    this.oacs = id[256] | (id[257] << 8);
    this.abortLimit = id[258] + 1;
    this.writeCache = (id[525] & 1) !== 0;

    // Slots, each with what the largest transfer needs; then the I/O queues.
    this.slotCount = Math.min(SLOTS, this.ioq.entries - 1);
    for (let cid = 0; cid < this.slotCount; cid++) {
      const buf = dmaPages(this.maxBytes);
      const list = dmaChunk(PAGE, PAGE);
      for (let i = 1; i * PAGE < this.maxBytes; i++)
        list.w64((i - 1) * 8, buf.phys + i * PAGE);
      this.slots.push({ cid, buf, list, meta: null });
    }
    this.free = [...this.slots];
    // Shadow doorbells: a page each for the doorbells and the event indices.
    if (this.oacs & (1 << 8)) {
      this.shadow = dmaPages(PAGE);
      this.eventIndex = dmaPages(PAGE);
    }
    await this.setUp();
    this.up = true;

    // What it says of its health, before anything is trusted to it.
    await this.health().catch(() => {});

    // The namespaces: each active one, identified.
    await this.inTurn(() => this.rescan());
    if (!this.stopped) this.started = true;
  }

  /** What it needs after being enabled, at start and after a reset: features, shadow doorbells, the I/O queues, an event request. */
  private async setUp(): Promise<void> {
    const q = this.ioq!;
    // One submission and one completion queue (both counts 0-based); a controller that refuses still has queue 1.
    await unlessRefused(this.setFeature(FEATURE_QUEUES, 0), 0);
    if (this.writeCache) {
      const wce = await unlessRefused(
        this.adminCommand(
          this.feature(ADMIN_GET_FEATURES, FEATURE_WRITE_CACHE, 0),
        ),
        1,
      );
      this.writeCacheOn = (wce & 1) !== 0;
    }
    this.shadowOn = false;
    if (this.shadow !== null) {
      this.shadow.clear();
      this.eventIndex!.clear();
      const c = command(ADMIN_DOORBELL_BUFFER);
      setPrp(c, this.shadow.phys, this.eventIndex!.phys);
      this.shadowOn = await unlessRefused(
        this.adminCommand(c).then(() => true),
        false,
      );
    }
    const cq = command(ADMIN_CREATE_CQ);
    setPrp(cq, q.cq.phys, 0);
    cq[10] = ((q.entries - 1) << 16) | q.id;
    cq[11] = (0 << 16) | (1 << 1) | 1; // vector 0, interrupts on, physically contiguous
    await this.adminCommand(cq);
    const sq = command(ADMIN_CREATE_SQ);
    setPrp(sq, q.sq.phys, 0);
    sq[10] = ((q.entries - 1) << 16) | q.id;
    sq[11] = (q.id << 16) | 1; // its completion queue, physically contiguous
    await this.adminCommand(sq);
    // Events: every critical warning, and namespaces changing where it says them.
    const wanted = 0xff | (this.oaes & (1 << 8));
    if (
      await unlessRefused(
        this.setFeature(FEATURE_EVENTS, wanted).then(() => true),
        false,
      )
    )
      this.requestEvent();
  }

  private feature(opcode: number, fid: number, value: number): Uint32Array {
    const c = command(opcode);
    c[10] = fid;
    c[11] = value;
    return c;
  }

  private setFeature(fid: number, value: number): Promise<number> {
    return this.adminCommand(this.feature(ADMIN_SET_FEATURES, fid, value));
  }

  /** Adds namespace `ns`'s node and disk. */
  private attach(ns: Namespace): void {
    if (ns.info.meta > 0)
      this.metaFor(
        ns.info.meta * Math.floor(this.maxBytes / ns.info.sectorSize),
      );
    const node = new Device("nvme", ns.name, this.model || "NVMe namespace");
    node.ids = ["nvme-namespace"];
    ns.attach(addDevice(this.dev, node));
  }

  /** Takes namespace `ns` away: its disk, then its node. */
  private remove(ns: Namespace): void {
    ns.detach();
    if (ns.node !== null) removeDevice(ns.node);
    ns.node = null;
    const i = this.namespaces.indexOf(ns);
    if (i >= 0) this.namespaces.splice(i, 1);
  }

  /** Every slot with a metadata buffer of at least `bytes`. */
  private metaFor(bytes: number): void {
    for (const s of this.slots)
      if (s.meta === null || s.meta.size < bytes) s.meta = dmaPages(bytes);
  }

  /** What a namespace is, or null (with why, printed) if it isn't one this drives. */
  private parseNamespace(nsid: number, b: Uint8Array): NamespaceInfo | null {
    const sectors = le32(b, 0) + le32(b, 4) * TWO_32;
    if (sectors === 0) return null;
    // FLBAS: the format in use (bits 0-3, and 5-6 above them in 2.0), and
    // whether metadata is at the end of each sector (bit 4: extended LBAs)
    // or in a buffer of its own; its LBADS is log2 of the sector size.
    const flbas = b[26];
    const format = (flbas & 0xf) | (((flbas >>> 5) & 3) << 4);
    const extended = (flbas & 0x10) !== 0;
    const lbaf = le32(b, 128 + format * 4);
    const ms = lbaf & 0xffff;
    const lbads = (lbaf >>> 16) & 0xff;
    const pi = b[29] & 7;
    const separate = (b[27] & 2) !== 0;
    // Protection information alone (8 bytes, a 16-bit guard): the controller makes and checks it.
    const pract = pi !== 0 && ms === 8;
    const meta = ms !== 0 && !pract && !extended ? ms : 0;
    const why =
      lbads < 9 || lbads > 16
        ? `sectors of 2^${lbads} bytes`
        : !Number.isSafeInteger(sectors)
          ? `${sectors} sectors`
          : ms !== 0 && !pract && extended
            ? `${ms} bytes of metadata in each sector (extended LBAs: not driven)`
            : meta !== 0 && !separate
              ? `${ms} bytes of metadata, which it takes in no buffer of its own`
              : null;
    if (why !== null) {
      print(`nvme${this.number}: namespace ${nsid}: ${why}`);
      return null;
    }
    const id = [...b.subarray(104, 128)];
    return {
      nsid,
      id: id.some((x) => x !== 0)
        ? id.map((x) => x.toString(16).padStart(2, "0")).join("")
        : "",
      sectors,
      sectorSize: 1 << lbads,
      readOnly: (b[99] & 1) !== 0,
      ms,
      pi,
      pract,
      meta,
    };
  }

  /** The active namespaces' IDs: the controller's list (1.1 and on), else 1 to NN. */
  private async activeNamespaces(): Promise<number[]> {
    const ids: number[] = [];
    // (1.0's controllers may take it for another Identify, and answer that.)
    const list =
      this.vs >= 0x10100
        ? await unlessRefused(this.identify(CNS_ACTIVE_NAMESPACES, 0), null)
        : null;
    if (list === null) {
      const count = le32(await this.identify(CNS_CONTROLLER, 0), 516);
      for (let i = 1; i <= Math.min(count, 1024); i++) ids.push(i);
      return ids;
    }
    for (let at = 0; at < PAGE; at += 4) {
      const id = le32(list, at);
      if (id === 0) break;
      ids.push(id);
    }
    return ids;
  }

  /** Looks at the namespaces (at start, when they changed, after a reset), again after a failure that may not happen again. */
  private async rescan(): Promise<void> {
    for (let attempt = 0; !this.stopped; attempt++) {
      try {
        return await this.scan();
      } catch (e) {
        if (this.stopped) return;
        if (!(e instanceof NvmeError) || e.dnr || attempt === RETRIES) throw e;
        await sleep(RESCAN_MS);
      }
    }
  }

  /** Each namespace is identified, and its disk comes, goes, or goes and comes again. One that can't be stays as it is, and the last such failure is thrown once the others were looked at. */
  private async scan(): Promise<void> {
    const ids = await this.activeNamespaces();
    for (const ns of [...this.namespaces])
      if (ids.indexOf(ns.info.nsid) < 0) {
        print(`nvme${this.number}: namespace ${ns.info.nsid} went`);
        this.remove(ns);
      }
    let failure: NvmeError | null = null;
    for (const nsid of ids) {
      let info: NamespaceInfo | null = null;
      try {
        info = this.parseNamespace(
          nsid,
          await this.identify(CNS_NAMESPACE, nsid),
        );
      } catch (e) {
        if (!refused(e)) throw e;
        // (It isn't there: as if it had no sectors.)
        if (e.sct !== SCT_GENERIC || e.sc !== SC_INVALID_NAMESPACE) {
          failure = new NvmeError(e, `namespace ${nsid}: ${e.message}`);
          continue;
        }
      }
      if (this.stopped) return;
      const old = this.namespaces.find((ns) => ns.info.nsid === nsid);
      if (old !== undefined) {
        if (info !== null && sameInfo(old.info, info)) continue;
        print(`nvme${this.number}: namespace ${nsid} changed`);
        this.remove(old);
      }
      if (info === null) continue;
      const ns = new Namespace(this, info);
      this.namespaces.push(ns);
      this.attach(ns);
    }
    if (failure !== null) throw failure;
  }

  /** Disabled, and waited for: it's done with its queues, its commands and their memory. */
  private async disable(): Promise<void> {
    const cc = this.r(CC);
    if (cc & CC_EN) {
      // Clearing EN before RDY is set is undefined: it's waited for first.
      await until(
        () => (this.r(CSTS) & (CSTS_RDY | CSTS_CFS)) !== 0,
        this.readyMs,
      );
      this.w(CC, cc & ~CC_EN);
      const pci = this.dev.pci!;
      if (SLOW_TO_STOP.includes(pci.vendorId * 65536 + pci.deviceId))
        await sleep(SLOW_TO_STOP_MS);
    }
    if (!(await until(() => (this.r(CSTS) & CSTS_RDY) === 0, this.readyMs)))
      throw new Error("the controller didn't stop");
  }

  /** Given its admin queues and enabled: ready for admin commands. */
  private async enable(): Promise<void> {
    const admin = this.admin!;
    admin.clear();
    this.ioq!.clear();
    this.w(AQA, ((admin.entries - 1) << 16) | (admin.entries - 1));
    this.w64(ASQ, admin.sq.phys);
    this.w64(ACQ, admin.cq.phys);
    // The NVM command set, 4 KiB pages, round robin.
    this.w(CC, CC_EN | CC_IOSQES | CC_IOCQES);
    if (
      !(await until(
        () => (this.r(CSTS) & (CSTS_RDY | CSTS_CFS)) !== 0,
        this.readyMs,
      ))
    )
      throw new Error("the controller didn't become ready");
    if (this.r(CSTS) & CSTS_CFS)
      throw new Error(
        this.present()
          ? "the controller failed (CSTS.CFS)"
          : "the controller is gone",
      );
  }

  /** Identify, its 4 KiB copied out of the admin buffer. */
  private identify(cns: number, nsid: number): Promise<Uint8Array> {
    const c = command(ADMIN_IDENTIFY, nsid);
    c[10] = cns;
    return this.withAdminBuffer(c, PAGE);
  }

  /** Get Log Page: `bytes` of log `lid`. */
  private log(
    lid: number,
    bytes: number,
    nsid = ALL_NAMESPACES,
  ): Promise<Uint8Array> {
    const c = command(ADMIN_GET_LOG, nsid);
    const numd = bytes / 4 - 1;
    c[10] = lid | ((numd & 0xffff) << 16);
    c[11] = numd >>> 16;
    return this.withAdminBuffer(c, bytes);
  }

  /** Admin command `c` into the admin buffer: what came, copied out. Not during a reset (setUp() uses the queue then). */
  private async withAdminBuffer(
    c: Uint32Array,
    bytes: number,
  ): Promise<Uint8Array> {
    for (;;) {
      while (this.resetting !== null) await this.resetting.catch(() => {});
      const got = await this.adminExclusive(async () => {
        // (One began before its turn came, and waits for its own.)
        if (this.resetting !== null) return null;
        const buf = this.adminBuf!;
        setPrp(c, buf.phys, 0);
        buf.clear();
        await this.run(this.admin!, this.adminCid(), c, ADMIN_MS);
        dmaBarrier();
        return buf.u8.slice(0, bytes);
      });
      if (got !== null) return got;
    }
  }

  private adminCid(): number {
    return this.nextAdminCid++ & 0xffff;
  }

  private adminCommand(c: Uint32Array): Promise<number> {
    return this.adminExclusive(() =>
      this.run(this.admin!, this.adminCid(), c, ADMIN_MS),
    );
  }

  /** Admin commands one at a time (they share a buffer). */
  private adminExclusive<T>(f: () => Promise<T>): Promise<T> {
    const run = this.adminTurn.then(f);
    this.adminTurn = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  /**
   * Puts `c` in `q` as command `cid`: its result (DW0), or an NvmeError. One
   * that takes longer than `ms` (Infinity: an event request, which waits for
   * an event) is late().
   */
  private async run(
    q: QueuePair,
    cid: number,
    c: Uint32Array,
    ms: number,
  ): Promise<number> {
    if (this.off)
      throw new NvmeError({ dnr: true }, "the controller is shut down");
    const key = q.id * 65536 + cid;
    const what = `command ${(c[0] & 0xff).toString(16).padStart(2, "0")} (queue ${q.id})`;
    c[0] = (c[0] & 0xffff) | (cid << 16);
    const watchdog = ms === Infinity ? null : timer(ms);
    const done = new Promise<number>((resolve, reject) => {
      const p = { resolve, reject, what, late: false, aborted: false };
      this.pending.set(key, p);
      void watchdog?.done.then(() => this.late(q, cid, p));
    });
    q.submit(c);
    try {
      return await done;
    } finally {
      watchdog?.cancel();
    }
  }

  /**
   * Command `cid` of `q`, `p`, timed out: a lost interrupt, else it's
   * aborted, where it's an I/O command and the controller can, else the
   * controller is reset, which fails it once the controller has stopped.
   * (Its identifier may be another command's by the time an abort is done.)
   */
  private async late(q: QueuePair, cid: number, p: Pending): Promise<void> {
    const key = q.id * 65536 + cid;
    this.service();
    if (this.pending.get(key) !== p) return;
    p.late = true;
    if (this.disabling) return;
    if (this.resetting !== null || !this.up) {
      // One of those that set the controller up: that fails, and the controller is given up.
      this.pending.delete(key);
      p.reject(new NvmeError({ timeout: true }, `${p.what} timed out`));
      return;
    }
    if (q.id !== 0 && this.aborts < this.abortLimit && this.present()) {
      this.aborts++;
      p.aborted = true;
      try {
        const c = command(ADMIN_ABORT);
        c[10] = (cid << 16) | q.id;
        // DW0 bit 0 set: it wasn't aborted.
        const result = await this.run(
          this.admin!,
          this.adminCid(),
          c,
          ABORT_MS,
        );
        if ((result & 1) === 0)
          await until(() => this.pending.get(key) !== p, ABORT_MS);
      } catch {
        // The abort failed too: the reset will see to it.
      } finally {
        this.aborts--;
      }
      if (this.pending.get(key) !== p) return;
    }
    await this.reset().catch(() => {});
  }

  /** What's under way fails: the controller is done with it, or is given up. */
  private failPending(why: string, dnr = false): void {
    for (const [key, p] of [...this.pending]) {
      this.pending.delete(key);
      p.reject(
        new NvmeError(
          { dnr, timeout: p.late },
          p.late ? `${p.what} timed out` : why,
        ),
      );
    }
  }

  /** The interrupt: every queue's new completions. */
  private service(): void {
    if (this.admin === null) return;
    for (const q of [this.admin, this.ioq!])
      q.reap((cid, status, result) => {
        const key = q.id * 65536 + cid;
        const p = this.pending.get(key);
        if (p === undefined) return;
        this.pending.delete(key);
        const sc = status & 0xff,
          sct = (status >>> 8) & 7,
          dnr = (status & 0x4000) !== 0;
        if (sc === 0 && sct === 0) p.resolve(result);
        else if (p.aborted && sct === SCT_GENERIC && sc === SC_ABORTED)
          p.reject(
            new NvmeError(
              { sct, sc, timeout: true },
              `the command timed out, and was aborted`,
            ),
          );
        else p.reject(new NvmeError({ sct, sc, dnr }));
      });
  }

  // ---------------------------------------------------------------- events

  /** An Asynchronous Event Request, waiting for the next event; another is put in when it comes. */
  private requestEvent(): void {
    if (this.off) return;
    this.run(
      this.admin!,
      this.adminCid(),
      command(ADMIN_EVENT_REQUEST),
      Infinity,
    ).then(
      (dw0) => {
        void this.inTurn(() => this.event(dw0));
        // (A reset puts one in itself.)
        if (this.resetting === null) this.requestEvent();
      },
      // A reset or stop took it back (a reset puts in another), or the controller refused it.
      () => {},
    );
  }

  /** Runs `f` once the events before are handled; a failure is printed. */
  private inTurn(f: () => Promise<void>): Promise<void> {
    this.events = this.events
      .then(f)
      .catch((e: unknown) =>
        print(
          `nvme${this.number}: ${e instanceof Error ? e.message : String(e)}`,
        ),
      );
    return this.events;
  }

  /** An event: its log is read (which lets the controller report the next of its kind), and what it says done. */
  private async event(dw0: number): Promise<void> {
    if (this.stopped) return;
    const type = dw0 & 7,
      info = (dw0 >>> 8) & 0xff,
      lid = (dw0 >>> 16) & 0xff;
    if (type === EVENT_HEALTH) return void (await this.health());
    if (type === EVENT_NOTICE && info === NOTICE_NAMESPACES) {
      // (All are looked at, whichever it lists, and so if it can't be read.)
      await this.log(LOG_CHANGED_NAMESPACES, PAGE).catch(() => {});
      return this.rescan();
    }
    if (type === EVENT_ERROR) {
      const e = await this.log(LOG_ERRORS, 64);
      const status = (e[12] | (e[13] << 8)) >>> 1;
      print(
        `nvme${this.number}: an error was reported (${info}): ${describeStatus((status >>> 8) & 7, status & 0xff)}`,
      );
      return;
    }
    print(`nvme${this.number}: an event of type ${type} (${info}), log ${lid}`);
    if (lid !== 0) await this.log(lid, 512).catch(() => {});
  }

  /** The SMART / health log: its critical warnings, printed. */
  private async health(): Promise<void> {
    const h = await this.log(LOG_HEALTH, 512);
    const warning = h[0];
    if (warning === 0) return;
    const said = WARNINGS.filter((_, i) => warning & (1 << i));
    const kelvin = h[1] | (h[2] << 8);
    print(
      `nvme${this.number}: ${said.join("; ")} (${kelvin - 273} °C, ${h[3]}% spare, ${h[5]}% used)`,
    );
  }

  // ---------------------------------------------------------------- I/O

  /** Runs `op`, again after a failure that may not happen again (once the controller was reset, if it's being). */
  async retried<T>(op: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await op();
      } catch (e) {
        if (!(e instanceof NvmeError) || this.stopped || this.off) throw e;
        if (this.resetting !== null) await this.resetting.catch(() => {});
        const notReady = e.sct === SCT_GENERIC && e.sc === SC_NOT_READY;
        if ((e.dnr && !notReady) || attempt === RETRIES || this.stopped)
          throw e;
        if (notReady) await sleep(100);
      }
    }
  }

  /** Starts the controller over: it's stopped, what was under way fails, the queues are made again. One that can't be is given up. */
  reset(): Promise<void> {
    if (this.resetting !== null) return this.resetting;
    const run = (async () => {
      print(`nvme${this.number}: resetting the controller`);
      try {
        if (!this.present()) throw new Error("the controller is gone");
        this.disabling = true;
        try {
          await this.disable();
        } finally {
          this.disabling = false;
        }
        // Not before: their slots and identifiers are given to others then.
        this.failPending("the controller was reset");
        await this.enable();
        await this.setUp();
        // Events may have been lost. (It waits for the reset's end.)
        void this.inTurn(() => this.rescan());
      } catch (e) {
        this.problem = `nvme: ${e instanceof Error ? e.message : String(e)}`;
        print(`nvme${this.number}: ${this.problem}; its disks go`);
        this.stop();
        throw e;
      }
    })();
    this.resetting = run.finally(() => (this.resetting = null));
    return this.resetting;
  }

  private takeSlot(): Promise<Slot> | Slot {
    const s = this.free.pop();
    if (s !== undefined) return s;
    return new Promise<void>((resolve) => this.waiting.push(resolve)).then(() =>
      this.takeSlot(),
    );
  }

  /** A slot, once the controller isn't being reset. */
  private async slot(): Promise<Slot> {
    for (;;) {
      while (this.resetting !== null) await this.resetting.catch(() => {});
      const s = await this.takeSlot();
      if (this.resetting === null) return s;
      this.giveSlot(s);
    }
  }

  private giveSlot(s: Slot): void {
    this.free.push(s);
    const next = this.waiting.shift();
    if (next !== undefined) next();
  }

  /** Reads or writes `count` sectors at `lba` of namespace `ns` through a slot. */
  async io(
    opcode: number,
    ns: NamespaceInfo,
    lba: number,
    count: number,
    data: Uint8Array,
  ): Promise<void> {
    const slot = await this.slot();
    try {
      const bytes = data.length;
      if (bytes > this.maxBytes)
        throw new NvmeError({ dnr: true }, `a transfer of ${bytes} bytes`);
      if (opcode === IO_WRITE) slot.buf.u8.set(data);
      const c = command(opcode, ns.nsid);
      setPrp(
        c,
        slot.buf.phys,
        bytes <= PAGE
          ? 0
          : bytes <= 2 * PAGE
            ? slot.buf.phys + PAGE
            : slot.list.phys,
      );
      if (ns.meta > 0) {
        // Metadata of its own: zeroes written (the controller puts in protection information, if there's any), what's read ignored.
        const meta = slot.meta!;
        if (opcode === IO_WRITE) meta.u8.fill(0, 0, ns.meta * count);
        c[4] = meta.phys % TWO_32;
        c[5] = Math.floor(meta.phys / TWO_32);
      }
      c[10] = lba % TWO_32;
      c[11] = Math.floor(lba / TWO_32);
      const pract = ns.pract || (opcode === IO_WRITE && ns.pi !== 0);
      c[12] = (count - 1) | (pract ? RW_PRACT : 0);
      // Types 1 and 2 check the reference tag against the sector's number (its low 32 bits).
      if (ns.pi === 1 || ns.pi === 2) c[14] = lba % TWO_32;
      await this.run(this.ioq!, slot.cid, c, COMMAND_MS);
      if (opcode === IO_READ) {
        dmaBarrier();
        data.set(slot.buf.u8.subarray(0, bytes));
      }
    } finally {
      this.giveSlot(slot);
    }
  }

  async flush(nsid: number): Promise<void> {
    const slot = await this.slot();
    try {
      await this.run(this.ioq!, slot.cid, command(IO_FLUSH, nsid), FLUSH_MS);
    } finally {
      this.giveSlot(slot);
    }
  }

  /** Before the power goes, once the disks are stopped: it's told, and puts away what it keeps. */
  async shutDown(): Promise<void> {
    if (this.resetting !== null) await this.resetting.catch(() => {});
    if (this.off || this.admin === null) return;
    this.takeBack("the controller was shut down");
    this.w(CC, (this.r(CC) & ~CC_SHN) | CC_SHN_NORMAL);
    if (
      !(await until(
        () => (this.r(CSTS) & CSTS_SHST) === CSTS_SHST_DONE,
        this.shutdownMs,
      ))
    )
      print(`nvme${this.number}: the controller didn't finish shutting down`);
  }

  /** No more commands: what's waiting (an event request) fails. */
  private takeBack(why: string): void {
    this.off = true;
    this.failPending(why, true);
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    controllers.delete(this);
    for (const ns of [...this.namespaces]) this.remove(ns);
    const wasOff = this.off;
    this.takeBack("the controller was stopped");
    // Told it's going (not waited for), as it may lose power.
    if (!wasOff && this.admin !== null && this.present())
      this.w(CC, (this.r(CC) & ~CC_SHN) | CC_SHN_NORMAL);
  }

  status(): string {
    if (this.problem !== null) return this.problem;
    if (!this.started) return this.stopped ? "stopped" : "starting";
    const n = this.namespaces.length;
    const irq =
      this.vectors !== null
        ? `, ${describeVectors(this.dev, this.vectors)}`
        : "";
    return `NVMe ${this.version}, nvme${this.number}, ${n} namespace${n === 1 ? "" : "s"}, ${this.slotCount} commands at once${this.shadowOn ? ", shadow doorbells" : ""}${irq}`;
  }
}

export const nvmeDriver: Driver = {
  name: "nvme",
  matches: [{ pci: { classCode: 0x01, subclass: 0x08, progIf: 0x02 } }],
  probe(dev): DriverInstance | null {
    if (!interruptsRunning()) return null;
    const c = new Nvme(dev);
    controllers.add(c);
    onDisksStopped(() =>
      Promise.all([...controllers].map((x) => x.shutDown())),
    );
    const ready = c.start().catch((err: unknown) => {
      c.problem = `nvme: ${err instanceof Error ? err.message : String(err)}`;
      print(`nvme ${dev.name}: ${c.problem}`);
      c.stop();
    });
    return { status: () => c.status(), remove: () => c.stop(), ready };
  },
};
