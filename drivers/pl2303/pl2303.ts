// Prolific's PL2303 USB serial converters, and the products made of them.
// Prolific publishes nothing of how they're driven. Their line, modem lines
// and breaks are CDC's requests (PSTN 1.2 6.3.10, 6.3.12 and 6.3.13), to
// the interface with the data; what's particular to them is vendor
// requests: a register read (request 01h IN, a byte) and written (01h OUT,
// the value in wValue and wIndex), and the G series' writes (80h). Those
// tell:
//
// - which variant it is: the first PL2303, the HX, the HXD, the TA, the TB,
//   or the G series. bcdUSB, bcdDevice, the device class and the default
//   pipe's packets say as much as they can, and one that may still be a G
//   is asked a register the G series refuses;
// - how it's set up: a sequence of reads and writes, the same for all but
//   the G series, once, and as it's opened its data pipes reset;
// - RTS/CTS flow control.
//
// Rates it has a name for are written as they are, and all of a G's;
// others, on all but the first PL2303, as a mantissa and an exponent of 4
// (of 2 on a TA or TB) that divide 384 MHz. What changes on the lines comes
// on the interrupt endpoint, as CDC's
// UART state bitmap (byte 8; all there is of it on Siemens' cables), with
// CTS in its bit 7. Some have their data
// endpoints on a second interface.
//
// The IDs, the rates and the setup are derived from FreeBSD's
// (BSD-2-Clause: kernel/src/usb/NOTICES.md).
import { print } from "jsos:intrinsics";
import { claim } from "@/hw/device";
import type { Driver, DriverInstance } from "@/hw/device";
import type { LineSettings } from "@/serial";
import type { UsbDevice } from "@/usb/core";
import type { Interface } from "@/usb/descriptors";
import { UsbError, XFER_INTERRUPT } from "@/usb/hcd";
import {
  BREAK_ON,
  CLASS_INTERFACE_OUT,
  SEND_BREAK,
  SET_CONTROL_LINE_STATE,
  SET_LINE_CODING,
  UsbSerial,
  VENDOR_IN,
  VENDOR_OUT,
  controlLines,
  endpointOf,
  hasBulkPair,
  lineCoding,
  uartState,
  type Chip,
  type LineReport,
} from "@/usb/usbserial";

/** The devices made of PL2303s, by vendor and product ID. */
const IDS: ReadonlySet<string> = new Set([
  "03f0:3524", // HP LD220
  "0413:2101", // LEADTEK 9531
  "045e:0079", // MICROSOFT 700WX
  "04a5:4027", // ACERP S81
  "04b8:0521", // EPSON CRESSI EDY
  "04b8:0522", // EPSON N2ITION3
  "04bb:0a03", // IODATA USBRSAQ
  "04bb:0a0e", // IODATA USBRSAQ5
  "04bf:0115", // TDK UPA9664
  "04bf:0117", // TDK UHA6400
  "04da:3900", // PANASONIC TYTP50P6S
  "04e8:8001", // SAMSUNG I330
  "050d:0257", // BELKIN F5U257
  "0547:2008", // ANCHOR SERIAL
  "054c:0437", // SONY QN3
  "0557:2008", // ATEN UC232A
  "0557:2022", // ATEN UC232B
  "056e:5003", // ELECOM UCSGT
  "056e:5004", // ELECOM UCSGT0
  "0584:b000", // RATOC REXUSB60
  "058f:9720", // ALCOR AU9720
  "05ad:0fba", // YCCABLE PL2303
  "067b:0307", // PROLIFIC MOTOROLA
  "067b:04bb", // PROLIFIC RSAQ2
  "067b:0609", // PROLIFIC ALLTRONIX GPRS
  "067b:0611", // PROLIFIC ALDIGA AL11U
  "067b:0612", // PROLIFIC MICROMAX 610U
  "067b:1234", // PROLIFIC DCU11
  "067b:206a", // PROLIFIC UIC MSR206
  "067b:2303", // PROLIFIC PL2303
  "067b:23a3", // PROLIFIC PL2303GC
  "067b:23b3", // PROLIFIC PL2303GB
  "067b:23c3", // PROLIFIC PL2303GT
  "067b:23d3", // PROLIFIC PL2303GL
  "067b:23e3", // PROLIFIC PL2303GE
  "067b:23f3", // PROLIFIC PL2303GS
  "067b:331a", // PROLIFIC HCR331
  "067b:aaa0", // PROLIFIC PHAROS
  "067b:aaa2", // PROLIFIC RSAQ3
  "0731:0528", // SONYERICSSON DCU10
  "0731:2003", // SONYERICSSON DATAPILOT
  "0745:0001", // SYNTECH CPT8001C
  "078b:1234", // NOKIA2 CA42
  "079b:0027", // SAGEM USBSERIAL
  "07aa:002a", // COREGA CGUSBRS232R
  "0833:012e", // SOURCENEXT KEIKAI8 CHG
  "0833:039f", // SOURCENEXT KEIKAI8
  "0b41:0011", // HAL IMR001
  "0b63:6530", // ADLINK ND6530
  "0b8c:2303", // SMART PL2303
  "0df7:0620", // MOBILEACTION MA620
  "0e55:110b", // SPEEDDRAGON MS3303H
  "0ea0:6858", // OTI DKU5
  "0eba:1080", // ITEGNO WM1080A
  "0eba:2080", // ITEGNO WM2080A
  "10b5:ac70", // PLX CA42
  "11ad:0701", // SANWA KB USB2
  "11f5:0001", // SIEMENS3 SX1
  "11f5:0003", // SIEMENS3 X65
  "11f5:0004", // SIEMENS3 X75
  "11f5:0005", // SIEMENS3 EF81
  "11f6:2001", // NETINDEX WS002IN
  "11f7:02df", // ALCATEL OT535
  "1453:4026", // RADIOSHACK USBCABLE
  "2478:2008", // TRIPPLITE U209
  "5372:2303", // PROLIFIC2 PL2303
  "6189:2068", // SITECOM SERIAL
]);

/** Siemens' cables whose status is the bitmap alone. */
const STATE_ALONE: ReadonlySet<string> = new Set([
  "11f5:0001",
  "11f5:0003",
  "11f5:0004",
]);
/** What a PL2303 holds of what's to be sent, at most (bytes). */
const FIFO = 256;

/** The first PL2303, the HX, the HXD, the TA, the TB, and the G series (GC, GB, GT, GL, GE, GS). */
export type Pl2303Variant =
  "PL2303" | "PL2303HX" | "PL2303HXD" | "PL2303TA" | "PL2303TB" | "PL2303G";

/** The G series' bcdDevices, in devices of USB 2.0. */
const G_RELEASES: ReadonlySet<number> = new Set([
  0x0100, 0x0105, 0x0305, 0x0400, 0x0405, 0x0505, 0x0600, 0x0605, 0x0700,
  0x0705, 0x0905, 0x1005,
]);

// Vendor requests.
const REGISTER = 0x01;
const G_WRITE = 0x80;
/** The G series' registers: its pipes' reset (both: 3), and its flow control (RTS/CTS: FAh, none: FFh). */
const G_RESET = 0x07;
const G_FLOW = 0x0a;

/** The setup: register reads (whose answers don't matter) and writes, as value and index. */
const SETUP: readonly { read: boolean; value: number; index: number }[] = [
  { read: true, value: 0x8484, index: 0 },
  { read: false, value: 0x0404, index: 0 },
  { read: true, value: 0x8484, index: 0 },
  { read: true, value: 0x8383, index: 0 },
  { read: true, value: 0x8484, index: 0 },
  { read: false, value: 0x0404, index: 1 },
  { read: true, value: 0x8484, index: 0 },
  { read: true, value: 0x8383, index: 0 },
  { read: false, value: 0, index: 1 },
  { read: false, value: 1, index: 0 },
];

/** The rates PL2303s are given as they are. */
const NAMED_RATES: ReadonlySet<number> = new Set([
  75, 150, 300, 600, 900, 1200, 1800, 2400, 3600, 4800, 7200, 9600, 14400,
  19200, 28800, 38400, 56000, 57600, 115200, 128000, 134400, 161280, 201600,
  230400, 268800, 403200, 460800, 614400, 806400, 921600, 1228800, 2457600,
  3000000, 6000000, 12000000,
]);

/** The fastest rate each variant takes. */
const RATE_MAX: Record<Pl2303Variant, number> = {
  PL2303: 1_228_800,
  PL2303HX: 6_000_000,
  PL2303HXD: 12_000_000,
  PL2303TA: 6_000_000,
  PL2303TB: 12_000_000,
  PL2303G: 12_000_000,
};

/** Where the divisor form's mantissa and exponent divide from. */
const DIVISOR_BASE = 384_000_000;
const DIVISOR_FORM = 0x80000000;

/** The variant as the device descriptor tells it (one of USB 2.0 that isn't a G by that may turn out to be one). */
export function pl2303Variant(
  usb: number,
  release: number,
  deviceClass: number,
  maxPacket0: number,
): Pl2303Variant {
  if (deviceClass === 0x02 || maxPacket0 !== 64) return "PL2303";
  if (usb !== 0x0200) return release === 0x0400 ? "PL2303HXD" : "PL2303HX";
  if (release === 0x0300) return "PL2303TA";
  if (release === 0x0500) return "PL2303TB";
  return G_RELEASES.has(release) ? "PL2303G" : "PL2303HX";
}

/** What SET_LINE_CODING's dwDTERate is for `rate`, or null if the variant can't. */
export function pl2303Rate(v: Pl2303Variant, rate: number): number | null {
  if (rate < 1 || rate > RATE_MAX[v]) return null;
  if (v === "PL2303G" || NAMED_RATES.has(rate)) return rate;
  if (v === "PL2303") return null;
  // rate = 384000000 / (mantissa * 4^exponent), 9 bits of mantissa and 3 of
  // exponent; a TA's and a TB's 2^exponent, 11 bits and 4, whose lowest
  // goes apart. The smallest exponent there's a mantissa for comes nearest.
  // A rate slower than the slowest there is (46 baud, 6 on those two)
  // can't be had.
  const wide = v === "PL2303TA" || v === "PL2303TB";
  const [base, exponents, most] = wide ? [2, 16, 2047] : [4, 8, 511];
  for (let e = 0; e < exponents; e++) {
    const mantissa = Math.round(DIVISOR_BASE / (rate * base ** e));
    if (mantissa > most) continue;
    const exponent = wide ? ((e & 1) << 16) | ((e >> 1) << 13) : e << 9;
    return (DIVISOR_FORM | exponent | mantissa) >>> 0;
  }
  return null;
}

class Pl2303 implements Chip {
  readonly fifo = FIFO;

  constructor(
    private readonly usb: UsbDevice,
    private variant: Pl2303Variant,
    /** It may be a G for all it says: it's asked. */
    private readonly maybeG: boolean,
    /** The interface with the data, which CDC's requests go to. */
    private readonly data: number,
    /** Where the UART state is in what the interrupt endpoint says. */
    private readonly stateAt: number,
  ) {}

  get name(): string {
    return `Prolific ${this.variant}`;
  }

  private write(value: number, index: number): Promise<void> {
    return this.usb.controlOut(VENDOR_OUT, REGISTER, value, index);
  }
  private writeG(value: number, index: number): Promise<void> {
    return this.usb.controlOut(VENDOR_OUT, G_WRITE, value, index);
  }

  async start(): Promise<void> {
    // A G refuses the others' register read.
    if (this.maybeG) {
      try {
        await this.usb.controlIn(VENDOR_IN, REGISTER, 0x8080, this.data, 1);
      } catch (e) {
        if (!(e instanceof UsbError) || e.status === "gone") throw e;
        this.variant = "PL2303G";
      }
    }
    if (this.variant === "PL2303G") return;
    // (What it answers, or refuses, of the setup doesn't matter.)
    const ignore = (e: unknown): void => {
      if (!(e instanceof UsbError) || e.status === "gone") throw e;
    };
    for (const s of SETUP)
      await (
        s.read
          ? this.usb.controlIn(VENDOR_IN, REGISTER, s.value, s.index, 1)
          : this.write(s.value, s.index)
      ).catch(ignore);
    await this.write(2, this.variant === "PL2303" ? 0x24 : 0x44).catch(ignore);
  }

  async open(): Promise<void> {
    if (this.variant === "PL2303G") await this.writeG(G_RESET, 3);
    else if (this.variant !== "PL2303") {
      await this.write(8, 0);
      await this.write(9, 0);
    }
  }

  async setLine(line: LineSettings): Promise<void> {
    const rate = pl2303Rate(this.variant, line.rate);
    if (rate === null)
      throw new RangeError(`${this.name} can't do ${line.rate} baud`);
    await this.usb.controlOut(
      CLASS_INTERFACE_OUT,
      SET_LINE_CODING,
      0,
      this.data,
      lineCoding(rate, line),
    );
    if (this.variant === "PL2303G")
      await this.writeG(G_FLOW, line.rtscts ? 0xfa : 0xff);
    else
      await this.write(
        0,
        !line.rtscts ? 0 : this.variant === "PL2303" ? 0x41 : 0x61,
      );
  }

  async setModem(dtr: boolean, rts: boolean): Promise<void> {
    await this.usb.controlOut(
      CLASS_INTERFACE_OUT,
      SET_CONTROL_LINE_STATE,
      controlLines(dtr, rts),
      this.data,
    );
  }

  async setBreak(on: boolean): Promise<void> {
    await this.usb.controlOut(
      CLASS_INTERFACE_OUT,
      SEND_BREAK,
      on ? BREAK_ON : 0,
      this.data,
    );
  }

  notified(bytes: Uint8Array): LineReport | null {
    const at = this.stateAt;
    return bytes.length > at ? uartState(bytes[at]) : null;
  }
}

const message = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

export const pl2303Driver: Driver = {
  name: "pl2303",
  matches: [...IDS].map((id) => ({
    usb: {
      vendor: parseInt(id.slice(0, 4), 16),
      product: parseInt(id.slice(5), 16),
    },
  })),
  about: {
    title: "Prolific PL2303 USB Serial Converter",
    manufacturer: "Prolific",
    class: "Ports",
  },
  probe(dev): DriverInstance | null {
    const link = dev.usb;
    if (link === null || link.interface === null) return null;
    const { device: usb, interface: iface } = link;
    const d = usb.descriptor;
    if (d === null || !IDS.has(usb.ids)) return null;
    // Its data where its interrupt endpoint is, or on a second interface.
    let data: Interface = iface;
    if (!hasBulkPair(iface)) {
      const second = usb
        .interfaces()
        .find((i) => i.number !== iface.number && hasBulkPair(i));
      const node =
        second === undefined ? null : usb.interfaceNode(second.number);
      if (second === undefined || node === null) return null;
      if (!claim(node, pl2303Driver, { status: () => `${dev.name}'s data` }))
        return null;
      data = second;
    }
    const variant = pl2303Variant(d.usb, d.release, d.class, d.maxPacket0);
    const serial = new UsbSerial(
      usb,
      dev,
      data,
      new Pl2303(
        usb,
        variant,
        d.usb === 0x0200 && variant !== "PL2303" && variant !== "PL2303G",
        data.number,
        STATE_ALONE.has(usb.ids) ? 0 : 8,
      ),
      "ttyUSB",
      endpointOf(iface, XFER_INTERRUPT, 0x80),
    );
    const ready = serial.start().catch((e: unknown) => {
      serial.problem = `failed: ${message(e)}`;
      dev.problem = `pl2303: ${message(e)}`;
      print(`pl2303 ${dev.name}: ${dev.problem}`);
    });
    return {
      status: () => serial.status(),
      remove: () => serial.stop(),
      ready,
    };
  },
};
