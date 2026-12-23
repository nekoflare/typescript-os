# A network card

A network card's driver moves Ethernet frames, and nothing more: it takes frames that are to go out, and hands over those that came in. Addresses, DHCP, IP and all above are the system's.

The card here is Intel's 82574L, which QEMU has as `e1000e`. As on the page before, the pieces of code are the whole driver, and it was tried in QEMU only, not with a real card. (`npx tsos-driver new NAME --template net` begins with another driver for the same card.)

## Rings

As most cards, this one has two rings of descriptors in memory, 16 bytes each, one for frames to send and one for frames that came. A descriptor says where a buffer is and how long it is, and has a bit by which the card says it's done with it.

```ts intel/src/main.ts
import { addNetwork, barrier, defineDriver, sleep } from "tsos:driver";
import type { Device, Dma, Network, Registers } from "tsos:driver";

const CTRL = 0x0000;
const STATUS = 0x0008;
const IRQ_CAUSE = 0x00c0; // reading it clears it
const IRQ_ENABLE = 0x00d0;
const IRQ_DISABLE = 0x00d8;
const RX_CTRL = 0x0100;
const TX_CTRL = 0x0400;
const TX_GAP = 0x0410;
const RX_RING = 0x2800;
const TX_RING = 0x3800;
const MISSED = 0x4010; // frames there was no room for, since it was last read
const MAC = 0x5400;
// Of a ring:
const ADDRESS = 0x00;
const LENGTH = 0x08;
const HEAD = 0x10;
const TAIL = 0x18;

const LINK = 1 << 2; // of IRQ_CAUSE, as are the next two
const OVERRUN = 1 << 6;
const RECEIVED = 1 << 7;

const SLOTS = 64;
const SIZE = 2048;
const DONE = 1;

/** A ring of descriptors, and a buffer for each. */
class Ring {
  readonly descriptors: Dma;
  readonly buffers: Dma;
  next = 0;

  constructor(
    dev: Device,
    readonly regs: Registers,
    readonly at: number,
  ) {
    this.descriptors = dev.dma(SLOTS * 16, { align: 128, addressBits: 64 });
    this.buffers = dev.dma(SLOTS * SIZE, { addressBits: 64 });
    const { address, words } = this.descriptors;
    for (let i = 0; i < SLOTS; i++) {
      const buffer = this.buffers.address + i * SIZE;
      words[i * 4] = buffer % 2 ** 32;
      words[i * 4 + 1] = Math.floor(buffer / 2 ** 32);
    }
    regs.write32(at + ADDRESS, address % 2 ** 32);
    regs.write32(at + ADDRESS + 4, Math.floor(address / 2 ** 32));
    regs.write32(at + LENGTH, SLOTS * 16);
    regs.write32(at + HEAD, 0);
    regs.write32(at + TAIL, 0);
  }

  /** The buffer of the next descriptor. */
  buffer(length: number): Uint8Array {
    const from = this.next * SIZE;
    return this.buffers.bytes.subarray(from, from + length);
  }

  advance(): void {
    this.next = (this.next + 1) % SLOTS;
  }
}
```

## Frames that go out

```ts intel/src/main.ts
class Card {
  network: Network | null = null;
  private readonly rx: Ring;
  private readonly tx: Ring;

  constructor(
    dev: Device,
    private readonly regs: Registers,
  ) {
    this.rx = new Ring(dev, regs, RX_RING);
    this.tx = new Ring(dev, regs, TX_RING);
    for (let i = 0; i < SLOTS; i++)
      this.tx.descriptors.bytes[i * 16 + 12] = DONE;
    barrier();
    regs.write32(RX_RING + TAIL, SLOTS - 1);
    // On; broadcasts and every multicast frame; without the FCS.
    regs.write32(RX_CTRL, (1 << 1) | (1 << 4) | (1 << 15) | (1 << 26));
    regs.write32(TX_GAP, 10 | (8 << 10) | (6 << 20));
    // On; short frames padded; how often and how long to try again.
    regs.write32(TX_CTRL, (1 << 1) | (1 << 3) | (15 << 4) | (64 << 12));
  }

  send(frame: Uint8Array): boolean {
    const { descriptors, next } = this.tx;
    const { bytes, words } = descriptors;
    barrier();
    if (!(bytes[next * 16 + 12] & DONE)) return false;
    this.tx.buffer(frame.length).set(frame);
    words[next * 4 + 3] = 0;
    // Its length; the end of a frame; with an FCS; tell when it's done.
    words[next * 4 + 2] = frame.length | ((1 | 2 | 8) << 24);
    this.tx.advance();
    barrier();
    this.regs.write32(TX_RING + TAIL, this.tx.next);
    return true;
  }
```

`send` is given one frame, without its FCS, of at least 60 bytes and at most the MTU and 14. The frame is the driver's only while `send` runs, so it's copied into the ring here. Where there's no room, `send` gives false, and the frame is dropped: that's what networks do, and what TCP is for. Don't keep a queue. While there's no link, `send` isn't called. All of this is a promise, so buffers of the MTU and 14 bytes are enough.

## Frames that came

```ts intel/src/main.ts
  interrupt(): void {
    const why = this.regs.read32(IRQ_CAUSE);
    if (why & LINK) this.link();
    if (why & OVERRUN) this.network?.dropped(this.regs.read32(MISSED));
    if (why & (RECEIVED | OVERRUN)) this.receive();
  }

  private receive(): void {
    const { rx, regs } = this;
    const { bytes, words } = rx.descriptors;
    for (;;) {
      barrier();
      const at = rx.next * 16;
      if (!(bytes[at + 12] & DONE)) return;
      const length = words[rx.next * 4 + 2] & 0xffff;
      // (Errors it saw: bytes[at + 13].)
      if (bytes[at + 13] === 0) this.network?.received(rx.buffer(length));
      words[rx.next * 4 + 3] = 0;
      barrier();
      regs.write32(RX_RING + TAIL, rx.next);
      rx.advance();
    }
  }
```

`received` copies the frame, so the buffer can go back to the card at once. The frame is without its FCS: a card that leaves it there has the last 4 bytes cut off by the driver.

One interrupt may stand for many frames, and frames may come while the handler runs: it goes on until there's none. What the card had no room for is told with `dropped`, for the interface's statistics.

## The link

```ts intel/src/main.ts
  link(): void {
    const status = this.regs.read32(STATUS);
    const mbps = [10, 100, 1000, 1000][(status >> 6) & 3];
    const fullDuplex = (status & 1) !== 0;
    this.network?.link(status & 2 ? { mbps, fullDuplex } : null);
  }
}
```

`link` is called once when the driver starts, and then each time the cable is plugged in or out. Before the first call there's no link, and the system doesn't use the card: DHCP starts when the link comes up.

## The start

```ts intel/src/main.ts
defineDriver({
  name: "intel",
  title: "Intel 82574L Gigabit Ethernet",
  manufacturer: "Intel",
  class: "Net",
  matches: [{ vendor: 0x8086, device: 0x10d3 }],
  async start(dev) {
    const regs = dev.bar(0);
    dev.busMaster();
    regs.write32(IRQ_DISABLE, ~0);
    regs.write32(CTRL, regs.read32(CTRL) | (1 << 26)); // reset
    await sleep(10);
    regs.write32(IRQ_DISABLE, ~0);
    regs.read32(IRQ_CAUSE);
    regs.write32(CTRL, regs.read32(CTRL) | (1 << 6)); // link up

    const mac = new Uint8Array(6);
    for (let i = 0; i < 6; i++)
      mac[i] = regs.read32(MAC + (i & 4)) >>> ((i & 3) * 8);

    const card = new Card(dev, regs);
    const irq = dev.interrupts(() => card.interrupt(), {
      kinds: ["msi", "intx"],
    });
    card.network = addNetwork(dev, {
      description: "Intel 82574L Gigabit Ethernet",
      mac,
      send: (frame) => card.send(frame),
    });
    card.link();
    regs.write32(IRQ_ENABLE, LINK | OVERRUN | RECEIVED);

    return {
      status: () => `${card.network?.name}, ${irq.description}`,
      stop: () => {
        regs.write32(IRQ_DISABLE, ~0);
        regs.write32(RX_CTRL, 0);
        regs.write32(TX_CTRL, 0);
      },
    };
  },
});
```

`addNetwork` comes when the card is ready to send. From then on the system may call `send`, and the card has its name, `eth0` or the next that's free.

A card that can tell multicast addresses apart gives `multicast` too, a function that's called with all the groups that are wanted, each time they change. Without it the driver takes every multicast frame, as this one does: IPv6 doesn't work with less. `mtu` is for cards that take frames of more than 1500 bytes of data.

## Trying it

QEMU's network behind the card has a DHCP server, a gateway and the computer QEMU runs on, at 10.0.2.2:

```json intel/package.json
{
  "tsos": {
    "interface": 1,
    "provider": "Jane Doe",
    "qemu": ["-netdev", "user,id=n", "-device", "e1000e,netdev=n"]
  }
}
```

```console image
$ cd intel
$ npm run build
intel.sys: 37 KB, driver interface 1
$ npx tsos-driver try --headless
...
intel: /PCI0/00:04.0: started
...
```

Without `--headless` the desktop shows, and its Terminal has `ifconfig`, `ping 10.0.2.2` and `netstat`. To see each frame, on your computer, add `-object filter-dump,id=f,netdev=n,file=frames.pcap` to `qemu`, and open `frames.pcap` with Wireshark.
