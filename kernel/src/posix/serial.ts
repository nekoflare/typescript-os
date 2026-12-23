// Serial ports, as programs have them: /dev/ttyUSB0, /dev/ttyACM0 and so on (their numbers
// are fs/devices.ts's), terminals (tty.ts) whose master end is the port, in the desktop's
// agent (serialservice.ts). What's written goes there, and what comes from there is typed,
// no faster than the line discipline takes it.
//
// termios sets the line: its speed, CSIZE, PARENB and PARODD, CSTOPB and CRTSCTS (CREAD
// off throws away what comes); what the port can't do is put back as it is. DTR and RTS
// come up as it's opened, and go down with B0, and with the last close once what was
// written is gone (HUPCL). The modem lines are TIOCMGET, TIOCMSET, TIOCMBIS and TIOCMBIC
// (and TIOCSDTR and TIOCCDTR), a break TIOCSBRK and TIOCCBRK, as the BSDs have them; a
// break that comes is as IGNBRK and BRKINT say. The port's going hangs it up.
import { minor, serialNumber } from "@/fs/devices";
import type { LineEvent, LineSettings, ModemStatus } from "@/serial";
import { CFLAG, TIOCM } from "./abi";
import { ENXIO, fail } from "./errno";
import type { Kernel, Thread } from "./process";
import { SERIAL_UNSENT } from "./protocol";
import type { FromSerial, ToSerial } from "./protocol";
import { Tty, openSlave } from "./tty";
import type { Inode, OpenFile } from "./vfs";

const { CSIZE, CS5, CS6, CS7, CS8, CSTOPB, CREAD, PARENB, PARODD } = CFLAG;
const { HUPCL, CLOCAL, CRTSCTS } = CFLAG;
const { TIOCM_DTR, TIOCM_RTS, TIOCM_CTS, TIOCM_DSR, TIOCM_CAR, TIOCM_RNG } =
  TIOCM;

/** What a port is opened with, at first (and with B0, its rate). */
const SPEED = 9600;

/** The line termios says. */
function lineOf(cflag: number, speed: number): LineSettings {
  const size = cflag & CSIZE;
  return {
    rate: speed,
    dataBits: size === CS5 ? 5 : size === CS6 ? 6 : size === CS7 ? 7 : 8,
    parity: cflag & PARENB ? (cflag & PARODD ? "odd" : "even") : "none",
    stopBits: cflag & CSTOPB ? 2 : 1,
    rtscts: (cflag & CRTSCTS) !== 0,
  };
}

const sameLine = (a: LineSettings, b: LineSettings): boolean =>
  a.rate === b.rate &&
  a.dataBits === b.dataBits &&
  a.parity === b.parity &&
  a.stopBits === b.stopBits &&
  a.rtscts === b.rtscts;

/** A serial port's terminal. */
export class SerialTty extends Tty {
  /** The number it's open by now (0: it isn't open). */
  id = 0;
  dtr = false;
  rts = false;
  /** The modem lines that come in, as the port last said. */
  status: ModemStatus = { cts: false, dsr: false, dcd: false, ri: false };
  /** What came that the line discipline has no room for yet. */
  private pending: Uint8Array[] = [];
  /** What was written that isn't gone yet (bytes). */
  private unsent = 0;
  /** The line as it was last asked for. */
  private asked: LineSettings | null = null;
  /** How many lines were asked for: the answers to all but the last are late. */
  private asks = 0;
  /** Drains asked for, and those that are over. */
  private drains = 0;
  private drained = 0;

  constructor(
    private readonly serial: Serial,
    readonly name: string,
    rdev: number,
  ) {
    super(serial.kernel, minor(rdev));
    this.locked = false;
    this.termios.cflag = CS8 | CREAD | HUPCL | CLOCAL;
    this.termios.ispeed = this.termios.ospeed = SPEED;
    this.onOutput = () => this.pump();
    this.onClosed = () => this.end();
  }

  override get path(): string {
    return `/dev/${this.name}`;
  }

  /** It's opened, by its first opener: DTR and RTS up, unless it's B0. */
  begin(node: Inode): void {
    this.id = this.serial.opening(this);
    this.node = node;
    this.pending = [];
    this.unsent = 0;
    const { cflag, ospeed } = this.termios;
    const up = ospeed !== 0;
    this.dtr = this.rts = up;
    this.asked = lineOf(cflag, up ? ospeed : SPEED);
    this.serial.send!({
      type: "serial-open",
      id: this.id,
      name: this.name,
      line: this.asked,
      n: ++this.asks,
      dtr: up,
      rts: up,
    });
  }

  /** The last who had it open closed it: what's still to be written goes, then it's closed. */
  private end(): void {
    if (this.id === 0) return;
    while (this.output.length > 0)
      this.serial.send!({
        type: "serial-write",
        id: this.id,
        data: this.takeOutput(SERIAL_UNSENT),
      });
    this.serial.send!({
      type: "serial-close",
      id: this.id,
      hangUp: (this.termios.cflag & HUPCL) !== 0,
    });
    this.closed();
    super.flushInput();
  }

  /** It's no longer open by `id`. */
  private closed(): void {
    this.serial.forget(this.id);
    this.id = 0;
    this.node = null;
    this.pending = [];
    this.unsent = 0;
    this.drained = this.drains;
  }

  /** Sends what was written, as far as what isn't gone yet allows. */
  private pump(): void {
    if (this.id === 0 || this.stopped) return;
    while (this.output.length > 0 && this.unsent < SERIAL_UNSENT) {
      const data = this.takeOutput(SERIAL_UNSENT - this.unsent);
      this.unsent += data.length;
      this.serial.send!({ type: "serial-write", id: this.id, data });
    }
  }

  /** So many bytes were taken of what came. */
  private ack(bytes: number): void {
    if (bytes > 0 && this.id !== 0)
      this.serial.send!({ type: "serial-taken", id: this.id, bytes });
  }

  /** Types what's pending, as far as there's room. */
  private feed(): void {
    let fed = 0;
    while (this.pending.length > 0 && this.inputRoom > 0) {
      const d = this.pending.shift()!;
      const n = Math.min(d.length, this.inputRoom);
      if (n < d.length) this.pending.unshift(d.subarray(n));
      fed += n;
      this.input(d.subarray(0, n));
    }
    this.ack(fed);
  }

  protected override roomMade(): void {
    super.roomMade();
    this.feed();
  }

  override flushInput(): void {
    let dropped = 0;
    for (const d of this.pending.splice(0)) dropped += d.length;
    this.ack(dropped);
    super.flushInput();
  }

  override flushOutput(): void {
    super.flushOutput();
    if (this.id !== 0) this.serial.send!({ type: "serial-flush", id: this.id });
  }

  /** Waits until the port has what was written, then until it's sent. */
  override drain(t: Thread): void {
    if (this.id === 0 || this.hungUp) return;
    const mine = t.call.drain as number | undefined;
    if (mine !== undefined && this.drained >= mine) return;
    if (mine === undefined && this.output.length === 0 && this.unsent === 0) {
      t.call.drain = ++this.drains;
      this.serial.send!({ type: "serial-drain", id: this.id });
    }
    t.block([this.canWrite]);
  }

  override setAttributes(b: Uint8Array, when: number): void {
    const was = this.termios.ospeed;
    super.setAttributes(b, when);
    if (this.id === 0) return;
    const { cflag, ospeed } = this.termios;
    if (!(cflag & CREAD)) this.flushInput();
    // B0 hangs up: DTR and RTS go down, and come up again with a speed.
    if ((ospeed === 0) !== (was === 0)) {
      const lines = TIOCM_DTR | TIOCM_RTS;
      const now = this.modemLines();
      this.setModemLines(ospeed === 0 ? now & ~lines : now | lines);
    }
    if (ospeed === 0) return;
    const line = lineOf(cflag, ospeed);
    if (this.asked !== null && sameLine(line, this.asked)) return;
    this.asked = line;
    this.serial.send!({
      type: "serial-line",
      id: this.id,
      line,
      n: ++this.asks,
    });
  }

  override modemLines(): number {
    const s = this.status;
    return (
      (this.dtr ? TIOCM_DTR : 0) |
      (this.rts ? TIOCM_RTS : 0) |
      (s.cts ? TIOCM_CTS : 0) |
      (s.dsr ? TIOCM_DSR : 0) |
      (s.dcd ? TIOCM_CAR : 0) |
      (s.ri ? TIOCM_RNG : 0)
    );
  }

  override setModemLines(lines: number): void {
    this.dtr = (lines & TIOCM_DTR) !== 0;
    this.rts = (lines & TIOCM_RTS) !== 0;
    if (this.id !== 0)
      this.serial.send!({
        type: "serial-modem",
        id: this.id,
        dtr: this.dtr,
        rts: this.rts,
      });
  }

  override sendBreak(on: boolean): void {
    if (this.id !== 0)
      this.serial.send!({ type: "serial-break", id: this.id, on });
  }

  // ---- what the port says

  received(data: Uint8Array): void {
    if (!(this.termios.cflag & CREAD)) return this.ack(data.length);
    this.pending.push(data);
    this.feed();
  }

  written(bytes: number): void {
    this.unsent = Math.max(0, this.unsent - bytes);
    this.canWrite.wake();
    this.pump();
  }

  /** What was written is sent, for who asked first. */
  drainIsOver(): void {
    this.drained++;
    this.canWrite.wake();
  }

  statusIs(status: ModemStatus, events: readonly LineEvent[]): void {
    this.status = { ...status };
    if (events.includes("break")) this.inputBreak();
  }

  /** The line as the port set it, which wasn't what was asked by the `n`th: termios says it, unless another was asked for since. */
  lineIs(line: LineSettings, n: number): void {
    if (n !== this.asks) return;
    const t = this.termios;
    if (t.ospeed !== 0) t.ospeed = t.ispeed = line.rate;
    let c = t.cflag & ~(CSIZE | CSTOPB | PARENB | PARODD | CRTSCTS);
    c |= [CS5, CS6, CS7, CS8][line.dataBits - 5];
    if (line.stopBits !== 1) c |= CSTOPB;
    if (line.parity === "odd") c |= PARENB | PARODD;
    else if (line.parity !== "none") c |= PARENB;
    if (line.rtscts) c |= CRTSCTS;
    t.cflag = c;
    this.asked = line;
  }

  /** The port is gone: its terminal is hung up. */
  gone(): void {
    this.closed();
    this.hangUp();
  }
}

/** The serial ports there are, and their terminals. */
export class Serial {
  /** The ports' names. */
  private names = new Set<string>();
  /** Their terminals, once they were opened. */
  private readonly ttys = new Map<string, SerialTty>();
  /** Those that are open, by the number they're open by. */
  private readonly open = new Map<number, SerialTty>();
  private nextId = 1;

  constructor(
    readonly kernel: Kernel,
    readonly send: ((m: ToSerial) => void) | undefined,
  ) {}

  /** Opens port `name`'s terminal (by `node`, its node in /dev). */
  openPort(
    node: Inode,
    t: Thread | null,
    flags: number,
    name: string,
  ): OpenFile {
    const rdev = serialNumber(name);
    if (this.send === undefined || rdev === null || !this.names.has(name))
      return fail(ENXIO);
    let tty = this.ttys.get(name);
    if (tty === undefined || tty.hungUp) {
      tty = new SerialTty(this, name, rdev);
      this.ttys.set(name, tty);
    }
    const first = tty.slaves === 0;
    const f = openSlave(node, t, flags, tty);
    if (first) tty.begin(node);
    return f;
  }

  /** A number for a terminal that's being opened. */
  opening(tty: SerialTty): number {
    const id = this.nextId++;
    this.open.set(id, tty);
    return id;
  }
  forget(id: number): void {
    this.open.delete(id);
  }

  receive(m: FromSerial): void {
    if (m.type === "serial-ports") {
      this.names = new Set(m.names);
      for (const [name, tty] of [...this.ttys])
        if (!this.names.has(name) && tty.slaves === 0) this.ttys.delete(name);
      return;
    }
    const tty = this.open.get(m.id);
    if (tty === undefined) return;
    switch (m.type) {
      case "serial-data":
        return tty.received(m.data);
      case "serial-written":
        return tty.written(m.bytes);
      case "serial-status":
        return tty.statusIs(m.status, m.events);
      case "serial-line":
        return tty.lineIs(m.line, m.n);
      case "serial-drained":
        return tty.drainIsOver();
      case "serial-gone":
        return tty.gone();
    }
  }
}
