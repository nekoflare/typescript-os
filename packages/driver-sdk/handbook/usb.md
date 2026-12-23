# A USB device

USB devices have drivers of another kind than PCI's: `defineUsbDriver` in place of `defineDriver`, and what `start` is given is an interface of a device, not registers. Everything asked of it is a promise: the bus is slow, and devices are unplugged.

The device here is FTDI's serial adapter, the FT232, which QEMU has as `usb-serial`. This driver only says hello by it. [The next page](serial.md) makes a serial port of it, which programs can use. The pieces of code are the whole driver, as on the pages before.

## Interfaces and endpoints

A USB device has one or more interfaces, each a function of its own: a headset has one for sound and one for its buttons. A driver matches an interface, and `start` is called once for each that matches. By then the system has given the device its address and configuration.

An interface has endpoints, by which data goes in one direction: `bulk` for a lot of data, `interrupt` for a little, soon. Every device also takes control requests, which an endpoint of its own is for that you don't see.

```ts hello/src/main.ts
import { defineUsbDriver, log, sleep } from "tsos:driver";
import type { UsbEndpoint, UsbError, UsbInterface } from "tsos:driver";

// The device's requests.
const RESET = 0;
const BAUD_RATE = 3;
const DATA = 4;
const SET_LATENCY = 9;
const GET_LATENCY = 10;

defineUsbDriver({
  name: "hello",
  title: "FTDI USB serial adapter",
  manufacturer: "FTDI",
  class: "System",
  matches: [{ vendor: 0x0403, product: 0x6001 }],
  start(dev) {
    const bulk = dev.endpoints.filter((e) => e.type === "bulk");
    const input = bulk.find((e) => e.direction === "in");
    const output = bulk.find((e) => e.direction === "out");
    if (input === undefined || output === undefined) return null;
    return run(dev, input, output);
  },
});
```

A match says as much as you like of `vendor` and `product`, the device's IDs, and `class`, `subclass` and `protocol`, the interface's. Class drivers match the latter only, and work with devices of any make.

A driver has the one interface, as it's configured. Alternate settings, a second interface of the same device and isochronous endpoints can't be used yet.

What `start` may give or throw is as for [PCI devices](devices.md#start-and-stop), and so are `status` and `stop`.

## Requests

```ts hello/src/main.ts
async function run(dev: UsbInterface, input: UsbEndpoint, output: UsbEndpoint) {
  const send = (request: number, value: number) =>
    dev.controlOut({ type: "vendor", to: "device", request, value });
  await send(RESET, 0);
  await send(BAUD_RATE, 26); // 3 MHz over 26: 115200 bits a second
  await send(DATA, 8);
  await send(SET_LATENCY, 100);
  const [latency] = await dev.controlIn(
    { type: "vendor", to: "device", request: GET_LATENCY },
    1,
  );
  log(`${dev.productName}, ${dev.speed} speed, latency ${latency} ms`);
```

`controlOut` sends a request, with bytes if it has any; `controlIn` asks for at most so many. `type` and `to` are the setup packet's first byte: `standard`, `class` or `vendor`, and whether it's for the `device`, an `interface` or an `endpoint`. `value` and `index` are 0 if you leave them out. Standard requests may only ask something: what changes the device's address, configuration or interfaces is the system's.

## Data

```ts hello/src/main.ts
  await dev.write(output, new Uint8Array([72, 101, 108, 108, 111, 10]));
  let packets = 0;
  void listen();
  return { status: () => `${packets} packets` };

  async function listen(): Promise<void> {
    while (!dev.gone) {
      try {
        const bytes = await dev.read(input, input.packetSize);
        packets++;
        // Every packet of this device's starts with two bytes on its lines.
        if (bytes.length > 2) log(`it says ${bytes.subarray(2).join()}`);
      } catch (e) {
        const { status } = e as UsbError;
        if (status === "gone" || status === "cancelled") return;
        dev.problem(String(e));
        await sleep(100);
        await dev.clearHalt(input).catch(() => {});
      }
    }
  }
}
```

`write` is done once the device has all of it. `read` is done once the device has sent something, which may be hours later. It asks for at most so many bytes, and may get fewer. Ask for whole packets (a multiple of `packetSize`): a device that sends more than was asked for is an error.

Nothing arrives while nobody reads, so what a device says by itself needs a loop, as this one. It isn't waited for: `start` is done, and the loop goes on. It ends with `dev.gone`.

## What goes wrong

What fails throws a `UsbError`, whose `status` says how:

| `status` | |
| --- | --- |
| `stall` | the device refused. Of a control request that's an answer like any other, and the next one works. On another endpoint nothing works until `clearHalt` |
| `error` | the transfer went wrong, again and again. `clearHalt` first, then try again |
| `timeout` | a control request had no answer |
| `cancelled` | `cancel` called it off |
| `gone` | the device was unplugged, or the driver stopped |

A device can be unplugged at any `await`. Then all that's under way fails with `gone`, and so does what's asked after: end quietly.

## Trying it

QEMU needs a USB controller, and something the adapter is connected to, here a file:

```json hello/package.json
{
  "tsos": {
    "interface": 1,
    "provider": "Jane Doe",
    "qemu": [
      "-chardev",
      "file,id=line,path=line.txt",
      "-device",
      "qemu-xhci,id=usb",
      "-device",
      "usb-serial,bus=usb.0,chardev=line,always-plugged=on"
    ]
  }
}
```

```console image
$ cd hello
$ npx tsos-driver try --headless
...
hello: QEMU USB SERIAL, full speed, latency 100 ms
...
$ cat line.txt
Hello
```
