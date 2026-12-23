// `arc=look`, against the simulated card: nothing but reads.
import { boot, caseLog, test } from "../rig.mjs";

async function look(o) {
  const rig = await boot(o);
  const { m, card, arc, dev } = rig;
  const log = caseLog(m);
  const { lookAtPci, isAlive, lookAtMemory, health } = arc.look;
  const { bar0, bar2 } = await m.run(lookAtPci(dev, log));
  const regs = arc.registers.openRegisters(bar0, "look", log);
  const alive = isAlive(regs, log);
  const memory = lookAtMemory(regs, log, bar2);
  const { lookAtDisplay, provePicture, refusal } = arc["display/state"];
  const state = lookAtDisplay(regs, log);
  const picture = provePicture(state, bar0, bar2, rig.screen, dev.path(), log);
  return {
    ...rig,
    log,
    regs,
    alive,
    memory,
    state,
    picture,
    refusal: refusal(state),
    health: health(regs),
    writes: card.writes,
  };
}

test("look: a card as it should be", async (t) => {
  const r = await look();
  t.same("no errors", r.alive.errors, null);
  t.same("memory", r.memory, {
    vram: 0x300000000,
    gsm: 0x2fd000000,
    dsm: 0x2fd800000,
    wopcm: 8 << 20,
  });
  t.same(
    "the port",
    [r.state.pipe, r.state.port, r.state.protocol],
    [0, "TC3", "hdmi"],
  );
  t.check(
    "the clock",
    Math.abs(r.state.timing.clock - 148500) < 1500,
    r.state.timing.clock,
  );
  t.same("CDCLK", r.state.cdclk, 652800);
  t.same("it can be taken over", r.refusal, null);
  t.same(
    "the picture",
    [r.picture.vram, r.picture.width, r.picture.size],
    [0, 1920, 1920 * 1080 * 4],
  );
  t.check(
    "health",
    /38 °C/.test(r.health) && /asleep/.test(r.health),
    r.health,
  );
  t.same("nothing was written", r.writes, []);
});

test("look: errors from before are told, and stay", async (t) => {
  for (const [errors, ofFirmware] of [
    [{ fatal: 2, correctable: 1 }, false],
    [{ nonfatal: 1 << 17 }, true],
  ]) {
    const r = await look({ card: { faults: { errors } } });
    t.check(
      "the firmware's only",
      ofFirmware ? /power off/.test(r.alive.errors) : r.alive.errors === null,
      r.alive.errors,
    );
    t.same("they're there", r.card.faults.errors, errors);
    t.same("nothing was written", r.writes, []);
  }
});

test("look: another pipe, port and place", async (t) => {
  const r = await look({
    card: { pipe: 1, port: 0, pictureVram: 0x4000000, pictureGgtt: 0x100000 },
  });
  t.same(
    "where",
    [r.state.pipe, r.state.port, r.picture.vram, r.picture.surface],
    [1, "TC1", 0x4000000, 0x100000],
  );
});

test("look: what stops it", async (t) => {
  const stops = (what, o, like) => t.throws(what, () => look(o), like);
  await stops("gone", { card: { faults: { goneAt: 0 } } }, /all ones/);
  await stops(
    "BAR 2 too small",
    { card: { bar2Size: 256 << 20 } },
    /resizable/,
  );
  await stops(
    "no memory",
    { card: { faults: { reads: { 0x101010: 0 } } } },
    /video memory/,
  );
  await stops(
    "another version",
    { card: { faults: { reads: { 0xd8c: 0x05010000 } } } },
    /should be graphics/,
  );
});
