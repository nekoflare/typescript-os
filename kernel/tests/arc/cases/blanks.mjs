// The display's vertical blanks (drivers/arc/display/blanks.ts), by its
// interrupts: with ones that come as they should, late, twice, never, or of
// others, and with a driver that has them off when nobody waits. Pictures
// are shown one after another whatever becomes of them.
import { Desk } from "../desk.mjs";
import { test } from "../rig.mjs";

const [IMR, IIR, IER] = [0x44404, 0x44408, 0x4440c];
const [CONTROL, MASTER] = [0x44200, 0x190008];
const LET = 1;

/** The whole driver, and a client of agent 0's with two pictures. */
async function pictures(o = {}) {
  const d = await Desk.boot(o);
  const { k } = d.agents.get(0);
  const { m, card } = d;
  const [g] = await m.run(k.gpus());
  const client = await m.run(k.openNative(g));
  const size = { width: 1920, height: 1080, stride: 7680 };
  const made = [];
  for (let i = 0; i < 2; i++)
    made.push((await m.run(client.make(7680 * 1080, "vram"))).buffer);
  const at = o.card?.pipe ?? 0;
  const pipe = card.display.pipes[at];
  let next = 0;
  return Object.assign(d, {
    ...{ client, made, pipe, shape: size },
    /** One of the pipe's registers. */
    of: (r) => r + at * 0x10,
    /** Shows the next picture: how long after it was on the screen that's heard of, ms; null if it never is. */
    async show() {
      const { flips } = card.display;
      let error;
      client.show(made[next++ % 2], size, [], (e) => (error = e));
      await m.pass(300, () => error !== undefined);
      if (error !== null) return null;
      const { at } = pipe.seen.findLast((s) => s.flips === flips + 1);
      return m.now - at;
    },
    /** So many, some time apart: the longest it took to hear of one. */
    async many(n, apart = 3) {
      let worst = 0;
      for (let i = 0; i < n; i++) {
        await m.pass((i * 1.7) % apart);
        worst = Math.max(worst, (await this.show()) ?? Infinity);
      }
      return worst;
    },
    said: (like) => m.log.filter((l) => like.test(l)).length,
  });
}
const sayings = (d) => d.m.log.filter((l) => /blanks:/.test(l)).join(" / ");

test("blanks: by interrupts, and only while somebody waits", async (t) => {
  const d = await pictures();
  const { m, card } = d;
  t.same("the log says so", d.said(/blanks: by interrupts, heard of/), 1);
  t.same("nobody waits: it's off", card.peek(IMR) & LET, LET);
  const { interruptsSent } = card;
  await m.pass(500);
  t.same("nothing interrupts", card.interruptsSent, interruptsSent);
  const worst = await d.many(40);
  t.check("heard of at once", worst < 0.1, worst);
  t.check("one each time, or two", card.interruptsSent - interruptsSent < 85);
  t.same("off again", card.peek(IMR) & LET, LET);
  t.same("nothing more is said", d.said(/blanks:/), 1);
  // What goes wrong is told as ever, and isn't lost among the blanks'.
  card.display.happened(d.pipe, 31);
  await d.many(5);
  await m.pass(2500);
  t.same("an underrun", d.said(/an underrun/), 1);
  // Whoever doesn't get its turn for a while hasn't missed anything.
  for (let i = 0; i < 12; i++) {
    const shown = d.show();
    m.every(() => m.advance(40), 1, false);
    t.check("held up", (await shown) !== null);
  }
  t.same("they're still on", card.peek(IER), LET);
  // The end.
  m.atOnce(() => d.driver.remove());
  t.same(
    "all off",
    [CONTROL, IER, MASTER].map((r) => card.peek(r)),
    [0, 0, 0],
  );
});

test("blanks: only the lit pipe's registers", async (t) => {
  const d = await pictures({ card: { pipe: 1 } });
  t.check("they come", (await d.many(10)) < 0.1);
  const wrote = new Set(d.card.writes.map(([at]) => at));
  t.same("pipe B's", d.card.peek(d.of(IER)), LET);
  for (const pipe of [0, 2, 3])
    for (const r of [IMR, IIR, IER])
      t.check(`none of ${pipe}'s`, !wrote.has(r + pipe * 0x10));
});

for (const [what, blanks] of [
  ["a little late", 0.4],
  ["twice", "twice"],
])
  test(`blanks: interrupts that come ${what}`, async (t) => {
    const d = await pictures({ card: { faults: { blanks } } });
    t.same("they're used", d.said(/blanks: by interrupts/), 1);
    const worst = await d.many(40);
    t.check("each is heard of", worst < 0.6, worst);
    t.same("and nothing's said", d.said(/blanks:/), 1);
    t.same("the engines' go on", d.said(/polls/), 0);
  });

for (const [what, blanks] of [
  ["never come", "never"],
  ["come too late", 3],
])
  test(`blanks: interrupts that ${what}`, async (t) => {
    const d = await pictures({ card: { faults: { blanks } } });
    const { card, m } = d;
    t.same("the log says so", d.said(/blanks: 0 of 5 .*looks for/), 1);
    t.same(
      "they're off",
      [CONTROL, IER].map((r) => card.peek(r)),
      [0, 0],
    );
    const worst = await d.many(20);
    t.check("it looks", worst < 0.3, worst);
    t.same("said once", d.said(/blanks:/), 1);
    // And if they only stop, or are late, one day.
    const e = await pictures();
    e.card.faults.blanks = blanks;
    const late = await e.many(20);
    t.check("a millisecond at the most", late < 1.3, late);
    t.same("said once, too", e.said(/blanks: .* in a row/), 1);
    t.same(
      "off",
      [CONTROL, IER].map((r) => e.card.peek(r)),
      [0, 0],
    );
    t.check("and it looks", (await e.many(10)) < 0.3);
    e.card.faults.blanks = null;
    t.same("nothing more is said", e.said(/blanks:/), 2);
    await m.pass(10);
    await e.m.pass(10);
  });

test("blanks: another's interrupts, which nobody acknowledges", async (t) => {
  const d = await pictures({ card: { faults: { displayOthers: 1 << 23 } } });
  t.same("not turned on", d.said(/blanks: .*aren't ours/), 1);
  t.check("it looks", (await d.many(10)) < 0.3);
  const e = await pictures();
  const { m, card } = e;
  t.check("they come", (await e.many(5)) < 0.1);
  card.faults.displayOthers = 1 << 20;
  const { interruptsSent } = card;
  t.check("each is heard of", (await e.many(20)) < 1.3);
  await m.pass(200);
  t.same("off", card.peek(CONTROL) & 0x80000000, 0);
  t.check("no storm", card.interruptsSent - interruptsSent < 5);
  t.same("said once", e.said(/blanks: .*isn't ours/), 1);
  t.same("the engines' go on", card.peek(MASTER) >>> 31, 1);
  // And ones that say they're the pipe's, which knows of nothing.
  const f = await pictures();
  t.check("they come", (await f.many(5)) < 0.1);
  f.card.display.raised = () => 1 << 16;
  t.check("each is heard of", (await f.many(20)) < 1.3);
  t.same("said once", f.said(/blanks: .*were nobody's/), 1);
  t.same("off", f.card.peek(IER), 0);
  t.same("the engines' go on", f.said(/they stay off, and it polls/), 0);
});

test("blanks: a mode is set while a picture waits", async (t) => {
  const d = await pictures({ options: { "arc.modes": "on" } });
  const { m, card, client, made, shape } = d;
  const { adapter } = m.adapters.at(-1);
  for (const [width, height] of [
    [1280, 720],
    [1920, 1080],
    [1280, 720],
  ]) {
    let error;
    client.show(made[0], shape, [], (e) => (error = e));
    await m.pass(0.5);
    const set = adapter.set({ width, height, bpp: 32 });
    t.check(`${width}x${height} is set`, (await m.run(set)) !== null);
    await m.pass(50);
    t.same("it's passed over", error, null);
    t.same("nobody waits", card.peek(IMR) & LET, LET);
    await m.pass(200);
  }
  Object.assign(shape, { width: 1280, height: 720 });
  t.same("nothing's wrong with the interrupts", card.peek(IER), LET);
  t.check("they come", (await d.many(20)) < 0.1, sayings(d));
  t.same("underruns", card.display.underrunsSeen, 0);
});
