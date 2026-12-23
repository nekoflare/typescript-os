// Processes and threads: what they are, waiting, signals, forking, ending,
// and the loop that runs them. System calls are in files.ts, processes.ts,
// and so on (calls.ts).
//
// A system call is a function that does all it has to at once, or calls
// block() to wait for something: that throws, the thread waits on the queues
// it named, and once one of them is woken the same call is made again from
// the start. What a call must remember between its attempts (a deadline,
// how much it has written) it keeps in thread.call.
import { ContextArena, Cpu, Exit } from "./cpu";
import { FREE_WORD } from "@/fs/frames";
import { ROOT } from "@/fs/vnode";
import type { Credentials } from "@/fs/vnode";
import { OutOfMemory, Pool } from "./pool";
import type { HostMemory } from "./pool";
import { Access, AddressSpace, Fault, setMachine } from "./space";
import type { Machine } from "./space";
import {
  EAGAIN,
  EFAULT,
  EINTR,
  ENAMETOOLONG,
  ENOMEM,
  ENOSYS,
  SysError,
  fail,
} from "./errno";
import { FD, RLIMIT, SA, SI_CODES } from "./abi";
import { releaseRobust } from "./atomics";
import { Ldts, dropLdt, useLdt } from "./segments";
import { SIG, SIGNAL_NAMES, defaultAction, deliver, signalOf } from "./signals";
import type { SigAction, SigInfo } from "./signals";
import { Nodes } from "./nodes";
import type { Node } from "./nodes";
import { Later } from "./port";
import type { FilePort } from "./port";
import type { OpenDevice } from "./devices";
import { WaitQueue, keepReserve, stringOf } from "./vfs";
import type { OpenFile } from "./vfs";
import type { Inet } from "./inet";
import type { Sound } from "./oss";
import type { Drm } from "./drm";
import type { Serial } from "./serial";
import type { ToNet, ToSerial, ToSound } from "./protocol";
import type { Tty } from "./tty";

/** What block() throws. */
const BLOCKED = { blocked: true };

/** A file descriptor: the file, and FD_CLOEXEC and FD_CLOFORK. */
export type FdEntry = { file: OpenFile; flags: number };

/** File descriptors, shared by a process's threads. */
export class FdTable {
  fds: (FdEntry | null)[] = [];
  limit = 1024;
  /** A file was closed here (whatever else keeps it open). */
  onClose: ((file: OpenFile) => void) | null = null;
  get(fd: number): FdEntry | null {
    return fd >= 0 && fd < this.fds.length ? this.fds[fd] : null;
  }
  /** Puts `file` at the lowest free number from `from` on; -1 if there are too many. */
  add(file: OpenFile, flags: number, from = 0): number {
    let fd = from;
    while (fd < this.fds.length && this.fds[fd] !== null) fd++;
    if (fd >= this.limit) return -1;
    while (this.fds.length <= fd) this.fds.push(null);
    this.fds[fd] = { file: file.ref(), flags };
    return fd;
  }
  put(fd: number, file: OpenFile, flags: number): void {
    file.ref();
    this.close(fd);
    while (this.fds.length <= fd) this.fds.push(null);
    this.fds[fd] = { file, flags };
  }
  close(fd: number): boolean {
    const e = this.get(fd);
    if (e === null) return false;
    this.fds[fd] = null;
    this.onClose?.(e.file);
    e.file.unref();
    return true;
  }
  clone(): FdTable {
    const t = new FdTable();
    t.limit = this.limit;
    t.fds = this.fds.map((e) =>
      e === null || e.flags & FD.FD_CLOFORK
        ? null
        : { file: e.file.ref(), flags: e.flags },
    );
    return t;
  }
  closeAll(): void {
    for (let i = 0; i < this.fds.length; i++) this.close(i);
  }
  closeOnExec(): void {
    for (let i = 0; i < this.fds.length; i++)
      if ((this.fds[i]?.flags ?? 0) & FD.FD_CLOEXEC) this.close(i);
  }
}

export class Session {
  tty: Tty | null = null;
  constructor(readonly id: number) {}
}

export const enum State {
  Runnable,
  Waiting,
  Dead,
}

/** Realtime signals that can be pending for a process. */
export const SIGQUEUE_MAX = 1024;

/** A signal waiting to be delivered. */
export type Pending = { info: SigInfo };

export class Thread {
  readonly tid: number;
  readonly cpu: Cpu;
  state = State.Runnable;
  /** In the kernel's queue. */
  queued = false;
  /** Blocked signals: bit sig - 1. */
  mask = 0n;
  /** The mask to put back once a handler has run (sigsuspend, ppoll, pselect). */
  savedMask: bigint | null = null;
  pending: SigInfo[] = [];
  altStack: { sp: number; size: number } | null = null;
  /** In a system call that blocked: it's made again when the thread runs. */
  inCall = false;
  /** What that call keeps between attempts. */
  call: CallState = {};
  /** Its deadline passed. */
  timedOut = false;
  private readonly queues: WaitQueue[] = [];
  private timer: Timer | null = null;
  /** What it sleeps on, if it does, and where the list of its robust mutexes is (atomics.ts). */
  waitKey: string | null = null;
  robustList = 0;
  /** What of the filesystem's it waits for (0: nothing), which nothing else ends. */
  ticket = 0;
  /** That came: what it waits in goes on, whatever signals there are. */
  resumed = false;
  /** What it had of the CPU, in ms weighed by its process's nice value: whoever had least goes first. */
  used = 0;
  /** What it does before it's a program (starting one). */
  starting: (() => void) | null = null;

  constructor(
    readonly kernel: Kernel,
    readonly proc: Process,
    tid: number,
  ) {
    this.tid = tid;
    this.cpu = new Cpu(proc.space, kernel.contexts);
  }

  /** Waits until one of `queues` is woken or `deadline` (the kernel's clock, ms) passes. Never returns. */
  block(queues: WaitQueue[], deadline = Infinity): never {
    for (const q of queues) {
      q.waiters.add(this);
      this.queues.push(q);
    }
    if (deadline !== Infinity)
      this.timer = this.kernel.after(deadline, () => {
        this.timer = null;
        this.timedOut = true;
        this.wake();
      });
    throw BLOCKED;
  }
  /** Adds a queue to those the coming block() waits on (poll). */
  watch(q: WaitQueue): void {
    if (!q.waiters.has(this)) {
      q.waiters.add(this);
      this.queues.push(q);
    }
  }
  unwatch(): void {
    for (const q of this.queues) q.waiters.delete(this);
    this.queues.length = 0;
    if (this.timer !== null) {
      this.kernel.cancel(this.timer);
      this.timer = null;
    }
  }
  wake(): void {
    if (this.state !== State.Waiting || this.ticket !== 0) return;
    this.unwatch();
    this.state = State.Runnable;
    this.kernel.rested(this);
    this.kernel.enqueue(this);
  }

  /** The next signal to deliver, taken; null if there's none. */
  nextSignal(): SigInfo | null {
    const take = (list: SigInfo[]): SigInfo | null => {
      let best = -1;
      for (let i = 0; i < list.length; i++) {
        if (this.isBlocked(list[i].signo)) continue;
        if (best < 0 || list[i].signo < list[best].signo) best = i;
      }
      return best < 0 ? null : list.splice(best, 1)[0];
    };
    const info = take(this.pending) ?? take(this.proc.pending);
    info?.taken?.();
    return info;
  }
  isBlocked(sig: number): boolean {
    return ((this.mask >> BigInt(sig - 1)) & 1n) !== 0n;
  }
  /** Whether a signal waits that would interrupt it. */
  hasSignal(): boolean {
    const wanted = (i: SigInfo): boolean => !this.isBlocked(i.signo);
    return this.pending.some(wanted) || this.proc.pending.some(wanted);
  }

  // The program's memory, for system calls: EFAULT where it can't be reached. What's read and
  // isn't there yet is waited for: a call reads what it's given before it changes
  // anything. (What's written, which comes after that, is at once.)
  readBytes(addr: number, n: number): Uint8Array {
    const b = new Uint8Array(n);
    this.readInto(addr, b);
    return b;
  }
  readInto(addr: number, b: Uint8Array): void {
    if (b.length === 0 || this.proc.space.read(addr, b)) return;
    this.kernel.nodes.orWait();
    throw new SysError(EFAULT);
  }
  writeBytes(addr: number, b: Uint8Array): void {
    if (
      b.length > 0 &&
      !this.kernel.nodes.whole(() => this.proc.space.write(addr, b))
    )
      throw new SysError(EFAULT);
  }
  readString(addr: number, max = 4096): string {
    return stringOf(this.readStringBytes(addr, max));
  }
  readStringBytes(addr: number, max: number): Uint8Array {
    const b = this.proc.space.readString(addr, max);
    if (b === null) {
      this.kernel.nodes.orWait();
      throw new SysError(
        addr === 0 || this.proc.space.touch(addr, Access.Read) < 0
          ? EFAULT
          : ENAMETOOLONG,
      );
    }
    return b;
  }
  readU32(addr: number): number {
    const b = this.readBytes(addr, 4);
    return (b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24)) >>> 0;
  }
  readU64(addr: number): number {
    const b = this.readBytes(addr, 8);
    const lo = (b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24)) >>> 0;
    const hi = (b[4] | (b[5] << 8) | (b[6] << 16) | (b[7] << 24)) >>> 0;
    return hi * 4294967296 + lo;
  }
  readI64(addr: number): number {
    const b = this.readBytes(addr, 8);
    const lo = (b[0] | (b[1] << 8) | (b[2] << 16) | (b[3] << 24)) >>> 0;
    const hi = b[4] | (b[5] << 8) | (b[6] << 16) | (b[7] << 24);
    return hi * 4294967296 + lo;
  }
  readBig(addr: number): bigint {
    const b = this.readBytes(addr, 8);
    let v = 0n;
    for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(b[i]);
    return v;
  }
  writeU32(addr: number, v: number): void {
    this.writeBytes(addr, Uint8Array.of(v, v >>> 8, v >>> 16, v >>> 24));
  }
  writeU64(addr: number, v: number): void {
    const hi = Math.floor(v / 4294967296);
    const lo = v - hi * 4294967296;
    this.writeBytes(
      addr,
      Uint8Array.of(
        lo,
        lo >>> 8,
        lo >>> 16,
        lo >>> 24,
        hi,
        hi >>> 8,
        hi >>> 16,
        hi >>> 24,
      ),
    );
  }
  writeBig(addr: number, v: bigint): void {
    const b = new Uint8Array(8);
    for (let i = 0; i < 8; i++) b[i] = Number((v >> BigInt(8 * i)) & 255n);
    this.writeBytes(addr, b);
  }
}

export type CallState = {
  /** When it gives up, on the kernel's clock. */
  deadline?: number;
  /** Bytes done so far: the result if a signal interrupts it. */
  done?: number;
  /** Bytes of a file's done so far; what came of waiting for all to be written. */
  fileDone?: number;
  synced?: string;
  /** It gives EINTR even to a handler with SA_RESTART. */
  noRestart?: boolean;
  /** Called when it gives EINTR. */
  interrupted?: () => void;
  /** Called when it's over, however that came. */
  cleanup?: (() => void) | undefined;
  /** Anything else. */
  [key: string]: unknown;
};

export class Process {
  readonly threads: Thread[] = [];
  children: Process[] = [];
  parent: Process | null = null;
  pgid: number;
  session: Session;
  ruid = 0;
  euid = 0;
  suid = 0;
  rgid = 0;
  egid = 0;
  sgid = 0;
  groups: number[] = [];
  umask = 0o022;
  /** Where its paths start: it uses it. */
  cwd: Node;
  /** Where "/" is for it (chroot): it uses that, too. */
  root: Node;
  fds!: FdTable;
  actions: SigAction[] = [];
  pending: SigInfo[] = [];
  name = "";
  exe = "";
  args: string[] = [];
  limits: { cur: number; max: number }[] = [];
  nice = 0;
  startTime: number;
  utime = 0;
  stime = 0;
  childUtime = 0;
  childStime = 0;
  /** Its wait status once it has ended. */
  status: number | null = null;
  stopped = false;
  /** Status for waitpid: stopped (by that signal) or continued, not yet reported. */
  stopSignal = 0;
  continued = false;
  /** Woken when a child changes state. */
  readonly childChange = new WaitQueue();
  hasExeced = false;
  /** Where its handlers are entered (the libc's: signals.ts). */
  signalEntry = 0;
  /** x86-64: its LDT, if it has one (segments.ts). */
  ldt: HostMemory | null = null;
  /** The desktop's session it was started in (0: none). */
  desktop = 0;
  /** Real-time interval timer. */
  itimer: Timer | null = null;
  itimerAt = 0;
  itimerInterval = 0;
  posixTimers = new Map<number, unknown>();

  constructor(
    readonly kernel: Kernel,
    readonly pid: number,
    public space: AddressSpace,
    from: Process | null,
  ) {
    this.startTime = kernel.now();
    if (from === null) {
      this.ownFds(new FdTable());
      this.pgid = pid;
      this.session = new Session(pid);
      this.cwd = this.root = kernel.root;
      this.cwd.users += 2;
      for (let i = 0; i < 10; i++)
        this.limits.push({ cur: Infinity, max: Infinity });
      this.limits[RLIMIT.RLIMIT_STACK] = { cur: 8 << 20, max: Infinity };
      this.limits[RLIMIT.RLIMIT_NOFILE] = { cur: 1024, max: 4096 };
      for (let i = 0; i <= 64; i++)
        this.actions.push({ handler: 0, flags: 0, mask: 0n });
      return;
    }
    this.pgid = from.pgid;
    this.desktop = from.desktop;
    this.session = from.session;
    this.cwd = from.cwd;
    this.cwd.users++;
    this.root = from.root;
    this.root.users++;
    this.ruid = from.ruid;
    this.euid = from.euid;
    this.suid = from.suid;
    this.rgid = from.rgid;
    this.egid = from.egid;
    this.sgid = from.sgid;
    this.groups = from.groups;
    this.umask = from.umask;
    this.name = from.name;
    this.exe = from.exe;
    this.args = from.args;
    this.nice = from.nice;
    this.limits = from.limits.map((l) => ({ ...l }));
    this.actions = from.actions.map((a) => ({ ...a }));
    this.signalEntry = from.signalEntry;
    this.ownFds(from.fds.clone());
  }
  private ownFds(fds: FdTable): void {
    this.fds = fds;
    // A process's locks on a file go when it closes it, whichever descriptor that was.
    fds.onClose = (f) => f.inode.locks?.release(this);
  }

  /** Whom what it asks of the filesystem is for. */
  get who(): Credentials {
    return { uid: this.euid, gid: this.egid, groups: this.groups };
  }
  /** Its paths start there from now on. */
  changeDirectory(to: Node): void {
    const was = this.cwd;
    to.users++;
    this.cwd = to;
    was.users--;
    was.released();
  }
  /** "/" is there for it from now on. */
  changeRoot(to: Node): void {
    const was = this.root;
    to.users++;
    this.root = to;
    was.users--;
    was.released();
  }

  /** Sends a signal to the process: to a thread that doesn't block it, if there's one. */
  signal(info: SigInfo): void {
    if (this.status !== null) return;
    const sig = info.signo;
    if (sig === SIG.KILL || sig === SIG.CONT)
      this.kernel.resume(this, sig === SIG.CONT);
    if (sig === SIG.CONT)
      this.pending = this.pending.filter((p) => !isStop(p.signo));
    if (isStop(sig))
      this.pending = this.pending.filter((p) => p.signo !== SIG.CONT);
    if (this.ignores(sig) && !this.threads.some((t) => t.isBlocked(sig)))
      return;
    // Standard signals don't queue.
    if (
      sig < 32
        ? this.pending.some((p) => p.signo === sig)
        : this.pending.length >= SIGQUEUE_MAX
    )
      return;
    this.pending.push(info);
    for (const t of this.threads)
      if (!t.isBlocked(sig)) {
        t.wake();
        break;
      }
    // sigwait()ers block it and wait for it.
    for (const t of this.threads)
      if (
        t.call.waitMask !== undefined &&
        (((t.call.waitMask as bigint) >> BigInt(sig - 1)) & 1n) !== 0n
      )
        t.wake();
  }
  signalThread(t: Thread, info: SigInfo): void {
    if (this.status !== null || t.state === State.Dead) return;
    if (info.signo === SIG.KILL || info.signo === SIG.CONT)
      return this.signal(info);
    if (this.ignores(info.signo) && !t.isBlocked(info.signo)) return;
    if (
      info.signo < 32
        ? t.pending.some((p) => p.signo === info.signo)
        : t.pending.length >= SIGQUEUE_MAX
    )
      return;
    t.pending.push(info);
    if (!t.isBlocked(info.signo) || t.call.waitMask !== undefined) t.wake();
  }
  ignores(sig: number): boolean {
    const h = this.actions[sig].handler;
    if (sig === SIG.KILL || sig === SIG.STOP) return false;
    // (SIGCHLD ignored by default still wakes wait(), which its own queue does.)
    return (
      h === 1 ||
      (h === 0 &&
        (defaultAction(sig) === "ignore" ||
          (this.pid === 1 && defaultAction(sig) !== "continue")))
    );
  }

  /** Milliseconds it has run. */
  get time(): number {
    return this.utime + this.stime;
  }
}

const isStop = (sig: number): boolean =>
  sig === SIG.STOP || sig === SIG.TSTP || sig === SIG.TTIN || sig === SIG.TTOU;

export type Timer = { at: number; fn: () => void; dead: boolean };

/** What the kernel needs from the machine it runs on. */
export type Host = {
  /** Milliseconds, monotonic. */
  now(): number;
  /** Milliseconds since 1970. */
  wallClock(): number;
  /** The filesystem, and the memory it lends frames of. */
  files: FilePort;
  /** Memory for contexts, zeroed. */
  memory(bytes: number): HostMemory;
  /** What a thread's context takes (platform/user.h's struct jsos_user: userBegin's). */
  contextBytes: number;
  /** Bytes of memory the machine has (without it: what the filesystem has of it, which is programs'). */
  physical?: number | undefined;
  random(into: Uint8Array): void;
  log(line: string): void;
  /** Asks something of the network (its answers go to Kernel.inet); without it there's only this machine. */
  network?: ((m: ToNet) => void) | undefined;
  /** Plays sound (what's said of it goes to Kernel.sound); without it there's none. */
  sound?: ((m: ToSound) => void) | undefined;
  /** Asks something of serial ports (what's said of them goes to Kernel.serial); without it there are none. */
  serial?: ((m: ToSerial) => void) | undefined;
  /** What the kernel's own objects take, and the most they should, in bytes; and what makes garbage go. */
  heap?: { used(): number; limit: number; collect(): void } | undefined;
  /** Runs a thread until something stops it, or that time comes (the clock's). */
  run(cpu: Cpu, until: number): Exit;
  /** What address spaces need; a frame that was written is about to be run. */
  machine: Machine;
  code(lo: number, hi: number): void;
  /** Whether somebody else has something to say to this kernel. */
  waited?: (() => boolean) | undefined;
};

/** A system call: its result (nothing: it set the registers itself, or ended the thread), or it throws a SysError. */
export type SystemCall = (t: Thread, cpu: Cpu) => number | bigint | void;

const describeError = (e: unknown): string =>
  e instanceof Error ? (e.stack ?? e.message) : String(e);

/** Processes and threads there can be. */
const PROCESS_MAX = 4096;
const THREAD_MAX = 4096;
/** x86-64's #UD, and programs' 64-bit code segment. */
const INVALID_OPCODE = 6;
const USER_CS = 0x4b;
/** Of what there can be so many of, a part (one in this many) is kept for root. */
const ROOTS_PART = 8;

/** How long a thread runs before another gets a turn (ms). */
const SLICE = 4;
/** How much more a ms of the CPU counts for each nice value: one of 5 gets a third of what one of 0 does, one of 19 a seventieth. */
const NICER = 1.25;

export class Kernel {
  readonly pool: Pool;
  readonly contexts: ContextArena;
  readonly ldts: Ldts;
  readonly processes = new Map<number, Process>();
  readonly threads = new Map<number, Thread>();
  /** The filesystem's vnodes, as far as they're used here; its root. */
  readonly nodes: Nodes;
  readonly root: Node;
  /** Opens devices (kernel.ts sets it). */
  openDevice!: OpenDevice;
  hostname = "tsos";
  private queue: Thread[] = [];
  private timers: Timer[] = [];
  private nextPid = 1;
  /** Process 1 (kernel.ts makes it). */
  init!: Process;
  readonly bootTime: number;
  /** System calls, by number. */
  calls: (SystemCall | undefined)[] = [];
  /** What they give when they fail, where that isn't -1. */
  fails: ("null" | "error" | undefined)[] = [];
  /** Whose call is being tried. */
  current: Thread | null = null;
  /** -fw_cfg opt/jsos/strace: prints every system call. */
  trace = false;
  onShutdown: ((restart: boolean) => void) | null = null;
  onHostname: ((name: string) => void) | null = null;
  idleTime = 0;
  /** Threads there can be: each has a context, which is none of the guest's memory. */
  readonly maxThreads: number;
  private callCount = 0;
  /** Whoever runs isn't root: what's kept for root isn't there. */
  private unprivileged = false;

  constructor(readonly host: Host) {
    const { files } = host;
    const words = new Int32Array(
      files.memory.bytes.buffer,
      files.memory.bytes.byteOffset,
      1024,
    );
    this.pool = new Pool(
      {
        memory: files.memory,
        lend: (count, root) => files.call("lend", count, root),
        give: (frames) => files.tell("give", frames),
        free: () => words[FREE_WORD],
        short: () => this.nodes.letGo(),
      },
      (lo, hi) => host.code(lo, hi),
    );
    setMachine(host.machine);
    files.onReady = (ticket, code) => this.ready(ticket, code);
    this.nodes = new Nodes(this, files);
    this.root = this.nodes.directory(0, 0, "/", ROOT);
    this.root.users++;
    this.contexts = new ContextArena((n) => host.memory(n), host.contextBytes);
    this.ldts = new Ldts(this);
    this.maxThreads = THREAD_MAX;
    this.bootTime = host.wallClock() - host.now();
  }

  now(): number {
    return this.host.now();
  }
  /** AF_INET's and AF_INET6's sockets, and what's known of the network. */
  inet!: Inet;
  sound!: Sound;
  serial!: Serial;
  drm!: Drm;
  newQueue(): WaitQueue {
    return new WaitQueue();
  }
  newSession(id: number): Session {
    return new Session(id);
  }

  // ------------------------------------------------------------ timers

  after(at: number, fn: () => void): Timer {
    const t = { at, fn, dead: false };
    // Kept in order: there are few.
    let i = this.timers.length;
    while (i > 0 && this.timers[i - 1].at > at) i--;
    this.timers.splice(i, 0, t);
    return t;
  }
  cancel(t: Timer): void {
    t.dead = true;
    const i = this.timers.indexOf(t);
    if (i >= 0) this.timers.splice(i, 1);
  }
  private runTimers(): void {
    const now = this.now();
    while (this.timers.length > 0 && this.timers[0].at <= now) {
      const t = this.timers.shift()!;
      try {
        t.fn();
      } catch (e) {
        this.host.log(`a timer failed: ${describeError(e)}`);
      }
    }
  }

  // ------------------------------------------------------------ processes

  newPid(): number {
    return this.nextPid++;
  }
  createProcess(from: Process | null, space: AddressSpace): Process {
    const p = new Process(this, this.newPid(), space, from);
    this.processes.set(p.pid, p);
    if (from !== null) {
      p.parent = from;
      from.children.push(p);
    }
    return p;
  }
  /** Throws if there's no room for another thread. */
  checkThreads(): void {
    if (this.threads.size >= this.room(this.maxThreads)) fail(EAGAIN);
  }
  /** Throws if there's no room for another process of p's user. */
  checkProcesses(p: Process): void {
    if (this.processes.size >= this.room(PROCESS_MAX)) fail(EAGAIN);
    const limit = p.limits[RLIMIT.RLIMIT_NPROC].cur;
    if (p.euid === 0 || limit >= PROCESS_MAX) return;
    let n = 0;
    for (const q of this.processes.values()) if (q.ruid === p.ruid) n++;
    if (n >= limit) fail(EAGAIN);
  }
  /** How much there is, where there can be `max`, for whoever runs. */
  room(max: number): number {
    return this.unprivileged ? max - Math.floor(max / ROOTS_PART) : max;
  }
  /** What's done from now on is for that process (null: the kernel's own). */
  private actFor(p: Process | null): void {
    this.unprivileged = p !== null && p.euid !== 0;
    this.pool.floor = this.unprivileged ? this.pool.reserve : 0;
    keepReserve(this.unprivileged);
  }
  createThread(p: Process, tid: number): Thread {
    this.checkThreads();
    const t = new Thread(this, p, tid);
    t.used = this.level;
    useLdt(p, t.cpu);
    p.threads.push(t);
    this.threads.set(tid, t);
    return t;
  }
  enqueue(t: Thread): void {
    if (t.queued) return;
    t.queued = true;
    this.queue.push(t);
  }
  /** What the last to run had had of the CPU before it did: about where all are who want it. */
  private level = 0;
  /**
   * `t` has waited: it goes before those that computed meanwhile, so that who
   * slept until a time, or for a message, isn't late for whoever just goes on
   * computing. But what it didn't use isn't saved up: it's ahead by a slice
   * at the most.
   */
  rested(t: Thread): void {
    t.used = Math.max(t.used, this.level - SLICE);
  }
  /** Who runs next: the one that had least of the CPU, of those the one who came first. */
  private next(): Thread | undefined {
    const { queue } = this;
    let at = 0;
    for (let i = 1; i < queue.length; i++)
      if (queue[i].used < queue[at].used) at = i;
    const [t] = queue.splice(at, 1);
    if (t !== undefined) this.level = Math.max(this.level, t.used);
    return t;
  }
  /** Threads that wait for the filesystem, by what they wait for. */
  private readonly later = new Map<number, Thread>();
  /** A thread does what it was about to once the filesystem is ready for it. */
  private defer(t: Thread, l: Later): void {
    t.unwatch();
    t.state = State.Waiting;
    t.ticket = l.ticket;
    this.later.set(l.ticket, t);
  }
  private ready(ticket: number, code: string): void {
    const t = this.later.get(ticket);
    this.later.delete(ticket);
    if (t === undefined || t.state !== State.Waiting || t.ticket !== ticket)
      return;
    if (t.call.synced !== undefined) t.call.synced = code;
    t.ticket = 0;
    t.resumed = true;
    t.state = State.Runnable;
    this.rested(t);
    this.enqueue(t);
  }

  /** A process group's members; those that ended are until they're waited for. */
  group(pgid: number): Process[] {
    return [...this.processes.values()].filter((p) => p.pgid === pgid);
  }

  /** A process that never ran goes as if it hadn't been. */
  abandon(p: Process): void {
    p.fds.closeAll();
    p.changeDirectory(this.root);
    p.changeRoot(this.root);
    if (--p.space.users === 0) p.space.destroy();
    dropLdt(p);
    this.reap(p);
  }

  /** Ends a thread; its process too if it was the last. */
  endThread(t: Thread, status: number): void {
    if (t.state === State.Dead) return;
    const p = t.proc;
    t.unwatch();
    this.finishCall(t);
    releaseRobust(t);
    t.state = State.Dead;
    p.threads.splice(p.threads.indexOf(t), 1);
    this.threads.delete(t.tid);
    t.cpu.release();
    if (p.threads.length === 0) this.ended(p, status);
  }
  /** Ends a process (its threads are gone, or go with it): a zombie until its parent waits for it. */
  exitProcess(p: Process, status: number): void {
    if (p.status !== null) return;
    for (const t of [...p.threads]) {
      if (p.threads.length === 1) break;
      this.endThread(t, status);
    }
    if (p.threads.length > 0) this.endThread(p.threads[0], status);
    else this.ended(p, status);
  }
  private ended(p: Process, status: number): void {
    if (p.status !== null) return;
    p.status = status;
    if (p.itimer !== null) this.cancel(p.itimer);
    for (const x of p.posixTimers.values()) {
      const timer = (x as { timer?: Timer | null }).timer;
      if (timer) this.cancel(timer);
    }
    p.fds.closeAll();
    p.changeDirectory(this.root);
    p.changeRoot(this.root);
    if (--p.space.users === 0) p.space.destroy();
    dropLdt(p);
    // Its children become init's, which doesn't wait for them.
    for (const c of [...p.children]) {
      if (c.status !== null) this.reap(c);
      else {
        c.parent = this.init;
        this.init.children.push(c);
      }
    }
    p.children = [];
    // A session's end: its terminal hangs up.
    if (p.session.id === p.pid && p.session.tty !== null) {
      const tty = p.session.tty;
      p.session.tty = null;
      tty.sessionEnded();
    }
    this.orphaned(p);
    const parent = p.parent;
    if (parent === null) return this.reap(p);
    const act = parent.actions[SIG.CHLD];
    const killed = (status & 0x7f) !== 0;
    parent.signal({
      signo: SIG.CHLD,
      code: killed ? (status & 0x80 ? 3 : 2) : 1,
      pid: p.pid,
      uid: p.ruid,
      status: killed ? status & 0x7f : status >> 8,
    });
    if (act.handler === 1 || act.flags & SA.SA_NOCLDWAIT) this.reap(p);
    parent.childChange.wake();
  }
  /** Stopped process groups nobody can continue any more get SIGHUP and SIGCONT. */
  private orphaned(p: Process): void {
    const stopped = new Set(
      [...this.processes.values()]
        .filter((m) => m.stopped && m.status === null)
        .map((m) => m.pgid),
    );
    if (stopped.size === 0) return;
    const groups = new Set([
      p.pgid,
      ...[...this.processes.values()]
        .filter((c) => c.parent === this.init)
        .map((c) => c.pgid),
    ]);
    for (const g of groups) {
      if (!stopped.has(g)) continue;
      const members = this.group(g).filter((m) => m.status === null);
      if (!members.some((m) => m.stopped)) continue;
      const guarded = members.some(
        (m) =>
          m.parent !== null &&
          m.parent !== this.init &&
          m.parent.pgid !== g &&
          m.parent.session === m.session,
      );
      if (guarded) continue;
      for (const m of members) {
        m.signal({ signo: SIG.HUP, code: 0 });
        m.signal({ signo: SIG.CONT, code: 0 });
      }
    }
  }
  reap(p: Process): void {
    this.processes.delete(p.pid);
    if (p.parent !== null) {
      const i = p.parent.children.indexOf(p);
      if (i >= 0) p.parent.children.splice(i, 1);
      p.parent.childUtime += p.utime + p.childUtime;
      p.parent.childStime += p.stime + p.childStime;
    }
  }
  stop(p: Process, sig: number): void {
    if (p.stopped) return;
    p.stopped = true;
    p.stopSignal = sig;
    p.continued = false;
    const parent = p.parent;
    if (parent !== null) {
      if (!(parent.actions[SIG.CHLD].flags & SA.SA_NOCLDSTOP))
        parent.signal({
          signo: SIG.CHLD,
          code: 5,
          pid: p.pid,
          uid: p.ruid,
          status: sig,
        });
      parent.childChange.wake();
    }
  }
  resume(p: Process, report: boolean): void {
    if (!p.stopped) return;
    p.stopped = false;
    p.stopSignal = 0;
    for (const t of p.threads) if (t.state === State.Runnable) this.enqueue(t);
    if (report) {
      p.continued = true;
      const parent = p.parent;
      if (parent !== null) {
        parent.signal({
          signo: SIG.CHLD,
          code: 6,
          pid: p.pid,
          uid: p.ruid,
          status: SIG.CONT,
        });
        parent.childChange.wake();
      }
    }
  }

  // ------------------------------------------------------------ running

  /** Whether a thread could run now. */
  get busy(): boolean {
    return this.queue.length > 0;
  }
  /** When the next timer is due (Infinity: never). */
  get nextTimer(): number {
    return this.timers.length > 0 ? this.timers[0].at : Infinity;
  }

  /** Runs threads for about `ms` milliseconds, or until none can; then whether some still can. */
  step(ms: number): boolean {
    const end = this.now() + ms;
    do {
      this.runTimers();
      const t = this.next();
      if (t === undefined) return false;
      t.queued = false;
      if (t.state !== State.Runnable || t.proc.stopped) continue;
      const start = this.now();
      try {
        this.runThread(t);
      } catch (e) {
        // A mistake of the kernel's: whoever ran into it doesn't go on, the others do.
        this.kill(
          t.proc,
          `the kernel failed (${this.names[t.cpu.number] ?? "no call"}, pc ${t.cpu.pc.toString(16)}): ${describeError(e)}`,
        );
      }
      this.actFor(null);
      t.used += (this.now() - start) * NICER ** t.proc.nice;
      // (What somebody waits for comes first.)
    } while (
      this.now() < end &&
      !(this.later.size > 0 && this.host.files.pending) &&
      !this.host.waited?.()
    );
    return this.queue.length > 0;
  }

  private kill(p: Process, why: string): void {
    this.host.log(`${p.name}[${p.pid}]: killed: ${why}`);
    try {
      this.exitProcess(p, SIG.KILL);
    } catch (e) {
      this.host.log(
        `${p.name}[${p.pid}]: could not be ended: ${describeError(e)}`,
      );
    }
  }
  /** Whether the kernel's own objects take more than they should, even with the garbage gone. */
  private get heapFull(): boolean {
    const h = this.host.heap;
    if (h === undefined) return false;
    const limit = this.room(h.limit);
    if (h.used() <= limit) return false;
    h.collect();
    if (h.used() <= limit * 0.75) return false;
    this.host.log(
      `the kernel's memory is full (${Math.round(h.used() / 1048576)} of ${Math.round(limit / 1048576)} MiB): what can be made again goes`,
    );
    this.nodes.letGo();
    h.collect();
    return h.used() > limit * 0.75;
  }

  private runThread(t: Thread): void {
    const p = t.proc;
    const start = this.now();
    this.actFor(p);
    if (t.inCall) {
      // The call it waits in, again, unless a signal comes first.
      this.systemCall(t);
      p.stime += this.now() - start;
    }
    if (t.state !== State.Runnable) return;
    if (
      (t.pending.length > 0 || p.pending.length > 0) &&
      !this.handleSignals(t)
    )
      return;
    const end = start + SLICE;
    for (;;) {
      const t0 = this.now();
      t.resumed = false;
      // (Until it's another's turn, or a timer's.)
      const until =
        this.timers.length > 0 ? Math.min(end, this.timers[0].at) : end;
      if (until <= t0) break;
      p.space.load();
      const exit = this.host.run(t.cpu, until);
      const t1 = this.now();
      p.utime += t1 - t0;
      if (exit === Exit.Interrupted) {
        if (t1 >= until || this.host.waited?.()) break;
        continue;
      }
      if (exit === Exit.Call || (exit === Exit.Exception && this.isCall(t))) {
        this.systemCall(t);
        p.stime += this.now() - t1;
        if ((++this.callCount & 7) === 0 && this.heapFull)
          return this.kill(p, "out of kernel memory");
      } else if (exit === Exit.Fault) {
        this.nodes.takeAwaited();
        this.nodes.mayWait = true;
        const failed = -p.space.fault(t.cpu.address, t.cpu.code);
        this.nodes.mayWait = false;
        if (failed === 0) continue;
        this.failed(t, failed, t.cpu.address);
      } else this.raise(t, signalOf(t.cpu));
      if (t.state !== State.Runnable || p.stopped) return;
      if (
        (t.pending.length > 0 || p.pending.length > 0) &&
        !this.handleSignals(t)
      )
        return;
    }
    this.enqueue(t);
  }
  /** Whether what a thread failed at is a call after all: an AMD CPU has no sysenter, which is an instruction there isn't to it. */
  private isCall(t: Thread): boolean {
    if (__JSOS_USER_ARCH__ !== "x86_64" || t.cpu.code !== INVALID_OPCODE)
      return false;
    // (Made from its 64-bit code: 32-bit code has none.)
    const cs = t.cpu.segments[0];
    if (cs !== 0 && cs !== USER_CS) return false;
    const b = new Uint8Array(2);
    return t.proc.space.read(t.cpu.pc, b) && b[0] === 0x0f && b[1] === 0x34;
  }

  /** Delivers what signals there are; whether the thread can go on. */
  private handleSignals(t: Thread): boolean {
    for (;;) {
      if (t.proc.stopped || t.state !== State.Runnable) return false;
      const info = t.nextSignal();
      if (info === null) {
        if (t.savedMask !== null && !t.inCall) {
          t.mask = t.savedMask;
          t.savedMask = null;
        }
        return true;
      }
      if (!deliver(t, info)) return false;
      // One handler at a time: its frame holds the interrupted code.
      if (t.proc.actions[info.signo].handler > 1 || info.handled) return true;
    }
  }

  /** A call is over. */
  private finishCall(t: Thread): void {
    const f = t.call.cleanup;
    t.call.cleanup = undefined;
    f?.();
  }

  /** The system call a thread is at (or in), tried. */
  private systemCall(t: Thread): void {
    const cpu = t.cpu;
    const n = cpu.number;
    const a0lo = cpu.x[cpu.argument(0)];
    if (!t.inCall) {
      t.call = {};
      t.timedOut = false;
    } else if (!t.resumed && t.hasSignal() && t.call.waitMask === undefined) {
      // Interrupted.
      this.interrupted(t);
      return;
    }
    t.inCall = false;
    t.resumed = false;
    this.current = t;
    let result: number | bigint | void = undefined;
    let errno = 0;
    try {
      this.nodes.takeAwaited();
      this.nodes.mayWait = true;
      const f = n < this.calls.length ? this.calls[n] : undefined;
      if (t.starting !== null) t.starting();
      else if (f === undefined) {
        this.unknown(n, t);
        errno = ENOSYS;
      } else result = f(t, cpu);
    } catch (e) {
      this.nodes.mayWait = false;
      if (e instanceof Later) {
        t.inCall = true;
        this.defer(t, e);
        if (this.trace)
          this.host.log(
            `[${t.tid}] ${this.describe(n, a0lo, cpu)} ... waits for the filesystem`,
          );
        return;
      }
      if (e === BLOCKED) {
        t.inCall = true;
        t.state = State.Waiting;
        if (t.hasSignal() && t.call.waitMask === undefined) {
          t.wake();
          this.interrupted(t);
        }
        if (this.trace)
          this.host.log(`[${t.tid}] ${this.describe(n, a0lo, cpu)} ... waits`);
        return;
      }
      t.unwatch();
      if (!(e instanceof SysError || e instanceof OutOfMemory)) throw e;
      errno = e instanceof SysError ? e.errno : ENOMEM;
    }
    if (errno !== 0) result = this.failure(n, errno);
    this.nodes.mayWait = false;
    t.unwatch();
    this.finishCall(t);
    this.actFor(t.proc); // (who it runs as may be another now)
    if (this.trace)
      this.host.log(
        `[${t.tid}] ${this.describe(n, a0lo, cpu)} = ${errno === 0 ? result : new SysError(errno)}`,
      );
    if (t.state === State.Dead || result === undefined) return; // it ended, or set its own registers
    cpu.setResult(result, errno);
  }

  /** What a call that failed gives. */
  private failure(n: number, errno: number): number {
    const as = n < this.fails.length ? this.fails[n] : undefined;
    return as === undefined ? -1 : as === "null" ? 0 : errno;
  }

  /** A signal came while a thread waited in a call: it gives what it did, or EINTR, or is made again after the handler. */
  private interrupted(t: Thread): void {
    const cpu = t.cpu;
    t.inCall = false;
    if (t.call.woken) {
      // (What woke it isn't anybody else's.)
      this.finishCall(t);
      cpu.setResult(0, 0);
      return;
    }
    const done = t.call.done;
    if (done !== undefined && done > 0) {
      this.finishCall(t);
      cpu.setResult(done, 0);
      return;
    }
    // Which signal it'll be decides.
    const peek = [...t.pending, ...t.proc.pending].filter(
      (i) => !t.isBlocked(i.signo),
    );
    let handler = false;
    let restart = true;
    for (const i of peek) {
      const a = t.proc.actions[i.signo];
      if (a.handler > 1) {
        handler = true;
        if (!(a.flags & SA.SA_RESTART)) restart = false;
      }
    }
    if (handler && (!restart || t.call.noRestart)) {
      t.call.interrupted?.();
      this.finishCall(t);
      cpu.setResult(this.failure(cpu.number, EINTR), EINTR);
      return;
    }
    // (A stop or an ignored signal: the call goes on afterwards. Relative timeouts keep their deadline.)
    if (!handler) t.inCall = true;
    else this.finishCall(t);
  }

  /** A thread can't reach its memory. */
  private failed(t: Thread, fault: Fault, addr: number): void {
    if (fault === Fault.Wait) {
      const l = this.nodes.takeAwaited();
      // (The same instruction again.)
      if (l !== null) this.defer(t, l);
      return;
    }
    if (fault === Fault.OutOfMemory) {
      this.host.log(
        `out of memory: killed process ${t.proc.pid} (${t.proc.name})`,
      );
      return this.raise(t, { signo: SIG.KILL, code: 0, addr });
    }
    // (x86-64: a page fault's.)
    const trap =
      __JSOS_USER_ARCH__ === "x86_64" ? { trap: 14, error: t.cpu.error } : {};
    this.raise(
      t,
      fault === Fault.Bus
        ? { signo: SIG.BUS, code: SI_CODES.BUS_ADRERR, addr, ...trap }
        : {
            signo: SIG.SEGV,
            code:
              fault === Fault.Protection
                ? SI_CODES.SEGV_ACCERR
                : SI_CODES.SEGV_MAPERR,
            addr,
            ...trap,
          },
    );
  }
  /** A thread did what there's a signal for. */
  private raise(t: Thread, info: SigInfo): void {
    const sig = info.signo;
    if (this.trace || t.proc.actions[sig].handler < 2)
      this.host.log(
        `${t.proc.name}[${t.proc.pid}]: ${SIGNAL_NAMES[sig]} at pc ${t.cpu.pc.toString(16)}, address ${(info.addr ?? 0).toString(16)}`,
      );
    // A fault can't be blocked or ignored: the default happens.
    const a = t.proc.actions[sig];
    if (t.isBlocked(sig) || a.handler === 1) {
      a.handler = 0;
      t.mask &= ~(1n << BigInt(sig - 1));
    }
    t.pending.unshift(info);
  }

  private readonly reported = new Set<number>();
  private unknown(n: number, t: Thread): void {
    if (this.reported.has(n)) return;
    this.reported.add(n);
    this.host.log(
      `${t.proc.name}[${t.proc.pid}]: system call ${n} isn't there`,
    );
  }
  names: (string | undefined)[] = [];
  private describe(n: number, a0: number, cpu: Cpu): string {
    const args = [
      a0 >>> 0,
      ...[1, 2, 3].map((i) => cpu.reg(cpu.argument(i) >> 1)),
    ].map((v) =>
      v > 0xffffffff
        ? `-${(18446744073709551616 - v).toString()}`
        : v > 65535
          ? v.toString(16)
          : String(v),
    );
    return `${this.names[n] ?? n}(${args.join(", ")})`;
  }
}
