// `arc=gpu`, the whole driver from its probe to its last step, against the
// simulated card; and its end.
import { boot, test } from "../rig.mjs";
import { GUC_FILE, makeFirmware } from "../guc.mjs";

const firmware = makeFirmware();
/** The driver started as with those boot options, and all its steps done (or one of them stopped it). */
async function whole(o = {}) {
  const rig = await boot({
    ...o,
    options: { arc: "gpu", ...o.options },
    files: o.files ?? { [GUC_FILE]: firmware },
  });
  const { m, dev } = rig;
  const { start, readOptions, BODIES } = rig.arc.arc;
  // What the steps have made, for cases that go on from there.
  const native = BODIES.native;
  let run = null;
  BODIES.native = (r) => native((run = r));
  const driver = start(
    dev,
    readOptions((n) => m.options[n]),
  );
  const ended = () =>
    m.log.some((l) => /STOP|: \d+ native$/.test(l)) &&
    !/^arc: \d+ native$/.test(m.log.at(-1));
  await m.pass(o.ms ?? 120000, ended);
  await m.pass(50);
  return {
    ...rig,
    driver,
    run,
    stopped: m.log.find((l) => /STOP/.test(l)) ?? null,
  };
}

test("gpu: all steps", async (t) => {
  const r = await whole();
  t.same("nothing stopped it", r.stopped, null);
});

/** Whether somebody sits before a screen that shows what's drawn on it: the firmware's picture, or the driver's surface. */
function lit(r) {
  const p = r.card.display.picture();
  return p !== null && p.width === 1920 && r.card.display.behind() === 0;
}
/** That the card can't write the machine's memory any more. */
const harmless = (r) => (r.card.command & 4) === 0;

test("gpu: its end, by remove(), gives the firmware's picture back", async (t) => {
  const r = await whole();
  const { m, card } = r;
  m.atOnce(() => r.driver.remove());
  await m.pass(100);
  const p = card.display.picture();
  t.check("a picture is there", p !== null);
  t.same(
    "the firmware's surface",
    card.display.lit().plane.surface,
    card.display.boot.ggtt,
  );
  t.same("no pointer", p.pointer, null);
  t.check("not a bus master", harmless(r));
  t.same(
    "no engine runs",
    Object.values(card.engines.all).some((e) => e.running !== null),
    false,
  );
});

for (const [what, faults, step] of [
  ["GuC's signature is refused", { gucRefuses: { bootrom: 0x50 } }, /27 STOP/],
  ["GuC's data are refused", { gucRefuses: { kernel: 0x71 } }, /27 STOP/],
  ["GuC's DMA doesn't end", { dmaStuck: true }, /27 STOP/],
  ["the GT doesn't wake", { asleep: "gt" }, /19 STOP/],
  ["the semaphore is somebody else's", { semaphoreStuck: true }, /21 STOP/],
  ["the power controller isn't done", { pcode: "notReady" }, /18 STOP/],
  ["the L2 can't be flushed", { flushStuck: true }, /23 STOP/],
  ["the first batch hangs", { hang: 1 }, /31 STOP/],
  ["the card can't write the machine's memory", { dmaLost: true }, /31 STOP/],
  ["copies are wrong", { badCopy: true }, /33 STOP/],
])
  test(`gpu: ${what}`, async (t) => {
    const r = await whole({ card: { faults } });
    t.check(
      "it stops there",
      r.stopped !== null && step.test(r.stopped),
      r.stopped,
    );
    t.check("the screen goes on", lit(r));
    t.check("not a bus master", harmless(r));
  });

test("gpu: no firmware, and no log on the disk", async (t) => {
  const a = await whole({ files: {} });
  t.check(
    "it says what's missing",
    /make firmware/.test(a.stopped ?? ""),
    a.stopped,
  );
  t.check("the screen goes on", lit(a));
  const b = await whole({ keeps: false });
  t.check(
    "it writes nothing",
    /STOP/.test(b.stopped ?? "") && b.card.writes.length === 0,
    b.stopped,
  );
});

test("gpu: the card goes away in the middle", async (t) => {
  // (Each moment is some step's: what matters is that it ends, and touches nothing after.)
  for (const after of [30, 200, 700, 800]) {
    const r = await whole({ card: { faults: { goneAt: 1000 + after } } });
    t.check(`after ${after} ms it stops`, r.stopped !== null, r.stopped);
    r.m.atOnce(() => r.driver.remove());
  }
});

/** An address space with one batch in it, as a program's: a word written, 16 KiB of room for it. */
function program(r, asid) {
  const { arc, run } = r;
  const { vram, regs } = run.card;
  const space = arc.space.openSpace(run.card, { asid, scratch: false });
  const block = vram.take(4 * 4096, 4096, "a program's");
  vram.clear(block);
  const at = 0x100000000;
  const piece = { at: block.at, size: block.size, system: false };
  const o = { pat: arc.cache.PAT_CACHED, atomics: false, write: true };
  run.gpu.retire(space.bind(at, [piece], block.size, o));
  const w = vram.words(block);
  // PIPE_CONTROL: a CS stall, and two words written 12 KiB on.
  w.set([
    0x7a000004,
    0x104000,
    at + 0x3000 - 2 ** 32,
    1,
    0xabcd0000 + asid,
    0,
    0x05000000,
  ]);
  regs.post();
  return { space, batch: at, wrote: () => w[0x3000 / 4] };
}
const job = (batch) => ({ batch, ggtt: false, flushTlb: true });

test("gpu: a program that hangs is banned, and the engine goes on as it was set up", async (t) => {
  const r = await whole();
  const { m, card, run } = r;
  const e = run.engines.find((x) => x.name === "rcs0");
  const [bad, good] = [program(r, 5), program(r, 6)];
  const open = (p) => run.gpu.open(e, p.space, { priority: 2, user: true });
  const q = await m.run(open(bad));
  card.faults.hang = 1;
  let why = null;
  q.submit(job(bad.batch)).catch((x) => (why = x.message));
  await m.pass(12000, () => why !== null);
  t.check("it's told", /hung/.test(why ?? ""), why);
  await m.pass(2000);
  t.same("the GPU isn't lost", run.gpu.lost, null);
  t.same("its engine was reset", card.engines.all.rcs0.looked, false);
  // The simulator looks at all of the engine's registers again: GuC has set them as they were.
  const other = await m.run(open(good));
  await m.run(other.submit(job(good.batch)));
  t.same("another one's job is done", good.wrote(), 0xabcd0006);
  t.check("the screen goes on", lit(r));
});

test("gpu: an engine's reset that fails costs the GPU, not the screen", async (t) => {
  const r = await whole();
  const { m, card, run } = r;
  const e = run.engines.find((x) => x.name === "rcs0");
  const p = program(r, 5);
  const q = await m.run(run.gpu.open(e, p.space, { priority: 2, user: true }));
  Object.assign(card.faults, { hang: 1, engineResetFails: true });
  q.submit(job(p.batch)).catch(() => {});
  await m.pass(20000, () => run.gpu.lost !== null);
  t.check("it's given up", run.gpu.lost !== null);
  await m.pass(100);
  t.check("not a bus master", harmless(r));
  t.check("the screen goes on", lit(r));
});

test("gpu: writes that don't arrive, and a reset that doesn't end", async (t) => {
  const deaf = [0xb0c8, 0xe7cc, 0xb158, 0x8828, 0xb108, 0xb104, 0x4148];
  const a = await whole({ card: { faults: { deaf } } });
  t.check(
    "workarounds that don't stay",
    /nothing that's written stays/.test(a.stopped ?? ""),
    a.stopped,
  );
  t.check("the screen goes on", lit(a));
  const b = await whole();
  b.card.faults.resetStuck = true;
  const began = b.m.now;
  b.m.atOnce(() => b.driver.remove());
  t.check("remove() ends all the same", b.m.now - began < 50, b.m.now - began);
  t.check("not a bus master", harmless(b));
  t.check("a picture is there", b.card.display.picture() !== null);
});

test("gpu: what GuC doesn't keep of an engine is lost by its reset, and that's seen", async (t) => {
  const r = await whole();
  const { m, card, run } = r;
  const e = run.engines.find((x) => x.name === "rcs0");
  card.guc.ads.kept.set("rcs0", []);
  const [bad, good] = [program(r, 5), program(r, 6)];
  const o = { priority: 2, user: true };
  const q = await m.run(run.gpu.open(e, bad.space, o));
  card.faults.hang = 1;
  let over = false;
  q.submit(job(bad.batch)).catch(() => (over = true));
  await m.pass(12000, () => over);
  await m.pass(2000);
  m.expect(/rcs0 runs, and isn't set up as Linux has it: .*ROW_CHICKEN/);
  const other = await m.run(run.gpu.open(e, good.space, o));
  await m.run(other.submit(job(good.batch)));
  t.same("its job is done all the same", good.wrote(), 0xabcd0006);
});
