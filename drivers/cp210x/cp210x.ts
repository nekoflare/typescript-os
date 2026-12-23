// Silicon Labs' CP210x USB serial converters (CP2101 to CP2105, CP2108,
// CP2102N) and the products made of them. Each of a chip's ports is an
// interface of its own, with a bulk endpoint each way, and everything else
// is vendor requests to that interface (AN571 5, wIndex its number):
//
// - IFC_ENABLE, before anything else as it's opened, and to disable it as
//   it's closed;
// - SET_LINE_CTL, stop bits, parity and data bits (what it doesn't have it
//   stalls), and SET_BAUDRATE, the rate as it is (the chip takes the
//   nearest it has);
// - SET_FLOW (Table 9): the handshake (DTR, CTS for RTS/CTS flow control)
//   and the flow replacement (RTS, or flow control); SET_MHS: DTR and RTS,
//   each with a bit that says it's to change (RTS is flow control's while
//   that's on);
// - SET_BREAK;
// - GET_COMM_STATUS (Table 8), which says how much is still to be sent, and
//   PURGE, which throws away what is, or what came.
//
// It has no interrupt endpoint: its modem lines are asked for (GET_MDMSTS)
// four times a second while it's open.
//
// The IDs and how its flow control and lines are set are derived from
// FreeBSD's (ISC: kernel/src/usb/NOTICES.md).
import { print } from "jsos:intrinsics";
import type { Driver, DriverInstance } from "@/hw/device";
import { sleep } from "@/hw/wait";
import type { LineSettings } from "@/serial";
import type { UsbDevice } from "@/usb/core";
import { UsbError } from "@/usb/hcd";
import {
  UsbSerial,
  VENDOR_INTERFACE_IN,
  VENDOR_INTERFACE_OUT,
  characterMs,
  hasBulkPair,
  le32,
  parityCode,
  stopCode,
  type Chip,
  type LineReport,
} from "@/usb/usbserial";

/** The devices made of CP210x chips, by vendor and product ID. */
const IDS: ReadonlySet<string> = new Set([
  "045b:0053", // RENESAS RX610
  "0471:066a", // PHILIPS ACE1001
  "0489:e000", // FOXCONN TCOM TC 300
  "0489:e003", // FOXCONN PIRELLI DP L10
  "0745:1000", // SYNTECH CYPHERLAB100
  "0846:1100", // NETGEAR M4100
  "08e6:5501", // GEMALTO PROXPU
  "08fd:000a", // DIGIANSWER ZIGBEE802154
  "0bed:1100", // MEI CASHFLOW SC
  "0bed:1101", // MEI S2000
  "0fcf:1003", // DYNASTREAM ANTDEVBOARD
  "0fcf:1004", // DYNASTREAM ANT2USB
  "0fcf:1006", // DYNASTREAM ANTDEVBOARD2
  "0fde:ca05", // OWL CM 160
  "10a6:aa26", // SILABS2 DCU11CLONE
  "10ab:10c5", // USI MC60
  "10c4:0f91", // SILABS VSTABI
  "10c4:1101", // SILABS ARKHAM DS101 M
  "10c4:1601", // SILABS ARKHAM DS101 A
  "10c4:800a", // SILABS BSM7DUSB
  "10c4:803b", // SILABS POLOLU
  "10c4:8043", // SILABS SB PARAMOUNT ME
  "10c4:8044", // SILABS CYGNAL DEBUG
  "10c4:8066", // SILABS ARGUSISP
  "10c4:806f", // SILABS IMS USB RS422
  "10c4:807a", // SILABS CRUMB128
  "10c4:80c4", // SILABS OPTRIS MSPRO
  "10c4:80ca", // SILABS DEGREE
  "10c4:80dd", // SILABS TRACIENT
  "10c4:80ed", // SILABS TRAQMATE
  "10c4:80f6", // SILABS SUUNTO
  "10c4:8115", // SILABS ARYGON MIFARE
  "10c4:813d", // SILABS BURNSIDE
  "10c4:813f", // SILABS TAMSMASTER
  "10c4:814a", // SILABS WMRBATT
  "10c4:814b", // SILABS WMRRIGTALK
  "10c4:8156", // SILABS B G H3000
  "10c4:815e", // SILABS HELICOM
  "10c4:815f", // SILABS HAMLINKUSB
  "10c4:818b", // SILABS AVIT USB TTL
  "10c4:819f", // SILABS MJS TOSLINK
  "10c4:81a6", // SILABS WAVIT
  "10c4:81a9", // SILABS MULTIPLEX RC
  "10c4:81ac", // SILABS MSD DASHHAWK
  "10c4:81ad", // SILABS INSYS MODEM
  "10c4:81c8", // SILABS LIPOWSKY JTAG
  "10c4:81e2", // SILABS LIPOWSKY LIN
  "10c4:81e7", // SILABS AEROCOMM
  "10c4:81e8", // SILABS ZEPHYR BIO
  "10c4:81f2", // SILABS EMS C1007
  "10c4:8218", // SILABS LIPOWSKY HARP
  "10c4:822b", // SILABS C2 EDGE MODEM
  "10c4:826b", // SILABS CYGNAL GPS
  "10c4:8293", // SILABS TELEGESIS ETRX2
  "10c4:82f9", // SILABS PROCYON AVS
  "10c4:8341", // SILABS MC35PU
  "10c4:8382", // SILABS CYGNAL
  "10c4:83a8", // SILABS AMBER AMB2560
  "10c4:83d8", // SILABS DEKTEK DTAPLUS
  "10c4:8411", // SILABS KYOCERA GPS
  "10c4:8418", // SILABS IRZ SG10
  "10c4:846e", // SILABS BEI VCP
  "10c4:8477", // SILABS BALLUFF RFID
  "10c4:85ea", // SILABS AC SERV IBUS
  "10c4:85eb", // SILABS AC SERV CIS
  "10c4:85f8", // SILABS V PREON32
  "10c4:8664", // SILABS AC SERV CAN
  "10c4:8665", // SILABS AC SERV OBD
  "10c4:88a4", // SILABS MMB ZIGBEE
  "10c4:88a5", // SILABS INGENI ZIGBEE
  "10c4:8a2a", // SILABS HUBZ
  "10c4:8b34", // SILABS BV AV2010 10
  "10c4:ea60", // SILABS CP2102
  "10c4:ea61", // SILABS CP210X 2
  "10c4:ea70", // SILABS CP210X 3
  "10c4:ea71", // SILABS INFINITY MIC
  "10c4:ea80", // SILABS CP210X 4
  "10c4:f001", // SILABS USBSCOPE50
  "10c4:f002", // SILABS USBWAVE12
  "10c4:f003", // SILABS USBPULSE100
  "10c4:f004", // SILABS USBCOUNT50
  "10c5:ea61", // SILABS3 GPRS MODEM
  "10ce:ea61", // SILABS4 100EU MODEM
  "13ad:9999", // BALTECH CARDREADER
  "1555:0004", // OWEN AC4
  "166a:0101", // CLIPSAL 560884
  "166a:0201", // CLIPSAL 5500PACA
  "166a:0301", // CLIPSAL 5800PC
  "166a:0303", // CLIPSAL 5500PCU
  "166a:0304", // CLIPSAL 5000CT2
  "166a:0305", // CLIPSAL C5000CT2
  "166a:0401", // CLIPSAL L51xx
  "16d6:0001", // JABLOTRON PC60B
  "16dc:0010", // WIENERPLEINBAUS PL512
  "16dc:0011", // WIENERPLEINBAUS RCM
  "16dc:0012", // WIENERPLEINBAUS MPOD
  "16dc:0015", // WIENERPLEINBAUS CML
  "17a8:0001", // KAMSTRUP OPTICALEYE
  "17a8:0005", // KAMSTRUP MBUS 250D
  "17f4:aaaa", // WAVESENSE JAZZ
  "1843:0200", // VAISALA CABLE
  "18ef:e00f", // ELV USBI2C
  "1adb:0001", // SEL C662
  "1be3:07a6", // WAGO SERVICECABLE
  "1e29:0102", // FESTO CPX USB
  "1e29:0501", // FESTO CMSP
  "1fb9:0100", // LAKESHORE 121
  "1fb9:0200", // LAKESHORE 218A
  "1fb9:0201", // LAKESHORE 219
  "1fb9:0202", // LAKESHORE 233
  "1fb9:0203", // LAKESHORE 235
  "1fb9:0300", // LAKESHORE 335
  "1fb9:0301", // LAKESHORE 336
  "1fb9:0302", // LAKESHORE 350
  "1fb9:0303", // LAKESHORE 371
  "1fb9:0400", // LAKESHORE 411
  "1fb9:0401", // LAKESHORE 425
  "1fb9:0402", // LAKESHORE 455A
  "1fb9:0403", // LAKESHORE 475A
  "1fb9:0404", // LAKESHORE 465
  "1fb9:0600", // LAKESHORE 625A
  "1fb9:0601", // LAKESHORE 642A
  "1fb9:0602", // LAKESHORE 648
  "1fb9:0700", // LAKESHORE 737
  "1fb9:0701", // LAKESHORE 776
  "2405:0003", // WESTMOUNTAIN RIGBLASTER ADVANTAGE
  "3195:f190", // LINKINSTRUMENTS MSO19
  "3195:f280", // LINKINSTRUMENTS MSO28
  "3195:f281", // LINKINSTRUMENTS MSO28 2
  "413c:9500", // DELL DW700
  "daae:ead6", // DATAAPEX MULTICOM
]);

// Requests (AN571 Table 2).
const IFC_ENABLE = 0x00;
const SET_LINE_CTL = 0x03;
const SET_BREAK = 0x05;
const SET_MHS = 0x07;
const GET_MDMSTS = 0x08;
const GET_COMM_STATUS = 0x10;
const PURGE = 0x12;
const SET_FLOW = 0x13;
const SET_BAUDRATE = 0x1e;
// SET_MHS's wValue.
const MHS_DTR = 0x01;
const MHS_RTS = 0x02;
const MHS_DTR_CHANGES = 0x0100;
const MHS_RTS_CHANGES = 0x0200;
// PURGE's wValue: the transmit queue, or both.
const PURGE_TX = 0x05;
const PURGE_ALL = 0x0f;
/** GET_COMM_STATUS's answer, and where ulAmountInOutQueue is in it. */
const COMM_STATUS_BYTES = 19;
const OUT_QUEUE = 12;
// SET_FLOW's ulControlHandshake and ulFlowReplace.
const DTR_ACTIVE = 0x01;
const CTS_HANDSHAKE = 0x08;
const RTS_ACTIVE = 0x40;
const RTS_HANDSHAKE = 0x80;

class Cp210x implements Chip {
  readonly name = "Silicon Labs CP210x";
  private dtr = false;
  private rts = false;
  /** The line as it was last set. */
  private line: LineSettings | null = null;

  constructor(
    private readonly usb: UsbDevice,
    /** Its interface's number: wIndex. */
    private readonly iface: number,
  ) {}

  private request(request: number, value: number, data?: Uint8Array) {
    return this.usb.controlOut(
      VENDOR_INTERFACE_OUT,
      request,
      value,
      this.iface,
      data,
    );
  }

  async open(): Promise<void> {
    await this.request(IFC_ENABLE, 1);
  }

  async close(): Promise<void> {
    // (Disabled with something in its queues, a CP2108 may hang.)
    await this.request(PURGE, PURGE_ALL).catch(() => {});
    await this.request(IFC_ENABLE, 0);
  }

  async empty(): Promise<boolean> {
    const s = await this.usb.controlIn(
      VENDOR_INTERFACE_IN,
      GET_COMM_STATUS,
      0,
      this.iface,
      COMM_STATUS_BYTES,
    );
    if (s.subarray(OUT_QUEUE, OUT_QUEUE + 4).some((b) => b !== 0)) return false;
    // (The character that's on its way isn't in the queue any more.)
    if (this.line !== null) await sleep(characterMs(this.line));
    return true;
  }

  async flush(): Promise<void> {
    await this.request(PURGE, PURGE_TX);
  }

  /** The format first, which may be refused: nothing has changed then. What fails after it is undone. */
  async setLine(line: LineSettings): Promise<void> {
    await this.format(line);
    const was = this.line;
    try {
      await this.rate(line);
    } catch (e) {
      this.line = was;
      if (was !== null) {
        await this.format(was).catch(() => {});
        await this.rate(was).catch(() => {});
      }
      throw e;
    }
  }

  private async format(line: LineSettings): Promise<void> {
    try {
      await this.request(
        SET_LINE_CTL,
        stopCode(line) | (parityCode(line) << 4) | (line.dataBits << 8),
      );
    } catch (e) {
      // (AN571 5.7: what it doesn't have, it stalls.)
      if (e instanceof UsbError && e.status === "stall")
        throw new RangeError(`${this.name} can't do that line`);
      throw e;
    }
  }

  private async rate(line: LineSettings): Promise<void> {
    await this.request(SET_BAUDRATE, 0, le32(line.rate));
    this.line = line;
    await this.flow();
  }

  /** SET_FLOW: the lines as they're set, or RTS/CTS flow control; no XON/XOFF. */
  private async flow(): Promise<void> {
    const rtscts = this.line?.rtscts === true;
    const flow = new Uint8Array(16);
    flow.set(le32((this.dtr ? DTR_ACTIVE : 0) | (rtscts ? CTS_HANDSHAKE : 0)));
    const replace = le32(rtscts ? RTS_HANDSHAKE : this.rts ? RTS_ACTIVE : 0);
    flow.set(replace, 4);
    // (The XON limit, which XON/XOFF alone would use: the first CP2102Ns,
    // A01s, take what RTS does from it, their erratum CP2102N_E104.)
    flow.set(replace, 8);
    await this.request(SET_FLOW, 0, flow);
  }

  async setModem(dtr: boolean, rts: boolean): Promise<void> {
    this.dtr = dtr;
    this.rts = rts;
    let value = MHS_DTR_CHANGES | (dtr ? MHS_DTR : 0);
    if (this.line?.rtscts !== true)
      value |= MHS_RTS_CHANGES | (rts ? MHS_RTS : 0);
    await this.request(SET_MHS, value);
  }

  async setBreak(on: boolean): Promise<void> {
    await this.request(SET_BREAK, on ? 1 : 0);
  }

  async poll(): Promise<LineReport | null> {
    const m = await this.usb.controlIn(
      VENDOR_INTERFACE_IN,
      GET_MDMSTS,
      0,
      this.iface,
      1,
    );
    if (m.length < 1) return null;
    return {
      status: {
        cts: (m[0] & 0x10) !== 0,
        dsr: (m[0] & 0x20) !== 0,
        ri: (m[0] & 0x40) !== 0,
        dcd: (m[0] & 0x80) !== 0,
      },
      events: [],
    };
  }
}

const message = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

export const cp210xDriver: Driver = {
  name: "cp210x",
  matches: [...IDS].map((id) => ({
    usb: {
      vendor: parseInt(id.slice(0, 4), 16),
      product: parseInt(id.slice(5), 16),
    },
  })),
  about: {
    title: "Silicon Labs CP210x USB Serial Converter",
    manufacturer: "Silicon Labs",
    class: "Ports",
  },
  probe(dev): DriverInstance | null {
    const link = dev.usb;
    if (link === null || link.interface === null) return null;
    const { device: usb, interface: iface } = link;
    if (!IDS.has(usb.ids) || !hasBulkPair(iface)) return null;
    const serial = new UsbSerial(
      usb,
      dev,
      iface,
      new Cp210x(usb, iface.number),
      "ttyUSB",
      null,
    );
    const ready = serial.start().catch((e: unknown) => {
      serial.problem = `failed: ${message(e)}`;
      dev.problem = `cp210x: ${message(e)}`;
      print(`cp210x ${dev.name}: ${dev.problem}`);
    });
    return {
      status: () => serial.status(),
      remove: () => serial.stop(),
      ready,
    };
  },
};
