// WCH's CH340 and CH341 USB serial converters, and their CH343 and CH9102.
// WCH publishes nothing of how they're driven. A CH340 or CH341 has one
// interface, with its data's bulk endpoints and an interrupt endpoint for
// its status; a CH343 or CH9102 has its data on a second interface, which
// is how it's told apart. Everything is vendor requests to the device:
//
// - its registers, read (95h: two of them, by wValue's bytes) and written
//   (9Ah, A8h on a CH343: two, their numbers in wValue and their values in
//   wIndex); its version (5Fh), which says how its modem lines are set;
// - a reset (A1h), which sets the line besides: the line control register
//   (receiver and transmitter on, data bits, parity, stop bits) in wValue's
//   high byte, and the rate in wIndex, as a prescaler (one of 12 MHz
//   divided by 1, 2, 16, 128 or 1024) and what's taken from 256 for the
//   divisor of that;
// - DTR and RTS, active low (A4h, or a register on the oldest);
// - a break, which turns the transmitter off with the break register's
//   bit (a CH343 has a register of its own for it).
//
// Its status comes on the interrupt endpoint: CTS, DSR, RI and DCD, active
// low, in the low bits of its third byte (a CH343's last). It does no mark
// or space parity, nor RTS/CTS flow control here (which is left out of the
// line it says it set).
//
// The IDs, the requests and the rates are derived from FreeBSD's
// (BSD-2-Clause: ./NOTICES.md).
import { print } from "jsos:intrinsics";
import { claim } from "@/hw/device";
import type { Driver, DriverInstance } from "@/hw/device";
import type { LineSettings } from "@/serial";
import type { UsbDevice } from "./core";
import type { Interface } from "./descriptors";
import { XFER_INTERRUPT } from "./hcd";
import {
  UsbSerial,
  VENDOR_IN,
  VENDOR_OUT,
  endpointOf,
  hasBulkPair,
  type Chip,
  type LineReport,
} from "./usbserial";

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
const REG_PRESCALER = 0x12;
const REG_DIVISOR = 0x13;
const REG_PAD = 0x0f;
const REG_BREAK = 0x05;
const REG_LCR = 0x18;
const REG_BREAK_343 = 0x80;
// Their bits.
const DTR = 0x20;
const RTS = 0x40;
const BREAK_OFF = 0x01;
const BREAK_343_OFF = 0x10;
const LCR_RX = 0x80;
const LCR_TX = 0x40;
const LCR_EVEN = 0x10;
const LCR_PARITY = 0x08;
const LCR_STOP2 = 0x04;
/** What the reset's wValue has besides the line control register: which registers it sets. */
const RESET_LINE = 0x08 | 0x04;
const RESET_LINE_341 = 0x90;
const RESET_LINE_343 = 0x80;
/** The version from which a CH341 sets its modem lines with SET_DTR_RTS. */
const VERSION_DTR_RTS = 0x20;

/** The fastest rate each takes. */
const RATE_MAX: Record<Ch34xVariant, number> = {
  CH341: 2_000_000,
  CH343: 6_000_000,
};

/**
 * The reset's wIndex for `rate`: the prescaler (bits 2-0; a CH341's with
 * bit 7 set) and 256 minus the divisor (bits 15-8); null if it can't.
 */
export function ch34xRate(v: Ch34xVariant, rate: number): number | null {
  if (rate < 1 || rate > RATE_MAX[v]) return null;
  let clock: number;
  let prescaler: number;
  if (v === "CH343" && rate >= 256000) [clock, prescaler] = [12_000_000, 7];
  else if (rate > 23529) [clock, prescaler] = [6_000_000, 3];
  else if (rate > 2941) [clock, prescaler] = [750_000, 2];
  else if (rate > 367) [clock, prescaler] = [93_750, 1];
  else [clock, prescaler] = [11_719, 0];
  let divisor = Math.floor(clock / rate);
  if (divisor > 256) return null;
  // (921600 on a CH341: 12 MHz / 13, which the above would miss.)
  if (rate === 921600 && v === "CH341") [divisor, prescaler] = [13, 7];
  return (
    (((256 - divisor) & 0xff) << 8) | prescaler | (v === "CH341" ? 0x80 : 0)
  );
}

class Ch34x implements Chip {
  readonly name: string;
  private version = 0;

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
    this.version = v[0] ?? 0;
    if (this.variant === "CH343") return;
    await this.usb.controlOut(VENDOR_OUT, RESET, 0, 0);
    await this.registers(REG_PRESCALER, 0x82, REG_DIVISOR, 0xd9);
    await this.registers(0x2c, 0x07, REG_PAD, 0);
  }

  async setLine(line: LineSettings): Promise<LineSettings> {
    const rate = ch34xRate(this.variant, line.rate);
    if (rate === null)
      throw new RangeError(`${this.name} can't do ${line.rate} baud`);
    if (line.parity === "mark" || line.parity === "space")
      throw new RangeError(`${this.name} has no ${line.parity} parity`);
    let lcr = LCR_RX | LCR_TX | (line.dataBits - 5);
    if (line.stopBits !== 1) lcr |= LCR_STOP2;
    if (line.parity !== "none")
      lcr |= LCR_PARITY | (line.parity === "even" ? LCR_EVEN : 0);
    await this.usb.controlOut(
      VENDOR_OUT,
      RESET,
      RESET_LINE |
        (this.variant === "CH343" ? RESET_LINE_343 : RESET_LINE_341) |
        (lcr << 8),
      rate,
    );
    return { ...line, rtscts: false };
  }

  async setModem(dtr: boolean, rts: boolean): Promise<void> {
    const bits = ~((dtr ? DTR : 0) | (rts ? RTS : 0)) & 0xff;
    if (this.variant === "CH341" && this.version < VERSION_DTR_RTS)
      await this.registers(REG_STATUS, bits, REG_STATUS, bits);
    else await this.usb.controlOut(VENDOR_OUT, SET_DTR_RTS, bits, 0);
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

  notified(bytes: Uint8Array): LineReport | null {
    if (bytes.length < 4) return null;
    const s = ~bytes[this.variant === "CH343" ? bytes.length - 1 : 2];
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
