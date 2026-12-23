# A PCI device

This page writes a driver that uses all a device has: registers, memory it copies to and from by itself, and interrupts. The device is QEMU's educational one again, which has a page of [documentation](https://www.qemu.org/docs/master/specs/edu.html). The pieces of code, one after another, are the whole driver: `src/main.ts` of a folder that `npx tsos-driver new copier` makes.

A driver of a network card or a sound device does all of this too, and then has [a few functions more](network.md).

## Which devices

```ts copier/src/main.ts
import { barrier, defineDriver, log, now, sleep, timer } from "tsos:driver";
import type { Device, Registers } from "tsos:driver";

// Registers, by their offsets in BAR 0.
const ID = 0x00;
const FACTORIAL = 0x08;
const STATUS = 0x20;
const IRQ_STATUS = 0x24;
const IRQ_ACK = 0x64;
const DMA_FROM = 0x80;
const DMA_TO = 0x88;
const DMA_COUNT = 0x90;
const DMA_COMMAND = 0x98;

const BUSY = 1; // of STATUS
const START = 1; // of DMA_COMMAND, as are the next two
const TO_MEMORY = 2;
const INTERRUPT = 4;

/** The device's own memory, as its DMA sees it. */
const BUFFER = 0x40000;

defineDriver({
  name: "copier",
  title: "QEMU educational device",
  manufacturer: "QEMU",
  class: "System",
  matches: [{ vendor: 0x1234, device: 0x11e8 }],
  start(dev) {
    const regs = dev.bar(0);
    return (regs.read32(ID) & 0xff) === 0xed ? run(dev, regs) : null;
  },
});
```

`defineDriver` is called once, when the file runs. Nothing may touch hardware there: `tsos-driver build` runs that much of the driver too, on your computer, to learn what goes into the `.inf`.

A match says as much as you like of `vendor`, `device`, `classCode`, `subclass` and `progIf`, and all it says has to be so. `device` needs `vendor`, `subclass` needs `classCode`, `progIf` needs `subclass`. A match may have a `name`, what that model is called where a driver is installed; without one it's the driver's `title`.

Where several drivers match a device, the one whose match says more goes first: `vendor` and `device` before `vendor` alone, that before a class. Where they say as much, yours goes before the system's own.

## Start and stop

```ts copier/src/main.ts
async function run(dev: Device, regs: Registers) {
  dev.busMaster();
  const device = new Copier(dev, regs);
  const result = await device.factorial(10);
  await device.check();
  log(`10! is ${result}, and copying works`);
  return {
    status: () => `${device.copies} copies, ${device.interrupts}`,
    stop: () => regs.write32(DMA_COMMAND, 0),
  };
}
```

`start` is called for each device that matches; all devices of one driver share one agent (a thread with a JavaScript world of its own). What it does decides whose the device is:

| `start` | The device |
| --- | --- |
| gives an object | is the driver's |
| gives null, before it waited for anything | isn't: the next driver that matches is asked |
| throws, before it waited for anything | isn't, as above, and Devices says why |
| throws or gives null after it waited | stays with the driver, stopped, and Devices says why |

"Waited" means an `await` of something that wasn't there yet, as `sleep` or an interrupt. So look first, without waiting, at what tells whether the device is one of yours, as `start` does above. A device may be offered again after you gave null or threw, when another driver that matches it comes: `start` has to stand being called twice.

A loop that polls uses `await sleep(1)`: the system ends a driver that runs for 10 seconds without waiting, in `start` or later, and all its devices are without one until the next restart.

`status` is a few words for Devices and `lsdev`. It's called often, so it reads no hardware. `stop` is called when the driver is to let go of the device: it quiets the hardware, and no more. After it the system takes back everything else, in this order: network cards and sound outputs, interrupts, bus mastering, memory. From then on `dev.gone` is true, which is what a loop of yours ends on, and `dev.bar`, `dev.dma`, `dev.interrupts` and every register throw, as another driver may have the device: a timer that `stop` didn't cancel does no harm, but a line in the log.

## Registers

`dev.bar(n)` is what base address register `n` points to, whether that's memory or I/O ports, and turns the device's decoding of it on. It throws if there's no BAR `n`. `dev.config` is the configuration space, 4096 bytes.

Both are read with `read8`, `read16` and `read32`, and written with `write8`, `write16` and `write32`, by byte offsets, little-endian. An offset outside of the BAR, or one that isn't a multiple of the width, is a RangeError. Values read are never negative; of a value written the low bits count, so `~0` is all ones.

```ts copier/src/main.ts
class Copier {
  copies = 0;
  readonly interrupts: string;
  private readonly memory;
  private done = () => {};

  constructor(
    dev: Device,
    private readonly regs: Registers,
  ) {
    this.memory = dev.dma(4096, { addressBits: 28 });
    this.interrupts = dev.interrupts(() => this.interrupt()).description;
  }

  /** n!, which the device works out. */
  async factorial(n: number): Promise<number> {
    const { regs } = this;
    regs.write32(FACTORIAL, n);
    const end = now() + 100;
    while (regs.read32(STATUS) & BUSY) {
      if (now() > end) throw new Error("the factorial takes too long");
      await sleep(1);
    }
    return regs.read32(FACTORIAL);
  }
```

Every wait for hardware needs an end, as here: a device that's broken, or gone, reads as all ones.

A register of 64 bits is two of 32: `address % 2 ** 32` is an address's low half, `Math.floor(address / 2 ** 32)` its high half. JavaScript's bitwise operators work on 32 bits and give negative numbers for bit 31; `>>> 0` makes one positive again.

## Memory the device reaches

`dev.dma(bytes)` gives memory the device can read and write by itself (DMA): `address` is where it is for the device, `bytes` and `words` are the same memory for you. It's zeroed, in one piece, and has the alignment you ask for (`align`, 64 if you don't, 4096 at most). A piece of 4096 bytes or less never crosses a page. `dev.busMaster()` has to be called before the device may use any.

`addressBits` is how many bits of address the device has. The default, 32, is right for most, and below 4 GiB there isn't much memory: say 64 for big buffers where the device can. This one has 28.

Small pieces share a page: `bytes` is a part of `bytes.buffer`, which has others too, and `new DataView(bytes.buffer)` would be of the page's beginning. For fields of 16 or 64 bits it's `new DataView(bytes.buffer, bytes.byteOffset, bytes.length)`.

There's no call to give memory back: take what you need in `start`, and use it again. It's the driver's until the device is stopped.

```ts copier/src/main.ts
  /** 16 bytes from one place to another, one of which is the device's. */
  private copy(from: number, to: number, direction: number): Promise<void> {
    const { regs } = this;
    return new Promise((resolve, reject) => {
      const late = timer(1000, () => reject(new Error("no interrupt")));
      this.done = () => {
        late.cancel();
        resolve();
      };
      regs.write32(DMA_FROM, from);
      regs.write32(DMA_TO, to);
      regs.write32(DMA_COUNT, 16);
      barrier();
      regs.write32(DMA_COMMAND, direction | START | INTERRUPT);
    });
  }

  /** Four numbers to the device and back. */
  async check(): Promise<void> {
    const { words, address } = this.memory;
    words.set([1, 2, 3, 4]);
    await this.copy(address, BUFFER, 0);
    words.fill(0);
    await this.copy(BUFFER, address, TO_MEMORY);
    barrier();
    if (words.join() !== "1,2,3,4" + ",0".repeat(words.length - 4))
      throw new Error("the copy isn't what was copied");
  }
```

`barrier()` goes in two places. Before the register that tells the device to look at memory: what you wrote there is written by then. And before you look at memory the device writes, each time round a loop: what you read is read again, not remembered.

## Interrupts

```ts copier/src/main.ts
  private interrupt(): void {
    const why = this.regs.read32(IRQ_STATUS);
    if (why === 0) return;
    this.regs.write32(IRQ_ACK, why);
    this.copies++;
    this.done();
  }
}
```

`dev.interrupts(handler)` is called once for a device, and gives it the best kind of interrupt it has: MSI-X, else MSI, else its pin (INTx). `max` asks for more vectors of MSI-X, whose numbers the handler is given; how many there are in the end is `count`, never more than 32. `kinds` leaves kinds out, for a device whose MSI is broken.

The handler never runs inside the interrupt. It runs from the driver's event loop, soon after, as any other function: it may do what it likes, `await` included, and none of the driver's other code runs in the middle of it. A pin may be shared with another device, so a handler asks its device first whether it was the one, and does nothing if it wasn't.

The device raises its pin until the handler has told it to stop, as `IRQ_ACK` does here. While it's raised, the handler is called again and again, and nothing else of the system's runs that comes after drivers. So a pin is turned off for good once its handler threw, or when the device has gone on raising it through some ten thousands of calls; Devices says so. MSI and MSI-X are sent once, and stay on.

A pin that's shared with a device whose driver is another one can't be had: `interrupts` throws `its interrupt is shared with a device another agent has`. Use MSI where the device has it.

## When something goes wrong later

A throw in a function that the system calls (the interrupt handler, `status`, `stop`, a network card's `send`) is written to the log the first time, and is the device's problem in Devices. The driver goes on. What you find out yourself you say with `dev.problem`, which is a line of the log too, and take back with null:

```ts
dev.problem("The cable is damaged.");
dev.problem(null);
```

## Trying it

The device has to be there, so `package.json` says what QEMU is to be started with:

```json copier/package.json
{
  "tsos": {
    "interface": 1,
    "provider": "Jane Doe",
    "qemu": ["-device", "edu"]
  }
}
```

```console image
$ cd copier
$ npm run build
copier.sys: 34 KB, driver interface 1
$ npx tsos-driver try --headless
...
copier: 10! is 3628800, and copying works
copier: /PCI0/00:04.0: started
...
```
