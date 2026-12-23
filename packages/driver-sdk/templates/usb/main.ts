// A driver for FTDI's USB serial adapters with one port, the FT232R and its like
// (-device usb-serial): requests, two bulk endpoints, and a serial port,
// /dev/ttyUSB0. What comes has two bytes in front of every packet that say how the
// lines are. To make it one for a device of yours, begin with `matches`, at the
// end; what isn't a serial port leaves out addSerial.
import { addSerial, defineUsbDriver, sleep } from "tsos:driver";
import type {
  Serial,
  SerialLine,
  UsbEndpoint,
  UsbError,
  UsbInterface,
} from "tsos:driver";

// Its requests.
const RESET = 0;
const MODEM_CONTROL = 1;
const FLOW_CONTROL = 2;
const BAUD_RATE = 3;
const DATA = 4;

const RTS_CTS = 0x100; // FLOW_CONTROL's index

const PARITY = { none: 0, odd: 1, even: 2, mark: 3, space: 4 };
const BREAK = 1 << 14;

// The first byte of a packet, and the second.
const CTS = 1 << 4;
const DSR = 1 << 5;
const RI = 1 << 6;
const DCD = 1 << 7;
const EVENTS = [
  [1 << 1, "overrun"],
  [1 << 2, "parity"],
  [1 << 3, "framing"],
  [1 << 4, "break"],
] as const;

/** 3 MHz over a divisor with eighths, which are written by this code. */
const CLOCK = 3_000_000;
const EIGHTHS = [0, 3, 2, 4, 1, 5, 6, 7];

/** The rate's divisor, the nearest there is, as BAUD_RATE takes it. */
function divisorOf(rate: number): number {
  const eighths = Math.round((CLOCK * 8) / rate);
  // 3 and 2 Mbit/s, the fastest, are written another way; there's none between.
  if (eighths === 8) return 0;
  if (eighths === 12) return 1;
  if (eighths < 16 || eighths >= 0x4000 * 8)
    throw new RangeError(`it can't do ${rate} bits a second`);
  return (eighths >> 3) + EIGHTHS[eighths & 7] * 0x4000;
}

class Adapter {
  private port!: Serial;
  /** DATA's value, which a break is a bit of. */
  private data = 0;
  private open = false;
  /** What reads while it's open. */
  private reading: Promise<void> = Promise.resolve();

  constructor(
    private readonly dev: UsbInterface,
    private readonly input: UsbEndpoint,
    private readonly output: UsbEndpoint,
  ) {}

  add(): Serial {
    this.port = addSerial(this.dev, {
      description: this.dev.productName || "FTDI serial adapter",
      open: async (line, dtr, rts) => {
        await this.request(RESET, 0);
        await this.setLine(line);
        await this.setModem(dtr, rts);
        this.open = true;
        this.reading = this.read();
      },
      close: async () => {
        this.open = false;
        await this.dev.cancel(this.input);
        await this.dev.cancel(this.output);
        await this.reading;
      },
      setLine: (line) => this.setLine(line),
      setModem: (dtr, rts) => this.setModem(dtr, rts),
      setBreak: (on) => this.request(DATA, this.data | (on ? BREAK : 0)),
      write: (bytes) => this.dev.write(this.output, bytes),
    });
    return this.port;
  }

  private request(request: number, value: number, index = 0): Promise<void> {
    return this.dev.controlOut({
      type: "vendor",
      to: "device",
      request,
      value,
      index,
    });
  }

  private async setLine(line: SerialLine): Promise<void> {
    if (line.dataBits < 7)
      throw new RangeError(`${line.dataBits} data bits: it has 7 and 8`);
    if (line.stopBits === 1.5)
      throw new RangeError("1.5 stop bits: it has 1 and 2");
    const divisor = divisorOf(line.rate);
    await this.request(BAUD_RATE, divisor & 0xffff, divisor >>> 16);
    this.data =
      line.dataBits |
      (PARITY[line.parity] << 8) |
      (line.stopBits === 2 ? 2 << 11 : 0);
    await this.request(DATA, this.data);
    await this.request(FLOW_CONTROL, 0, line.rtscts ? RTS_CTS : 0);
  }

  /** The value's high byte says which of the two change: both. */
  private setModem(dtr: boolean, rts: boolean): Promise<void> {
    return this.request(MODEM_CONTROL, 0x300 | (dtr ? 1 : 0) | (rts ? 2 : 0));
  }

  /** Reads until it's closed, or unplugged. */
  private async read(): Promise<void> {
    const { dev, input, port } = this;
    const size = input.packetSize * 4;
    while (this.open && !dev.gone) {
      // What there's no room for stays in the adapter.
      await port.room(size);
      if (!this.open) return;
      try {
        this.take(await dev.read(input, size));
      } catch (e) {
        const { status } = e as UsbError;
        if (status === "cancelled" || status === "gone") return;
        dev.problem(`reading: ${String(e)}`);
        await sleep(100);
        await dev.clearHalt(input).catch(() => {});
      }
    }
  }

  /** What a read brought: packets, each with its two bytes. */
  private take(bytes: Uint8Array): void {
    const { port } = this;
    for (let at = 0; at + 2 <= bytes.length; at += this.input.packetSize) {
      const [modem, line] = bytes.subarray(at, at + 2);
      port.lines({
        cts: (modem & CTS) !== 0,
        dsr: (modem & DSR) !== 0,
        ri: (modem & RI) !== 0,
        dcd: (modem & DCD) !== 0,
      });
      for (const [bit, what] of EVENTS) if (line & bit) port.event(what);
      const data = bytes.subarray(at + 2, at + this.input.packetSize);
      if (data.length > 0) port.received(data);
    }
  }
}

defineUsbDriver({
  name: "mydriver",
  title: "FTDI USB serial adapter",
  manufacturer: "FTDI",
  class: "Ports",
  matches: [{ vendor: 0x0403, product: 0x6001 }],

  start(dev) {
    const bulk = dev.endpoints.filter((e) => e.type === "bulk");
    const input = bulk.find((e) => e.direction === "in");
    const output = bulk.find((e) => e.direction === "out");
    // Nothing for this driver; another may know what to do with it.
    if (input === undefined || output === undefined) return null;
    const port = new Adapter(dev, input, output).add();
    return { status: () => `${port.name}, ${dev.speed} speed` };
  },
});
