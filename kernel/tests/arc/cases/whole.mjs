// The driver as a boot has it, whichever option it's given: started and
// stopped, twice on the same card (as when it's let go of and probed again,
// and as after a warm restart, which leaves the card as it was), and with
// each fault the simulated card can have. Whatever happens, there's a
// picture, the card is off the bus when it's over, and nothing is written
// after that.
import { boot, load, test } from "../rig.mjs";
import { NO_FAULTS } from "../card.mjs";
import { GUC_FILE, makeFirmware } from "../guc.mjs";

const files = { [GUC_FILE]: makeFirmware() };
const MASTER = 4;
const HOUR = 3600000;

/** The driver probed as agent 0 has it done, and its steps over: null if it declines. */
async function begin({ m, arc, dev }, ms = 300000) {
  const { arcDriver } = arc["arc"];
  if (arcDriver.accepts(dev) === false) return null;
  const from = m.log.length;
  const inst = arcDriver.probe(dev);
  await m.run(inst.ready, ms);
  // (`gpu`'s go on after `ready`.)
  await m.pass(ms, () => /step /.test(inst.status()) === false);
  await m.pass(100);
  return { inst, log: m.log.slice(from) };
}
const last = (log) => log.findLast((l) => /^arc: \d+ (ok|STOP)/.test(l)) ?? "";
const picture = (card) => card.display.picture();

/** It's let go of (or the power goes): done before that returns, and nothing after. */
async function end(t, what, { m, card, dev }, inst, how) {
  m.atOnce(() => inst[how]());
  t.same(`${what}: off the bus`, card.command & MASTER, 0);
  t.check(`${what}: there's a picture`, picture(card) !== null);
  t.same(`${what}: no interrupts`, card.peek(0x190008) >>> 31, 0);
  t.same(`${what}: no writes for the panic screen`, m.panicWrites.length, 0);
  const n = card.writes.length;
  // Again, and what still asks of it: none of it may do anything.
  m.atOnce(() => inst.remove());
  m.atOnce(() => inst.powerDown());
  t.check(`${what}: it still says how it is`, /ended/.test(inst.status()));
  await m.pass(HOUR / 60);
  t.same(`${what}: nothing's written after`, card.writes.length, n);
  for (const l of dev.lines.splice(0)) l.free();
}

const LEVELS = [
  ["nothing given", {}, "06 ok"],
  ["arc=off", { arc: "off" }, null],
  ["arc=look", { arc: "look" }, "06 ok"],
  ["arc=display", { arc: "display" }, "15 ok"],
  ["arc=display, modes", { arc: "display", "arc.modes": "on" }, "16 ok"],
  ["arc=gpu", { arc: "gpu" }, "36 ok"],
  [
    "arc=gpu, and all else",
    { arc: "gpu", "arc.modes": "on", "arc.slpc": "on" },
    "36 ok",
  ],
  ["arc=gpu, log=5", { arc: "gpu", log: "5" }, "36 ok"],
  ["arc=nonsense", { arc: "everything" }, "06 ok"],
];
for (const [name, options, to] of LEVELS)
  test(`whole: ${name}, twice`, async (t) => {
    // (`gpu` takes seconds each time: it ends the one way, and then the other.)
    const both = [
      ["remove", "powerDown"],
      ["powerDown", "remove"],
    ];
    for (const hows of options.arc === "gpu" ? both.slice(0, 1) : both) {
      let rig = await boot({ options, files });
      const { m, card } = rig;
      const times = ["first", "again", "after a warm restart"];
      for (const [i, time] of times.entries()) {
        const how = hows[i % 2];
        if (time === "after a warm restart") {
          // The kernel is a new one, and knows nothing of what was; the card
          // is as it was left.
          rig = { ...rig, arc: await load(m) };
          m.adapters = [];
        }
        const what = `${how}, ${time}`;
        const r = await begin(rig);
        if (to === null) {
          t.same(`${what}: it declines`, r, null);
          t.same(`${what}: and nothing's written`, card.writes.length, 0);
          continue;
        }
        t.check(
          `${what}: as far as it goes`,
          last(r.log).startsWith(`arc: ${to}`),
          last(r.log),
        );
        t.same(
          `${what}: nothing stopped it`,
          r.log.filter((l) => /STOP/.test(l)),
          [],
        );
        if (to === "06 ok")
          t.same(`${what}: only looks`, card.writes.length, 0);
        await end(t, what, rig, r.inst, how);
      }
    }
  });

/** Values for each fault, where on or off isn't all there is. */
const FAULTS = {
  goneAt: [0, 5, 50, 300, 1500, 4000, 11000],
  asleep: ["gt", "render"],
  semaphoreStuck: [true],
  pcode: ["busy", "never", "error", "notReady"],
  errors: [
    { correctable: 1 },
    { nonfatal: 1 },
    { fatal: 1 },
    { nonfatal: 1 << 17 },
  ],
  reads: [
    { 0xd8c: 0 },
    { 0x100080: 0 },
    { 0x1080c0: 0 },
    { 0x7019c: 0x12345000 },
  ],
  resetStuck: [true],
  flushStuck: [true],
  deaf: [[0xb0c8], [0x7019c], [0x45404], [0x190010], [0xb404]],
  gucRefuses: [{ bootrom: 0x50 }, { kernel: 0x71 }, { auth: 2 }],
  dmaStuck: [true],
  gucDeaf: [true],
  gucBusy: [3, 1000000],
  gucRetry: [3, 1000000],
  ctStuck: [true],
  ctLate: [50, 5000],
  ctLost: [
    { action: 0x7000 },
    { action: 0x4508 },
    { action: 0x1000 },
    { action: 0x3003 },
  ],
  ctFails: [
    { action: 0x7000, error: 5 },
    { action: 0x4508, error: 5 },
    { action: 0x3003, error: 5 },
  ],
  ctBroken: [1, 2, 4],
  hang: [1, 5, 1000],
  engineResetFails: [true],
  noInterrupts: [true],
  dmaLost: [true],
  badCopy: [true],
  noMonitor: [true],
  gmbusStuck: [true],
  badEdid: [true],
  flipStuck: [true],
  surfLiveOdd: [true],
  underruns: [true],
  phyDeaf: [true],
  pllStuck: [true],
  pipeStuck: [true],
  linkQuiet: [true],
  demandStuck: [true],
  blanks: ["never", "twice", 0.4, 3],
  displayOthers: [1 << 20, 1 << 23],
};
test("whole: every fault is in the list", (t) =>
  t.same(
    "the card's",
    Object.keys(NO_FAULTS).sort(),
    Object.keys(FAULTS).sort(),
  ));

const ALL = { arc: "gpu", "arc.modes": "on", "arc.slpc": "on" };
for (const [fault, values] of Object.entries(FAULTS))
  test(`whole: with a fault: ${fault}`, async (t) => {
    for (const [i, value] of values.entries()) {
      const how = i % 2 === 0 ? "remove" : "powerDown";
      const what = `${JSON.stringify(value)}, ${how}`;
      const rig = await boot({
        options: ALL,
        files,
        card: { faults: { [fault]: value } },
      });
      const { m, card } = rig;
      // (A tuning of the L2's that doesn't stay is logged, and no reason to stop.)
      if (fault === "deaf")
        m.expect(/isn't set up as Linux has it: LSN_VC_REG2/, true);
      const r = await begin(rig);
      const stopped = r.log.filter((l) => /STOP/.test(l));
      const over = last(r.log).startsWith("arc: 36 ok");
      t.check(
        `${what}: it says why it stopped, or goes all the way`,
        over || stopped.length > 0,
        last(r.log),
      );
      t.check(
        `${what}: its status`,
        r.inst.status().startsWith("Arc B580"),
        r.inst.status(),
      );
      if (fault === "goneAt") {
        t.check(
          `${what}: it knows`,
          stopped.length > 0 || value > 1500,
          last(r.log),
        );
        m.atOnce(() => r.inst.remove());
        continue;
      }
      t.check(`${what}: there's a picture`, picture(card) !== null);
      if (!over) t.same(`${what}: off the bus`, card.command & MASTER, 0);
      await end(t, what, rig, r.inst, how);
    }
  });

test("whole: stopped in the middle of each step", async (t) => {
  const steps = 36;
  for (let n = 1; n <= steps; n++) {
    const rig = await boot({ options: { ...ALL, log: "5" }, files });
    const { m, arc, dev } = rig;
    const inst = arc["arc"].arcDriver.probe(dev);
    const begun = new RegExp(`^arc: ${String(n).padStart(2, "0")} [a-z]`);
    await m.pass(300000, () => m.log.some((l) => begun.test(l)));
    const what = m.log.find((l) => begun.test(l));
    t.check(`step ${n} is begun`, what !== undefined);
    // (The log is on the disk after half a millisecond; the rest is the step's.)
    await m.pass(0.6 + (n % 4) * 0.7);
    await end(t, `in ${what}`, rig, inst, n % 2 === 0 ? "remove" : "powerDown");
  }
});
