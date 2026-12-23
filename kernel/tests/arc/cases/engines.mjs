// The driver's steps from `engines` to `native` against the whole card, whose
// GuC and engines (../guc.mjs, ../engines.mjs) aren't the ones enginetest.mjs
// has: what one author took wrong of Linux, the other may not have. And each
// step's faults: it has to stop there, say why, leave a picture, and have the
// card off the bus.
import { makeFirmware } from "../guc.mjs";
import { boot, test } from "../rig.mjs";

const FILE = makeFirmware();

/** A boot of the driver until that step, or until it stops. `at`: [step, f]: f(card) as that step begins. */
async function drive(until, o = {}) {
  const rig = await boot({
    options: { arc: "gpu", "arc.until": until, log: "10", ...o.options },
    files: { "bmg_guc_70.bin": FILE },
    card: o.card,
  });
  const { m, card, arc, dev } = rig;
  if (o.at !== undefined) {
    const line = m.line.bind(m);
    m.line = (s) => {
      line(s);
      if (new RegExp(`^arc: \\d+ ${o.at[0]}$`).test(s)) o.at[1](card, m);
    };
  }
  rig.driver = arc["arc"].arcDriver.probe(dev);
  await m.run(rig.driver.ready, 300000);
  await m.pass(1);
  rig.said = (like) => m.log.some((l) => like.test(l));
  /** The step's end: "ok", or why it stopped. */
  rig.end = (name) => {
    const n = m.log
      .map((l) => l.match(/^arc: (\d+) (\S+)$/))
      .find((x) => x?.[2] === name)?.[1];
    return (
      m.log.find(
        (l) => n !== undefined && new RegExp(`^arc: ${n} (ok|STOP)`).test(l),
      ) ?? "it wasn't begun"
    );
  };
  return rig;
}
const STEPS = [
  "engines",
  "guc-first",
  "guc",
  "empty",
  "dma",
  "goldens",
  "copies",
  "render",
  "interrupts",
  "native",
];
const picture = (card) => card.display.picture().pixels.some((v) => v !== 0);
/** It stopped at that step, for that reason, and what works goes on. */
function stops(t, { card, end }, name, why) {
  t.check(name, /STOP/.test(end(name)) && why.test(end(name)), end(name));
  t.check("there's a picture", picture(card));
  t.same("the card is off the bus", card.command & 4, 0);
}

test("engines: every step", async (t) => {
  const rig = await drive("native");
  for (const s of STEPS)
    t.check(s, /^arc: \d+ ok/.test(rig.end(s)), rig.end(s));
  t.check("strides as they're taken", !rig.said(/other way round/));
  t.check("interrupts come", rig.said(/ok: they come/));
  // Its end waits for nothing.
  rig.m.atOnce(() => rig.driver.remove());
  t.same("off the bus", rig.card.command & 4, 0);
  t.check("there's a picture", picture(rig.card));
  const n = rig.card.writes.length;
  await rig.m.pass(10000);
  t.same("nothing's written after", rig.card.writes.length, n);
});

test("engines: the power goes in the middle of a step", async (t) => {
  for (const step of ["empty", "copies"]) {
    const rig = await boot({
      options: { arc: "gpu", log: "10" },
      files: { "bmg_guc_70.bin": FILE },
    });
    const { m, card, arc, dev } = rig;
    const driver = arc["arc"].arcDriver.probe(dev);
    const begun = () => m.log.some((l) => new RegExp(` ${step}$`).test(l));
    await m.pass(300000, begun);
    t.check(`${step} is begun`, begun());
    await m.pass(3);
    m.atOnce(() => driver.powerDown());
    t.same("off the bus", card.command & 4, 0);
    t.check("there's a picture", picture(card));
    const n = card.writes.length;
    await m.pass(10000);
    t.same("nothing's written after", card.writes.length, n);
  }
});

test("engines: a job that hangs, in each step", async (t) => {
  // (Of batches: `empty` has none.)
  for (const step of ["dma", "goldens", "copies", "render"]) {
    const rig = await drive("native", {
      at: [step, (card) => (card.faults.hang = 1)],
    });
    stops(t, rig, step, /./);
    t.check(
      "the log says how the engine was",
      rig.said(/bus master (on|off)/) && rig.said(/RING_HEAD/),
    );
  }
});

test("engines: the machine's memory isn't reached", async (t) => {
  const rig = await drive("native", { card: { faults: { dmaLost: true } } });
  stops(t, rig, "dma", /isn't a bus master any more/);
});

test("engines: copies that are wrong", async (t) => {
  const rig = await drive("native", { card: { faults: { badCopy: true } } });
  stops(t, rig, "copies", /, and not /);
});

test("engines: no interrupts", async (t) => {
  const rig = await drive("native", {
    card: { faults: { noInterrupts: true } },
  });
  t.check(
    "it goes on polling",
    rig.said(/none came: it goes on polling/),
    rig.end("interrupts"),
  );
  t.check("to the last step", /ok/.test(rig.end("native")));
});

test("engines: fewer cores and engines", async (t) => {
  for (const card of [
    { geometry: 0xff0ff, compute: 0xff0ff, ccsMask: 1 },
    { geometry: 0xffff0, compute: 0xffff0, ccsMask: 0 },
  ]) {
    const rig = await drive("native", { card });
    t.check(
      JSON.stringify(card),
      /ok/.test(rig.end("native")),
      rig.end("native"),
    );
  }
});
