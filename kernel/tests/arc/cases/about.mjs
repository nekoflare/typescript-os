// What the driver says of the card for people (drivers/arc/about.ts), against
// the simulated one, whose fuses, table and sensors are the real one's.
import { boot, test } from "../rig.mjs";
import { GUC_FILE, makeFirmware } from "../guc.mjs";

const firmware = makeFirmware();
const GIB = 2 ** 30;

/** The driver, once all its steps are done; `run`: what they made. */
async function whole(arc, o = {}) {
  const rig = await boot({
    ...o,
    options: { arc },
    files: { [GUC_FILE]: firmware },
  });
  const { m, dev } = rig;
  const { start, readOptions, BODIES } = rig.arc.arc;
  let run = null;
  for (const name of ["pci", "native"]) {
    const body = BODIES[name];
    BODIES[name] = (r) => body((run = r));
  }
  const driver = start(
    dev,
    readOptions((n) => m.options[n]),
  );
  await m.pass(120000, () => m.over !== undefined);
  return { ...rig, driver, run };
}
/** By their names, with their units. */
const named = (list) =>
  Object.fromEntries(
    list.map(({ name, value, unit }) => [
      name,
      unit === undefined ? value : [value, unit],
    ]),
  );

test("about: what the card is", async (t) => {
  const r = await whole("gpu");
  const writes = r.card.writes.length;
  t.same("all of it", named(r.driver.facts()), {
    Architecture: "Xe2 (Battlemage)",
    "Xe-Cores": 20,
    "Vector Engines": 160,
    "Render Slices": 5,
    "Ray Tracing Units": 20,
    ROPs: 80,
    "L2 Cache": [18 * 2 ** 20, "B"],
    "Memory Size": [12 * GIB, "B"],
    "Memory Type": "GDDR6",
    "Bus Width": [192, "bit"],
    "Resizable BAR": "On",
    Firmware: `GuC ${r.run.guc.file.version.join(".")}`,
    "Graphics IP": "20.01 A0",
    "Media IP": "13.01 A1",
    "Display IP": "14.01 B0",
    "Threads per vector engine": 8,
    "Local memory per core": [160 * 1024, "B"],
    "Ray stacks per core": 2048,
    "Timestamp clock": [19200000, "Hz"],
  });
  r.driver.sensors();
  t.same("nothing was written for it", r.card.writes.length, writes);
  r.m.atOnce(() => r.driver.remove());
  t.same("nothing's said once it's let go of", r.driver.facts(), []);
  t.same("nor measured", r.driver.sensors(), []);
});

test("about: only what's known is said", async (t) => {
  const r = await whole("look");
  t.same("by reading alone", Object.keys(named(r.driver.facts())), [
    "Architecture",
    "Memory Size",
    "Resizable BAR",
    "Graphics IP",
    "Media IP",
    "Display IP",
  ]);
  t.same(
    "and measured",
    r.driver.sensors().map((s) => s.name),
    ["GPU Clock", "GPU Temperature", "Memory Temperature"],
  );
  t.same("nothing was written", r.card.writes, []);
  const cold = await whole("gpu", {
    card: { faults: { reads: { 0x138260: 0 } } },
  });
  const facts = named(cold.driver.facts());
  t.same(
    "a channel that says nothing: no width",
    facts["Bus Width"],
    undefined,
  );
  t.same("the type all the same", facts["Memory Type"], "GDDR6");
  const small = await whole("look", { card: { bar2Size: 256 * 2 ** 20 } });
  t.same("a small BAR", named(small.driver.facts())["Resizable BAR"], "Off");
});

test("about: what's measured", async (t) => {
  const r = await whole("gpu");
  const { m, card, run } = r;
  const { vram } = run.card;
  const now = named(r.driver.sensors());
  t.same("the temperatures", now["GPU Temperature"], [38, "°C"]);
  t.same("no load at first", now["GPU Load"], [null, "%"]);
  t.same("memory", now["Memory Used"], [vram.limit - vram.free, "B"]);
  t.same(
    "the highest clock",
    Math.round(r.driver.sensors()[0].most / 1e6),
    2850,
  );
  const block = vram.take(2 ** 20, 4096, "a case's");
  t.same(
    "a MiB more",
    named(r.driver.sensors())["Memory Used"][0] - now["Memory Used"][0],
    2 ** 20,
  );
  vram.give(block);

  /** The load while `f` runs; and that of the simulated engine that was the longest at something, by its contexts' clocks. */
  const during = async (f) => {
    const clocks = () =>
      [...card.guc.contexts.values()]
        .filter((c) => c.hw !== null)
        .map((c) => [c.id, c.engines[0], card.engines.clock(c)]);
    r.driver.sensors();
    const before = new Map(clocks().map(([id, , v]) => [id, v]));
    const began = m.now;
    await f();
    const all = {};
    for (const [id, engine, v] of clocks())
      all[engine] = (all[engine] ?? 0) + v - (before.get(id) ?? 0);
    const right =
      (Math.max(0, ...Object.values(all)) / 19200 / (m.now - began)) * 100;
    return [named(r.driver.sensors())["GPU Load"][0], right];
  };
  const [idle] = await during(() => m.pass(1000));
  t.same("nothing to do", idle, 0);
  // (Some milliseconds each.)
  const big = vram.take(2 ** 26, 4096, "a case's");
  const piece = { at: big.at, size: big.size, system: false };
  const fill = () => m.run(run.gpu.copier.fill(piece, 0));
  const [busy, right] = await during(async () => {
    for (let i = 0; i < 20; i++) await fill();
  });
  t.check("one after another", busy > 60 && busy <= 100, busy);
  // (The last one isn't known to be over at once, if its engine has it still.)
  t.check(
    "as the engine has it",
    Math.abs(busy - right) < 6,
    `${busy}, ${right}`,
  );
  const [some, is] = await during(async () => {
    for (let i = 0; i < 20; i++) {
      await fill();
      await m.pass(10);
    }
  });
  t.check("with pauses", some > 10 && some < 50, some);
  t.check("which don't count", Math.abs(some - is) < 2, `${some}, ${is}`);
  vram.give(big);
  const e = run.engines.find((x) => x.name === "rcs0");
  const other = await m.run(run.gpu.open(e, null, { priority: 2, user: true }));
  const [ended] = await during(async () => {
    await m.run(other.submit({ batch: null, ggtt: false, flushTlb: false }));
    await m.run(other.end());
  });
  t.check("a queue that ended counts", ended > 0, ended);
  await during(() => m.pass(10));
  await m.pass(60000);
  t.same(
    "after a while it begins anew",
    named(r.driver.sensors())["GPU Load"][0],
    null,
  );
});
