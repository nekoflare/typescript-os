// A driver for QEMU's educational device (-device edu), which computes
// factorials and copies memory: registers, interrupts and DMA, a little of each.
// To make it one for a device of yours, begin with `matches`.
import { barrier, defineDriver, log, now, sleep, timer } from "tsos:driver";

// Its registers, in BAR 0.
const ID = 0x00;
const FACTORIAL = 0x08;
const STATUS = 0x20;
const STATUS_BUSY = 1;
const IRQ_STATUS = 0x24;
const IRQ_ACK = 0x64;
const DMA_FROM = 0x80;
const DMA_TO = 0x88;
const DMA_COUNT = 0x90;
const DMA_COMMAND = 0x98;
const DMA_START = 1;
const DMA_TO_MEMORY = 2;
const DMA_INTERRUPT = 4;
/** Where its own memory is, for DMA. */
const BUFFER = 0x40000;

defineDriver({
  name: "mydriver",
  title: "QEMU's educational device",
  manufacturer: "QEMU",
  class: "System",
  matches: [{ vendor: 0x1234, device: 0x11e8 }],

  // Called for each device that matches. A throw is the device's problem,
  // which Devices shows.
  async start(dev) {
    const regs = dev.bar(0);
    if ((regs.read32(ID) & 0xff) !== 0xed) throw new Error("not an edu");
    dev.busMaster(); // or it reaches no memory, and sends no MSI

    let done = (): void => {};
    const irq = dev.interrupts(() => {
      const why = regs.read32(IRQ_STATUS);
      if (why === 0) return; // the line is shared: it was another device
      regs.write32(IRQ_ACK, why);
      done();
    });

    regs.write32(FACTORIAL, 10);
    const end = now() + 100;
    while (regs.read32(STATUS) & STATUS_BUSY) {
      if (now() > end) throw new Error("the factorial takes too long");
      await sleep(1);
    }
    const factorial = regs.read32(FACTORIAL);

    // Four numbers there and back. (It has 28 address bits.)
    const memory = dev.dma(4096, { addressBits: 28 });
    const copy = (from: number, to: number, command: number): Promise<void> =>
      new Promise((resolve, reject) => {
        // Every wait for hardware needs an end.
        const late = timer(1000, () =>
          reject(new Error("no interrupt after a copy")),
        );
        done = () => {
          late.cancel();
          resolve();
        };
        regs.write32(DMA_FROM, from);
        regs.write32(DMA_TO, to);
        regs.write32(DMA_COUNT, 16);
        barrier(); // the memory is written before the device is told
        regs.write32(DMA_COMMAND, command | DMA_START | DMA_INTERRUPT);
      });
    memory.words.set([1, 2, 3, 4]);
    await copy(memory.address, BUFFER, 0);
    memory.words.fill(0);
    await copy(BUFFER, memory.address, DMA_TO_MEMORY);
    barrier();
    if (memory.words[3] !== 4)
      throw new Error("DMA brought back something else");
    log(`10! is ${factorial}, DMA works`);

    return {
      status: () => `10! = ${factorial}, ${irq.description}`,
      stop: () => regs.write32(IRQ_ACK, regs.read32(IRQ_STATUS)),
    };
  },
});
