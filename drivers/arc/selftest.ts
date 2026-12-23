// The first jobs of all, each a step of its own whose result the CPU looks
// at: a boot of the card's that ends in one of them says exactly how far
// the engines work. None of it is seen on the screen.
import { timeNow } from "jsos:intrinsics";
import { dmaBarrier, dmaPages } from "@/hw/dma";
import { busMasterAbove } from "@/hw/pci/bridges";
import { COMMAND_BUS_MASTER, pciCommand } from "@/hw/pci/pci";
import { PAT_CACHED } from "./cache";
import type { Copier } from "./copy";
import { COPY, hex, RENDER } from "./engines";
import type { Engine } from "./engines";
import type { Gpu, Queue } from "./queue";
import {
  lower,
  MI_BATCH_BUFFER_END,
  MI_STORE_WORD_GGTT,
  PC_CS_STALL,
  PC_QW_WRITE,
  PIPE_CONTROL,
  upper,
} from "./ring";
import { openSpace } from "./space";
import { ArcError } from "./types";
import type { Block, Piece } from "./types";

const PAGE = 4096;
const MIB = 1024 * 1024;

const ms = (since: number): string => `${(timeNow() - since).toFixed(1)} ms`;

/** The driver's own copy engine first: nobody else's depends on it if it doesn't work. */
const ORDER = ["bcs8", "rcs0", "bcs0", "ccs0"] as const;

function engineCalled(g: Gpu, name: string): Engine | undefined {
  return g.engines.find((e) => e.name === name);
}

/** Step `empty`: an empty job on bcs8, then rcs0, bcs0 and ccs0. Everything of it is in video memory. */
export async function emptyJobs(g: Gpu): Promise<void> {
  const { log } = g.card;
  for (const name of ORDER) {
    const e = engineCalled(g, name);
    if (e === undefined) {
      log.say(`${name}: there's none`);
      continue;
    }
    log.say(`${name}: a job of nothing`);
    const q = await g.open(e, null, { priority: 0, user: false });
    // Twice: the first is how a context is let run, the second how there's more.
    for (let i = 1; i <= 2; i++) {
      const began = timeNow();
      await q.submit({ batch: null, ggtt: true, flushTlb: false });
      const [done, , begun] = q.context.numbers;
      log.say(`${name}: begun ${begun}, done ${done}, in ${ms(began)}`);
    }
    await q.end();
  }
}

/** What the card is to write, one for each time it's tried. */
const MAGIC = 0x4a534f53;

/**
 * Step `dma`: the bridges above the card, and the card, may be bus masters
 * from now on (@/hw/pci/bridges; each command register logged, before and
 * after), and a job writes a number into the machine's memory. Until here the
 * card couldn't write there at all, whatever went wrong.
 */
export async function reachMemory(g: Gpu): Promise<void> {
  const { card } = g;
  const { log, vram, ggtt, regs, dev } = card;
  if (dev.pci === null) throw new ArcError("it isn't on PCI");
  // (DMA memory isn't given back: it's one page.)
  const page = dmaPages(PAGE);
  page.u32.fill(0x55555555);
  const system: Piece = { at: page.phys, size: PAGE, system: true };
  const target = ggtt.map([system], "system", "the machine's memory");
  const block = vram.take(2 * PAGE, PAGE, "a batch");
  vram.clear(block);
  const batch = ggtt.map(
    [{ at: block.at, size: block.size, system: false }],
    "cached",
    "a batch",
  );
  await ggtt.settled();
  // A word in the middle: what's around it has to stay.
  const word = 0x200;
  vram
    .words(block)
    .set([
      MI_STORE_WORD_GGTT,
      target.at + word * 4,
      0,
      MAGIC,
      MI_BATCH_BUFFER_END,
    ]);
  regs.post();

  log.say(`the card is to write ${hex(MAGIC)} at 0x${page.phys.toString(16)}`);
  for (const b of await busMasterAbove(dev))
    log.say(
      `bridge ${b.address}: command ${b.before.toString(16)} > ${b.after.toString(16)}`,
    );
  const before = pciCommand(dev.pci, COMMAND_BUS_MASTER);
  const after = dev.pci.config.u16(4);
  log.say(`the card: command ${before.toString(16)} > ${after.toString(16)}`);
  if ((after & COMMAND_BUS_MASTER) === 0)
    throw new ArcError("it isn't let be a bus master");

  const e = engineCalled(g, "bcs8")!;
  const q = await g.open(e, null, { priority: 0, user: false });
  const began = timeNow();
  await q.submit({ batch: batch.at, ggtt: true, flushTlb: false });
  dmaBarrier();
  const is = page.u32[word];
  log.say(`written in ${ms(began)}: ${hex(is)}`);
  const wrong = page.u32.findIndex(
    (w, i) => w !== (i === word ? MAGIC : 0x55555555),
  );
  if (wrong >= 0) {
    pciCommand(dev.pci, 0, COMMAND_BUS_MASTER);
    throw new ArcError(
      `the machine's memory has ${hex(page.u32[wrong])} at ${hex(wrong * 4)}: it isn't a bus master any more`,
    );
  }
  await q.end();
  await ggtt.unmap(target);
  await ggtt.unmap(batch);
  vram.give(block);
}

/** Numbers that are different everywhere. */
const pattern = (i: number, seed: number): number =>
  (Math.imul(i + 1, 0x9e3779b1) ^ Math.imul(seed, 0x85ebca6b)) >>> 0;

/** Step `copies`: a fill, a copy within video memory, one to the machine's and back, a rectangle between two strides, and one through a 2 MiB page; each compared by the CPU. */
export async function testCopies(g: Gpu, c: Copier): Promise<void> {
  const { card } = g;
  const { vram, log, regs } = card;
  const size = 64 * 1024;
  const taken: Block[] = [];
  const take = (bytes: number, align = PAGE): Block => {
    const b = vram.take(bytes, align, "a test of copies");
    taken.push(b);
    return b;
  };
  /** Of a block, without its first and last page: what's there has to stay as it was. */
  const inner = (b: Block): Piece => ({
    at: b.at + PAGE,
    size: b.size - 2 * PAGE,
    system: false,
  });
  const words = (b: Block): Uint32Array => vram.words(b);
  const put = (b: Block, seed: number): void => {
    const w = new Uint32Array(b.size / 4);
    for (let i = 0; i < w.length; i++) w[i] = pattern(i, seed);
    words(b).set(w);
    regs.post();
  };
  /** Throws at the first word that isn't what it should be. */
  const compare = (
    what: string,
    is: Uint32Array,
    should: (i: number) => number,
    step = 1,
  ): void => {
    dmaBarrier();
    for (let i = 0; i < is.length; i += step) {
      const w = is[i];
      if (w === should(i)) continue;
      throw new ArcError(
        `${what}: ${hex(w)} at ${hex(i * 4)}, and not ${hex(should(i))}`,
      );
    }
  };
  const edge = PAGE / 4;
  const a = take(size + 2 * PAGE);
  const b = take(size + 2 * PAGE);
  const last = (size + PAGE) / 4;
  const within = (i: number): boolean => i >= edge && i < last;

  let began = timeNow();
  put(a, 1);
  await c.fill(inner(a), 0xa5);
  compare("a fill", words(a), (i) => (within(i) ? 0xa5a5a5a5 : pattern(i, 1)));
  log.say(`filled ${size} bytes of video memory, in ${ms(began)}`);

  began = timeNow();
  put(a, 2);
  put(b, 3);
  await c.copy([inner(a)], [inner(b)]);
  compare("a copy", words(b), (i) => pattern(i, within(i) ? 2 : 3));
  log.say(`copied them within it, in ${ms(began)}`);

  // Two pieces the wrong way round: that each page is where it's said to be.
  began = timeNow();
  const memory = dmaPages(size + 2 * PAGE);
  const half = size / 2;
  const system = (at: number, n: number): Piece => ({
    at: memory.phys + PAGE + at,
    size: n,
    system: true,
  });
  const pieces = [system(half, half), system(0, half)];
  memory.u32.fill(0x33333333);
  dmaBarrier();
  await c.copy([inner(b)], pieces);
  compare("a copy to the machine's memory", memory.u32, (i) => {
    if (!within(i)) return 0x33333333;
    const j = i - edge;
    return pattern(edge + ((j + half / 4) % (size / 4)), 2);
  });
  put(b, 4);
  await c.copy(pieces, [inner(b)]);
  compare("a copy from the machine's memory", words(b), (i) =>
    pattern(i, within(i) ? 2 : 4),
  );
  log.say(`copied them to the machine's memory and back, in ${ms(began)}`);

  // Which of MEM_COPY's strides is the source's isn't said by Linux, which
  // only has equal ones. Either way both rectangles are within the blocks.
  began = timeNow();
  const [width, height, one, other] = [100, 8, 1024, 2048];
  const rect = async (): Promise<Uint32Array> => {
    put(a, 5);
    put(b, 6);
    await c.rows(
      { pieces: [inner(a)], offset: 64, stride: one },
      { pieces: [inner(b)], offset: 128, stride: other },
      width,
      height,
    );
    dmaBarrier();
    return words(b).slice();
  };
  const rectangle = (from: number, to: number) => (i: number) => {
    const at = i * 4 - PAGE - 128;
    const y = Math.floor(at / to);
    const x = at - y * to;
    return at >= 0 && y < height && x < width
      ? pattern((PAGE + 64 + y * from + x) / 4, 5)
      : pattern(i, 6);
  };
  const got = await rect();
  if (got.every((w, i) => w === rectangle(other, one)(i))) {
    log.say("MEM_COPY has its strides the other way round");
    c.swapStrides();
    compare("a rectangle", await rect(), rectangle(one, other));
  } else compare("a rectangle", got, rectangle(one, other));
  log.say(`copied a rectangle between two strides, in ${ms(began)}`);

  // Big enough for whole 2 MiB pages, and more than one command.
  began = timeNow();
  const big = 12 * MIB;
  const [x, y] = [take(big, 2 * MIB), take(big, 2 * MIB)];
  const whole = (p: Block): Piece => ({ at: p.at, size: big, system: false });
  await c.fill(whole(x), 0x5a);
  await c.fill(whole(y), 0);
  const marks = words(x);
  const every = 64 * 1024 + 4;
  for (let i = 0; i < marks.length; i += every / 4) marks[i] = pattern(i, 7);
  regs.post();
  await c.copy([whole(x)], [whole(y)]);
  compare("a big copy", words(y), (i) => pattern(i, 7), every / 4);
  compare(
    "a big copy, between",
    words(y).subarray(1),
    () => 0x5a5a5a5a,
    every / 4,
  );
  log.say(`filled and copied ${big / MIB} MiB by 2 MiB pages, in ${ms(began)}`);
  for (const t of taken) vram.give(t);
}

/** Step `render`: rcs0, in an address space of its own, writes a number by a PIPE_CONTROL in a batch; then ccs0 so, and bcs0 by a flush: all that programs have. */
export async function testRender(g: Gpu): Promise<void> {
  const { card } = g;
  const { vram, log, regs } = card;
  // Not in one table, nor each at the same place in its own.
  const batchAt = 0x7ff000200000;
  const targetAt = 0x1234567000;
  const block = vram.take(3 * PAGE, PAGE, "a test of the engines");
  vram.clear(block);
  const w = vram.words(block);
  const space = openSpace(card, { asid: 1, scratch: false });
  const o = { pat: PAT_CACHED, atomics: false };
  // (The batch is read on past its end: into the second page.)
  const batch = { at: block.at, size: 2 * PAGE, system: false };
  const target = { at: block.at + 2 * PAGE, size: PAGE, system: false };
  g.retire(space.bind(batchAt, [batch], batch.size, { ...o, write: false }));
  g.retire(space.bind(targetAt, [target], PAGE, { ...o, write: true }));

  for (const [i, name] of (["rcs0", "ccs0", "bcs0"] as const).entries()) {
    const e = engineCalled(g, name);
    if (e === undefined) continue;
    const value = [pattern(i, 8), pattern(i, 9)];
    const to = targetAt + 64 * (i + 1);
    const words =
      e.gucClass === COPY
        ? // MI_FLUSH_DW, that writes two words to an address of the space
          [0x13004003, lower(to), upper(to), ...value]
        : [
            PIPE_CONTROL,
            PC_CS_STALL | PC_QW_WRITE,
            lower(to),
            upper(to),
          ].concat(value);
    w.fill(0, 0, PAGE / 4);
    w.set([...words, MI_BATCH_BUFFER_END]);
    regs.post();
    const q: Queue = await g.open(e, space, { priority: 2, user: false });
    const began = timeNow();
    await q.submit({ batch: batchAt, ggtt: false, flushTlb: true });
    dmaBarrier();
    const at = (2 * PAGE + 64 * (i + 1)) / 4;
    const is = [w[at], w[at + 1]];
    log.say(
      `${name} wrote ${is.map(hex).join(" ")} through its own addresses, in ${ms(began)}`,
    );
    if (is[0] !== value[0] || is[1] !== value[1])
      throw new ArcError(`${name}: it should be ${value.map(hex).join(" ")}`);
    if (e.gucClass === RENDER && w[at - 1] !== 0)
      throw new ArcError(`${name} wrote more than it should`);
    await q.end();
  }
  const tables = space.end();
  await g.forget();
  for (const t of tables) vram.give(t);
  vram.give(block);
}

/** Step `interrupts`: one more empty job, that an interrupt says is done. False: none came, and it goes on polling. */
export async function testInterrupts(g: Gpu): Promise<boolean> {
  const { log } = g.card;
  const e = engineCalled(g, "bcs0")!;
  const q = await g.open(e, null, { priority: 0, user: false });
  // Polled seldom, a job is only done at once if an interrupt says so.
  g.interrupts = true;
  let quick = 0;
  const times: string[] = [];
  for (let i = 0; i < 5; i++) {
    const began = timeNow();
    await q.submit({ batch: null, ggtt: true, flushTlb: false });
    const took = timeNow() - began;
    if (took < 20) quick++;
    times.push(took.toFixed(1));
  }
  log.say(`jobs of nothing, by interrupts: ${times.join(", ")} ms`);
  g.interrupts = quick >= 4;
  await q.end();
  return g.interrupts;
}
