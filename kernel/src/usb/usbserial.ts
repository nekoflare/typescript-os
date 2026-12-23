// What USB serial ports have in common, whatever the chip: CDC ACM's
// (drivers/acm) and converters' (drivers/ftdi, pl2303, ch34x, cp210x). A
// driver says how its chip sets the line, the modem lines and a break (its
// Chip), what its packets say of the lines that come in, and which
// endpoints carry what; UsbSerial does the rest, and is the port's
// SerialOps (serial.ts):
//
// - its control requests, one at a time, in the order they're asked for;
// - while it's open, the bulk IN endpoint read, a transfer at a time, each
//   only once the port has room for it (what isn't read waits in the chip,
//   whose flow control, if it's on, holds the other end); and the interrupt
//   IN endpoint, for the lines' changes, or for a chip without one, its
//   lines asked for four times a second;
// - writes, on the bulk OUT endpoint, queued as they come. They're done when
//   the chip has them; when it has sent them (drain) it says, or that's
//   reckoned from the rate and how much it holds.
//
// Closing it stops the reading and calls off what's under way.
import { print, timeNow } from "jsos:intrinsics";
import type { Device } from "@/hw/device";
import { sleep } from "@/hw/wait";
import {
  addSerial,
  describeLine,
  removeSerial,
  type LineEvent,
  type LineSettings,
  type ModemStatus,
  type SerialKind,
  type SerialPort,
} from "@/serial";
import type { UsbDevice } from "./core";
import type { Endpoint, Interface } from "./descriptors";
import { HALTS, UsbError, XFER_BULK } from "./hcd";

// bmRequestType: vendor and class requests, as serial chips take them.
export const VENDOR_OUT = 0x40;
export const VENDOR_IN = 0xc0;
export const VENDOR_INTERFACE_OUT = 0x41;
export const VENDOR_INTERFACE_IN = 0xc1;
export const CLASS_INTERFACE_OUT = 0x21;

/** What a chip says of the lines: those it reports (what it leaves out is as it was), and what happened. */
export type LineReport = {
  status: Partial<ModemStatus>;
  events: LineEvent[];
};

/** A part of what a read brought: data, and what's said of the lines after it. */
export type Received = { data: Uint8Array; report: LineReport | null };

/** What's particular to a chip. */
export interface Chip {
  /** "FTDI FT232R": for people. */
  readonly name: string;
  /** Once, as the driver starts (a reset, the latency timer, what tells its variant). */
  start?(): Promise<void>;
  /** As it's opened, before its line is set (CP210x: its interface enabled). */
  open?(): Promise<void>;
  /** As it's closed (CP210x: disabled). */
  close?(): Promise<void>;
  /** Sets the line: what it set, if it isn't all that was asked (it has no RTS/CTS flow control); a RangeError for what the chip can't do. */
  setLine(line: LineSettings): Promise<LineSettings | void>;
  setModem(dtr: boolean, rts: boolean): Promise<void>;
  setBreak(on: boolean): Promise<void>;
  /** How much a read asks for, with that line (default: four packets). */
  readSize?(line: LineSettings, maxPacket: number): number;
  /** What a read brought: the data in it, and what it says of the lines (FTDI's packets begin with their status), in the order they came. Default: all of it is data. */
  unpack?(bytes: Uint8Array): Received[];
  /** What came on the interrupt endpoint: what it says of the lines, if anything. */
  notified?(bytes: Uint8Array): LineReport | null;
  /** The lines, asked for (a chip without an interrupt endpoint): every POLL_MS while it's open. */
  poll?(): Promise<LineReport | null>;
  /** The lines as it's opened (a chip that only says when they change). */
  lines?(): Promise<LineReport | null>;
  /** Whether all that was written is sent. */
  empty?(): Promise<boolean>;
  /** For a chip that can't say that: how much it holds, at most (bytes). */
  readonly fifo?: number;
  /** Throws away what it holds that isn't sent yet. */
  flush?(): Promise<void>;
}

/** How often a chip without an interrupt endpoint is asked for its lines (ms). */
const POLL_MS = 250;
/** The most a read of the interrupt endpoint asks for. */
export const STATUS_BYTES = 64;
/** Reads that fail in a row before reading is given up, and the pause after each (ms). */
const READ_ERRORS = 50;
const RETRY_MS = 20;
/** How often a chip is asked whether all is sent, and how long that's waited for at most (ms). */
const DRAIN_POLL_MS = 10;
const DRAIN_MS = 30000;

const message = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

/** The UART state bitmap (CDC PSTN 1.2 Table 31) as a report; CTS is bit 7 where a chip has it there (PL2303's), else as `cts` says. */
export function uartState(bits: number, cts?: boolean): LineReport {
  const events: LineEvent[] = [];
  if (bits & 0x04) events.push("break");
  if (bits & 0x10) events.push("framing");
  if (bits & 0x20) events.push("parity");
  if (bits & 0x40) events.push("overrun");
  return {
    status: {
      dcd: (bits & 0x01) !== 0,
      dsr: (bits & 0x02) !== 0,
      ri: (bits & 0x08) !== 0,
      cts: cts ?? (bits & 0x80) !== 0,
    },
    events,
  };
}

/** How long a character takes on a line (ms). */
export const characterMs = (l: LineSettings): number =>
  ((1 + l.dataBits + (l.parity === "none" ? 0 : 1) + l.stopBits) * 1000) /
  l.rate;

/** Little-endian 32 bits. */
export function le32(v: number): Uint8Array {
  return Uint8Array.of(v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, v >>> 24);
}

// CDC PSTN 1.2 6.3's requests, which PL2303s take too.
export const SET_LINE_CODING = 0x20;
export const SET_CONTROL_LINE_STATE = 0x22;
export const SEND_BREAK = 0x23;
/** SEND_BREAK's duration that lasts until the next (0). */
export const BREAK_ON = 0xffff;

const PARITY_CODE: Record<LineSettings["parity"], number> = {
  none: 0,
  odd: 1,
  even: 2,
  mark: 3,
  space: 4,
};
const STOP_CODE: Record<LineSettings["stopBits"], number> = {
  1: 0,
  1.5: 1,
  2: 2,
};

/** A line's parity and stop bits as CDC's line coding (and FTDI's and CP210x's requests) number them. */
export const parityCode = (l: LineSettings): number => PARITY_CODE[l.parity];
export const stopCode = (l: LineSettings): number => STOP_CODE[l.stopBits];

/** SET_LINE_CODING's data (CDC PSTN 1.2 Table 17): `rate` (as the chip takes it), stop bits, parity, data bits. */
export function lineCoding(rate: number, l: LineSettings): Uint8Array {
  const b = new Uint8Array(7);
  b.set(le32(rate));
  b[4] = stopCode(l);
  b[5] = parityCode(l);
  b[6] = l.dataBits;
  return b;
}

/** SET_CONTROL_LINE_STATE's wValue (CDC PSTN 1.2 Table 18). */
export const controlLines = (dtr: boolean, rts: boolean): number =>
  (dtr ? 1 : 0) | (rts ? 2 : 0);

/** The endpoint of `type` going `dir` (0x80: IN) that `iface` has, or null. */
export function endpointOf(
  iface: Interface,
  type: number,
  dir: number,
): Endpoint | null {
  return (
    iface.endpoints.find(
      (x) => x.type === type && (x.address & 0x80) === dir,
    ) ?? null
  );
}

/** Whether an interface has a bulk endpoint each way. */
export const hasBulkPair = (i: Interface): boolean =>
  endpointOf(i, XFER_BULK, 0x80) !== null &&
  endpointOf(i, XFER_BULK, 0) !== null;

export class UsbSerial {
  private port: SerialPort | null = null;
  private readonly endpointIn: Endpoint;
  private readonly endpointOut: Endpoint;
  /** The line as it was last set. */
  private line: LineSettings | null = null;
  /** Control requests, one after another. */
  private busy: Promise<unknown> = Promise.resolve();
  /** Counts its openings: a loop of an earlier one stops. 0: closed. */
  private opened = 0;
  private openings = 0;
  /** Counts what was thrown away of what was written: the writes called off by that didn't fail. */
  private flushes = 0;
  /** When a chip that can't say it has sent all that was written (Chip.fifo). */
  private sentBy = 0;
  private stopped = false;
  problem = "";

  constructor(
    readonly usb: UsbDevice,
    /** Its node in the device tree (the interface's that the driver was probed with). */
    readonly dev: Device,
    /** The interface with the bulk endpoints. */
    readonly data: Interface,
    readonly chip: Chip,
    readonly kind: SerialKind,
    /** The interrupt IN endpoint, if it has one, for the lines' changes. */
    private readonly endpointIntr: Endpoint | null,
  ) {
    const i = endpointOf(data, XFER_BULK, 0x80);
    const o = endpointOf(data, XFER_BULK, 0);
    if (i === null || o === null)
      throw new Error(`interface ${data.number} has no bulk endpoints`);
    this.endpointIn = i;
    this.endpointOut = o;
  }

  /** The chip set up, then the port added. */
  async start(): Promise<void> {
    await this.inTurn(async () => this.chip.start?.());
    if (this.stopped) return;
    const name = this.usb.product || this.usb.title;
    this.port = addSerial(this.dev, this.kind, {
      describe: () =>
        name === this.chip.name ? name : `${name} (${this.chip.name})`,
      open: (line, dtr, rts) => this.open(line, dtr, rts),
      close: () => this.close(),
      setLine: (line) => this.inTurn(() => this.setLine(line)),
      setModem: (dtr, rts) => this.inTurn(() => this.chip.setModem(dtr, rts)),
      setBreak: (on) => this.inTurn(() => this.chip.setBreak(on)),
      write: (bytes) => this.write(bytes),
      drain: () => this.drain(),
      flush: () => this.flush(),
    });
    print(`usb-serial ${this.dev.name}: ${this.port.name}: ${this.chip.name}`);
  }

  /** The device is going, or the driver lets go. */
  stop(): void {
    this.stopped = true;
    this.opened = 0;
    const port = this.port;
    this.port = null;
    if (port !== null) removeSerial(port);
  }

  status(): string {
    if (this.problem) return this.problem;
    const p = this.port;
    if (p === null) return "starting";
    return `${p.name}: ${this.chip.name}${p.isOpen ? `, ${describeLine(p.line)}` : ""}`;
  }

  /** Runs `f` after the control requests before it. */
  inTurn<T>(f: () => Promise<T>): Promise<T> {
    const run = this.busy.then(f, f);
    this.busy = run.catch(() => undefined);
    return run;
  }

  /** Sets the line (in its turn): as it's set. */
  private async setLine(line: LineSettings): Promise<LineSettings> {
    const set = (await this.chip.setLine(line)) ?? line;
    this.line = set;
    return set;
  }

  private open(
    line: LineSettings,
    dtr: boolean,
    rts: boolean,
  ): Promise<LineSettings> {
    return this.inTurn(async () => {
      await this.chip.open?.();
      const set = await this.setLine(line);
      await this.chip.setModem(dtr, rts);
      const n = ++this.openings;
      this.opened = n;
      void this.readLoop(n);
      if (this.endpointIntr !== null)
        void this.statusLoop(n, this.endpointIntr);
      else if (this.chip.poll !== undefined) void this.pollLoop(n);
      const now = await this.chip.lines?.().catch(() => null);
      if (now) this.port?.changed(now.status, now.events);
      return set;
    });
  }

  private async close(): Promise<void> {
    this.opened = 0;
    if (this.usb.gone) return;
    for (const e of [this.endpointIn, this.endpointOut, this.endpointIntr])
      if (e !== null) await this.usb.cancel(e.address).catch(() => {});
    await this.inTurn(async () => this.chip.close?.()).catch((e: unknown) =>
      print(`usb-serial ${this.dev.name}: closing it: ${message(e)}`),
    );
  }

  private async write(bytes: Uint8Array): Promise<void> {
    if (this.opened === 0) throw new Error("it isn't open");
    const endpoint = this.endpointOut.address;
    const { flushes } = this;
    const from = timeNow();
    try {
      await this.usb.transfer(endpoint, bytes);
      if (this.chip.fifo !== undefined && this.line !== null) {
        const ms = characterMs(this.line);
        this.sentBy = Math.min(
          Math.max(this.sentBy, from) + bytes.length * ms,
          timeNow() + this.chip.fifo * ms,
        );
      }
    } catch (e) {
      if (this.flushes !== flushes) return;
      // (The next write is to go again.)
      if (e instanceof UsbError && HALTS.has(e.status))
        await this.usb.clearHalt(endpoint).catch(() => {});
      throw e;
    }
  }

  /** Waits until the chip has sent what was written, as far as it can tell. */
  private async drain(): Promise<void> {
    const n = this.opened;
    const until = timeNow() + DRAIN_MS;
    const { chip } = this;
    if (chip.empty === undefined)
      return sleep(Math.min(this.sentBy - timeNow(), DRAIN_MS));
    while (this.opened === n && !this.usb.gone && timeNow() < until) {
      // (One that doesn't answer isn't waited for.)
      if (await this.inTurn(() => chip.empty!()).catch(() => true)) return;
      await sleep(DRAIN_POLL_MS);
    }
  }

  /** Throws away what was written and isn't sent. */
  private flush(): Promise<void> {
    return this.inTurn(async () => {
      this.flushes++;
      await this.usb.cancel(this.endpointOut.address);
      await this.chip.flush?.();
    });
  }

  /** Reads what comes while opening `n` lasts. */
  private async readLoop(n: number): Promise<void> {
    const packet = this.endpointIn.maxPacket;
    let errors = 0;
    while (this.opened === n && !this.usb.gone) {
      const port = this.port;
      if (port === null || this.line === null) return;
      const size = this.chip.readSize?.(this.line, packet) ?? packet * 4;
      await port.room(size);
      if (this.opened !== n) return;
      let got: Uint8Array;
      try {
        got = await this.usb.transfer(this.endpointIn.address, size);
      } catch (e) {
        if (
          !(e instanceof UsbError) ||
          e.status === "gone" ||
          this.opened !== n
        )
          return;
        if (++errors > READ_ERRORS) {
          print(
            `usb-serial ${this.dev.name}: reading keeps failing (${e.message}); given up`,
          );
          return;
        }
        if (e.status !== "stall") {
          await sleep(RETRY_MS);
          // (Another opening's reads aren't to be called off.)
          if (this.opened !== n) return;
        }
        await this.usb.clearHalt(this.endpointIn.address).catch(() => {});
        continue;
      }
      errors = 0;
      for (const { data, report } of this.chip.unpack?.(got) ?? [
        { data: got, report: null },
      ]) {
        if (data.length > 0) port.received(data);
        if (report !== null) port.changed(report.status, report.events);
      }
    }
  }

  /** Takes what the interrupt endpoint says while opening `n` lasts. */
  private async statusLoop(n: number, endpoint: Endpoint): Promise<void> {
    const size = Math.min(STATUS_BYTES, endpoint.maxPacket);
    try {
      for await (const bytes of this.usb.interruptIn(endpoint.address, size)) {
        if (this.opened !== n) return;
        const report = this.chip.notified?.(bytes) ?? null;
        if (report !== null) this.port?.changed(report.status, report.events);
      }
    } catch (e) {
      if (this.opened === n && !this.usb.gone)
        print(
          `usb-serial ${this.dev.name}: its status keeps failing (${message(e)}); given up`,
        );
    }
  }

  /** Asks for the lines every POLL_MS while opening `n` lasts. */
  private async pollLoop(n: number): Promise<void> {
    while (this.opened === n && !this.usb.gone) {
      try {
        const report = await this.inTurn(() => this.chip.poll!());
        if (report !== null && this.opened === n)
          this.port?.changed(report.status, report.events);
      } catch (e) {
        if (!(e instanceof UsbError) || e.status === "gone") return;
      }
      await sleep(POLL_MS);
    }
  }
}
