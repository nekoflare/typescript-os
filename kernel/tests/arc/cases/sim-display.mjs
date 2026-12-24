// The simulated card's display by itself: a flip, a pointer, the EDID and a
// whole mode set as Linux does them go through; each step left out, or done
// too early, is found.
import { boot, mapped, test } from "../rig.mjs";
import { WORDS_148500 } from "../display.mjs";

const bit = (n) => 2 ** n;
const MIB = 1024 * 1024;

/** Plain ways to the card, and what of Linux's sequences several cases need. */
async function display(o) {
  const rig = await boot(o);
  const { m, card } = rig;
  const base = mapped(rig);
  const r = (at) => m.physRead(base + at, 32);
  const w = (at, v) => m.physWrite(base + at, 32, v >>> 0);
  const rmw = (at, clear, set) => w(at, (r(at) & ~clear) | set);
  const spin = (at, mask, value, ms) => {
    for (const end = m.now + ms; ;) {
      if (((r(at) & mask) ^ value) >>> 0 === 0) return true;
      if (m.now > end) return false;
    }
  };
  const post = () => (m.fence(), w(0x1901f8, 0));
  /** `pages` of video memory from `vram` on in the GGTT at `at`. */
  const map = (at, vram, bytes) => {
    for (let i = 0; i < bytes / 4096; i++) {
      if (i % 1024 === 0) w(0xd8c, 0);
      m.physWrite64(
        base + 0x800000 + (at / 4096 + i) * 8,
        vram + i * 4096 + 3,
        0,
      );
    }
    w(0xd8c, 0);
  };
  return { ...rig, r, w, rmw, spin, post, map, d: card.display };
}
const WIDTH = 1920;
const SIZE = Math.ceil((WIDTH * 4 * 1080) / 4096) * 4096;
/** A surface of one color, posted and mapped. */
function surface(x, color, vram = 64 * MIB, at = 16 * MIB) {
  const bytes = x.m.deviceMemory(x.card.bar2 + vram, SIZE);
  new Uint32Array(bytes.buffer, bytes.byteOffset, SIZE / 4).fill(color);
  x.post();
  x.map(at, vram, SIZE);
  return at;
}

test("sim: a flip, at the vblank and not before", async (t) => {
  const x = await display();
  const at = surface(x, 0x123456);
  await x.m.pass(1);
  x.w(0x7019c, at);
  t.same("not yet", x.r(0x701ac), 0);
  await x.m.pass(17);
  t.same("then", x.r(0x701ac), at);
  t.check(
    "it's seen",
    x.d.picture().pixels.every((v) => v === 0x123456),
  );
  const n = x.r(0x70040);
  await x.m.pass(1000);
  t.same("60 frames a second", x.r(0x70040) - n, 60);
});

test("sim: a surface that isn't there, isn't drained, or goes while it's shown", async (t) => {
  const x = await display();
  const { m, card } = x;
  const at = surface(x, 1);
  m.expect(/scans the GGTT .* nothing is there/);
  // (A plane's fault, and nothing else: the other bits are the firmware's.)
  x.w(0x44404, (x.r(0x44404) & ~0x80) >>> 0);
  x.w(0x7019c, at + SIZE);
  await m.pass(17);
  t.same("its fault is told", x.r(0x44408) & 0x80, 0x80);
  x.w(0x7019c, at);
  await m.pass(17);
  m.expect(/is changed while plane 1 of pipe A scans it out/);
  m.physWrite64(card.bar0 + 0x800000 + (at / 4096) * 8, 0, 0);
  m.expect(/the firmware's picture is there/);
  m.physWrite64(card.bar0 + 0x800000, 0, 0);
  m.expect(/half of a GGTT entry/);
  x.w(0x800000 + 0x2000 * 8, 3);
});

test("sim: what isn't posted isn't seen, and after the L2 what isn't flushed", async (t) => {
  const x = await display();
  const { m, d } = x;
  const at = surface(x, 1);
  x.w(0x7019c, at);
  await m.pass(17);
  const bytes = m.deviceMemory(x.card.bar2 + 64 * MIB, SIZE);
  bytes.fill(7, 0, 4);
  t.same("written only", d.behind(), 4);
  x.post();
  t.same("posted", d.behind(), 0);
  // The workaround needs the GT awake, and steering.
  x.w(0xa188, 0x10001);
  x.spin(0xdfc, 1, 1, 1);
  m.irqEnable(false);
  t.same("the semaphore", x.r(0xfd0), 1);
  x.w(0x4194, 0x140);
  x.w(0xfd0, 1);
  m.irqEnable(true);
  bytes.fill(8, 0, 4);
  x.post();
  t.same("posted, but in the L2", d.behind(), 4);
  x.w(0xb404, 1);
  t.check("flushed", x.spin(0xb404, 1, 0, 1));
  t.same("then", d.behind(), 0);
});

test("sim: a pointer, and the display's buffer", async (t) => {
  const x = await display();
  const { m, d } = x;
  const at = 32 * MIB;
  x.m.deviceMemory(x.card.bar2 + 80 * MIB, 0x4000).fill(0xff);
  x.post();
  x.map(at, 80 * MIB, 0x4000);
  const level = (blocks, lines) => bit(31) + lines * bit(14) + blocks;
  const show = (buffer) => {
    x.w(0x70140, level(30, 7));
    x.w(0x7017c, buffer);
    x.w(0x70080, 0x27);
    x.w(0x70088, (20 << 16) | 10);
    x.w(0x70084, at);
  };
  // The plane still has all of it, and CHICKEN_MISC_2 isn't done.
  m.expect(/CHICKEN_MISC_2 still has bit 27/);
  m.expect(/have blocks of the display's buffer in common/);
  show(2047 * 65536 + 1984);
  await m.pass(17);
  // As it should be: first the plane's part shrinks, then the pointer comes.
  x.w(0x70080, 0);
  x.w(0x70084, 0);
  await m.pass(17);
  x.rmw(0x42084, bit(27), 1);
  x.w(0x7027c, 1983 * 65536);
  x.w(0x7019c, 0);
  await m.pass(17);
  show(2047 * 65536 + 1984);
  await m.pass(17);
  const { pointer } = d.picture();
  t.same("where it is", [pointer.x, pointer.y, pointer.size], [10, 20, 64]);
  // CURBASE is what makes it move.
  x.w(0x70088, (40 << 16) | 30);
  await m.pass(17);
  t.same("CURPOS alone does nothing", d.picture().pointer.x, 10);
  x.w(0x70084, at);
  await m.pass(17);
  t.same("with CURBASE it moves", d.picture().pointer.x, 30);
});

test("sim: watermarks that are too low", async () => {
  const x = await display();
  const { m } = x;
  m.expect(/runs out of pixels: the plane's watermark 0 is 10,2/);
  x.w(0x70240, bit(31) + 2 * bit(14) + 10);
  x.w(0x7019c, 0);
  await m.pass(17);
  m.expect(/watermark 0 is 160 blocks of 100/);
  x.w(0x70240, bit(31) + 2 * bit(14) + 160);
  x.w(0x7027c, 99 * 65536);
  x.w(0x7019c, 0);
  await m.pass(17);
});

/** do_gmbus_xfer (intel_gmbus.c:666), one indexed read. */
function i2c(x, pin, addr, index, n) {
  const out = [];
  x.w(0xc5100, pin);
  x.w(0xc5104, bit(30) + 3 * bit(25) + n * 65536 + index * 256 + addr * 2 + 1);
  while (out.length < n) {
    for (const end = x.m.now + 50; ;) {
      const s = x.r(0xc5108);
      if (s & bit(10)) {
        x.spin(0xc5108, bit(9), 0, 10);
        x.w(0xc5104, bit(31));
        x.w(0xc5104, 0);
        x.w(0xc5100, 0);
        return null;
      }
      if (s & bit(11)) break;
      if (x.m.now > end) return "stuck";
    }
    const v = x.r(0xc510c);
    for (let i = 0; i < 4 && out.length < n; i++)
      out.push((v >>> (8 * i)) & 0xff);
  }
  x.spin(0xc5108, bit(14), bit(14), 50);
  x.w(0xc5104, bit(30) + bit(27));
  x.spin(0xc5108, bit(9), 0, 10);
  x.w(0xc5100, 0);
  return out;
}
test("sim: the monitor's EDID", async (t) => {
  const x = await display();
  const { parseEdid } = x.arc["kernel/edid"];
  const e = i2c(x, 11, 0x50, 0, 256);
  t.check(
    "both sums are right",
    [0, 128].every(
      (a) => e.slice(a, a + 128).reduce((s, v) => s + v, 0) % 256 === 0,
    ),
  );
  const mon = parseEdid(Uint8Array.from(e));
  t.same("its name", mon.name, "SIM 27");
  t.same("its native mode", mon.preferred, { width: 1920, height: 1080 });
  t.same("nobody on another pin", i2c(x, 9, 0x50, 0, 4), null);
  t.same("nor at another address", i2c(x, 11, 0x51, 0, 4), null);
  x.card.faults.noMonitor = true;
  t.same("no monitor", i2c(x, 11, 0x50, 0, 4), null);
  x.card.faults.noMonitor = false;
  x.card.faults.badEdid = true;
  t.check(
    "a bad sum",
    i2c(x, 11, 0x50, 0, 128).reduce((s, v) => s + v, 0) % 256 !== 0,
  );
  x.m.expect(/GMBUS3 is read before there's anything/);
  x.r(0xc510c);
});

/** The PHY's registers as intel_cx0_phy.c has them, on TC3. */
const P = 0x16f600;
function phy(x) {
  const [ctl, status] = [(l) => P + 0x40 + l * 4, (l) => P + 0x48 + l * 4];
  const reset = (l) => {
    x.w(ctl(l), bit(15));
    x.spin(ctl(l), bit(15), 0, 1);
    x.rmw(status(l), 0, bit(31) + bit(15));
  };
  const send = (l, kind, at, v = 0) => {
    x.rmw(status(l), 0, bit(31) + bit(15));
    x.w(ctl(l), bit(31) + kind * bit(27) + v * 65536 + at);
    let a = 0;
    if (kind === 1) x.spin(ctl(l), bit(31), 0, 1);
    else {
      if (!x.spin(status(l), bit(31), bit(31), 1)) return null;
      a = x.r(status(l));
    }
    reset(l);
    return (a >>> 16) & 0xff;
  };
  const sram = (at, v) => {
    send(0, 1, 0xc03, at >> 8);
    send(0, 1, 0xc02, at & 0xff);
    send(0, 1, 0xc05, v >> 8);
    send(0, 2, 0xc04, v & 0xff);
  };
  const read = (at) => {
    send(0, 1, 0xc07, at >> 8);
    send(0, 2, 0xc06, at & 0xff);
    return send(0, 3, 0xc09) * 256 + send(0, 3, 0xc08);
  };
  const begin = () =>
    [0, 1].forEach(
      (l) => (reset(l), x.rmw(P + 0x58 + l * 4, 0xffffff, 0xa000)),
    );
  return { send, sram, read, begin };
}
/** hsw_crtc_disable and enable, for HDMI; without the step called `without`. */
async function modeset(x, without = "") {
  const { r, w, rmw, spin, m } = x;
  const does = (name, f) => name !== without && f();
  const { send, sram, begin } = phy(x);
  // intel_display_power.c:1880, before any plane goes on.
  rmw(0x42084, bit(27), 1);
  // Off: planes, transcoder, function, infoframes, port, link, clock, PLL.
  does("planes off", () => (w(0x70180, 0), w(0x7019c, 0)));
  await m.pass(17);
  rmw(0x70008, bit(31), 0);
  does("wait for the transcoder", () => spin(0x70008, bit(30), 0, 100));
  rmw(0x60400, 0xff000000, 0);
  w(0x60200, 0);
  rmw(0x64500, bit(31), 0);
  does("wait for the buffer", () => spin(P, bit(7), bit(7), 10));
  rmw(P, bit(29), 0);
  spin(P, bit(28), 0, 0.1);
  does("clock select off", () => w(0x46140, 0));
  begin();
  const power = (state) => {
    rmw(P + 4, 0xff0000, state * 0x110000);
    rmw(P + 4, 0, bit(25) + bit(24));
    spin(P + 4, bit(25) + bit(24), 0, 2);
  };
  power(0xc);
  rmw(P + 0x60, 0xaa000000, 0);
  w(0x64530, 0);
  spin(P + 0x60, 0x55000000, 0, 0.02);
  rmw(P + 0x60, 0xf000, 0);
  rmw(P + 0x60, bit(10), 0);

  // On: the PLL (intel_cx0pll_enable), clock, infoframe, timing, function, transcoder, link, port.
  begin();
  rmw(P + 0x60, 0xf503, 0x8000 + bit(10));
  spin(P, bit(24), bit(24), 0.1);
  rmw(P + 4, 0, 3 * bit(30));
  spin(P + 4, 3 * bit(28), 3 * bit(28), 0.01);
  does("reference clock", () => rmw(P + 0x60, bit(25), bit(29)));
  spin(P + 0x60, 0x11000000, bit(28), 0.01);
  power(2);
  rmw(P + 4, 0xf0, 0x20);
  rmw(P + 4, 3 * bit(30), 0);
  does("wait for the reset's end", () => spin(P + 4, 3 * bit(28), 0, 15));
  power(2);
  const old = send(0, 3, 0xd00);
  const bank =
    old & 1
      ? { tx: 0xcf5e, cmn: 0xce8e, mpllb: 0xccc2 }
      : { tx: 0xcf5a, cmn: 0xce89, mpllb: 0xccb6 };
  for (const [kind, words] of Object.entries(WORDS_148500))
    if (kind !== without) words.forEach((v, i) => sram(bank[kind] - i, v));
  does("toggle", () => [0, 1].forEach((l) => send(l, 2, 0xd00, old ^ 1)));
  w(0x64530, without === "VALFREQ" ? 74250 : 148500);
  rmw(P + 0x60, 0x88000000, bit(31));
  if (!spin(P + 0x60, 0x44000000, bit(30), 3.2)) return false;
  w(0x46140, 8 * bit(28));
  does("function", () => w(0x60400, 0xb0030006));
  w(0x70008, bit(31));
  spin(0x70008, bit(30), bit(30), 5);
  does("link", () => rmw(P, 0, bit(29)));
  spin(P, bit(28), bit(28), 0.1);
  w(0x64500, bit(31) + 6);
  spin(P, bit(7), 0, 10);
  w(0x70180, 0x84000000);
  w(0x7019c, 0);
  await m.pass(20);
  return r(0x70008) >= 3 * bit(30);
}
test("sim: the PHY's words are read back", async (t) => {
  const x = await display();
  const { begin, read } = phy(x);
  begin();
  t.same(
    "MPLLB of context A",
    WORDS_148500.mpllb.map((_, i) => read(0xccc2 - i)),
    WORDS_148500.mpllb,
  );
  x.m.expect(/isn't of the context that's not in use/);
  phy(x).sram(0xccc2, 0);
  x.w(0x45504, 1);
  x.m.expect(/DC_STATE_EN lets the display sleep/, true);
  read(0xccc2);
});
test("sim: a mode set as Linux does it", async (t) => {
  const x = await display();
  t.same("148.5 MHz from the words", x.d.ports[2].clock, 148500);
  t.check("it's lit again", await modeset(x));
  t.same(
    "by the other context",
    [x.d.ports[2].toggles, x.d.ports[2].clock],
    [1, 148500],
  );
  const p = x.d.picture();
  t.check(
    "the picture is seen",
    p !== null && p.pixels[5] === x.d.bootPixels[5],
  );
});
for (const [step, like] of [
  ["planes off", /turned off, and a plane or the pointer is on/],
  ["wait for the transcoder", /goes off while the transcoder runs/],
  ["wait for the buffer", /the link goes down, and its buffer isn't idle/],
  ["clock select off", /a transcoder has its clock/],
  ["reference clock", /it has no reference clock/],
  ["wait for the reset's end", /its lanes are in reset/],
  ["mpllb", /words of its context were never written/],
  ["VALFREQ", /DDI_CLK_VALFREQ says 74250/],
  ["function", /its function \(TRANS_DDI_FUNC_CTL\) is off/],
  ["link", /the link to the pipes \(D2D\) isn't up/],
])
  test(`sim: a mode set without "${step}"`, async (t) => {
    const x = await display();
    // (What follows from it is wrong, too.)
    x.m.expect(/./, true);
    await modeset(x, step);
    const { caught } = x.m;
    t.check(
      "it's found",
      caught.some((w) => like.test(w)),
      caught[0] ?? "nothing was",
    );
  });
test("sim: a PLL that doesn't lock, a PHY that's deaf", async (t) => {
  const x = await display({ card: { faults: { pllStuck: true } } });
  t.same("no lock", await modeset(x), false);
  const y = await display({ card: { faults: { phyDeaf: true } } });
  t.same("no answer", phy(y).send(0, 3, 0xd00), null);
});
