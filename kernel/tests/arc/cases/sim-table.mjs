// The driver's own table of registers (drivers/arc/regs/) against the
// simulated card's, which was made of Linux's sources by somebody else: a
// wrong offset, or a write the one allows and the other knows nothing of,
// shows without any step having come to it. And against Linux's sources
// themselves, where they're on this computer (LINUX=directory).
import fs from "fs";
import path from "path";
import { boot, test } from "../rig.mjs";

const hex = (v) => (v >>> 0).toString(16);

/**
 * Registers the driver's table lets be written in more bits than Linux
 * changes. That's no wrong write by itself, as the simulator looks at the
 * bits of each one; but the table wouldn't stop one. (Forcewake's are masked
 * ones by their two only values.) One that's new here is a failure.
 */
const WIDER = /^FORCEWAKE_(GT|RENDER)$/;

test("table: every register of the driver's is the card's, too", async (t) => {
  const { card, arc } = await boot();
  const { table } = arc["regs/index"];
  let n = 0;
  for (const r of table.values()) {
    const what = `${r.name} (${hex(r.at)})`;
    const c = card.regs.get(r.at);
    t.check(`${what} is there`, c !== undefined);
    if (c === undefined) continue;
    n++;
    if (r.wide)
      t.check(`${what}'s upper half is there`, card.regs.has(r.at + 4));
    if (r.write !== null && !r.drain && !WIDER.test(r.name)) {
      t.check(
        `${what}: bits it may change`,
        (r.bits & ~c.bits) >>> 0 === 0,
        `${hex(r.bits)}, and Linux changes ${hex(c.bits)}`,
      );
      t.same(`${what}: masked`, r.masked, c.masked);
    }
    t.same(`${what}: drained by`, r.drain, c.drain);
    t.same(`${what}: steered`, r.steered, c.steered !== null);
    // Needing more than it has to is no mistake: Linux wakes both.
    if (c.needs !== null)
      t.check(`${what} needs ${c.needs}`, r.needs !== "nothing", r.needs);
  }
  t.check("there are many", n > 500, n);
});

/** Linux's sources (v7.3), if there are any here. */
const linux = process.env.LINUX ?? "";
test("table: where Linux has them", async (t) => {
  const { arc } = await boot();
  const root = path.join(linux, "drivers/gpu/drm");
  // (Only the driver's authors have them: nothing's checked elsewhere.)
  if (linux === "" || !fs.existsSync(root)) return;
  const files = new Map();
  const wrong = [];
  const all = [...arc["regs/index"].table.values()];
  // What Linux adds to the number on the line: an engine's base; the south
  // display's for GMBUS; port TC1's place (the fourth of the ports, 100 each);
  // the upper half; class 3's of L3CLOS_MASK, 8 each.
  const added = [
    0, 0x2000, 0x22000, 0x3ee000, 0x1a000, 0x1c000, 0xc0000, 0x300, 4, 24,
  ];
  let looked = 0;
  for (const from of new Set(all.map((r) => r.from))) {
    const [, file, line] = from.match(/^(.*):(\d+)$/) ?? [];
    const full = path.join(
      root,
      (file ?? "").replace(/^display\//, "i915/display/"),
    );
    if (!files.has(full))
      files.set(
        full,
        fs.existsSync(full) ? fs.readFileSync(full, "utf8").split("\n") : [],
      );
    const said = files.get(full)[line - 1];
    const mine = all.filter((r) => r.from === from);
    if (said === undefined)
      wrong.push(`${mine[0].name}: ${from}: no such line`);
    const numbers = [...(said ?? "").matchAll(/0x([0-9a-f]+)/gi)].map((m) =>
      parseInt(m[1], 16),
    );
    // (A macro over several lines has its number on another.)
    if (numbers.length === 0) continue;
    looked++;
    const is = (at) =>
      numbers.some((n) => added.some((a) => n + a === at || n + a + 4 === at));
    if (!mine.some((r) => is(r.at)))
      wrong.push(`${mine[0].name} (${hex(mine[0].at)}): ${from}: ${said}`);
  }
  t.same("each is where its line says", wrong, []);
  t.check("most lines have a number", looked > 200, looked);
});
