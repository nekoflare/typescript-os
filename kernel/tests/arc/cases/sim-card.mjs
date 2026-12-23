// The simulated card by itself: Linux's own sequences go through, and what's
// wrong is found.
import { boot, mapped, test } from "../rig.mjs";

const io = (rig) => {
  const base = mapped(rig);
  return {
    r: (at) => rig.m.physRead(base + at, 32),
    w: (at, v) => rig.m.physWrite(base + at, 32, v >>> 0),
  };
};

test("sim: what the card is", async (t) => {
  const rig = await boot();
  const { r } = io(rig);
  t.same("GMD_ID", r(0xd8c), 0x05004000);
  t.same("media", r(0x380d8c), 0x03404001);
  t.same("display", r(0x510a0), 0x03804004);
  t.same("memory", r(0x1083a0), 12 << 8);
  const p = rig.card.display.picture();
  t.check(
    "the firmware's picture is seen",
    p.pixels.every((v, i) => v === rig.card.display.bootPixels[i]),
  );
});

test("sim: what's forbidden, unknown or asleep", async () => {
  const rig = await boot();
  const { r, w } = io(rig);
  const { m } = rig;
  m.expect(/FORBIDDEN.*GU_CNTL /);
  w(0x101010, 0x80000080);
  m.expect(/FORBIDDEN.*PMDEMAND_0/);
  w(0x45230, 0);
  m.expect(/isn't known here/);
  w(0x102080, 1);
  m.expect(/isn't known here/);
  r(0x102080);
  m.expect(/may sleep/);
  r(0x9118);
  m.expect(/Linux only reads/);
  w(0x138320, 0);
  m.expect(/Linux never does that/);
  w(0x138124, 0x80000005);
});
