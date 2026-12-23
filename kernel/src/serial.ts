// Serial ports, whatever their driver: the one thing what uses them (a
// POSIX program's terminal: posix/serial.ts, through posix/serialservice.ts)
// knows of the hardware, as net/nic.ts is for the network and aud/pcm.ts
// for sound. A serial driver (drivers/acm/acm.ts, drivers/ftdi/ftdi.ts, ...) moves bytes and
// nothing more: it adds a SerialPort for each port it can drive, with how to
// open and close it, set its line (the rate, data bits, parity, stop bits
// and RTS/CTS flow control), its modem lines (DTR and RTS, which go out) and
// a break, and how to send; and hands it what comes, and the lines that
// come in (CTS, DSR, DCD and RI) when they change.
//
//   const port = addSerial(dev, "ttyUSB", { describe, open, close, setLine, setModem, setBreak, write });
//   await port.room(512);   // in the read loop: then read up to 512 bytes
//   port.received(bytes);
//   port.changed({ cts: true, dcd: false }, ["break"]);
//
// A port is opened by one at a time, who says what's to be done with what
// comes (SerialConsumer) and, as it's dealt with, how much of it was taken.
// It's given no more than SERIAL_WINDOW bytes it hasn't taken: a driver
// reads only while there's room, which leaves the rest in the adapter (and,
// with RTS/CTS flow control, at the other end), so what comes from outside
// is bounded. Only an open port reads; one that nobody has open has its
// lines as its driver left them.
//
// Ports are named as POSIX programs know them (their nodes in /dev):
// ttyACM0, ttyACM1, ... for CDC ACM's (modems, and boards that speak USB
// themselves), ttyUSB0, ... for converters' (FTDI, Prolific, WCH, Silicon
// Labs), the first number that's free.
//
// Drivers run in agents of their own (hw/agent.ts): there, a port added is
// added in agent 0 too (which names it), whose opening, closing, line,
// modem lines, breaks and writes are calls to the driver's agent; what
// comes and the lines' changes come as news, and what was taken goes back
// as news.
import { deviceAt, root } from "@/hw/device";
import type { Device } from "@/hw/device";
import {
  ask,
  askNow,
  handle,
  isDriverAgent,
  onAgentEnded,
  tell,
} from "@/hw/link";

export type Parity = "none" | "odd" | "even" | "mark" | "space";

/** How a line is driven. */
export type LineSettings = {
  /** Bits a second. */
  rate: number;
  dataBits: 5 | 6 | 7 | 8;
  parity: Parity;
  /** 1.5 is for 5 data bits. */
  stopBits: 1 | 1.5 | 2;
  /** RTS/CTS flow control: the adapter sends only while CTS is on, and drops RTS while it has no room. */
  rtscts: boolean;
};

/** The modem lines that come in. */
export type ModemStatus = {
  cts: boolean;
  dsr: boolean;
  dcd: boolean;
  ri: boolean;
};

/** What happens on a line besides its data: a break came, a character came malformed (framing, parity), or the adapter had no room for some (overrun). */
export type LineEvent = "break" | "framing" | "parity" | "overrun";

/** A port's kind, which its name begins with. */
export type SerialKind = "ttyUSB" | "ttyACM";

/** Ports are opened with this line unless it's said otherwise. */
export const DEFAULT_LINE: Readonly<LineSettings> = {
  rate: 9600,
  dataBits: 8,
  parity: "none",
  stopBits: 1,
  rtscts: false,
};

/** What a port gives whoever has it open, at most, that they haven't taken (bytes). */
export const SERIAL_WINDOW = 16384;

/** The fastest a line goes that's asked of a driver (bits a second). */
const RATE_MAX = 50_000_000;

/** What a driver gives for each port. */
export type SerialOps = {
  /** What it is: "FT232R USB UART (FTDI FT232R)". */
  describe(): string;
  /**
   * Opens it: the line set, DTR and RTS as they're asked, and from then
   * on, what comes is received; the line as it's set (what the hardware
   * doesn't have, as RTS/CTS flow control, may be left out). Throws if the
   * line can't be (a RangeError for what the hardware can't do).
   */
  open(line: LineSettings, dtr: boolean, rts: boolean): Promise<LineSettings>;
  /** Nothing is received any more, and writes still under way fail. */
  close(): Promise<void>;
  /** The line as it's set (as open's); a RangeError for what the hardware can't do, and the line stays as it was. */
  setLine(line: LineSettings): Promise<LineSettings>;
  setModem(dtr: boolean, rts: boolean): Promise<void>;
  /** Starts sending a break, or stops. */
  setBreak(on: boolean): Promise<void>;
  /** Sends `data`: settles when it's gone to the hardware. */
  write(data: Uint8Array): Promise<void>;
  /** Settles once what was written has left the hardware too, as far as it can tell (default: it can't). */
  drain?(): Promise<void>;
  /** Throws away what was written and isn't sent yet, as far as the hardware can: writes under way settle. */
  flush?(): Promise<void>;
  /** (Agent 0's, for a driver's agent's port: so much of what came was taken.) */
  taken?(bytes: number): void;
};

/** Who has a port open: what's done with what comes, and with the lines' changes. */
export type SerialConsumer = {
  /** What came: SerialPort.taken says when it's dealt with. */
  data(bytes: Uint8Array): void;
  status(status: ModemStatus, events: readonly LineEvent[]): void;
};

export type SerialStats = {
  rxBytes: number;
  txBytes: number;
  /** What came while nobody had it open, or had no room for it. */
  rxDropped: number;
};

const parities: readonly Parity[] = ["none", "odd", "even", "mark", "space"];

/** Whether `line` is one a driver may be asked for; a RangeError if it isn't. */
function checked(line: LineSettings): LineSettings {
  const { rate, dataBits, parity, stopBits, rtscts } = line;
  if (!Number.isInteger(rate) || rate < 1 || rate > RATE_MAX)
    throw new RangeError(`a rate of ${rate}`);
  if (dataBits !== 5 && dataBits !== 6 && dataBits !== 7 && dataBits !== 8)
    throw new RangeError(`${dataBits} data bits`);
  if (!parities.includes(parity)) throw new RangeError(`parity ${parity}`);
  if (stopBits !== 1 && stopBits !== 1.5 && stopBits !== 2)
    throw new RangeError(`${stopBits} stop bits`);
  return { rate, dataBits, parity, stopBits, rtscts: rtscts === true };
}

/** "115200 8N1", "9600 7E2 RTS/CTS". */
export function describeLine(l: LineSettings): string {
  return `${l.rate} ${l.dataBits}${l.parity[0].toUpperCase()}${l.stopBits}${l.rtscts ? " RTS/CTS" : ""}`;
}

export class SerialPort {
  readonly stats: SerialStats = { rxBytes: 0, txBytes: 0, rxDropped: 0 };
  /** The line as it was last set, and the modem lines going out. */
  line: LineSettings = { ...DEFAULT_LINE };
  dtr = false;
  rts = false;
  /** A break is being sent. */
  breaking = false;
  /** The lines that come in, as the driver last said. */
  readonly status: ModemStatus = {
    cts: false,
    dsr: false,
    dcd: false,
    ri: false,
  };
  /** In a driver's agent: its number there, by which agent 0 knows it (0: it's here). */
  remote = 0;
  /** Who has it open (null: nobody). */
  private consumer: SerialConsumer | null = null;
  /** Bytes given to them that they haven't taken. */
  private given = 0;
  /** Reads that wait for room. */
  private waiting: (() => void)[] = [];
  /** Taken away: it can't be opened any more. */
  private gone = false;

  constructor(
    /** "ttyUSB0". */
    readonly name: string,
    readonly kind: SerialKind,
    /** The device its driver is bound to. */
    readonly device: Device,
    private readonly ops: SerialOps,
  ) {}

  describe(): string {
    return this.ops.describe();
  }

  /** Whether somebody has it open. */
  get isOpen(): boolean {
    return this.consumer !== null;
  }

  /** Opens it for `consumer`, with that line and those modem lines: the line as it's set. Throws if it's open already, or the line can't be. */
  async open(
    line: LineSettings,
    dtr: boolean,
    rts: boolean,
    consumer: SerialConsumer,
  ): Promise<LineSettings> {
    if (this.gone) throw new Error(`${this.name} is gone`);
    if (this.consumer !== null) throw new Error(`${this.name} is open`);
    const l = checked(line);
    this.consumer = consumer;
    this.given = 0;
    try {
      this.line = checked(await this.ops.open(l, dtr, rts));
    } catch (e) {
      if (this.consumer === consumer) this.consumer = null;
      throw e;
    }
    this.dtr = dtr;
    this.rts = rts;
    this.breaking = false;
    return { ...this.line };
  }

  /** Closes it: what comes is no longer received. */
  async close(): Promise<void> {
    if (this.consumer === null) return;
    this.consumer = null;
    this.given = 0;
    this.wake();
    const { breaking } = this;
    this.breaking = false;
    if (this.gone) return;
    // (A break lasts until it's ended, whoever has the port open.)
    if (breaking) await this.ops.setBreak(false).catch(() => {});
    await this.ops.close();
  }

  /** The line as it's set. */
  async setLine(line: LineSettings): Promise<LineSettings> {
    this.line = checked(await this.ops.setLine(checked(line)));
    return { ...this.line };
  }

  async setModem(dtr: boolean, rts: boolean): Promise<void> {
    await this.ops.setModem(dtr, rts);
    this.dtr = dtr;
    this.rts = rts;
  }

  async setBreak(on: boolean): Promise<void> {
    await this.ops.setBreak(on);
    this.breaking = on;
  }

  /** Sends `data` (open, at most SERIAL_WINDOW bytes): settles once it's gone to the hardware. */
  async write(data: Uint8Array): Promise<void> {
    if (this.consumer === null) throw new Error(`${this.name} isn't open`);
    if (data.length > SERIAL_WINDOW)
      throw new RangeError(`a ${data.length}-byte write`);
    await this.ops.write(data);
    this.stats.txBytes += data.length;
  }

  /** Settles once what was written has left the hardware, as far as that can tell. */
  async drain(): Promise<void> {
    if (this.consumer !== null) await this.ops.drain?.();
  }

  /** Throws away what was written and isn't sent yet. */
  async flush(): Promise<void> {
    if (this.consumer !== null) await this.ops.flush?.();
  }

  /** Whoever has it open dealt with `bytes` of what came: more may come. */
  taken(bytes: number): void {
    this.given = Math.max(0, this.given - bytes);
    this.ops.taken?.(bytes);
    this.wake();
  }

  private wake(): void {
    for (const w of this.waiting.splice(0)) w();
  }

  // ---- for the driver

  /** Settles when `bytes` more may be received (or it's closed): before each read. */
  room(bytes: number): Promise<void> {
    if (this.consumer === null || this.given + bytes <= SERIAL_WINDOW)
      return Promise.resolve();
    return new Promise((resolve) => {
      const again = (): void => {
        if (this.consumer === null || this.given + bytes <= SERIAL_WINDOW)
          resolve();
        else this.waiting.push(again);
      };
      this.waiting.push(again);
    });
  }

  /** What came (the driver's to give away: it isn't reused). What there's no room for is dropped. */
  received(data: Uint8Array): void {
    const c = this.consumer;
    const n =
      c === null ? 0 : Math.min(data.length, SERIAL_WINDOW - this.given);
    if (n < data.length) {
      this.stats.rxDropped += data.length - n;
      // (A driver's agent waits to hear it was dealt with.)
      this.ops.taken?.(data.length - n);
    }
    if (c === null || n === 0) return;
    this.given += n;
    this.stats.rxBytes += n;
    c.data(n === data.length ? data : data.subarray(0, n));
  }

  /** The lines that come in changed (what it doesn't say stays as it was), or something happened on the line. */
  changed(
    status: Partial<ModemStatus>,
    events: readonly LineEvent[] = [],
  ): void {
    let different = false;
    for (const k of ["cts", "dsr", "dcd", "ri"] as const) {
      const v = status[k];
      if (v === undefined || v === this.status[k]) continue;
      this.status[k] = v;
      different = true;
    }
    if (different || events.length > 0)
      this.consumer?.status({ ...this.status }, events);
  }

  /** It's taken away: whoever has it open hears nothing more. */
  remove(): void {
    this.gone = true;
    this.consumer = null;
    this.wake();
  }
}

type Watcher = {
  added: (port: SerialPort) => void;
  removed: (port: SerialPort) => void;
};

const ports: SerialPort[] = [];
const watchers: Watcher[] = [];

/** The ports there are, in the order they came. */
export function allSerialPorts(): readonly SerialPort[] {
  return ports;
}

/** A port by name ("ttyUSB0"), or null. */
export function findSerial(name: string): SerialPort | null {
  return ports.find((p) => p.name === name) ?? null;
}

/** Adds a port (from its driver, once it can be opened): `kind`0, `kind`1, ... the first that's free. */
export function addSerial(
  device: Device,
  kind: SerialKind,
  ops: SerialOps,
): SerialPort {
  if (isDriverAgent()) return addRemote(device, kind, ops);
  let i = 0;
  while (ports.some((p) => p.name === `${kind}${i}`)) i++;
  const port = new SerialPort(`${kind}${i}`, kind, device, ops);
  ports.push(port);
  for (const w of watchers) w.added(port);
  return port;
}

/** Takes a port away (it's unplugged, or its driver is going): watchers are told first. */
export function removeSerial(port: SerialPort): void {
  if (port.remote !== 0) {
    tell(0, "serial.remove", port.remote);
    remotePorts.delete(port.remote);
    port.remove();
    return;
  }
  const i = ports.indexOf(port);
  if (i < 0) return;
  ports.splice(i, 1);
  for (const w of watchers) w.removed(port);
  port.remove();
}

/** Calls `added` with every port there is and every one that comes, `removed` with every one that goes; until the function it gives is called. */
export function onSerial(
  added: (port: SerialPort) => void,
  removed: (port: SerialPort) => void,
): () => void {
  const w = { added, removed };
  watchers.push(w);
  for (const p of ports) added(p);
  return () => {
    const i = watchers.indexOf(w);
    if (i >= 0) watchers.splice(i, 1);
  };
}

// ---------------------------------------------------------------- drivers' agents

let lastRemote = 0;
/** In a driver's agent: its ports, by their numbers. */
const remotePorts = new Map<number, SerialPort>();

function addRemote(
  device: Device,
  kind: SerialKind,
  ops: SerialOps,
): SerialPort {
  const id = ++lastRemote;
  const name = askNow(0, "serial.add", [
    id,
    device.path(),
    kind,
    ops.describe(),
  ]) as string;
  const port = new SerialPort(name, kind, device, ops);
  port.remote = id;
  remotePorts.set(id, port);
  return port;
}

function local(id: number): SerialPort {
  const port = remotePorts.get(id);
  if (port === undefined) throw new Error(`no serial port ${id} here`);
  return port;
}

handle(
  "serial.open",
  (_from, id: number, line: LineSettings, dtr: boolean, rts: boolean) =>
    local(id).open(line, dtr, rts, {
      data: (bytes) => void tell(0, "serial.rx", id, bytes),
      status: (status, events) =>
        void tell(0, "serial.status", id, status, events),
    }),
);
handle("serial.close", (_from, id: number) => remotePorts.get(id)?.close());
handle("serial.line", (_from, id: number, line: LineSettings) =>
  local(id).setLine(line),
);
handle("serial.modem", (_from, id: number, dtr: boolean, rts: boolean) =>
  local(id).setModem(dtr, rts),
);
handle("serial.break", (_from, id: number, on: boolean) =>
  local(id).setBreak(on),
);
handle("serial.write", (_from, id: number, data: Uint8Array) =>
  local(id).write(data),
);
handle("serial.drain", (_from, id: number) => remotePorts.get(id)?.drain());
handle("serial.flush", (_from, id: number) => remotePorts.get(id)?.flush());
handle("serial.taken", (_from, id: number, bytes: number) =>
  remotePorts.get(id)?.taken(bytes),
);

/** Agent 0: the ports drivers' agents have, by agent and number. */
const fromAgents = new Map<string, SerialPort>();
const at = (from: number, id: number): SerialPort | undefined =>
  fromAgents.get(`${from}:${id}`);

handle(
  "serial.add",
  (from, id: number, path: string, kind: SerialKind, what: string) => {
    const call = (name: string, ...args: unknown[]): Promise<void> =>
      ask(from, name, id, ...args).then(() => undefined);
    const port = addSerial(deviceAt(path) ?? root, kind, {
      describe: () => what,
      open: (line, dtr, rts) =>
        ask(from, "serial.open", id, line, dtr, rts) as Promise<LineSettings>,
      close: () => call("serial.close"),
      setLine: (line) =>
        ask(from, "serial.line", id, line) as Promise<LineSettings>,
      setModem: (dtr, rts) => call("serial.modem", dtr, rts),
      setBreak: (on) => call("serial.break", on),
      write: (data) => call("serial.write", data),
      drain: () => call("serial.drain"),
      flush: () => call("serial.flush"),
      taken: (bytes) => void tell(from, "serial.taken", id, bytes),
    });
    fromAgents.set(`${from}:${id}`, port);
    return port.name;
  },
);
handle("serial.rx", (from, id: number, bytes: Uint8Array) =>
  at(from, id)?.received(bytes),
);
handle(
  "serial.status",
  (from, id: number, status: ModemStatus, events: LineEvent[]) =>
    at(from, id)?.changed(status, events),
);
handle("serial.remove", (from, id: number) => {
  const port = at(from, id);
  fromAgents.delete(`${from}:${id}`);
  if (port !== undefined) removeSerial(port);
});
onAgentEnded((agent) => {
  for (const [key, x] of [...fromAgents])
    if (key.startsWith(`${agent}:`)) {
      fromAgents.delete(key);
      removeSerial(x);
    }
});
