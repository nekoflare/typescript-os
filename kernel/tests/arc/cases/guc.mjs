// The driver's steps `firmware`, `guc-first`, `guc` and `slpc` against the
// whole card, whose GuC (../guc.mjs) isn't the one guctest.mjs has: what one
// author took wrong of Linux, the other may not have.
import { makeFirmware } from "../guc.mjs";
import { boot, test } from "../rig.mjs";

const FILE = makeFirmware();

/** A boot of the driver until that step, or until it stops. */
async function drive(until, o = {}) {
  const rig = await boot({
    options: { arc: "gpu", "arc.until": until, log: "10", ...o.options },
    files: { "bmg_guc_70.bin": o.file === undefined ? FILE : o.file },
    card: { faults: o.faults },
  });
  const { m, card, arc, dev } = rig;
  rig.driver = arc["arc"].arcDriver.probe(dev);
  o.then?.(card, m);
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
const ok = (t, rig, name) =>
  t.check(name, /^arc: \d+ ok/.test(rig.end(name)), rig.end(name));
const stops = (t, rig, name, why) =>
  t.check(
    name,
    /STOP/.test(rig.end(name)) && why.test(rig.end(name)),
    rig.end(name),
  );
/** Whoever stops goes back, or keeps what works: a picture is there either way. */
const seen = (t, { card }) =>
  t.check(
    "there's a picture",
    card.display.picture().pixels.some((v) => v !== 0),
  );

test("guc: both loads, and clocks", async (t) => {
  const rig = await drive("slpc", { options: { "arc.slpc": "on" } });
  for (const s of ["firmware", "guc-first", "guc", "slpc"]) ok(t, rig, s);
  const { guc } = rig.card;
  t.same("two loads", guc.loads, 2);
  t.check("it runs", guc.running);
  t.same(
    "engines",
    guc.ads.list.map((e) => `${e.name}:${e.logical}`),
    ["rcs0:0", "bcs0:0", "bcs8:1", "ccs0:0", "ccs1:1"],
  );
  t.same("opt-ins", [...guc.optIns], [0x4001, 0x4003]);
  t.same("clocks, 50/3 MHz", [guc.slpc.least, guc.slpc.most], [72, 156]);
  t.check("no bus master", (rig.dev.pci.config.u16(4) & 4) === 0);
  seen(t, rig);
});

test("guc: without clocks", async (t) => {
  const rig = await drive("guc");
  ok(t, rig, "guc");
  t.same("features", rig.card.guc.features, 0x10);
  t.check("no SLPC", rig.card.guc.slpc === null);
});

for (const [what, file, why] of [
  ["no file", null, /make firmware/],
  ["half a file", FILE.subarray(0, 200000), /cut short/],
  [
    "an old one",
    makeFirmware({ version: (70 << 16) | (44 << 8) | 1 }),
    /70\.44\.1/,
  ],
])
  test(`guc: ${what}`, async (t) => {
    const rig = await drive("guc", { file });
    stops(t, rig, "firmware", why);
    t.same("nothing's loaded", rig.card.guc.loads, 0);
    seen(t, rig);
  });

test("guc: a file that isn't Intel's", async (t) => {
  const file = FILE.slice();
  file[5000] ^= 1;
  const rig = await drive("guc", {
    file,
    then: (card) => (card.guc.genuine = FILE),
  });
  stops(t, rig, "guc-first", /signature's wrong \(0x50\)/);
  t.check("it's dumped", rig.said(/GUC_STATUS 400000a0/));
  seen(t, rig);
});

for (const [what, faults, why] of [
  ["a DMA that doesn't end", { dmaStuck: true }, /DMA_CTRL/],
  ["an exception", { gucRefuses: { kernel: 0x70 } }, /exception \(0x70\)/],
  [
    "a boot ROM without a key",
    { gucRefuses: { bootrom: 0x13 } },
    /no key for it/,
  ],
  ["one that says nothing", { gucDeaf: true }, /VF_SW_FLAG/],
  ["no table", { ctFails: { action: 0x4100, error: 0x201 } }, /no such table/],
])
  test(`guc: ${what}`, async (t) => {
    const rig = await drive("guc", { faults });
    stops(t, rig, "guc-first", why);
    t.check("it's dumped", rig.said(/GuC, as it is/));
    t.same("one load", rig.card.guc.loads, 1);
    seen(t, rig);
  });

test("guc: busy, and later", async (t) => {
  const rig = await drive("guc", { faults: { gucBusy: 2, gucRetry: 3 } });
  ok(t, rig, "guc");
  t.same(
    "all of them",
    [rig.card.faults.gucBusy, rig.card.faults.gucRetry],
    [0, 0],
  );
});

for (const [what, faults, why] of [
  ["rings it never reads", { ctStuck: true }, /doesn't answer 550e/],
  ["a ring whose state is damaged", { ctBroken: 2 }, /status 00000002/],
  [
    "an opt-in it refuses",
    { ctFails: { action: 0x550e, error: 0x105 } },
    /unknown key/,
  ],
  [
    "a TLB that doesn't forget",
    { ctLost: { action: 0x7001 } },
    /doesn't forget/,
  ],
])
  test(`guc: ${what}`, async (t) => {
    const rig = await drive("guc", { faults });
    stops(t, rig, "guc", why);
    t.check("it's dumped", rig.said(/GuC, as it is/) && rig.said(/ring to it/));
    seen(t, rig);
  });

test("guc: SLPC that's refused", async (t) => {
  const rig = await drive("slpc", {
    options: { "arc.slpc": "on" },
    faults: { ctFails: { action: 0x3003, error: 0x20 } },
  });
  stops(t, rig, "slpc", /not supported.*runs without it/);
  t.same(
    "loaded again without it",
    [rig.card.guc.loads, rig.card.guc.features, rig.card.guc.running],
    [3, 0x10, true],
  );
});

test("guc: answers that come late", async (t) => {
  const rig = await drive("slpc", {
    options: { "arc.slpc": "on" },
    faults: { ctLate: 300 },
  });
  ok(t, rig, "guc");
  ok(t, rig, "slpc");
});

test("guc: the card goes while it loads", async (t) => {
  const rig = await drive("guc", {
    then: (card, m) => {
      const { guc } = card;
      const load = guc.load.bind(guc);
      guc.load = (v) => (load(v), m.later(4, () => (card.faults.goneAt = 0)));
    },
  });
  stops(t, rig, "guc-first", /gone/);
});
