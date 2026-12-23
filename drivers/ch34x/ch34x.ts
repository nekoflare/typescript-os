// WCH's CH340 and CH341 USB serial converters, and their CH343 and CH9102.
// WCH publishes nothing of how they're driven. A CH340 or CH341 has one
// interface, with its data's bulk endpoints and an interrupt endpoint for
// its status; a CH343 or CH9102 has its data on a second interface, which
// is how it's told apart. Everything is vendor requests to the device:
//
// - its registers, read (95h: two of them, by wValue's bytes) and written
//   (9Ah, A8h on a CH343: two, their numbers in wValue and their values in
//   wIndex); its version (5Fh), which says how its line and its modem lines
//   are set (one that doesn't say is taken for a new one);
// - the line: the rate, as a prescaler (one of 12 MHz divided by 1, 2, 16,
//   128 or 1024; a CH340 or CH341 takes the first with a divisor of 9 at
//   least) and what's taken from 256 for the divisor of that, and a
//   line control register (receiver and transmitter on, data bits, parity,
//   stop bits). A CH340 or CH341 has registers for them, but the line
//   control one, which came with version 30h: the older do 8N1 alone. A
//   CH343's go with a reset (A1h), in its wIndex and wValue;
// - DTR and RTS, active low (A4h, or a register on the oldest), and with
//   them a CH343's RTS/CTS flow control;
// - a break, which turns the transmitter off with the break register's
//   bit (a CH343 has a register of its own for it).
//
// Its status comes on the interrupt endpoint: CTS, DSR, RI and DCD, active
// low, in the low bits of its third byte (a CH343's last), when they change;
// as they are, a CH340's or CH341's are in a register. None has 1.5
// stop bits, and only a CH343 RTS/CTS flow control (which another leaves
// out of the line it says it set).
//
// The IDs, the requests and the rates are derived from FreeBSD's, and how a
// CH340's or CH341's line is set from OpenBSD's (BSD-2-Clause:
// kernel/src/usb/NOTICES.md).
import { print } from "jsos:intrinsics";
import { claim } from "@/hw/device";
import type { Driver, DriverInstance } from "@/hw/device";
import type { LineSettings } from "@/serial";
import type { UsbDevice } from "@/usb/core";
import type { Interface } from "@/usb/descriptors";
import { XFER_INTERRUPT } from "@/usb/hcd";
import {
  UsbSerial,
  VENDOR_IN,
  VENDOR_OUT,
  endpointOf,
  hasBulkPair,
  type Chip,
  type LineReport,
} from "@/usb/usbserial";

/** The devices made of CH34x chips, by vendor and product ID. */
const IDS: ReadonlySet<string> = new Set([
  "1a86:5523", // WCH2 CH341SER 2
  "1a86:55d3", // WCH2 CH343SER
  "1a86:55d4", // WCH2 CH9102SER
  "1a86:7522", // WCH2 CH341SER 3
  "1a86:7523", // WCH2 CH341SER
  "4348:5523", // WCH CH341SER
]);

export type Ch34xVariant = "CH341" | "CH343";

// Vendor requests.
const GET_VERSION = 0x5f;
const READ_REGISTERS = 0x95;
const WRITE_REGISTERS = 0x9a;
const WRITE_REGISTERS_343 = 0xa8;
const RESET = 0xa1;
const SET_DTR_RTS = 0xa4;
// Registers.
const REG_STATUS = 0x06;
const REG_STATUS2 = 0x07;
const REG_PRESCALER = 0x12;
const REG_DIVISOR = 0x13;
const REG_PAD = 0x0f;
const REG_BREAK = 0x05;
const REG_LCR = 0x18;
const REG_LCR2 = 0x25;
const REG_BREAK_343 = 0x80;
// Their bits.
const DTR = 0x20;
const RTS = 0x40;
/** (A CH343's: RTS is its RTS/CTS flow control's.) */
const RTS_CTS = 0x80;
const BREAK_OFF = 0x01;
const BREAK_343_OFF = 0x10;
const LCR_RX = 0x80;
const LCR_TX = 0x40;
const LCR_STOP2 = 0x04;
const LCR_PARITY: Record<LineSettings["parity"], number> = {
  none: 0,
  odd: 0x08,
  even: 0x18,
  mark: 0x28,
  space: 0x38,
};
/** What a CH343's reset has in its wValue besides the line control register: that it sets it, and the rate. */
const RESET_LINE = 0x80 | 0x08 | 0x04;
/** The versions from which a CH341 sets its modem lines with SET_DTR_RTS, has a prescaler that takes effect at once with bit 7 set, and has a line control register. */
const VERSION_DTR_RTS = 0x20;
const VERSION_PRESCALER = 0x28;
const VERSION_LCR = 0x30;
/** A chip that doesn't say its version: a new one, as most are. */
const VERSION_UNKNOWN = 0xff;

/** The fastest rate each takes. */
const RATE_MAX: Record<Ch34xVariant, number> = {
  CH341: 2_000_000,
  CH343: 6_000_000,
};

/** What it holds of what's to be sent, at most (bytes): not known, so as much as a PL2303. */
const FIFO = 256;

/** The prescaler (bits 2-0; bit 7 where a CH341's version has it) and 256 minus the divisor (bits 15-8) that come nearest to `rate`; null if that isn't within 3% of it. */
export function ch34xRate(
  v: Ch34xVariant,
  rate: number,
  version = VERSION_UNKNOWN,
): number | null {
  if (rate < 1 || rate > RATE_MAX[v]) return null;
  let clock: number;
  let prescaler: number;
  if (v === "CH343" && rate >= 256000) [clock, prescaler] = [12_000_000, 7];
  else if (rate > 23529) [clock, prescaler] = [6_000_000, 3];
  else if (rate > 2941) [clock, prescaler] = [750_000, 2];
  else if (rate > 367) [clock, prescaler] = [93_750, 1];
  else [clock, prescaler] = [11_719, 0];
  let divisor = Math.round(clock / rate);
  const off = (c: number, d: number): number => Math.abs(c / d - rate);
  // A CH341 has 12 MHz too, for divisors of 9 to 255 (921600: 13).
  const fine = Math.round(12_000_000 / rate);
  if (
    prescaler === 3 &&
    v === "CH341" &&
    fine >= 9 &&
    fine <= 255 &&
    off(12_000_000, fine) < off(clock, divisor)
  )
    [clock, prescaler, divisor] = [12_000_000, 7, fine];
  if (divisor > 256 || off(clock, divisor) > rate * 0.03) return null;
  const now = v === "CH341" && version >= VERSION_PRESCALER ? 0x80 : 0;
  return (((256 - divisor) & 0xff) << 8) | prescaler | now;
}

class Ch34x implements Chip {
  readonly name: string;
  readonly fifo = FIFO;
  private version = VERSION_UNKNOWN;
  private dtr = false;
  private rts = false;
  private rtscts = false;

  constructor(
    private readonly usb: UsbDevice,
    private readonly variant: Ch34xVariant,
  ) {
    this.name = `WCH ${variant}`;
  }

  /** Writes two registers at once. */
  private registers(
    reg1: number,
    value1: number,
    reg2: number,
    value2: number,
  ): Promise<void> {
    return this.usb.controlOut(
      VENDOR_OUT,
      this.variant === "CH343" ? WRITE_REGISTERS_343 : WRITE_REGISTERS,
      reg1 | (reg2 << 8),
      value1 | (value2 << 8),
    );
  }

  async start(): Promise<void> {
    const v = await this.usb
      .controlIn(VENDOR_IN, GET_VERSION, 0, 0, 8)
      .catch(() => new Uint8Array(0));
    this.version = v[0] ?? VERSION_UNKNOWN;
    if (this.variant === "CH343") return;
    await this.usb.controlOut(VENDOR_OUT, RESET, 0, 0);
    await this.registers(REG_PRESCALER, 0x82, REG_DIVISOR, 0xd9);
    await this.registers(0x2c, 0x07, REG_PAD, 0);
  }

  async setLine(line: LineSettings): Promise<LineSettings> {
    const rate = ch34xRate(this.variant, line.rate, this.version);
    if (rate === null)
      throw new RangeError(`${this.name} can't do ${line.rate} baud`);
    if (line.stopBits === 1.5)
      throw new RangeError(`${this.name} has no 1.5 stop bits`);
    const lcr =
      LCR_RX |
      LCR_TX |
      (line.dataBits - 5) |
      (line.stopBits === 2 ? LCR_STOP2 : 0) |
      LCR_PARITY[line.parity];
    if (this.variant === "CH343") {
      await this.usb.controlOut(
        VENDOR_OUT,
        RESET,
        RESET_LINE | (lcr << 8),
        rate,
      );
      this.rtscts = line.rtscts;
      await this.setModem(this.dtr, this.rts);
      return line;
    }
    const plain =
      line.dataBits === 8 && line.parity === "none" && line.stopBits === 1;
    if (this.version < VERSION_LCR && !plain)
      throw new RangeError(`${this.name} (an old one) only does 8N1`);
    await this.registers(REG_PRESCALER, rate & 0xff, REG_DIVISOR, rate >> 8);
    if (this.version >= VERSION_LCR)
      await this.registers(REG_LCR, lcr, REG_LCR2, 0);
    return { ...line, rtscts: false };
  }

  async setModem(dtr: boolean, rts: boolean): Promise<void> {
    this.dtr = dtr;
    this.rts = rts;
    const on =
      (dtr ? DTR : 0) |
      (rts || this.rtscts ? RTS : 0) |
      (this.rtscts ? RTS_CTS : 0);
    // (A CH343 takes all 16 bits inverted.)
    if (this.variant === "CH343")
      await this.usb.controlOut(VENDOR_OUT, SET_DTR_RTS, ~on & 0xffff, 0);
    else if (this.version < VERSION_DTR_RTS)
      await this.registers(REG_STATUS, ~on & 0xff, REG_STATUS, ~on & 0xff);
    else await this.usb.controlOut(VENDOR_OUT, SET_DTR_RTS, ~on & 0xff, 0);
  }

  async setBreak(on: boolean): Promise<void> {
    if (this.variant === "CH343") {
      await this.registers(REG_BREAK_343 | (on ? 0 : BREAK_343_OFF), 0, 0, 0);
      return;
    }
    // The break and line control registers as they are, with their bits flipped.
    const r = await this.usb.controlIn(
      VENDOR_IN,
      READ_REGISTERS,
      REG_BREAK | (REG_LCR << 8),
      0,
      2,
    );
    if (r.length < 2) throw new Error("its registers came short");
    const brk = on ? r[0] & ~BREAK_OFF : r[0] | BREAK_OFF;
    const lcr = on ? r[1] & ~LCR_TX : r[1] | LCR_TX;
    await this.registers(REG_BREAK, brk & 0xff, REG_LCR, lcr & 0xff);
  }

  /** (Whether a CH343 has them in that register isn't known.) */
  async lines(): Promise<LineReport | null> {
    if (this.variant === "CH343") return null;
    const r = await this.usb.controlIn(
      VENDOR_IN,
      READ_REGISTERS,
      REG_STATUS | (REG_STATUS2 << 8),
      0,
      2,
    );
    return r.length < 2 ? null : this.report(r[0]);
  }

  notified(bytes: Uint8Array): LineReport | null {
    if (bytes.length < 4) return null;
    return this.report(bytes[this.variant === "CH343" ? bytes.length - 1 : 2]);
  }

  /** The lines, active low. */
  private report(low: number): LineReport {
    const s = ~low;
    return {
      status: {
        cts: (s & 1) !== 0,
        dsr: (s & 2) !== 0,
        ri: (s & 4) !== 0,
        dcd: (s & 8) !== 0,
      },
      events: [],
    };
  }
}

const message = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

export const ch34xDriver: Driver = {
  name: "ch34x",
  matches: [...IDS].map((id) => ({
    usb: {
      vendor: parseInt(id.slice(0, 4), 16),
      product: parseInt(id.slice(5), 16),
    },
  })),
  about: {
    title: "WCH CH34x USB Serial Converter",
    manufacturer: "WCH",
    class: "Ports",
  },
  probe(dev): DriverInstance | null {
    const link = dev.usb;
    if (link === null || link.interface === null) return null;
    const { device: usb, interface: iface } = link;
    // (Its first interface: a CH343's second is its data, which it takes.)
    if (!IDS.has(usb.ids) || iface.number !== 0) return null;
    let data: Interface = iface;
    let variant: Ch34xVariant = "CH341";
    const second = usb.interfaces().find((i) => i.number !== 0);
    if (second !== undefined) {
      const node = usb.interfaceNode(second.number);
      if (
        node === null ||
        !hasBulkPair(second) ||
        !claim(node, ch34xDriver, { status: () => `${dev.name}'s data` })
      )
        return null;
      data = second;
      variant = "CH343";
    } else if (!hasBulkPair(iface)) return null;
    const serial = new UsbSerial(
      usb,
      dev,
      data,
      new Ch34x(usb, variant),
      "ttyUSB",
      endpointOf(iface, XFER_INTERRUPT, 0x80),
    );
    const ready = serial.start().catch((e: unknown) => {
      serial.problem = `failed: ${message(e)}`;
      dev.problem = `ch34x: ${message(e)}`;
      print(`ch34x ${dev.name}: ${dev.problem}`);
    });
    return {
      status: () => serial.status(),
      remove: () => serial.stop(),
      ready,
    };
  },
};
