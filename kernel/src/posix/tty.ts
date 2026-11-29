// Terminals: the line discipline (termios, canonical input, echo, signals,
// job control) and pseudo-terminals, whose master ends are files
// (/dev/ptmx) or the desktop's terminal windows (Kernel.openTerminal).
import { EAGAIN, EINVAL, EIO, ENOTTY, EPERM, ESRCH, ENXIO, fail } from "./errno";
import { ByteQueue } from "./pipe";
import type { Kernel, Process, Session, Thread } from "./process";
import { SIG } from "./signals";
import { CharDevice, Directory, FileSystem, O_NOCTTY, O_NONBLOCK, OpenFile, POLLERR, POLLHUP, POLLIN, POLLOUT, WaitQueue } from "./vfs";
import type { Inode } from "./vfs";

// c_iflag
const ISTRIP = 0o40;
const INLCR = 0o100;
const IGNCR = 0o200;
const ICRNL = 0o400;
const IXON = 0o2000;
const IXANY = 0o4000;
const IMAXBEL = 0o20000;
const IUTF8 = 0o40000;
// c_oflag
const OPOST = 0o1;
const ONLCR = 0o4;
const OCRNL = 0o10;
const ONOCR = 0o20;
const ONLRET = 0o40;
// c_lflag
const ISIG = 0o1;
const ICANON = 0o2;
const ECHO = 0o10;
const ECHOE = 0o20;
const ECHOK = 0o40;
const ECHONL = 0o100;
const NOFLSH = 0o200;
const TOSTOP = 0o400;
const ECHOCTL = 0o1000;
const ECHOKE = 0o4000;
const IEXTEN = 0o100000;
// c_cc
const VINTR = 0;
const VQUIT = 1;
const VERASE = 2;
const VKILL = 3;
const VEOF = 4;
const VTIME = 5;
const VMIN = 6;
const VSTART = 8;
const VSTOP = 9;
const VSUSP = 10;
const VEOL = 11;
const VREPRINT = 12;
const VWERASE = 14;
const VLNEXT = 15;
const VEOL2 = 16;

const INPUT_LIMIT = 65536;
const OUTPUT_LIMIT = 65536;

type Termios = { iflag: number; oflag: number; cflag: number; lflag: number; line: number; cc: Uint8Array; ispeed: number; ospeed: number };

export class Tty {
  termios: Termios = {
    iflag: ICRNL | IXON | IUTF8,
    oflag: OPOST | ONLCR,
    cflag: 0o277, // B38400, CS8, CREAD
    lflag: ISIG | ICANON | ECHO | ECHOE | ECHOK | ECHOCTL | ECHOKE | IEXTEN,
    line: 0,
    cc: new Uint8Array(32),
    ispeed: 15,
    ospeed: 15,
  };
  rows = 0;
  cols = 0;
  session: Session | null = null;
  foreground = 0;
  /** Input ready to be read, and the line being edited. In canonical mode `lines` says where each ready line ends. */
  private ready = new ByteQueue(INPUT_LIMIT);
  private lines: number[] = [];
  private edit: number[] = [];
  private literal = false;
  /** Output for the master. */
  readonly output = new ByteQueue(OUTPUT_LIMIT);
  stopped = false;
  private column = 0;
  readonly canRead = new WaitQueue();
  readonly canWrite = new WaitQueue();
  /** The master's. */
  readonly masterRead = new WaitQueue();
  readonly masterWrite = new WaitQueue();
  /** Open slaves, and whether there is a master. */
  slaves = 0;
  slaveOpened = false;
  hungUp = false;
  locked = true;
  /** The desktop's end, told when there's output. */
  onOutput: (() => void) | null = null;
  onClosed: (() => void) | null = null;

  constructor(
    readonly kernel: Kernel,
    readonly index: number,
  ) {
    this.termios.cc.set([3, 28, 127, 21, 4, 0, 1, 0, 17, 19, 26, 0, 18, 15, 23, 22, 0]);
  }

  // ------------------------------------------------------------ input

  private signal(sig: number): void {
    if (this.foreground === 0) return;
    for (const p of this.kernel.group(this.foreground)) p.signal({ signo: sig, code: 128 });
  }

  /** How many bytes of input there's room for. */
  get inputRoom(): number {
    return Math.max(0, INPUT_LIMIT - this.ready.length - this.edit.length);
  }

  /** Bytes from the master: what was typed. */
  input(data: Uint8Array): void {
    for (let i = 0; i < data.length; i++) this.inputByte(data[i]);
    if (this.canBeRead()) this.canRead.wake();
  }
  private inputByte(c: number): void {
    const { iflag, lflag, cc } = this.termios;
    if (iflag & ISTRIP) c &= 127;
    const canonical = (lflag & ICANON) !== 0;
    if (this.literal) {
      this.literal = false;
      this.add(c);
      return;
    }
    if (lflag & ISIG) {
      const sig = c === cc[VINTR] && c !== 0 ? SIG.INT : c === cc[VQUIT] && c !== 0 ? SIG.QUIT : c === cc[VSUSP] && c !== 0 ? SIG.TSTP : 0;
      if (sig !== 0) {
        if (!(lflag & NOFLSH)) {
          this.flushInput();
          if (sig !== SIG.TSTP) this.flushOutput();
        }
        this.echo(c);
        this.start();
        this.signal(sig);
        return;
      }
    }
    if (iflag & IXON) {
      if (c === cc[VSTOP] && c !== 0) {
        this.stopped = true;
        return;
      }
      if (c === cc[VSTART] && c !== 0) {
        this.start();
        return;
      }
      if (this.stopped && iflag & IXANY) this.start();
    }
    if (c === 13) {
      if (iflag & IGNCR) return;
      if (iflag & ICRNL) c = 10;
    } else if (c === 10 && iflag & INLCR) c = 13;
    if (!canonical) {
      this.add(c);
      return;
    }
    if (lflag & IEXTEN && c === cc[VLNEXT] && c !== 0) {
      this.literal = true;
      if (lflag & ECHO && lflag & ECHOCTL) this.put([94, 8]); // ^ under the cursor
      return;
    }
    if (c === cc[VERASE] && c !== 0) {
      this.erase();
      return;
    }
    if (c === cc[VKILL] && c !== 0) {
      if (lflag & ECHOKE && lflag & ECHOE) while (this.edit.length > 0) this.erase();
      else {
        this.edit = [];
        this.echo(c);
        if (lflag & ECHOK) this.put([10]);
      }
      return;
    }
    if (lflag & IEXTEN && c === cc[VWERASE] && c !== 0) {
      const space = (b: number): boolean => b === 32 || b === 9;
      while (this.edit.length > 0 && space(this.edit[this.edit.length - 1])) this.erase();
      while (this.edit.length > 0 && !space(this.edit[this.edit.length - 1])) this.erase();
      return;
    }
    if (lflag & IEXTEN && c === cc[VREPRINT] && c !== 0) {
      this.echo(c);
      this.put([10]);
      for (const b of this.edit) this.echo(b);
      return;
    }
    if (c === 10) {
      if (lflag & (ECHO | ECHONL)) this.put([10]);
      this.edit.push(c);
      this.endLine();
      return;
    }
    if (c === cc[VEOF] && c !== 0) {
      this.endLine();
      return;
    }
    if ((c === cc[VEOL] || c === cc[VEOL2]) && c !== 0) {
      this.echo(c);
      this.edit.push(c);
      this.endLine();
      return;
    }
    this.add(c);
  }
  private add(c: number): void {
    if (this.inputRoom === 0) {
      if (this.termios.iflag & IMAXBEL) this.put([7]);
      return;
    }
    this.echo(c);
    if (this.termios.lflag & ICANON) this.edit.push(c);
    else this.ready.push(Uint8Array.of(c));
  }
  private endLine(): void {
    this.ready.push(Uint8Array.from(this.edit));
    this.lines.push(this.edit.length);
    this.edit = [];
  }
  private erase(): void {
    if (this.edit.length === 0) return;
    let c = this.edit.pop()!;
    if (this.termios.iflag & IUTF8) while ((c & 0xc0) === 0x80 && this.edit.length > 0) c = this.edit.pop()!;
    const { lflag } = this.termios;
    if (!(lflag & ECHO)) return;
    if (!(lflag & ECHOE)) {
      this.echo(this.termios.cc[VERASE]);
      return;
    }
    if (c === 9) {
      // How wide the tab was depends on what's before it: draw the line again.
      let col = 0;
      for (const b of this.edit) col += b === 9 ? 8 - (col % 8) : b < 32 && lflag & ECHOCTL ? 2 : (b & 0xc0) === 0x80 ? 0 : 1;
      const n = 8 - (col % 8);
      for (let i = 0; i < n; i++) this.put([8]);
    } else {
      const n = (c < 32 || c === 127) && lflag & ECHOCTL ? 2 : 1;
      for (let i = 0; i < n; i++) this.put([8, 32, 8]);
    }
  }
  private echo(c: number): void {
    const { lflag } = this.termios;
    if (!(lflag & ECHO)) return;
    if (lflag & ECHOCTL && (c < 32 || c === 127) && c !== 9 && c !== 10) this.put([94, c ^ 64]);
    else this.put([c]);
  }
  private put(bytes: number[]): void {
    this.process(Uint8Array.from(bytes));
    this.outputReady();
  }
  flushInput(): void {
    this.ready.clear();
    this.lines = [];
    this.edit = [];
    this.masterWrite.wake();
  }
  flushOutput(): void {
    this.output.clear();
    this.canWrite.wake();
  }
  private start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.canWrite.wake();
    this.outputReady();
  }
  private canBeRead(): boolean {
    if (this.termios.lflag & ICANON) return this.lines.length > 0;
    const { cc } = this.termios;
    return this.ready.length >= Math.max(1, cc[VTIME] === 0 ? cc[VMIN] : 1);
  }

  // ------------------------------------------------------------ output

  /** OPOST: what's written, as it goes to the master. */
  private process(data: Uint8Array): void {
    const { oflag } = this.termios;
    if (!(oflag & OPOST)) {
      this.output.push(data);
      return;
    }
    const out: number[] = [];
    for (let i = 0; i < data.length; i++) {
      const c = data[i];
      if (c === 10) {
        if (oflag & ONLCR) out.push(13);
        if (oflag & (ONLCR | ONLRET)) this.column = 0;
        out.push(10);
      } else if (c === 13) {
        if (oflag & OCRNL) out.push(10);
        else if (!(oflag & ONOCR && this.column === 0)) out.push(13);
        this.column = 0;
      } else {
        if (c >= 32 && (c & 0xc0) !== 0x80) this.column++;
        out.push(c);
      }
    }
    this.output.push(Uint8Array.from(out));
  }
  private outputReady(): void {
    if (this.output.length === 0) return;
    this.masterRead.wake();
    this.onOutput?.();
  }

  /** Output for the desktop's terminal: up to `n` bytes. */
  takeOutput(n: number): Uint8Array {
    const b = new Uint8Array(Math.min(n, this.output.length));
    this.output.take(b);
    if (b.length > 0) this.canWrite.wake();
    return b;
  }

  resize(rows: number, cols: number): void {
    if (rows === this.rows && cols === this.cols) return;
    this.rows = rows;
    this.cols = cols;
    this.signal(SIG.WINCH);
  }

  // ------------------------------------------------------------ the slave's calls

  /** Job control: a background process may not (EIO, or a signal that stops it). */
  private background(t: Thread, sig: number): void {
    const p = t.proc;
    if (this.session !== p.session || p.session.tty !== this || p.pgid === this.foreground || this.foreground === 0) return;
    if (t.isBlocked(sig) || p.actions[sig].handler === 1) {
      if (sig === SIG.TTIN) fail(EIO);
      return;
    }
    const group = this.kernel.group(p.pgid);
    const guarded = group.some((m) => m.status === null && m.parent !== null && m.parent.pgid !== p.pgid && m.parent.session === m.session);
    if (!guarded) fail(EIO);
    for (const m of group) m.signal({ signo: sig, code: 128 });
    t.block([this.canRead]);
  }

  read(t: Thread, out: Uint8Array, nonblock: boolean): number {
    if (this.hungUp) return 0;
    this.background(t, SIG.TTIN);
    const { lflag, cc } = this.termios;
    if (lflag & ICANON) {
      if (this.lines.length === 0) {
        if (nonblock) fail(EAGAIN);
        t.block([this.canRead]);
      }
      const n = Math.min(out.length, this.lines[0]);
      this.ready.take(out.subarray(0, n));
      if (n === this.lines[0]) this.lines.shift();
      else this.lines[0] -= n;
      this.masterWrite.wake();
      return n;
    }
    const min = cc[VMIN];
    const time = cc[VTIME] * 100;
    const enough = min > 0 ? Math.min(min, out.length) : 1;
    if (this.ready.length < enough) {
      if (nonblock) {
        if (this.ready.length === 0) fail(EAGAIN);
      } else if (min === 0) {
        if (time === 0) return 0;
        if (t.call.deadline === undefined) t.call.deadline = this.kernel.now() + time;
        if (this.ready.length === 0 && !t.timedOut) t.block([this.canRead], t.call.deadline);
        if (this.ready.length === 0) return 0;
      } else if (time > 0 && this.ready.length > 0) {
        // The time starts with the first byte, and again with each.
        if (!t.timedOut) t.block([this.canRead], this.kernel.now() + time);
      } else t.block([this.canRead]);
    }
    const n = this.ready.take(out);
    this.masterWrite.wake();
    return n;
  }

  write(t: Thread, data: Uint8Array, nonblock: boolean): number {
    if (this.hungUp) fail(EIO);
    if (this.termios.lflag & TOSTOP) this.background(t, SIG.TTOU);
    let done = t.call.done ?? 0;
    for (;;) {
      if (this.hungUp) return done > 0 ? done : fail(EIO);
      if (done === data.length) return done;
      const room = this.stopped ? 0 : OUTPUT_LIMIT - this.output.length;
      if (room >= 2) {
        // (Newlines may double.)
        const n = Math.min(data.length - done, room >> 1);
        this.process(data.subarray(done, done + n));
        done += n;
        t.call.done = done;
        this.outputReady();
        continue;
      }
      if (nonblock) return done > 0 ? done : fail(EAGAIN);
      t.block([this.canWrite]);
    }
  }
  poll(t: Thread | null): number {
    t?.watch(this.canRead);
    t?.watch(this.canWrite);
    if (this.hungUp) return POLLIN | POLLERR | POLLHUP;
    return (this.canBeRead() ? POLLIN : 0) | (!this.stopped && this.output.room > 1 ? POLLOUT : 0);
  }

  ioctl(t: Thread, request: number, arg: number, master: boolean): number {
    const p = t.proc;
    switch (request) {
      case 0x802c542a: // TCGETS2: the same, and the speeds
      case 0x5401: {
        // TCGETS: asm-generic's struct termios (36 bytes), as the kernel interface has it.
        const b = new Uint8Array(60);
        const d = new DataView(b.buffer);
        const s = this.termios;
        d.setUint32(0, s.iflag, true);
        d.setUint32(4, s.oflag, true);
        d.setUint32(8, s.cflag, true);
        d.setUint32(12, s.lflag, true);
        b[16] = s.line;
        b.set(s.cc.subarray(0, 19), 17);
        d.setUint32(36, 38400, true);
        d.setUint32(40, 38400, true);
        t.writeBytes(arg, b.subarray(0, request === 0x5401 ? 36 : 44));
        return 0;
      }
      case 0x402c542b: // TCSETS2, TCSETSW2, TCSETSF2
      case 0x402c542c:
      case 0x402c542d:
      case 0x5402:
      case 0x5403:
      case 0x5404: {
        if (!master) this.background(t, SIG.TTOU);
        const b = t.readBytes(arg, 36);
        const d = new DataView(b.buffer);
        const s = this.termios;
        const was = s.lflag;
        s.iflag = d.getUint32(0, true);
        s.oflag = d.getUint32(4, true);
        s.cflag = d.getUint32(8, true);
        s.lflag = d.getUint32(12, true);
        s.line = b[16];
        s.cc.set(b.subarray(17, 36));
        if (request === 0x5404 || request === 0x402c542d) this.flushInput();
        if ((was ^ s.lflag) & ICANON) {
          // What's there becomes one line, or lines become bytes.
          if (s.lflag & ICANON) this.lines = this.ready.length > 0 ? [this.ready.length] : [];
          else {
            this.ready.push(Uint8Array.from(this.edit));
            this.edit = [];
            this.lines = [];
          }
        }
        if (!(s.iflag & IXON)) this.start();
        this.canRead.wake();
        return 0;
      }
      case 0x5409: // TCSBRK: tcdrain, when arg isn't 0
        return 0;
      case 0x540a: // TCXONC
        if (arg === 0) this.stopped = true;
        else if (arg === 1) this.start();
        return 0;
      case 0x540b: // TCFLSH
        if (arg === 0 || arg === 2) this.flushInput();
        if (arg === 1 || arg === 2) this.flushOutput();
        return 0;
      case 0x540e: // TIOCSCTTY
        if (p.session.id !== p.pid) fail(EPERM);
        if (p.session.tty === this) return 0;
        if (p.session.tty !== null || (this.session !== null && this.session !== p.session)) fail(EPERM);
        this.control(p);
        return 0;
      case 0x5422: // TIOCNOTTY
        if (p.session.tty !== this) fail(ENOTTY);
        if (p.session.id === p.pid) this.sessionEnded();
        p.session.tty = null;
        return 0;
      case 0x540f: // TIOCGPGRP
        if (!master && p.session.tty !== this) fail(ENOTTY);
        t.writeU32(arg, this.foreground === 0 ? 0x7fffffff : this.foreground);
        return 0;
      case 0x5410: {
        // TIOCSPGRP
        if (p.session.tty !== this || this.session !== p.session) fail(ENOTTY);
        this.background(t, SIG.TTOU);
        const pgid = t.readU32(arg) | 0;
        if (pgid < 0) fail(EINVAL);
        const group = this.kernel.group(pgid);
        if (!group.some((m) => m.session === p.session)) fail(EPERM);
        this.foreground = pgid;
        return 0;
      }
      case 0x5429: // TIOCGSID
        if (this.session === null || (!master && p.session.tty !== this)) fail(ENOTTY);
        t.writeU32(arg, this.session.id);
        return 0;
      case 0x5413: {
        t.writeBytes(arg, Uint8Array.of(this.rows, this.rows >> 8, this.cols, this.cols >> 8, 0, 0, 0, 0));
        return 0;
      }
      case 0x5414: {
        const b = t.readBytes(arg, 8);
        this.resize(b[0] | (b[1] << 8), b[2] | (b[3] << 8));
        return 0;
      }
      case 0x541b: // FIONREAD
        t.writeU32(arg, master ? this.output.length : this.termios.lflag & ICANON ? (this.lines[0] ?? 0) : this.ready.length);
        return 0;
      case 0x5411: // TIOCOUTQ
        t.writeU32(arg, master ? this.ready.length : this.output.length);
        return 0;
      case 0x5412: {
        // TIOCSTI
        this.input(t.readBytes(arg, 1));
        return 0;
      }
      case 0x80045430: // TIOCGPTN
        if (!master) fail(ENOTTY);
        t.writeU32(arg, this.index);
        return 0;
      case 0x40045431: // TIOCSPTLCK
        if (!master) fail(ENOTTY);
        this.locked = t.readU32(arg) !== 0;
        return 0;
      case 0x5420: // TIOCPKT
        return 0;
    }
    return fail(ENOTTY);
  }

  /** Becomes the controlling terminal of p's session. */
  control(p: Process): void {
    p.session.tty = this;
    this.session = p.session;
    this.foreground = p.pgid;
  }
  /** The session it controlled is over. */
  sessionEnded(): void {
    if (this.foreground !== 0)
      for (const p of this.kernel.group(this.foreground)) {
        p.signal({ signo: SIG.HUP, code: 128 });
        p.signal({ signo: SIG.CONT, code: 128 });
      }
    this.session = null;
    this.foreground = 0;
  }
  /** The master is gone. */
  hangUp(): void {
    if (this.hungUp) return;
    this.hungUp = true;
    const s = this.session;
    if (s !== null) {
      const leader = this.kernel.processes.get(s.id);
      leader?.signal({ signo: SIG.HUP, code: 128 });
      leader?.signal({ signo: SIG.CONT, code: 128 });
      for (const p of this.kernel.processes.values()) if (p.session === s) p.session.tty = null;
      this.sessionEnded();
    }
    this.canRead.wake();
    this.canWrite.wake();
  }
}

class SlaveOpen extends OpenFile {
  constructor(
    node: Inode,
    flags: number,
    readonly tty: Tty,
  ) {
    super(node, flags);
    tty.slaves++;
    tty.slaveOpened = true;
    tty.masterRead.wake();
  }
  read(t: Thread, out: Uint8Array): number {
    return this.tty.read(t, out, (this.flags & O_NONBLOCK) !== 0);
  }
  write(t: Thread, data: Uint8Array): number {
    return this.tty.write(t, data, (this.flags & O_NONBLOCK) !== 0);
  }
  override poll(t: Thread | null): number {
    return this.tty.poll(t);
  }
  override ioctl(t: Thread, request: number, arg: number): number {
    return this.tty.ioctl(t, request, arg, false);
  }
  protected override closed(): void {
    if (--this.tty.slaves === 0) {
      this.tty.masterRead.wake();
      this.tty.onClosed?.();
    }
  }
}

class MasterOpen extends OpenFile {
  constructor(
    node: Inode,
    flags: number,
    readonly tty: Tty,
    private readonly ptys: PtyFs,
  ) {
    super(node, flags);
  }
  read(t: Thread, out: Uint8Array): number {
    const tty = this.tty;
    if (tty.output.length === 0) {
      if (tty.slaveOpened && tty.slaves === 0) fail(EIO);
      if (this.flags & O_NONBLOCK) fail(EAGAIN);
      t.block([tty.masterRead]);
    }
    const n = tty.output.take(out);
    tty.canWrite.wake();
    return n;
  }
  write(t: Thread, data: Uint8Array): number {
    const tty = this.tty;
    const n = Math.min(data.length, tty.inputRoom);
    if (n === 0 && data.length > 0) {
      if (this.flags & O_NONBLOCK) fail(EAGAIN);
      t.block([tty.masterWrite]);
    }
    tty.input(data.subarray(0, n));
    return n;
  }
  override poll(t: Thread | null): number {
    const tty = this.tty;
    t?.watch(tty.masterRead);
    t?.watch(tty.masterWrite);
    return (tty.output.length > 0 ? POLLIN : 0) | (tty.inputRoom > 0 ? POLLOUT : 0) | (tty.slaveOpened && tty.slaves === 0 ? POLLHUP : 0);
  }
  override ioctl(t: Thread, request: number, arg: number): number {
    return this.tty.ioctl(t, request, arg, true);
  }
  protected override closed(): void {
    this.tty.hangUp();
    this.ptys.forget(this.tty);
  }
}

/** The slave a file is, if it's one. */
export function ttyOf(f: OpenFile): Tty | null {
  return f instanceof SlaveOpen ? f.tty : f instanceof MasterOpen ? f.tty : null;
}
export const isMaster = (f: OpenFile): boolean => f instanceof MasterOpen;

/** /dev/pts. */
export class PtyFs extends FileSystem {
  readonly ttys = new Map<number, { tty: Tty; node: CharDevice }>();
  constructor(readonly kernel: Kernel) {
    super("devpts", null);
    this.root = new PtsDirectory(this);
  }
  /** A new terminal, its slave at /dev/pts/N. */
  create(uid: number, gid: number): Tty {
    let n = 0;
    while (this.ttys.has(n)) n++;
    const tty = new Tty(this.kernel, n);
    const node = new CharDevice(this, 0o620, 136, n, (inode, t, flags) => openSlave(inode, t, flags, tty), uid, gid);
    this.ttys.set(n, { tty, node });
    return tty;
  }
  forget(tty: Tty): void {
    this.ttys.delete(tty.index);
  }
  /** /dev/ptmx's open. */
  openMaster(node: Inode, t: Thread | null, flags: number): OpenFile {
    const tty = this.create(t?.proc.euid ?? 0, 5);
    return new MasterOpen(node, flags, tty, this);
  }
  node(tty: Tty): CharDevice | undefined {
    return this.ttys.get(tty.index)?.node;
  }
}

class PtsDirectory extends Directory {
  constructor(private readonly pts: PtyFs) {
    super(pts, 0o755, 0, 0, null);
  }
  lookup(name: string): Inode | undefined {
    return this.pts.ttys.get(name === String(Number(name)) ? Number(name) : -1)?.node;
  }
  entries(): [string, Inode][] {
    return [...this.pts.ttys].map(([n, { node }]) => [String(n), node]);
  }
}

function openSlave(node: Inode, t: Thread | null, flags: number, tty: Tty): OpenFile {
  if (tty.hungUp) fail(EIO);
  if (tty.locked && t !== null) fail(EIO);
  // A session leader without a terminal gets it.
  if (t !== null && !(flags & O_NOCTTY) && t.proc.session.id === t.proc.pid && t.proc.session.tty === null && tty.session === null) tty.control(t.proc);
  return new SlaveOpen(node, flags, tty);
}

/** /dev/tty: the caller's controlling terminal. */
export function openControlling(t: Thread | null, flags: number, ptys: PtyFs): OpenFile {
  const tty = t?.proc.session.tty;
  if (!tty) fail(ENXIO);
  const node = ptys.node(tty);
  if (node === undefined) fail(ENXIO);
  return new SlaveOpen(node, flags, tty);
}
