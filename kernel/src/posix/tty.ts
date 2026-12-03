// Terminals: the line discipline (termios, canonical input, echo, signals,
// job control) and pseudo-terminals, whose master ends are files
// (posix_openpt's) or the desktop's terminal windows (Kernel.openTerminal).
// Serial ports are terminals too, whose master end is the port (serial.ts).
import { CC, CFLAG, IFLAG, LFLAG, NCCS, OFLAG, TC, TERMIOS } from "./abi";
import {
  EAGAIN,
  EEXIST,
  EINVAL,
  EIO,
  ENOTTY,
  ENXIO,
  EPERM,
  SysError,
  fail,
} from "./errno";
import { ByteQueue } from "./pipe";
import type { Kernel, Process, Session, Thread } from "./process";
import { SIG } from "./signals";
import { MASTER, PTS, TTY_GROUP, device } from "@/fs/devices";
import { ROOT } from "@/fs/vnode";
import type { Node } from "./nodes";
import {
  LocalInode,
  O_NOCTTY,
  O_NONBLOCK,
  OpenFile,
  POLLERR,
  POLLHUP,
  POLLIN,
  POLLOUT,
  S_IFCHR,
  WaitQueue,
} from "./vfs";
import type { Inode } from "./vfs";

const {
  IGNBRK,
  BRKINT,
  PARMRK,
  ISTRIP,
  INLCR,
  IGNCR,
  ICRNL,
  IXON,
  IXANY,
  IMAXBEL,
  IUTF8,
} = IFLAG;
const { OPOST, ONLCR, OCRNL, ONOCR, ONLRET } = OFLAG;
const {
  ISIG,
  ICANON,
  ECHO,
  ECHOE,
  ECHOK,
  ECHONL,
  NOFLSH,
  TOSTOP,
  ECHOCTL,
  ECHOKE,
  IEXTEN,
} = LFLAG;
const {
  VINTR,
  VQUIT,
  VERASE,
  VKILL,
  VEOF,
  VTIME,
  VMIN,
  VSTART,
  VSTOP,
  VSUSP,
  VEOL,
  VREPRINT,
  VWERASE,
  VLNEXT,
  VEOL2,
  VDISCARD,
} = CC;

const INPUT_LIMIT = 65536;
const OUTPUT_LIMIT = 65536;
/** The longest line in canonical mode (MAX_CANON), without what ends it. */
const LINE_LIMIT = 4095;
/** What a master's write types at once, before others get a turn. */
const TYPED = 4096;
/** Terminals programs can have made. */
const PTY_MAX = 1024;

type Termios = {
  iflag: number;
  oflag: number;
  cflag: number;
  lflag: number;
  cc: Uint8Array;
  ispeed: number;
  ospeed: number;
};

/** The control characters to start with: ^C ^\\ ^? ^U ^D, none, none, ^Q ^S ^Z, 1 and 0, ^R ^W ^V ^O. */
function defaults(): Uint8Array {
  const cc = new Uint8Array(NCCS);
  const set: [number, number][] = [
    [VINTR, 3],
    [VQUIT, 28],
    [VERASE, 127],
    [VKILL, 21],
    [VEOF, 4],
    [VSTART, 17],
    [VSTOP, 19],
    [VSUSP, 26],
    [VMIN, 1],
    [VTIME, 0],
    [VREPRINT, 18],
    [VWERASE, 23],
    [VLNEXT, 22],
    [VDISCARD, 15],
  ];
  for (const [i, c] of set) cc[i] = c;
  return cc;
}

export class Tty {
  termios: Termios = {
    iflag: ICRNL | IXON | IUTF8,
    oflag: OPOST | ONLCR,
    cflag: CFLAG.CS8 | CFLAG.CREAD,
    lflag: ISIG | ICANON | ECHO | ECHOE | ECHOK | ECHOCTL | ECHOKE | IEXTEN,
    cc: defaults(),
    ispeed: 38400,
    ospeed: 38400,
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
  /** The node it's opened by, where that isn't one of /dev/pts (a serial port's: serial.ts). */
  node: Inode | null = null;

  constructor(
    readonly kernel: Kernel,
    readonly index: number,
  ) {}

  get path(): string {
    return `/dev/pts/${this.index}`;
  }

  // ------------------------------------------------------------ input

  private signal(sig: number): void {
    if (this.foreground === 0) return;
    for (const p of this.kernel.group(this.foreground))
      p.signal({ signo: sig, code: 0 });
  }

  /** Input was taken (read, or flushed): there's room for more. */
  protected roomMade(): void {
    this.masterWrite.wake();
  }

  /**
   * A break came (POSIX 11.2.2): ignored (IGNBRK); or an interrupt
   * (BRKINT: input and output flushed, and SIGINT for the foreground); or
   * read as a NUL (as FFh 00h 00h with PARMRK).
   */
  inputBreak(): void {
    const { iflag } = this.termios;
    if (iflag & IGNBRK) return;
    if (iflag & BRKINT) {
      this.flushInput();
      this.flushOutput();
      this.signal(SIG.INT);
      return;
    }
    this.input(iflag & PARMRK ? Uint8Array.of(0xff, 0, 0) : Uint8Array.of(0));
  }

  /** How many bytes of input there's room for. (Lines count too: an end of file has no bytes.) */
  get inputRoom(): number {
    return Math.max(
      0,
      INPUT_LIMIT - this.ready.length - this.edit.length - this.lines.length,
    );
  }
  /** Whether there's none; the bell rings. */
  private full(): boolean {
    if (this.inputRoom > 0) return false;
    if (this.termios.iflag & IMAXBEL) this.put([7]);
    return true;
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
      const sig =
        c === cc[VINTR] && c !== 0
          ? SIG.INT
          : c === cc[VQUIT] && c !== 0
            ? SIG.QUIT
            : c === cc[VSUSP] && c !== 0
              ? SIG.TSTP
              : 0;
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
      if (lflag & ECHOKE && lflag & ECHOE)
        while (this.edit.length > 0) this.erase();
      else {
        this.edit = [];
        this.echo(c);
        if (lflag & ECHOK) this.put([10]);
      }
      return;
    }
    if (lflag & IEXTEN && c === cc[VWERASE] && c !== 0) {
      const space = (b: number): boolean => b === 32 || b === 9;
      while (this.edit.length > 0 && space(this.edit[this.edit.length - 1]))
        this.erase();
      while (this.edit.length > 0 && !space(this.edit[this.edit.length - 1]))
        this.erase();
      return;
    }
    if (lflag & IEXTEN && c === cc[VREPRINT] && c !== 0) {
      this.echo(c);
      this.put([10]);
      for (const b of this.edit) this.echo(b);
      return;
    }
    const ends =
      c === 10 ||
      (c !== 0 && (c === cc[VEOF] || c === cc[VEOL] || c === cc[VEOL2]));
    if (ends && this.full()) return;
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
    if (this.full()) return;
    if (this.termios.lflag & ICANON && this.edit.length >= LINE_LIMIT) {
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
    if (this.termios.iflag & IUTF8)
      while ((c & 0xc0) === 0x80 && this.edit.length > 0) c = this.edit.pop()!;
    const { lflag } = this.termios;
    if (!(lflag & ECHO)) return;
    if (!(lflag & ECHOE)) {
      this.echo(this.termios.cc[VERASE]);
      return;
    }
    if (c === 9) {
      // How wide the tab was depends on what's before it: draw the line again.
      let col = 0;
      for (const b of this.edit)
        col +=
          b === 9
            ? 8 - (col % 8)
            : b < 32 && lflag & ECHOCTL
              ? 2
              : (b & 0xc0) === 0x80
                ? 0
                : 1;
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
    if (lflag & ECHOCTL && (c < 32 || c === 127) && c !== 9 && c !== 10)
      this.put([94, c ^ 64]);
    else this.put([c]);
  }
  /** What the terminal itself says, if there's room for it (tabs and newlines may take more). */
  private put(bytes: number[]): void {
    if (this.output.room < 2 * bytes.length) return;
    this.process(Uint8Array.from(bytes));
    this.outputReady();
  }
  flushInput(): void {
    this.ready.clear();
    this.lines = [];
    this.edit = [];
    this.roomMade();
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
  background(t: Thread, sig: number): void {
    const p = t.proc;
    if (
      this.session !== p.session ||
      p.session.tty !== this ||
      p.pgid === this.foreground ||
      this.foreground === 0
    )
      return;
    if (t.isBlocked(sig) || p.actions[sig].handler === 1) {
      if (sig === SIG.TTIN) fail(EIO);
      return;
    }
    const group = this.kernel.group(p.pgid);
    const guarded = group.some(
      (m) =>
        m.status === null &&
        m.parent !== null &&
        m.parent.pgid !== p.pgid &&
        m.parent.session === m.session,
    );
    if (!guarded) fail(EIO);
    for (const m of group) m.signal({ signo: sig, code: 0 });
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
      this.roomMade();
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
        if (t.call.deadline === undefined)
          t.call.deadline = this.kernel.now() + time;
        if (this.ready.length === 0 && !t.timedOut)
          t.block([this.canRead], t.call.deadline);
        if (this.ready.length === 0) return 0;
      } else if (time > 0 && this.ready.length > 0) {
        // The time starts with the first byte, and again with each.
        if (!t.timedOut) t.block([this.canRead], this.kernel.now() + time);
      } else t.block([this.canRead]);
    }
    const n = this.ready.take(out);
    this.roomMade();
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
    return (
      (this.canBeRead() ? POLLIN : 0) |
      (!this.stopped && this.output.room > 1 ? POLLOUT : 0)
    );
  }

  // ------------------------------------------------------------ what POSIX's tc functions do

  attributes(): Uint8Array {
    const s = this.termios;
    return TERMIOS.encode({
      c_iflag: s.iflag,
      c_oflag: s.oflag,
      c_cflag: s.cflag,
      c_lflag: s.lflag,
      c_cc: s.cc,
      c_ispeed: s.ispeed,
      c_ospeed: s.ospeed,
    });
  }
  setAttributes(b: Uint8Array, when: number): void {
    const s = this.termios;
    const was = s.lflag;
    s.iflag = TERMIOS.get(b, "c_iflag");
    s.oflag = TERMIOS.get(b, "c_oflag");
    s.cflag = TERMIOS.get(b, "c_cflag");
    s.lflag = TERMIOS.get(b, "c_lflag");
    s.ispeed = TERMIOS.get(b, "c_ispeed");
    s.ospeed = TERMIOS.get(b, "c_ospeed");
    s.cc.set(TERMIOS.bytes(b, "c_cc"));
    if (when === TC.TCSAFLUSH) this.flushInput();
    if ((was ^ s.lflag) & ICANON) {
      // What's there becomes one line, or lines become bytes.
      if (s.lflag & ICANON)
        this.lines = this.ready.length > 0 ? [this.ready.length] : [];
      else {
        this.ready.push(Uint8Array.from(this.edit));
        this.edit = [];
        this.lines = [];
      }
    }
    if (!(s.iflag & IXON)) this.start();
    this.canRead.wake();
  }
  flow(action: number): void {
    if (action === TC.TCOOFF) this.stopped = true;
    else if (action === TC.TCOON) this.start();
    else if (action !== TC.TCIOFF && action !== TC.TCION) fail(EINVAL);
  }
  flush(queue: number): void {
    if (
      queue !== TC.TCIFLUSH &&
      queue !== TC.TCOFLUSH &&
      queue !== TC.TCIOFLUSH
    )
      fail(EINVAL);
    if (queue !== TC.TCOFLUSH) this.flushInput();
    if (queue !== TC.TCIFLUSH) this.flushOutput();
  }
  /** Waits until what was written is on its way. */
  drain(t: Thread): void {
    if (this.output.length > 0 && !this.hungUp) t.block([this.canWrite]);
  }
  /** Its modem lines (TIOCM_*): a pseudo-terminal has none. */
  modemLines(): number {
    return fail(ENOTTY);
  }
  setModemLines(_lines: number): void {
    fail(ENOTTY);
  }
  /** Starts sending a break, or stops: a pseudo-terminal has no line to send one on. */
  sendBreak(_on: boolean): void {}
  setForeground(t: Thread, pgid: number): void {
    const p = t.proc;
    if (p.session.tty !== this || this.session !== p.session) fail(ENOTTY);
    this.background(t, SIG.TTOU);
    if (pgid < 0) fail(EINVAL);
    if (!this.kernel.group(pgid).some((m) => m.session === p.session))
      fail(EPERM);
    this.foreground = pgid;
  }
  /** It becomes the caller's session's. */
  attach(p: Process): void {
    if (p.session.id !== p.pid) fail(EPERM);
    if (p.session.tty === this) return;
    if (
      p.session.tty !== null ||
      (this.session !== null && this.session !== p.session)
    )
      fail(EPERM);
    this.control(p);
  }
  /** What can be read. */
  get available(): number {
    return this.termios.lflag & ICANON
      ? (this.lines[0] ?? 0)
      : this.ready.length;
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
        p.signal({ signo: SIG.HUP, code: 0 });
        p.signal({ signo: SIG.CONT, code: 0 });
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
      leader?.signal({ signo: SIG.HUP, code: 0 });
      leader?.signal({ signo: SIG.CONT, code: 0 });
      for (const p of this.kernel.processes.values())
        if (p.session === s) p.session.tty = null;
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
  override available(): number {
    return this.tty.available;
  }
  protected override closed(): void {
    if (--this.tty.slaves === 0) {
      this.tty.masterRead.wake();
      this.tty.onClosed?.();
    }
  }
}

/** What a master's descriptors refer to: it has no name. */
class MasterInode extends LocalInode {
  constructor(uid: number, gid: number) {
    super(S_IFCHR | 0o600, uid, gid, MASTER);
  }
  open(): OpenFile {
    return fail(ENXIO);
  }
}

class MasterOpen extends OpenFile {
  constructor(
    inode: Inode,
    flags: number,
    readonly tty: Tty,
    private readonly ptys: Ptys,
  ) {
    super(inode, flags);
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
    const nonblock = (this.flags & O_NONBLOCK) !== 0;
    let done = t.call.done ?? 0;
    const n = Math.min(data.length - done, tty.inputRoom, TYPED);
    if (n === 0 && data.length > done) {
      if (done > 0) return done;
      if (nonblock) fail(EAGAIN);
      t.block([tty.masterWrite]);
    }
    tty.input(data.subarray(done, done + n));
    done += n;
    if (done === data.length || nonblock || tty.inputRoom === 0) return done;
    // (The rest when the others have had their turn.)
    t.call.done = done;
    return t.block([], tty.kernel.now());
  }
  override poll(t: Thread | null): number {
    const tty = this.tty;
    t?.watch(tty.masterRead);
    t?.watch(tty.masterWrite);
    return (
      (tty.output.length > 0 ? POLLIN : 0) |
      (tty.inputRoom > 0 ? POLLOUT : 0) |
      (tty.slaveOpened && tty.slaves === 0 ? POLLHUP : 0)
    );
  }
  override available(): number {
    return this.tty.output.length;
  }
  protected override closed(): void {
    this.tty.hangUp();
    this.ptys.forget(this.tty);
  }
}

/** The terminal a file is an end of, if it's one. */
export function ttyOf(f: OpenFile): Tty | null {
  return f instanceof SlaveOpen
    ? f.tty
    : f instanceof MasterOpen
      ? f.tty
      : null;
}
export const isMaster = (f: OpenFile): boolean => f instanceof MasterOpen;

/** The pseudo-terminals there are: /dev/pts's. */
export class Ptys {
  readonly ttys = new Map<number, Tty>();
  /** Their slaves' nodes. */
  private readonly nodes = new Map<Tty, Node>();
  constructor(readonly kernel: Kernel) {}

  /** A new terminal, its slave at /dev/pts/N. */
  create(uid: number): Tty {
    let n = 0;
    while (this.ttys.has(n)) n++;
    const tty = new Tty(this.kernel, n);
    const { nodes } = this.kernel;
    const make = (): Node =>
      nodes.take({
        stat: nodes.port.call(
          "mknod",
          0,
          0,
          tty.path,
          ROOT,
          S_IFCHR | 0o620,
          device(PTS, n),
          true,
        ),
        version: 0,
      });
    let node: Node;
    try {
      node = make();
    } catch (e) {
      if (!(e instanceof SysError) || e.errno !== EEXIST) throw e;
      // (A kernel's that's gone.)
      nodes.port.call("unlink", 0, 0, tty.path, ROOT, false);
      node = make();
    }
    nodes.port.call("chown", 0, node.id, "", ROOT, true, uid, TTY_GROUP);
    node.users++;
    this.ttys.set(n, tty);
    this.nodes.set(tty, node);
    return tty;
  }
  forget(tty: Tty): void {
    const node = this.nodes.get(tty);
    if (node === undefined) return;
    this.ttys.delete(tty.index);
    this.nodes.delete(tty);
    try {
      node.nodes.gone(
        node.nodes.port.call("unlink", 0, 0, tty.path, ROOT, false),
      );
    } catch (e) {
      // (Somebody else took it away.)
      if (!(e instanceof SysError)) throw e;
    }
    node.users--;
    node.released();
  }
  /** A new terminal's master (posix_openpt). */
  openMaster(t: Thread, flags: number): OpenFile {
    if (this.ttys.size >= this.kernel.room(PTY_MAX)) fail(EAGAIN);
    const tty = this.create(t.proc.euid);
    try {
      return new MasterOpen(
        new MasterInode(t.proc.euid, TTY_GROUP),
        flags,
        tty,
        this,
      );
    } catch (e) {
      this.forget(tty);
      throw e;
    }
  }
  node(tty: Tty): Node | undefined {
    return this.nodes.get(tty);
  }
}

export function openSlave(
  node: Inode,
  t: Thread | null,
  flags: number,
  tty: Tty,
): OpenFile {
  if (tty.hungUp) fail(EIO);
  if (tty.locked && t !== null) fail(EIO);
  // A session leader without a terminal gets it.
  if (
    t !== null &&
    !(flags & O_NOCTTY) &&
    t.proc.session.id === t.proc.pid &&
    t.proc.session.tty === null &&
    tty.session === null
  )
    tty.control(t.proc);
  return new SlaveOpen(node, flags, tty);
}

/** /dev/tty: the caller's controlling terminal. */
export function openControlling(
  t: Thread | null,
  flags: number,
  ptys: Ptys,
): OpenFile {
  const tty = t?.proc.session.tty;
  const node = tty ? (ptys.node(tty) ?? tty.node ?? undefined) : undefined;
  return tty && node !== undefined
    ? new SlaveOpen(node, flags, tty)
    : fail(ENXIO);
}
