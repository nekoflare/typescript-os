// DRM's driver `xe`, natively: Intel's Arc cards (drivers/arc), with the calls
// Linux's driver of that name has (<drm/xe_drm.h>, checked as that checks
// them: drivers/gpu/drm/xe), so that Mesa's drivers for them, iris and anv,
// run unmodified.
//
// A program has address spaces of its own on the GPU (VMs), binds buffers
// there, and gives batches at an address to queues, which are done in order.
// Nothing here looks into a batch: what it can reach is its address space.
// What waits for what is told by sync objects (sync.ts). The GPU's driver is
// in its agent (@/gpu/native); each bind and each job here is a number there
// (a token), and those that wait for others are given their numbers, so
// nobody waits here but who asks to.
//
// Video memory is mapped by programs where it is, write-combined; the
// machine's memory is frames of the pool, as their other memory, and always
// cached, whatever they ask for: the card's accesses to it are coherent with
// the CPU's. Nothing's moved from one to the other: where there's no more
// video memory, a buffer that may be elsewhere is.
//
// What isn't there: long-running and faulting VMs, user fences, submission to
// several engines at once, observation, protected content, and reading the
// engines' clock. Those calls fail as they do where hardware hasn't got them.
import type { NativeClient } from "@/gpu/native/client";
import type { Bind, Kind, Range, Token } from "@/gpu/native/protocol";
import { RENDER } from "@/gpu/native/protocol";
import {
  E2BIG,
  ECANCELED,
  EFAULT,
  EINVAL,
  ENOBUFS,
  ENODEV,
  ENOENT,
  ENOMEM,
  ENOSPC,
  EOPNOTSUPP,
  EPERM,
  fail,
} from "../errno";
import { PAGE, ZERO_FRAME } from "../pool";
import type { Pool } from "../pool";
import type { Thread } from "../process";
import type { DriverDesc } from "../renderer";
import { Access, PROT_WRITE } from "../space";
import type { AddressSpace, PageSource } from "../space";
import { MemoryFile, WaitQueue } from "../vfs";
import { Args, LINEAR, Numbered, nextOffset, sized } from "./driver";
import type {
  CardDriver,
  DriverOpen,
  PciPlace,
  Picture,
  Rows,
  Shareable,
  Shown,
} from "./driver";
import { DONE, Fence, all } from "./fence";
import type { SyncObject, SyncObjects } from "./sync";
import { Nameless } from "./syncfile";
import { Spans } from "./xevm";
import type { Bound } from "./xevm";

// ------------------------------------------------------------ the calls

const DEVICE_QUERY = 0x40;
const GEM_CREATE = 0x41;
const GEM_MMAP_OFFSET = 0x42;
const VM_CREATE = 0x43;
const VM_DESTROY = 0x44;
const VM_BIND = 0x45;
const EXEC_QUEUE_CREATE = 0x46;
const EXEC_QUEUE_DESTROY = 0x47;
const EXEC_QUEUE_GET_PROPERTY = 0x48;
const EXEC = 0x49;
/** Their structures' bytes. Those there are besides (up to 0x4f) aren't here. */
const SIZES = new Map([
  [DEVICE_QUERY, 40],
  [GEM_CREATE, 56],
  [GEM_MMAP_OFFSET, 40],
  [VM_CREATE, 32],
  [VM_DESTROY, 24],
  [VM_BIND, 136],
  [EXEC_QUEUE_CREATE, 48],
  [EXEC_QUEUE_DESTROY, 24],
  [EXEC_QUEUE_GET_PROPERTY, 40],
  [EXEC, 56],
]);
const LAST = 0x4f;

/** struct drm_xe_vm_bind_op, drm_xe_sync, drm_xe_engine_class_instance, drm_xe_ext_set_property. */
const BIND_OP = 80;
const SYNC = 48;
const ENGINE = 8;
const EXTENSION = 48;

const SYSTEM = 1;
const VRAM = 2;
/** GEM_CREATE's flags: memory when it's first used, for the display, where the CPU reaches it (it does everywhere), never compressed. */
const DEFER_BACKING = 1;
const SCANOUT = 2;
const NEEDS_VISIBLE = 4;
const NO_COMPRESSION = 8;
const WRITE_BACK = 1;
const WRITE_COMBINING = 2;

const SCRATCH_PAGE = 1;
/** Long-running, faulting, and what goes with that. */
const OTHER_VMS = 2 | 4 | 8;

const MAP = 0;
const UNMAP = 1;
const MAP_USERPTR = 2;
const UNMAP_ALL = 3;
const PREFETCH = 4;
const READONLY = 1;
/** (On a VM that doesn't fault, binds always are.) */
const IMMEDIATE = 2;
const NULL = 4;
/** (Only for an error's record; and only of protected buffers, which there are none of.) */
const DUMPABLE = 8;
const CHECK_PXP = 16;
const DECOMPRESS = 128;
const BIND_FLAGS =
  READONLY | IMMEDIATE | NULL | DUMPABLE | CHECK_PXP | DECOMPRESS;

/** Classes of engines are protocol.ts's kinds; and queues of binds. */
const BIND_CLASS = 5;
const LOW_LATENCY = 1;
const PRIORITY = 0;
const PXP_TYPE = 2;
const NO_STATE_CACHE_FIX = 6;
/** DRM_SCHED_PRIORITY_*: from low, 0, to high, which is root's. */
const NORMAL = 1;
const HIGH = 2;

const SYNCOBJ = 0;
const TIMELINE_SYNCOBJ = 1;
const USER_FENCE = 2;
const SIGNALS = 1;

// ------------------------------------------------------------ limits

const VA_BITS = 48;
const VA_END = 2 ** VA_BITS;
const SYNCS_MAX = 1024;
const BINDS_MAX = 65536;
const EXTENSIONS_MAX = 16;
/** Handles of one file's; and of all: pieces of memory the GPU has (fewer than its driver lets this kernel let go of at once, which would have none any more), address spaces, queues, and stretches that are bound. */
const HANDLES_MAX = 65536;
const PIECES_MAX = 49152;
const VMS_MAX = 1024;
const QUEUES_MAX = 4096;
const SPANS_MAX = 131072;
/** The most addresses one bind makes read as 0: that takes tables, too. */
const NULL_MAX = 2 ** 40;
/** What part of the machine's memory may be the GPU's. */
const SYSTEM_PART = 0.75;
/** Jobs and binds that aren't done, of one file's and of all: then whoever has more waits. */
const UNDONE_MAX = 512;
const UNDONE_ALL = 2048;

/**
 * The page attribute table's indices (xe_pat.c xe2_pat_table): which
 * programs mustn't have, which compress, and which are coherent with the
 * CPU's caches.
 */
const PATS = 28;
const RESERVED = [16, 17, 18, 19];
const COMPRESSED = [9, 10, 11, 12, 14, 15, 21, 25];
const COHERENT = [1, 2, 4, 5, 7, 22, 23, 26, 27];
/** Uncached, and it reads what's compressed: how a picture is copied. */
const COPY_PAT = 12;

type Counts = {
  vram: number;
  system: number;
  pieces: number;
  vms: number;
  queues: number;
  spans: number;
};

export class XeCard implements CardDriver {
  readonly desc: DriverDesc;
  readonly syncObjects = true;
  readonly shares = true;
  readonly draws = true;
  readonly modifier = LINEAR;
  readonly pci: PciPlace;
  readonly has: Counts = {
    vram: 0,
    system: 0,
    pieces: 0,
    vms: 0,
    queues: 0,
    spans: 0,
  };
  /** Jobs and binds it was told and hasn't done; whoever waits for them to be fewer. */
  undone = 0;
  readonly less = new WaitQueue();
  /** Things the GPU is to let go of, whose memory is there again then. */
  freeing = 0;
  /** By the driver's numbers. */
  readonly queues = new Map<number, Queue>();
  private readonly said = new Set<string>();

  constructor(
    readonly client: NativeClient,
    /** Programs' memory: the machine's, for the GPU. */
    readonly pool: Pool,
    private readonly log: (line: string) => void,
    /** Something a program waits for is there: that's between the agent's turns. */
    readonly arrived: () => void,
  ) {
    const { facts } = client;
    const at = /^(\w+):(\w+):(\w+)\.(\w+)$/.exec(facts.pci);
    const [domain, bus, device, fn] = (at?.slice(1) ?? [0, 0, 0, 0]).map((s) =>
      parseInt(String(s), 16),
    );
    this.pci = {
      domain,
      bus,
      device,
      fn,
      vendorId: 0x8086,
      deviceId: facts.device,
      subsystemVendor: facts.subsystem[0],
      subsystemId: facts.subsystem[1],
      revision: facts.revision,
    };
    this.desc = {
      name: "xe",
      version: [1, 1, 0],
      description: "Intel Xe2 Graphics",
      unique: `pci:${facts.pci}`,
      complete: true,
    };
    client.onBanned = (n, why) => {
      const q = this.queues.get(n);
      if (q === undefined) return;
      this.say(`a queue was stopped: ${why}`);
      q.banned = true;
    };
    client.onLost = (why) => {
      this.say(`the GPU is gone: ${why}`);
      this.less.wake();
      arrived();
    };
  }
  /** (Once: what a program does wrong it does again and again.) */
  say(what: string): void {
    if (this.said.size >= 64 || this.said.has(what)) return;
    this.said.add(what);
    this.log(what);
  }
  get lost(): boolean {
    return this.client.lost !== null;
  }
  /** It's lost, and off the bus, as its driver said. A driver whose agent just ended (client.ts lose()) says nothing. */
  get off(): boolean {
    return this.lost && this.client.lost !== "its driver is gone";
  }
  open(sync: SyncObjects | null): DriverOpen {
    return new XeOpen(this, sync!);
  }

  /** `done`: the GPU doesn't reach it any more, or (error) nobody knows. */
  free(buffer: number, done: (error: string | null) => void): void {
    this.freeing++;
    this.client.free(buffer, (error) => {
      this.freeing--;
      this.has.pieces--;
      done(error);
      this.less.wake();
      this.arrived();
    });
  }
  /** A fence of something the driver is told by `start`. */
  begin(
    order: object,
    start: (done: (error: string | null) => void) => Token,
    after: (error: string | null) => void = () => {},
  ): Fence {
    const f = new Fence();
    this.undone++;
    const token = start((error) => {
      this.undone--;
      after(error);
      f.settle(error !== null);
      this.less.wake();
      this.arrived();
    });
    f.job = { gpu: this, order, token };
    return f;
  }
  /** What of those another job of this GPU's has to wait for, by the driver's numbers: of what's done in order, the last. */
  tokens(fences: Iterable<Fence>): Token[] {
    const last = new Map<object, Token>();
    for (const f of fences)
      for (const { job } of f.leaves())
        if (job !== null && job.gpu === this)
          last.set(job.order, Math.max(job.token, last.get(job.order) ?? 0));
    return [...last.values()];
  }
  /** Those the GPU can't wait for itself. */
  foreign(fences: readonly Fence[]): Fence[] {
    return fences.flatMap((f) => f.leaves().filter((l) => l.job?.gpu !== this));
  }
}

// ------------------------------------------------------------ buffers

/** Frames of the pool's, with a reference to each, as stretches of memory. */
function stretches(pool: Pool, frames: readonly number[]): Range[] {
  const out: Range[] = [];
  for (const f of frames) {
    const phys = (pool.first + f) * PAGE;
    const last = out[out.length - 1];
    if (last !== undefined && last.phys + last.length === phys)
      last.length += PAGE;
    else out.push({ phys, length: PAGE });
  }
  return out;
}

/** Frames the GPU has: they're nobody else's before it says that it's done with them. */
class Lent {
  readonly number: number;
  constructor(
    private readonly card: XeCard,
    private readonly frames: readonly number[],
  ) {
    this.number = card.client.adopt(stretches(card.pool, frames));
  }
  end(): void {
    const { card, frames } = this;
    card.free(this.number, (error) => {
      // (The card may write there for ever, for all that's known.)
      if (error !== null && !card.off)
        return card.say(`memory the GPU had isn't given back: ${error}`);
      card.has.system -= frames.length * PAGE;
      for (const f of frames) card.pool.unref(f);
    });
  }
}
/** A file in memory whose frames the GPU can have. */
class LentFile {
  readonly memory: MemoryFile;
  private lent: Lent | null = null;
  constructor(
    private readonly card: XeCard,
    readonly size: number,
  ) {
    this.memory = new MemoryFile(card.pool, 0o600, 0, 0);
    this.memory.truncate(size);
    this.memory.users++;
    card.has.system += Math.ceil(size / PAGE) * PAGE;
    card.has.pieces++;
  }
  /** Whether the GPU could be told where it is: there may be no room for all of it. */
  back(): boolean {
    if (this.lent !== null) return true;
    const { memory } = this;
    const { pool } = memory;
    const pages = Math.ceil(this.size / PAGE);
    // (Not some of them, which it'd keep, where there isn't room for all.)
    let missing = 0;
    for (let i = 0; i < pages; i++) if (memory.frameAt(i) === 0) missing++;
    if (missing > pool.room) return false;
    const frames: number[] = [];
    for (let i = 0; i < pages; i++) {
      const f = memory.pageFrame(i);
      if (f <= 0) {
        for (const x of frames) pool.unref(x);
        return false;
      }
      frames.push(f);
    }
    this.lent = new Lent(this.card, frames);
    return true;
  }
  get number(): number {
    return this.lent!.number;
  }
  end(): void {
    const { has } = this.card;
    if (this.lent !== null) this.lent.end();
    else {
      has.system -= Math.ceil(this.size / PAGE) * PAGE;
      has.pieces--;
    }
    // (Its frames stay for as long as they're mapped, or the GPU has them.)
    this.memory.users--;
    this.memory.released();
  }
}

abstract class Memory implements Bound {
  private refs = 0;
  /** The driver's number for it. */
  abstract readonly number: number;
  ref(): void {
    this.refs++;
  }
  unref(): void {
    if (--this.refs === 0) this.gone();
  }
  protected abstract gone(): void;
}

/** A program's own pages, bound where they are: they stay the same ones, whatever it does with those addresses. */
class UserPages extends Memory {
  private readonly lent: Lent;
  constructor(
    private readonly card: XeCard,
    private readonly space: AddressSpace,
    private readonly frames: readonly number[],
  ) {
    super();
    card.has.system += frames.length * PAGE;
    card.has.pieces++;
    space.pins++;
    for (const f of frames) card.pool.pin(f);
    this.lent = new Lent(card, frames);
  }
  get number(): number {
    return this.lent.number;
  }
  protected gone(): void {
    const { card, space, frames } = this;
    space.pins--;
    for (const f of frames) card.pool.unpin(f);
    this.lent.end();
  }
}

/** A buffer object. */
abstract class XeBuffer extends Memory implements Shareable {
  /** Where in the card's file it's mapped. */
  readonly offset: number;
  readonly inode: Nameless;
  readonly work: { written: Fence; read: Fence } = {
    written: DONE,
    read: DONE,
  };
  abstract readonly pages: PageSource;

  constructor(
    readonly driver: XeCard,
    readonly size: number,
    /** It's only to be bound there, and nobody else's. */
    readonly vm: Vm | null,
    readonly compressible: boolean,
    /** Whether the CPU may cache it, for all its program knows. */
    readonly cached: boolean,
  ) {
    super();
    this.inode = new Nameless(size);
    this.offset = nextOffset(size);
  }
  show(p: Picture): Shown | null {
    const { width, height, offset, stride, modifier } = p;
    if (
      modifier[0] !== LINEAR[0] ||
      modifier[1] !== LINEAR[1] ||
      offset % 4 !== 0 ||
      stride % 4 !== 0 ||
      stride < width * 4 ||
      offset + stride * (height - 1) + width * 4 > this.size
    )
      return null;
    return new ShownBuffer(this, p);
  }
}

/** In video memory: its pages are the card's. */
class VideoBuffer extends XeBuffer implements PageSource {
  /** Where each stretch of it begins, in pages. */
  private readonly starts: number[] = [];
  constructor(
    card: XeCard,
    readonly number: number,
    private readonly ranges: readonly Range[],
    size: number,
    vm: Vm | null,
    compressible: boolean,
  ) {
    super(card, size, vm, compressible, false);
    let at = 0;
    for (const r of ranges) {
      this.starts.push(at);
      at += r.length / PAGE;
    }
  }
  get pages(): PageSource {
    return this;
  }
  devicePage(index: number): number {
    if (index < 0 || index * PAGE >= this.size) return 0;
    let i = 0;
    let hi = this.starts.length;
    while (hi - i > 1) {
      const mid = (i + hi) >> 1;
      if (this.starts[mid] <= index) i = mid;
      else hi = mid;
    }
    return this.ranges[i].phys / PAGE + (index - this.starts[i]);
  }
  /** (It has none: devicePage is asked.) */
  pageFrame(): number {
    return 0;
  }
  mapped(delta: number): void {
    if (delta > 0) this.ref();
    else this.unref();
  }
  protected gone(): void {
    const { driver, size } = this;
    driver.free(this.number, (error) => {
      if (error === null) driver.has.vram -= size;
    });
  }
}

/** In the machine's: frames of the pool, which are there once anybody wants them. */
class SystemBuffer extends XeBuffer {
  readonly file: LentFile;
  constructor(
    card: XeCard,
    size: number,
    vm: Vm | null,
    compressible: boolean,
    cached: boolean,
  ) {
    super(card, size, vm, compressible, cached);
    this.file = new LentFile(card, size);
  }
  get pages(): MemoryFile {
    return this.file.memory;
  }
  get number(): number {
    return this.file.number;
  }
  protected gone(): void {
    this.file.end();
  }
}

/** A buffer that's a window's contents. What's in video memory the GPU copies to the machine's, as the CPU reads it slowly there. */
class ShownBuffer implements Shown {
  /** Where it's copied to, from the first time on. */
  private copy: LentFile | null = null;
  private fetching = 0;
  private ended = false;
  constructor(
    private readonly buffer: XeBuffer,
    private readonly picture: Picture,
  ) {
    buffer.ref();
  }
  fetch(done: (rows: Rows | null) => void): void {
    const { buffer, picture } = this;
    const { driver, work } = buffer;
    this.fetching++;
    const came = (f: Fence, rows: Rows): void =>
      f.whenOver(() => {
        done(f.state === "failed" ? null : rows);
        this.fetching--;
        this.letGo();
      });
    if (buffer instanceof SystemBuffer) {
      const { offset, stride } = picture;
      // (What failed to be drawn is shown as it is.)
      return work.written.whenOver(() =>
        came(DONE, { memory: buffer.pages, offset, stride }),
      );
    }
    const width = picture.width * 4;
    const to = (this.copy ??= new LentFile(driver, width * picture.height));
    // (A client that shows it again and again isn't waited for by anybody.)
    if (driver.lost || driver.undone >= 2 * UNDONE_ALL || !to.back()) {
      this.fetching--;
      return done(null);
    }
    const f = driver.begin({}, (done) =>
      driver.client.copy(
        buffer.number,
        to.number,
        {
          offset: picture.offset,
          stride: picture.stride,
          toOffset: 0,
          toStride: width,
          width,
          height: picture.height,
          pat: COPY_PAT,
        },
        driver.tokens([work.written]),
        done,
      ),
    );
    // (Whoever draws there next waits until it's been read.)
    work.read = all([work.read, f]);
    came(f, { memory: to.memory, offset: 0, stride: width });
  }
  end(): void {
    this.ended = true;
    this.letGo();
  }
  private letGo(): void {
    if (!this.ended || this.fetching > 0) return;
    this.ended = false;
    this.copy?.end();
    this.buffer.unref();
  }
}

// ------------------------------------------------------------ address spaces and queues

class Vm {
  readonly spans = new Spans<Memory>();
  /** The last thing each queue of it was given: what's unbound may be in use until then. */
  readonly jobs = new Map<Queue, Fence>();
  /** The last bind. */
  last: Fence = DONE;
  /** It has no use any more: it was destroyed, or a bind of it failed. */
  dead = false;
  /** It's gone for the driver, too, and its queues with it. */
  ended = false;
  constructor(readonly number: number) {}

  /** What's still being done there. */
  busy(): Fence[] {
    const out: Fence[] = [];
    for (const [q, f] of this.jobs) {
      if (f.pending) out.push(f);
      else if (q.ended) this.jobs.delete(q);
    }
    return out;
  }
}
class Queue {
  banned = false;
  ended = false;
  last: Fence = DONE;
  constructor(
    readonly vm: Vm,
    /** Null: it's a queue of binds. */
    readonly number: number | null,
  ) {}
}

/** What a call is to wait for, and what waits for it. */
type Syncs = {
  waits: Fence[];
  signals: { object: SyncObject; point: number }[];
};

/** Something the driver was asked, kept by the thread while its call is made again. */
type Asked<T> = {
  answer: { value: T } | { error: unknown } | null;
  queue: WaitQueue;
  taken: boolean;
};

class XeOpen implements DriverOpen {
  private readonly handles = new Numbered<XeBuffer>();
  private readonly numbers = new Map<XeBuffer, number>();
  private readonly offsets = new Map<number, XeBuffer>();
  private readonly vms = new Numbered<Vm>();
  private readonly queues = new Numbered<Queue>();
  /** Jobs and binds of its that aren't done. */
  private undone = 0;

  constructor(
    private readonly card: XeCard,
    private readonly sync: SyncObjects,
  ) {}

  closed(): void {
    for (const q of this.queues.values()) this.endQueue(q);
    this.queues.clear();
    for (const v of this.vms.values()) this.endVm(v);
    this.vms.clear();
    for (const b of this.handles.values()) b.unref();
    this.handles.clear();
    this.numbers.clear();
    this.offsets.clear();
  }

  control(t: Thread, request: number, data: Uint8Array): number | null {
    const n = request & 0xff;
    if (((request >>> 8) & 0xff) !== 0x64 || n < DEVICE_QUERY || n > LAST)
      return null;
    const size = SIZES.get(n);
    if (size === undefined) return fail(EOPNOTSUPP);
    if (this.card.lost) return fail(ECANCELED);
    return sized(data, size, (a) => this.call(t, n, a));
  }
  private call(t: Thread, n: number, a: Args): number {
    switch (n) {
      case DEVICE_QUERY:
        return this.query(t, a);
      case GEM_CREATE:
        return this.create(t, a);
      case GEM_MMAP_OFFSET: {
        a.zero(0, 8);
        a.zero(24, 16);
        // (Its flag is for a page that's a barrier: programs have another way.)
        if (a.u32(12) !== 0) return fail(EINVAL);
        a.put64(16, this.buffer(a.u32(8)).offset);
        return 0;
      }
      case VM_CREATE:
        return this.createVm(t, a);
      case VM_DESTROY: {
        a.zero(4, 20);
        const v = this.vms.delete(a.u32(0)) ?? fail(ENOENT);
        this.endVm(v);
        return 0;
      }
      case VM_BIND:
        return this.bind(t, a);
      case EXEC_QUEUE_CREATE:
        return this.createQueue(t, a);
      case EXEC_QUEUE_DESTROY: {
        a.zero(4, 20);
        this.endQueue(this.queues.delete(a.u32(0)) ?? fail(ENOENT));
        return 0;
      }
      case EXEC_QUEUE_GET_PROPERTY: {
        a.zero(24, 16);
        const q = this.queue(a.u32(8));
        // (The one there is: whether it was banned, for a hang.)
        if (a.u32(12) !== 0) return fail(EINVAL);
        a.put64(16, q.banned || q.vm.dead ? 1 : 0);
        return 0;
      }
      default:
        return this.exec(t, a);
    }
  }

  // ---------------------------------------------------------------- waiting

  /** What `ask` comes to. If the call ends before it's known, or without taking it, `drop` has it. */
  private answer<T>(
    t: Thread,
    ask: () => Promise<T>,
    drop: (v: T) => void = () => {},
  ): T {
    let w = t.call.asked as Asked<T> | undefined;
    if (w === undefined) {
      const mine: Asked<T> = {
        answer: null,
        queue: new WaitQueue(),
        taken: false,
      };
      w = t.call.asked = mine;
      let over = false;
      const leave = (): void => {
        if (!mine.taken && mine.answer !== null && "value" in mine.answer)
          drop(mine.answer.value);
      };
      t.call.cleanup = () => {
        over = true;
        leave();
      };
      const came = (answer: Asked<T>["answer"]): void => {
        mine.answer = answer;
        if (over) return leave();
        mine.queue.wake();
        this.card.arrived();
      };
      ask().then(
        (value) => came({ value }),
        (error: unknown) => came({ error }),
      );
    }
    if (w.answer === null) return t.block([w.queue, this.card.less]);
    if ("error" in w.answer) throw w.answer.error;
    w.taken = true;
    return w.answer.value;
  }
  /** ENOMEM if there isn't; but what the GPU is letting go of is waited for: before anything's changed. */
  private enough(t: Thread, there: boolean): void {
    if (there) return;
    if (this.card.freeing > 0) return t.block([this.card.less]);
    fail(ENOMEM);
  }
  /** Waits until there's less to do, if there's much: before anything's changed. */
  private pace(t: Thread): void {
    if (this.undone >= UNDONE_MAX || this.card.undone >= UNDONE_ALL)
      t.block([this.card.less]);
  }
  /** A job or a bind of this file's. */
  private begin(
    order: object,
    start: (done: (error: string | null) => void) => Token,
    after?: (error: string | null) => void,
  ): Fence {
    this.undone++;
    const f = this.card.begin(order, start, after);
    f.whenOver(() => this.undone--);
    return f;
  }

  /** What a call says of sync objects: ENOENT for one that isn't there, EINVAL for one to wait for that nothing was submitted for. */
  private syncs(t: Thread, at: number, count: number): Syncs {
    const out: Syncs = { waits: [], signals: [] };
    if (count > SYNCS_MAX) return fail(EINVAL);
    if (count === 0) return out;
    const b = t.readBytes(at, count * SYNC);
    for (let i = 0; i < count; i++) {
      const s = new Args(b.subarray(i * SYNC, (i + 1) * SYNC));
      const type = s.u32(8);
      const flags = s.u32(12);
      s.zero(32, 16);
      if (flags & ~SIGNALS) return fail(EINVAL);
      if (type === USER_FENCE) return fail(EOPNOTSUPP);
      if (type !== SYNCOBJ && type !== TIMELINE_SYNCOBJ) return fail(EINVAL);
      const point = type === SYNCOBJ ? 0 : s.u64(24);
      if (s.u32(20) !== 0 || (type !== SYNCOBJ && point === 0))
        return fail(EINVAL);
      const object = this.sync.find(s.u32(16));
      if (flags & SIGNALS) out.signals.push({ object, point });
      else out.waits.push(object.at(point) ?? fail(EINVAL));
    }
    // (There's nothing yet that would be waited for so: only this GPU does things.)
    const foreign = this.card.foreign(out.waits);
    if (foreign.length > 0) return t.block(foreign.flatMap((f) => f.queues()));
    return out;
  }
  private signal(s: Syncs, f: Fence): void {
    for (const { object, point } of s.signals)
      if (point === 0) object.replace(f);
      else object.add(point, f);
  }

  // ---------------------------------------------------------------- queries

  private query(t: Thread, a: Args): number {
    a.zero(0, 8);
    a.zero(24, 16);
    const { facts } = this.card.client;
    const which = a.u32(8);
    const size = a.u32(12);
    /** Says how much there is, or gives it. */
    const give = (length: number, make: () => Uint8Array): number => {
      if (size === 0) a.put32(12, length);
      else if (size !== length) return fail(EINVAL);
      else t.writeBytes(a.u64(16), make());
      return 0;
    };
    switch (which) {
      case 0: {
        const { engines } = facts;
        return give(8 + engines.length * 32, () => {
          const o = new Args(new Uint8Array(8 + engines.length * 32));
          o.put32(0, engines.length);
          engines.forEach((e, i) => {
            o.put16(8 + i * 32, e.kind);
            o.put16(10 + i * 32, e.instance);
          });
          return o.bytes;
        });
      }
      case 1:
        return give(8 + 2 * 88, () => this.regions(t));
      case 2:
        return give(8 + 5 * 8, () => {
          const o = new Args(new Uint8Array(8 + 5 * 8));
          o.put32(0, 5);
          o.put32(8, facts.device + facts.revision * 65536);
          // It has video memory, takes NO_COMPRESSION, and queues without the state cache's fix.
          o.put32(16, 1 | 8 | 16);
          o.put32(24, PAGE);
          o.put32(32, VA_BITS);
          o.put32(40, t.proc.euid === 0 ? HIGH : NORMAL);
          return o.bytes;
        });
      case 3:
        return give(8 + 96, () => {
          const o = new Args(new Uint8Array(8 + 96));
          o.put32(0, 1);
          o.put32(8 + 12, facts.clockHz);
          o.put32(8 + 16, VRAM);
          o.put32(8 + 24, SYSTEM);
          o.put16(8 + 32, facts.gmdid >>> 22);
          o.put16(8 + 34, (facts.gmdid >>> 14) & 0xff);
          o.put16(8 + 36, facts.gmdid & 0x3f);
          return o.bytes;
        });
      case 4:
        return give(facts.table.length, () => facts.table);
      case 5:
        return give(TOPOLOGY, () => this.topology());
      case 7: {
        // (Which one's asked for is in the memory it goes to.)
        if (size === 32) {
          const q = new Args(t.readBytes(a.u64(16), 32));
          q.zero(2, 2);
          q.zero(20, 12);
          if (q.u16(0) === 1) return fail(ENODEV);
          if (q.u16(0) !== 0) return fail(EINVAL);
        }
        return give(32, () => {
          const o = new Args(new Uint8Array(32));
          facts.submission.forEach((v, i) => o.put32(8 + i * 4, v));
          return o.bytes;
        });
      }
      // The engines' clock, OA units, protected content, stalls: nothing here has them.
      case 6:
      case 8:
      case 9:
      case 10:
        return fail(ENODEV);
    }
    return fail(EINVAL);
  }
  private regions(t: Thread): Uint8Array {
    const { client } = this.card;
    const used = this.answer(t, () => client.used());
    const { total, visible } = client.facts.vram;
    const o = new Args(new Uint8Array(8 + 2 * 88));
    o.put32(0, 2);
    // (System memory's class and number are 0.)
    o.put32(8 + 4, PAGE);
    o.put64(8 + 8, systemRoom(t));
    o.put64(8 + 16, Math.min(this.card.has.system, systemRoom(t)));
    const vram = 8 + 88;
    o.put16(vram, 1);
    o.put16(vram + 2, 1);
    o.put32(vram + 4, PAGE);
    o.put64(vram + 8, total);
    o.put64(vram + 16, Math.min(used, total));
    o.put64(vram + 24, visible);
    // (Where a buffer is isn't known: it's as if those the CPU reaches went first.)
    o.put64(vram + 32, Math.min(used, visible));
    return o.bytes;
  }
  private topology(): Uint8Array {
    const { geometry, compute, eus, nodes, banks } =
      this.card.client.facts.topology;
    const o = new Args(new Uint8Array(TOPOLOGY));
    let at = 0;
    /** One mask, of the main GT (0). */
    const mask = (type: number, bytes: number, words: ArrayLike<number>) => {
      o.put16(at + 2, type);
      o.put32(at + 4, bytes);
      for (let i = 0; i < words.length && i * 4 < bytes; i++)
        o.put32(at + 8 + i * 4, words[i]);
      at += 8 + bytes;
    };
    // (xe_gt_topology.c load_l3_bank_mask: each node's banks, 4 bits.)
    const l3 = [0, 0];
    for (let n = 0; n < 16; n++)
      if ((nodes >>> n) & 1)
        l3[n >> 3] = (l3[n >> 3] | ((banks & 0xf) << ((n & 7) * 4))) >>> 0;
    mask(1, 16, geometry);
    mask(2, 16, compute);
    mask(3, 8, l3);
    mask(5, 8, [eus >>> 0]);
    return o.bytes;
  }

  // ---------------------------------------------------------------- buffers

  private buffer(handle: number): XeBuffer {
    return this.handles.get(handle) ?? fail(ENOENT);
  }
  private handle(b: XeBuffer): number {
    const had = this.numbers.get(b);
    if (had !== undefined) return had;
    if (this.handles.size >= HANDLES_MAX) return fail(ENOSPC);
    b.ref();
    const n = this.handles.add(b);
    this.numbers.set(b, n);
    this.offsets.set(b.offset, b);
    return n;
  }
  close(handle: number): boolean {
    const b = this.handles.delete(handle);
    if (b === undefined) return false;
    this.numbers.delete(b);
    this.offsets.delete(b.offset);
    b.unref();
    return true;
  }
  share(_t: Thread, handle: number): Shareable {
    const b = this.buffer(handle);
    return b.vm === null ? b : fail(EPERM);
  }
  take(_t: Thread, s: Shareable): number {
    return s instanceof XeBuffer ? this.handle(s) : fail(EINVAL);
  }
  mapping(
    offset: number,
    length: number,
  ): { source: PageSource; offset: number } | null {
    const whole = this.offsets.get(offset);
    if (whole !== undefined)
      return length <= whole.size ? { source: whole.pages, offset: 0 } : null;
    for (const b of this.handles.values())
      if (offset >= b.offset && offset + length <= b.offset + b.size)
        return { source: b.pages, offset: offset - b.offset };
    return null;
  }

  private create(t: Thread, a: Args): number {
    const size = a.u64(8);
    const placement = a.u32(16);
    const flags = a.u32(20);
    const caching = a.u16(32);
    a.zero(28, 4);
    a.zero(34, 22);
    this.extensions(t, a.u64(0), (property, value) => {
      // (The only one: protected content, or not.)
      if (property !== 0) fail(EINVAL);
      if (value !== 0) fail(ENODEV);
    });
    if (
      placement === 0 ||
      placement & ~(SYSTEM | VRAM) ||
      flags & ~(DEFER_BACKING | SCANOUT | NEEDS_VISIBLE | NO_COMPRESSION) ||
      size === 0 ||
      size % PAGE !== 0 ||
      (flags & NEEDS_VISIBLE && !(placement & VRAM)) ||
      (caching !== WRITE_BACK && caching !== WRITE_COMBINING) ||
      (caching === WRITE_BACK && (placement & VRAM || flags & SCANOUT))
    )
      return fail(EINVAL);
    const vm =
      a.u32(24) === 0 ? null : (this.vms.get(a.u32(24)) ?? fail(ENOENT));
    const { card } = this;
    const { has, client } = card;
    if (this.handles.size >= HANDLES_MAX) return fail(ENOSPC);
    if (t.call.asked === undefined)
      this.enough(t, has.pieces < t.kernel.room(PIECES_MAX));
    const compressible = (flags & NO_COMPRESSION) === 0;
    if (placement & VRAM) {
      const made = this.video(t, size);
      if (made !== null) {
        const b = new VideoBuffer(
          card,
          made.buffer,
          made.ranges,
          size,
          vm,
          compressible,
        );
        a.put32(28, this.handle(b));
        return 0;
      }
      if (!(placement & SYSTEM) || client.lost !== null) return fail(ENOMEM);
    }
    this.enough(t, has.system + size <= t.kernel.room(systemRoom(t)));
    if (!(flags & DEFER_BACKING)) this.enough(t, size / PAGE <= card.pool.room);
    const b = new SystemBuffer(
      card,
      size,
      vm,
      compressible,
      caching === WRITE_BACK,
    );
    if (!(flags & DEFER_BACKING) && !b.file.back()) {
      b.ref();
      b.unref();
      return fail(ENOMEM);
    }
    a.put32(28, this.handle(b));
    return 0;
  }
  /** Video memory, cleared; null: there isn't that much. */
  private video(
    t: Thread,
    size: number,
  ): { buffer: number; ranges: Range[] } | null {
    const { has, client } = this.card;
    const { total } = client.facts.vram;
    if (t.call.asked === undefined) {
      if (has.vram + size > t.kernel.room(total)) {
        if (this.card.freeing > 0) return t.block([this.card.less]);
        return null;
      }
      // (Counted from now on, whoever comes to have it.)
      has.vram += size;
      has.pieces++;
    }
    try {
      return this.answer(
        t,
        () =>
          client.make(size, "vram").catch((e: unknown) => {
            has.vram -= size;
            has.pieces--;
            throw e;
          }),
        (m) =>
          this.card.free(m.buffer, (error) => {
            if (error === null) has.vram -= size;
          }),
      );
    } catch (e) {
      if (e instanceof Error) return null;
      throw e;
    }
  }

  /** Extensions, a list in the program's memory: properties to be set. */
  private extensions(
    t: Thread,
    at: number,
    set: (property: number, value: number) => void,
  ): void {
    for (let n = 0; at !== 0; n++) {
      if (n >= EXTENSIONS_MAX) return fail(E2BIG);
      const e = new Args(t.readBytes(at, EXTENSION));
      if (e.u32(8) !== 0) return fail(EINVAL);
      e.zero(12, 4);
      e.zero(20, 4);
      set(e.u32(16), e.u64(24));
      at = e.u64(0);
    }
  }

  // ---------------------------------------------------------------- address spaces

  private createVm(t: Thread, a: Args): number {
    a.zero(0, 8);
    a.zero(16, 16);
    const flags = a.u32(8);
    if (flags & ~(SCRATCH_PAGE | OTHER_VMS)) return fail(EINVAL);
    if (flags & OTHER_VMS) return fail(EOPNOTSUPP);
    const { has, client } = this.card;
    if (has.vms >= t.kernel.room(VMS_MAX)) return fail(ENOMEM);
    has.vms++;
    const v = new Vm(client.space((flags & SCRATCH_PAGE) !== 0));
    a.put32(12, this.vms.add(v));
    return 0;
  }
  private endVm(v: Vm): void {
    const { has, client } = this.card;
    v.dead = v.ended = true;
    has.vms--;
    has.spans -= v.spans.size;
    // (Its queues that weren't ended go with it: what they had to do failed.)
    client.endSpace(v.number);
    // (Memory that's freed is only somebody else's once the GPU can't reach it.)
    for (const b of v.spans.end()) b.unref();
  }

  private bind(t: Thread, a: Args): number {
    const vm = this.vms.get(a.u32(8)) ?? fail(EINVAL);
    a.zero(0, 8);
    a.zero(16, 4);
    a.zero(104, 4);
    a.zero(120, 16);
    const count = a.u32(20);
    if (a.u32(108) > SYNCS_MAX) return fail(EINVAL);
    if (count > BINDS_MAX) return fail(ENOBUFS);
    const b =
      count > 1
        ? t.readBytes(a.u64(24), count * BIND_OP)
        : a.bytes.subarray(24, 24 + BIND_OP);
    const ops = Array.from({ length: count }, (_, i) =>
      this.bindOp(new Args(b.subarray(i * BIND_OP, (i + 1) * BIND_OP)), vm),
    );
    const queue = a.u32(12) === 0 ? null : this.queue(a.u32(12));
    if (queue !== null && (queue.number !== null || queue.vm !== vm))
      return fail(EINVAL);
    if (vm.dead) return fail(ENOENT);
    const syncs = this.syncs(t, a.u64(112), a.u32(108));
    const { card } = this;
    /** Nothing's to be changed: it's done when what was before is. */
    const nothing = (): number => {
      if (syncs.waits.length > 0) return fail(EOPNOTSUPP);
      this.signal(syncs, queue === null ? vm.last : queue.last);
      return 0;
    };
    if (count === 0) return nothing();
    this.pace(t);
    // (Each cuts one stretch in two at the most, and adds one.)
    if (card.has.spans + 2 * count > t.kernel.room(SPANS_MAX))
      return fail(ENOMEM);
    for (const { buffer } of ops)
      if (buffer instanceof SystemBuffer) this.enough(t, buffer.file.back());
    const own = this.pinned(t, ops);

    // From here on nothing fails.
    const before = vm.spans.size;
    const binds: Bind[] = [];
    const gone: Memory[] = [];
    let replaced = false;
    const clear = (start: number, end: number): boolean => {
      const had = vm.spans.clear(start, end);
      if (had === null) return false;
      gone.push(...had);
      return (replaced = true);
    };
    ops.forEach((o, i) => {
      const { va, size, pat, buffer } = o;
      const none = (va: number, size: number): void =>
        void binds.push({ va, size, pat: 0, write: false, what: "none" });
      switch (o.op) {
        case MAP:
        case MAP_USERPTR: {
          const what = own.get(i) ?? buffer;
          clear(va, va + size);
          vm.spans.put(va, va + size, what, o.offset);
          binds.push({
            va,
            size,
            pat,
            write: (o.flags & READONLY) === 0,
            what:
              what === null
                ? "null"
                : { buffer: what.number, offset: o.offset },
          });
          break;
        }
        case UNMAP:
          if (clear(va, va + size)) none(va, size);
          break;
        case UNMAP_ALL:
          for (const { start, end } of vm.spans.of(buffer!)) {
            clear(start, end);
            none(start, end - start);
          }
          break;
        // (PREFETCH: everything's where it is.)
      }
    });
    card.has.spans += vm.spans.size - before;
    if (binds.length === 0) return nothing();
    // What was there may be in use by what's been submitted.
    const waits = card.tokens(
      replaced ? [...syncs.waits, ...vm.busy()] : syncs.waits,
    );
    const f = this.begin(
      vm,
      (done) => card.client.bind(vm.number, binds, waits, done),
      (error) => {
        if (error !== null) {
          // (What's bound there isn't what it's thought to be.)
          card.say(`a bind failed: ${error}`);
          vm.dead = true;
        }
        for (const b of gone) b.unref();
      },
    );
    vm.last = f;
    if (queue !== null) queue.last = f;
    this.signal(syncs, f);
    return 0;
  }
  private bindOp(o: Args, vm: Vm): BindOp {
    const handle = o.u32(8);
    const pat = o.u16(12);
    const op = o.u32(40);
    const flags = o.u32(44);
    const user = op === MAP_USERPTR;
    // (What's unbound doesn't say where it was from.)
    const offset = op === MAP || user ? o.u64(16) : 0;
    const size = o.u64(24);
    const va = o.address(32);
    const region = o.u32(48);
    const all = op === UNMAP_ALL;
    const zero = (flags & NULL) !== 0;
    const compressed = COMPRESSED.includes(pat);
    if (pat >= PATS || RESERVED.includes(pat)) return fail(EINVAL);
    if (op > PREFETCH || flags & ~BIND_FLAGS) return fail(EINVAL);
    if (op !== MAP && flags & (NULL | DECOMPRESS)) return fail(EINVAL);
    if (zero && (handle !== 0 || offset !== 0)) return fail(EINVAL);
    if (flags & DECOMPRESS) return fail(compressed ? EINVAL : EOPNOTSUPP);
    // A buffer is named where there is one, and nowhere else.
    if ((handle !== 0) !== (all || (op === MAP && !zero))) return fail(EINVAL);
    if (user && (compressed || !COHERENT.includes(pat))) return fail(EINVAL);
    if (region > 1 || (region !== 0 && op !== PREFETCH)) return fail(EINVAL);
    if (offset % PAGE !== 0 || size % PAGE !== 0 || va % PAGE !== 0)
      return fail(EINVAL);
    if (all ? size !== 0 || va !== 0 : size === 0) return fail(EINVAL);
    if (va + size > VA_END) return fail(EINVAL);
    if (zero && size > NULL_MAX) return fail(ENOMEM);
    let buffer: XeBuffer | null = null;
    if (handle !== 0) {
      buffer = this.buffer(handle);
      if (buffer.vm !== null && buffer.vm !== vm) return fail(EINVAL);
      if (offset + size > buffer.size) return fail(EINVAL);
      if (compressed && !buffer.compressible) return fail(EINVAL);
      if (buffer.cached && !COHERENT.includes(pat)) return fail(EINVAL);
    }
    return { op, flags, va, size, pat, buffer, offset };
  }
  /** The program's own pages that are to be bound, by which bind it's for. They're offsets into themselves then. */
  private pinned(t: Thread, ops: BindOp[]): Map<number, UserPages> {
    const { pool } = t.kernel;
    const { space } = t.proc;
    const { has } = this.card;
    const taken = new Map<number, number[]>();
    let pages = 0;
    const back = (): void => {
      for (const frames of taken.values())
        for (const f of frames) pool.unref(f);
    };
    try {
      ops.forEach((o, i) => {
        if (o.op !== MAP_USERPTR) return;
        pages += o.size / PAGE;
        this.enough(
          t,
          has.pieces + taken.size < t.kernel.room(PIECES_MAX) &&
            has.system + pages * PAGE <= t.kernel.room(systemRoom(t)),
        );
        const frames: number[] = [];
        taken.set(i, frames);
        for (let at = o.offset; at < o.offset + o.size; at += PAGE) {
          // (Written, if it can be: it'd be another page once it is.)
          const m = space.find(at);
          const access =
            m !== null && m.prot & PROT_WRITE ? Access.Write : Access.Read;
          const frame = space.touch(at, access);
          if (frame < 0) {
            t.kernel.nodes.orWait();
            fail(EFAULT);
          }
          // Only the program's own: a file's pages are the filesystem's to take back, and nobody writes the one that's all zeroes.
          if (frame === ZERO_FRAME || !pool.mine(frame)) fail(EFAULT);
          if (access === Access.Read && !(o.flags & READONLY)) fail(EFAULT);
          pool.ref(frame);
          frames.push(frame);
        }
      });
    } catch (e) {
      back();
      throw e;
    }
    const out = new Map<number, UserPages>();
    for (const [i, frames] of taken) {
      out.set(i, new UserPages(this.card, space, frames));
      ops[i].offset = 0;
    }
    return out;
  }

  // ---------------------------------------------------------------- queues

  private queue(n: number): Queue {
    return this.queues.get(n) ?? fail(ENOENT);
  }
  private endQueue(q: Queue): void {
    const { has, client, queues } = this.card;
    q.ended = true;
    if (q.number === null) return;
    has.queues--;
    queues.delete(q.number);
    if (!q.vm.ended) client.endQueue(q.number);
  }

  private createQueue(t: Thread, a: Args): number {
    a.zero(32, 16);
    const width = a.u16(8);
    const places = a.u16(10);
    if (a.u32(16) & ~LOW_LATENCY || width === 0 || places === 0)
      return fail(EINVAL);
    if (width * places > 9) return fail(EINVAL);
    const b = new Args(t.readBytes(a.u64(24), width * places * ENGINE));
    const engines = Array.from({ length: width * places }, (_, i) => ({
      kind: b.u16(i * ENGINE),
      instance: b.u16(i * ENGINE + 2),
    }));
    for (let i = 0; i < engines.length; i++) b.zero(i * ENGINE + 4, 4);
    const [first] = engines;
    const binds = first.kind === BIND_CLASS;
    const there = this.card.client.facts.engines;
    if (binds) {
      if (width !== 1 || places !== 1 || first.instance !== 0)
        return fail(EINVAL);
    } else
      for (const e of engines)
        if (
          e.kind !== first.kind ||
          !there.some((x) => x.kind === e.kind && x.instance === e.instance)
        )
          return fail(EINVAL);
    if (width !== 1) return fail(EOPNOTSUPP);
    let priority = NORMAL;
    let noStateCacheFix = false;
    this.extensions(t, a.u64(0), (property, value) => {
      switch (property) {
        case PRIORITY:
          if (value > HIGH) fail(EINVAL);
          if (value > NORMAL && t.proc.euid !== 0) fail(EPERM);
          priority = value;
          return;
        case PXP_TYPE:
          if (value !== 0) fail(ENODEV);
          return;
        case NO_STATE_CACHE_FIX:
          if (first.kind !== RENDER) fail(EOPNOTSUPP);
          noStateCacheFix = value !== 0;
          return;
      }
      // (Timeslices, replayed states and groups of queues.)
      fail(property > NO_STATE_CACHE_FIX ? EINVAL : EOPNOTSUPP);
    });
    const vm = this.vms.get(a.u32(12)) ?? fail(ENOENT);
    if (vm.dead) return fail(ENOENT);
    const { has, client, queues } = this.card;
    if (this.queues.size >= HANDLES_MAX) return fail(ENOSPC);
    if (has.queues >= t.kernel.room(QUEUES_MAX)) return fail(ENOMEM);
    let q: Queue;
    if (binds) q = new Queue(vm, null);
    else {
      has.queues++;
      const n = client.queue(vm.number, first.kind as Kind, {
        instance: first.instance,
        // (GuC's: 3 is the lowest.)
        priority: 3 - priority,
        noStateCacheFix,
      });
      queues.set(n, (q = new Queue(vm, n)));
    }
    a.put32(20, this.queues.add(q));
    return 0;
  }

  private exec(t: Thread, a: Args): number {
    a.zero(0, 8);
    a.zero(34, 22);
    const count = a.u16(32);
    const q = this.queue(a.u32(8));
    if (q.number === null || count > 1) return fail(EINVAL);
    if (q.banned || q.vm.dead) return fail(ECANCELED);
    const batch = count === 0 ? 0 : a.address(24);
    // (The ring's jump there drops the rest.)
    if (batch % 8 !== 0) return fail(EINVAL);
    const syncs = this.syncs(t, a.u64(16), a.u32(12));
    if (count === 0) {
      // It's done when what the queue has to do is.
      if (syncs.waits.length > 0) return fail(EOPNOTSUPP);
      this.signal(syncs, q.last);
      return 0;
    }
    this.pace(t);
    const { client } = this.card;
    const waits = this.card.tokens(syncs.waits);
    const f = this.begin(
      q,
      (done) => client.run(q.number!, batch, waits, done),
      (error) => {
        // (It was banned, or there never was one: there wasn't room.)
        if (error !== null) q.banned = true;
      },
    );
    q.last = f;
    q.vm.jobs.set(q, f);
    this.signal(syncs, f);
    return 0;
  }
}

type BindOp = {
  op: number;
  flags: number;
  va: number;
  size: number;
  pat: number;
  buffer: XeBuffer | null;
  /** Into the buffer; or the program's address. */
  offset: number;
};

/** Four masks: cores that draw, that compute, L3 banks, EUs. */
const TOPOLOGY = 4 * 8 + 16 + 16 + 8 + 8;
/** Bytes of the machine's memory there can be for the GPU, in all. */
const systemRoom = (t: Thread): number =>
  Math.floor((t.kernel.pool.frames * SYSTEM_PART) / 256) * 256 * PAGE;
