// QEMU's educational device (-device edu; docs/specs/edu.rst in its sources): a
// PCI card that works out factorials, copies memory, and interrupts when it's
// done. It's all that a driver has to do with a card, and nothing else:
// registers, an interrupt, and memory the card reads and writes by itself.
import { barrier, defineDriver, log, sleep } from "tsos:driver";
import type { Device, Registers } from "tsos:driver";

// Its registers, in BAR 0.
const ID = 0x00;
const FACTORIAL = 0x08;
const STATUS = 0x20;
const IRQ_STATUS = 0x24;
const IRQ_ACK = 0x64;
const DMA_FROM = 0x80;
const DMA_TO = 0x88;
const DMA_COUNT = 0x90;
const DMA_COMMAND = 0x98;

const STATUS_IRQ_FACTORIAL = 0x80; // interrupt when a factorial is done

const DMA_START = 1;
const DMA_TO_MEMORY = 2;
const DMA_IRQ = 4; // interrupt when it's copied

/** Where its own 4 KiB of memory are, for its DMA. */
const BUFFER = 0x40000;

/** The card, one job at a time: each is done when it interrupts. */
class Edu {
  private done: () => void = () => {};
  readonly regs: Registers;

  constructor(dev: Device) {
    this.regs = dev.bar(0);
  }

  /** The interrupt's handler. */
  service(): void {
    const why = this.regs.read32(IRQ_STATUS);
    if (why === 0) return; // the line is shared, and it was another card
    this.regs.write32(IRQ_ACK, why);
    this.done();
  }

  /** Starts a job; settles when it's done. */
  private async job(what: string, start: () => void): Promise<void> {
    const done = new Promise<"done">((resolve) => {
      this.done = () => resolve("done");
    });
    start();
    // (A card that never interrupts isn't waited for for ever.)
    if ((await Promise.race([done, sleep(1000)])) !== "done")
      throw new Error(`${what}: it didn't interrupt`);
  }

  async factorial(n: number): Promise<number> {
    this.regs.write32(STATUS, STATUS_IRQ_FACTORIAL);
    await this.job("factorial", () => this.regs.write32(FACTORIAL, n));
    return this.regs.read32(FACTORIAL);
  }

  async copy(from: number, to: number, bytes: number): Promise<void> {
    const way = to === BUFFER ? 0 : DMA_TO_MEMORY;
    await this.job("DMA", () => {
      this.regs.write32(DMA_FROM, from);
      this.regs.write32(DMA_TO, to);
      this.regs.write32(DMA_COUNT, bytes);
      barrier(); // what's in memory is there before the card is told to look
      this.regs.write32(DMA_COMMAND, way | DMA_START | DMA_IRQ);
    });
  }
}

defineDriver({
  name: "edu",
  title: "QEMU educational device",
  manufacturer: "QEMU",
  class: "System",
  matches: [{ vendor: 0x1234, device: 0x11e8 }],

  async start(dev) {
    const edu = new Edu(dev);
    // 0xRRrr00ed: a version, and what says it's the one.
    if ((edu.regs.read32(ID) & 0xff) !== 0xed) throw new Error("not an edu");
    dev.busMaster();
    const irq = dev.interrupts(() => edu.service());

    const factorial = await edu.factorial(10);

    // Memory both sides see: to the card and back. (It has 28 address bits.)
    const memory = dev.dma(16, { addressBits: 28 });
    memory.words.set([1, 2, 3, 4]);
    await edu.copy(memory.address, BUFFER, 16);
    memory.words.fill(0);
    await edu.copy(BUFFER, memory.address, 16);
    barrier();
    if (memory.words.join() !== "1,2,3,4")
      throw new Error(`DMA brought back ${memory.words.join()}`);

    log(`10! is ${factorial}, and DMA works`);
    return { status: () => `10! = ${factorial}, ${irq.description}` };
  },
});
