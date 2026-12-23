// The driver's core (registers.ts, look.ts, pcode.ts, gt.ts and arc.ts's
// steps) against the whole card. What it refuses, and each of its functions
// by itself, are coretest.mjs's.
import { makeFirmware } from "../guc.mjs";
import { boot, test } from "../rig.mjs";

/** A boot of the driver with these options, until its steps are done. */
async function drive(options, o = {}) {
  const rig = await boot({ options: { "arc.nolog": "off", ...options }, ...o });
  rig.driver = rig.arc["arc"].arcDriver.probe(rig.dev);
  if (o.then !== undefined) await o.then(rig);
  await rig.m.run(rig.driver.ready, 120000);
  await rig.m.pass(1);
  return rig;
}
const said = (m, like) => m.log.some((l) => like.test(l));
/** What the firmware had on the screen is on it. */
const firmwares = (card) =>
  card.display
    .picture()
    .pixels.every((v, i) => v === card.display.bootPixels[i]);
const MASTER = 4;

test("core: arc=look finds nothing wrong, and changes nothing", async (t) => {
  const { m, card, driver } = await drive({});
  t.check("all of it", said(m, /^arc: 06 ok/) && !said(m, /^arc: 07/));
  t.check("no stop", !said(m, /STOP/));
  t.check(
    "its status",
    /^Arc B580, 12 GB, 38 °C, memory 42 °C, asleep, 1920x1080 at 60 Hz$/.test(
      driver.status(),
    ),
    driver.status(),
  );
  m.atOnce(() => driver.remove());
  t.same("no adapter", m.adapters.length, 0);
  t.check("the firmware's picture", firmwares(card));
});

test("core: errors from before are cleared, and it goes on", async (t) => {
  const errors = { fatal: 4, nonfatal: 1, correctable: 1 };
  const looks = await drive({}, { card: { faults: { errors } } });
  t.check("look goes on", said(looks.m, /^arc: 06 ok/));
  t.check("and has them told", said(looks.m, /a fatal hardware error/));
  t.same("they stay", looks.card.faults.errors, errors);
  t.same("nothing was written", looks.card.writes, []);
  const { m, card } = await drive(
    { arc: "display" },
    { card: { faults: { errors } } },
  );
  t.check("they're logged", said(m, /from before, and cleared: a correct/));
  t.same("and gone", card.faults.errors, {});
  t.check("display goes on", said(m, /^arc: 15 ok/));
  const clean = await drive({ arc: "display" });
  t.check(
    "nothing is written to clear nothing",
    !said(clean.m, /w (DEV_ERR|GFX_MSTR)/),
  );
});

test("core: look says whether display could go on", async (t) => {
  t.check(
    "it can",
    said((await drive({})).m, /arc=display can take this display over/),
  );
  // PS_CTRL(A, 0): a scaler is on.
  const { m, card } = await drive(
    {},
    { card: { faults: { reads: { 0x68180: 0x80000000 } } } },
  );
  t.check(
    "or why not",
    said(m, /would leave this display alone: the picture is scaled/),
    m.log.filter((l) => /arc=display/.test(l)).join(),
  );
  t.check("and it's no stop", said(m, /^arc: 06 ok/) && !said(m, /STOP/));
  t.same("nothing was written", card.writes, []);
});

test("core: registers that Linux only writes may read as they like", async (t) => {
  // XEHPC_L3CLOS_MASK(3), CCS_MODE, and rcs0's RING_HWS_PGA.
  const { m, driver } = await drive(
    { arc: "gpu", log: "10" },
    {
      files: { "bmg_guc_70.bin": makeFirmware() },
      card: { faults: { reads: { 0xb1ac: 0, 0x14804: 0, 0x2080: 0 } } },
    },
  );
  t.check("told", said(m, /XEHPC_L3CLOS_MASK3 reads 0x0/), "the first");
  t.check("told", said(m, /CCS_MODE reads 0x00000000/), "the second");
  t.check("told", said(m, /RING_HWS_PGA.* reads 0x00000000/), "the third");
  t.check("all the way", said(m, /^arc: 36 ok/), driver.status());
});

test("core: eight cores to a group, as GuC's table says", async (t) => {
  // The first there is: 1, 1 as long as it's taken for four, and then 0, 5.
  const { m, card, arc, driver } = await drive(
    { arc: "gpu", "arc.until": "goldens", log: "10" },
    {
      files: { "bmg_guc_70.bin": makeFirmware() },
      card: { coresAGroup: 8, geometry: 0xfffe0, compute: 0xfffe0 },
    },
  );
  t.check("it's known", said(m, /8 cores to a group/));
  t.check("all goes on", said(m, /^arc: 31 ok/), driver.status());
  const { HALF_SLICE_CHICKEN7 } = arc["regs/index"];
  t.same(
    "where GuC is to read it",
    card.guc.ads.copies.get(HALF_SLICE_CHICKEN7.at),
    "0,5",
  );
});

test("core: a card whose own firmware failed is only looked at", async (t) => {
  const { m, driver } = await drive(
    { arc: "gpu" },
    { card: { faults: { errors: { nonfatal: 1 << 17 } } } },
  );
  t.check("look goes on", said(m, /^arc: 06 ok/));
  t.check("display isn't begun", !said(m, /^arc: 07/));
  t.check("and says why", /not begun: it had a nonfatal/.test(driver.status()));
});

test("core: the GT awake, its fuses and its workarounds, and all given back", async (t) => {
  const { m, card, dev, driver } = await drive(
    { arc: "gpu", "arc.until": "workarounds", log: "10" },
    { files: { "bmg_guc_70.bin": guc() } },
  );
  t.check("so far", said(m, /^arc: 25 ok/) && !said(m, /^arc: 26/));
  t.check("20 cores", said(m, /20 cores draw, 20 compute, 8 EUs in each/));
  t.check("they stay", said(m, /7 of 7 are as they should be/));
  t.check("both are awake", card.awake.gt && card.awake.render);
  t.same("no bus master", dev.pci.config.u16(4) & MASTER, 0);
  m.atOnce(() => driver.powerDown());
  await m.pass(20);
  t.check("both may sleep", !card.awake.gt && !card.awake.render);
  t.check("the firmware's picture", firmwares(card));
  t.check("the reset is logged", said(m, /GDRST 941c & 00000001 = 0 after/));
});

for (const [what, step, faults, like] of [
  ["a power controller that's busy", 18, { pcode: "busy" }, /isn't ready/],
  ["one that never answers", 18, { pcode: "never" }, /isn't ready/],
  ["one that answers an error", 18, { pcode: "error" }, /illegal command/],
  ["one that isn't done", 18, { pcode: "notReady" }, /isn't done yet/],
  ["a GT that doesn't wake", 19, { asleep: "gt" }, /FORCEWAKE_ACK_GT_MTL/],
  ["a render domain that doesn't", 19, { asleep: "render" }, /ACK_RENDER/],
  ["a semaphore that's never given", 21, { semaphoreStuck: true }, /semaphore/],
])
  test(`core: ${what}`, async (t) => {
    const { m, card, driver } = await drive(
      { arc: "gpu", log: "10" },
      { files: { "bmg_guc_70.bin": guc() }, card: { faults } },
    );
    const stop = m.log.filter((l) => / STOP: /.test(l)).at(-1) ?? "none";
    t.check("it stops there", stop.startsWith(`arc: ${step} STOP`), stop);
    t.check("and says why", like.test(stop), stop);
    t.check("the display goes on", /1920x1080/.test(driver.status()));
    await m.pass(20);
    t.check("the GT may sleep", !card.awake.gt && !card.awake.render);
    m.atOnce(() => driver.remove());
    await m.pass(40); // (from the next frame on)
    t.check("the firmware's picture", firmwares(card));
  });

// Whenever that is, nothing's written any more, and nothing hangs.
for (const ms of [0.05, 100, 200, 700, 1500])
  test(`core: a card that's gone after ${ms} ms`, async (t) => {
    const { m, driver } = await drive(
      { arc: "gpu", "arc.until": "workarounds", log: "10" },
      {
        files: { "bmg_guc_70.bin": guc() },
        then: ({ m, card }) => m.later(ms, () => card.vanish()),
      },
    );
    await m.pass(30000);
    m.atOnce(() => driver.remove());
    t.check("it ended", /ended/.test(driver.status()), driver.status());
    t.check(
      "it's known",
      said(m, /the card is gone|all ones/) || said(m, /^arc: 25 ok/),
      m.log.at(-1),
    );
  });

for (const ms of [0.05, 100, 200, 400, 700, 1000])
  test(`core: let go of after ${ms} ms`, async (t) => {
    let after = 0;
    const { m, card } = await drive(
      { arc: "gpu", "arc.until": "workarounds", log: "10" },
      {
        files: { "bmg_guc_70.bin": guc() },
        then: async ({ m, driver }) => {
          await m.pass(ms);
          m.atOnce(() => driver.remove());
          after = m.log.length;
        },
      },
    );
    await m.pass(30000);
    t.check("the firmware's picture", firmwares(card));
    t.check("both may sleep", !card.awake.gt && !card.awake.render);
    t.check(
      "no step more",
      !m.log.slice(after).some((l) => /^arc: \d/.test(l)),
      m.log.slice(after).join(" | "),
    );
  });

test("core: a log that isn't kept", async (t) => {
  const a = await drive({ arc: "display" }, { keeps: false });
  t.check("look goes on", said(a.m, /^arc: 06 ok/));
  t.check("a step that writes isn't begun", said(a.m, /^arc: 08 STOP.*nolog/));
  t.same("no adapter", a.m.adapters.length, 0);
  const b = await drive(
    { arc: "display", "arc.nolog": "on", "arc.until": "adapter" },
    { keeps: false },
  );
  t.check("but with arc.nolog=on", said(b.m, /^arc: 12 ok/));
  t.check("one adapter", b.m.adapters.length >= 1);
});

/** As much of GuC's file as the step `firmware` looks at (xe/abi/uc_fw_abi.h): never given to a card here. */
function guc() {
  const code = 0x1000;
  const key = 96;
  const f = new Uint8Array(128 + code + key * 4);
  const w = new Uint32Array(f.buffer);
  w[0] = 6;
  w[1] = 32 + key + 64 + 1;
  w[6] = w[1] + code / 4;
  w[7] = key;
  w[8] = 64;
  w[9] = 1;
  w[16] = (70 << 16) | (72 << 8) | 1;
  w[17] = (1 << 16) | (38 << 8) | 1;
  w[30] = 0x901000;
  return f;
}
