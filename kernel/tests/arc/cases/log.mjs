// What the driver says when it's over (what's in large letters on the screen
// that's photographed), and how that screen is laid out (hw/logpage.ts).
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { boot, test } from "../rig.mjs";

async function drive(options, o = {}) {
  const rig = await boot({ options, ...o });
  rig.driver = rig.arc["arc"].arcDriver.probe(rig.dev);
  await rig.m.run(rig.driver.ready, 120000);
  await rig.m.pass(1);
  rig.m.atOnce(() => rig.driver.remove());
  return rig.m;
}

test("log: what came of it, in a sentence", async (t) => {
  let m = await drive({ log: "10" });
  t.same("look", m.over, "look: done, and all as expected");
  t.same("it's the last line then", m.log.includes(`arc: ${m.over}`), true);
  m = await drive(
    { log: "10" },
    { card: { faults: { errors: { fatal: 1 } } } },
  );
  t.check("with errors", /^look: done/.test(m.over), m.over);
  m = await drive({ log: "10", arc: "display", "arc.until": "flip" });
  t.same(
    "until",
    m.over,
    "done up to the step flip, as arc.until wants, and all as expected",
  );
});

test("log: a step that writes isn't begun without its line, and says why", async (t) => {
  const m = await drive({ log: "10", arc: "display" }, { keeps: false });
  t.check(
    "where it stopped",
    /^STOPPED at step 8, underruns: the log isn't on the disk \(it takes too long\)/.test(
      m.over,
    ),
    m.over,
  );
});

test("log: the page", async (t) => {
  const { fold, page } = await import(
    `data:text/javascript,${encodeURIComponent(stripTypeScriptTypes(readFileSync(new URL("../../../src/hw/logpage.ts", import.meta.url), "utf8")))}`
  );
  t.same(
    "folded",
    fold("a".repeat(100), 60)
      .map((l) => l.length)
      .join(),
    "60,52",
  );
  const high = (size) => Math.round(size * 1.17);
  for (const n of [0, 1, 40, 125, 150, 400, 5000])
    for (const [w, h] of [
      [1920, 960],
      [1280, 700],
      [800, 500],
      [320, 100],
    ]) {
      const lines = Array.from({ length: n }, (_, i) => `line ${i} `);
      const p = page(lines, w, h, high);
      const columns = Math.round(w / p.wide);
      const what = `${n} lines on ${w}x${h}`;
      t.check(`${what} fit`, p.lines.length <= p.rows * columns);
      t.check(`${what} by height`, p.rows * high(p.size) <= h);
      if (n === 0) continue;
      t.same(`${what}: the first`, p.lines[0], lines[0]);
      t.same(`${what}: the last`, p.lines.at(-1), lines.at(-1));
      const out = p.lines.find((l) => /left out/.test(l));
      const missing = n - p.lines.length + (out === undefined ? 0 : 1);
      t.same(
        `${what}: what's missing`,
        Number(/\d+/.exec(out ?? "0")[0]),
        missing,
      );
    }
  // A photograph of arc=look: all of it there, at a size that can be read.
  t.check(
    "look's 130 lines",
    page(Array(130).fill("x"), 1920, 940, high).lines.length === 130,
  );
});
