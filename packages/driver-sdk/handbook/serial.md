# A serial port

A driver that has a serial port gives it to the system with `addSerial`. It's a terminal then, `/dev/ttyUSB0` or the next that's free, for programs of the userland.

This is the adapter of [the page before](usb.md) again. The pieces of code are the whole driver; one that leaves nothing out is in the repository, in `packages/driver-sdk/examples/ft232`.

```ts port/src/main.ts
import { addSerial, defineUsbDriver } from "tsos:driver";
import type {
  Serial,
  SerialLine,
  UsbEndpoint,
  UsbInterface,
} from "tsos:driver";

const RESET = 0;
const MODEM_CONTROL = 1;
const FLOW_CONTROL = 2;
const BAUD_RATE = 3;
const DATA = 4;
const PARITY = { none: 0, odd: 1, even: 2, mark: 3, space: 4 };
```

## Open and close

```ts port/src/main.ts
class Adapter {
  port: Serial | null = null;
  private data = 0;
  private isOpen = false;
  private reading: Promise<void> = Promise.resolve();

  constructor(
    private readonly dev: UsbInterface,
    private readonly input: UsbEndpoint,
    private readonly output: UsbEndpoint,
  ) {}

  async open(line: SerialLine, dtr: boolean, rts: boolean) {
    await this.request(RESET, 0);
    const got = await this.setLine(line);
    await this.setModem(dtr, rts);
    this.isOpen = true;
    this.reading = this.read();
    return got;
  }

  async close() {
    this.isOpen = false;
    await this.dev.cancel(this.input);
    await this.dev.cancel(this.output);
    await this.reading;
  }
```

`open` is called when the first program opens the port, and `close` when the last one has closed it. In between the driver reads. After `close` nothing may be under way any more: writes that still are have to end, with a throw if need be.

The system calls `open`, `close`, `setLine`, `setModem` and `setBreak` one at a time, each when the one before is done.

## The line

```ts port/src/main.ts
  async setLine(line: SerialLine): Promise<SerialLine> {
    if (line.dataBits < 7) throw new RangeError("it has 7 and 8 data bits");
    if (line.stopBits === 1.5) throw new RangeError("it has 1 and 2 stop bits");
    const divisor = Math.round(3_000_000 / line.rate);
    if (divisor < 2 || divisor > 0x3fff)
      throw new RangeError(`it can't do ${line.rate} bits a second`);
    const stop = line.stopBits === 2 ? 2 : 0;
    this.data = line.dataBits | (PARITY[line.parity] << 8) | (stop << 11);
    await this.request(BAUD_RATE, divisor);
    await this.request(DATA, this.data);
    await this.request(FLOW_CONTROL, 0, line.rtscts ? 0x100 : 0);
    return { ...line, rate: 3_000_000 / divisor };
  }

  setModem(dtr: boolean, rts: boolean) {
    const value = 0x300 | (dtr ? 1 : 0) | (rts ? 2 : 0);
    return this.request(MODEM_CONTROL, value);
  }

  setBreak(on: boolean) {
    return this.request(DATA, this.data | (on ? 0x4000 : 0));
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
```

What the hardware can't do is a RangeError, thrown before anything is changed: then the line is still as it was, and the program hears that. Where it does nearly what was asked for, as with a rate that's no whole divisor, `setLine` and `open` give the line as it is now.

## Data

```ts port/src/main.ts
  write(bytes: Uint8Array) {
    return this.dev.write(this.output, bytes);
  }

  private async read(): Promise<void> {
    const { dev, input } = this;
    while (this.isOpen && !dev.gone) {
      await this.port!.room(input.packetSize);
      if (!this.isOpen) return;
      let packet: Uint8Array;
      try {
        packet = await dev.read(input, input.packetSize);
      } catch (e) {
        if (this.isOpen && !dev.gone) dev.problem(String(e));
        return;
      }
      // Two bytes on the lines, then what came.
      const [lines] = packet;
      this.port!.lines({
        cts: (lines & 0x10) !== 0,
        dsr: (lines & 0x20) !== 0,
        ri: (lines & 0x40) !== 0,
        dcd: (lines & 0x80) !== 0,
      });
      if (packet.length > 2) this.port!.received(packet.subarray(2));
    }
  }
}
```

`write` settles when the hardware has all of the bytes, and the system then gives it more. `received` takes what came. A program that's slow is why there's `room`: it settles once there's room for so many bytes. What isn't read from the device meanwhile stays there, and its flow control tells the other side to wait. Without `room`, what doesn't fit is lost.

`lines` says how CTS, DSR, DCD and RI are, all of them or those that changed. `event` tells of a break, and of what went wrong: `framing`, `parity`, `overrun`. This driver leaves that out.

## The start

```ts port/src/main.ts
defineUsbDriver({
  name: "port",
  title: "FTDI USB serial adapter",
  manufacturer: "FTDI",
  class: "Ports",
  matches: [{ vendor: 0x0403, product: 0x6001 }],
  start(dev) {
    const bulk = dev.endpoints.filter((e) => e.type === "bulk");
    const input = bulk.find((e) => e.direction === "in");
    const output = bulk.find((e) => e.direction === "out");
    if (input === undefined || output === undefined) return null;
    const adapter = new Adapter(dev, input, output);
    const port = addSerial(dev, {
      description: "FTDI serial adapter",
      open: (line, dtr, rts) => adapter.open(line, dtr, rts),
      close: () => adapter.close(),
      setLine: (line) => adapter.setLine(line),
      setModem: (dtr, rts) => adapter.setModem(dtr, rts),
      setBreak: (on) => adapter.setBreak(on),
      write: (bytes) => adapter.write(bytes),
    });
    adapter.port = port;
    return { status: () => port.name };
  },
});
```

## Trying it

```json port/package.json
{
  "tsos": {
    "interface": 1,
    "provider": "Jane Doe",
    "qemu": [
      "-chardev",
      "pty,id=line",
      "-device",
      "qemu-xhci,id=usb",
      "-device",
      "usb-serial,bus=usb.0,chardev=line,always-plugged=on"
    ]
  }
}
```

```console image
$ cd port
$ npx tsos-driver try --headless
...
port: started, on /PCI0/00:02.0/1-5/1-5:1.0
```

QEMU says which terminal of your computer the other end is (`char device redirected to /dev/pts/7`), and `screen /dev/pts/7` there talks to whoever opens `/dev/ttyUSB0` in the system.
