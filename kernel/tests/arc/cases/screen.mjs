// The desktop drawn by the card (gfx=arc): the compositor in agent 0, whose
// frames are flipped to, and apps in theirs, whose are read back, on the whole
// driver and the simulated card (../desk.mjs). What's drawn is a color a
// frame; what's looked at is where it went: that the monitor shows one frame
// after another, each whole, and nothing that's still drawn to, that fb.c's
// surface is there again after, and that nothing of it stays.
import { Desk } from "../desk.mjs";
import { test } from "../rig.mjs";

const surface = (width, height, color) => ({
  ...{ width, height },
  pixels: new Uint32Array(width * height).fill(color),
});
const layer = (key, x, y, s, more = {}) => {
  const rect = { x, y, w: s.width, h: s.height };
  return {
    ...{ key, surface: s, rect, box: rect, damage: [] },
    ...{ opaque: false, glass: null, opacity: 1, motion: null },
    ...more,
  };
};
const GLASS = {
  ...{ color: 0x74b8fc, alpha: 0.3, afterglow: 0.3 },
  ...{ blur: 8, saturation: 0.6, streaks: 0.4, radius: 6 },
};
/** Whether what's shown is what fb.c draws into, by where it is in BAR 2: a color that's written there is seen. */
async function ours(d) {
  const { fb } = d.m.adapters.at(-1);
  const at = (d.fb ?? fb).address - d.card.bar2;
  const [w, h] = d.size;
  const bytes = d.m.deviceMemory(d.card.bar2 + at, w * h * 4);
  bytes.fill(++marks);
  d.m.adapters.at(-1).adapter.flush?.(0, 0, w, h);
  await d.m.pass(20);
  const p = d.card.display.picture();
  return (
    p !== null &&
    p.width === w &&
    p.pixels.every((v) => v === marks * 0x01010101)
  );
}
let marks = 0x40;

/** The desktop's compositor, whose frames are numbered as they're shown. */
async function desktop(o) {
  const d = await Desk.boot(o);
  const zero = d.agents.get(0);
  d.paint();
  let lost = null;
  const c = await d.m.run(
    zero.k.createCompositor({ lost: (why) => (lost = why) }),
  );
  const wall = surface(1920, 1080, 0xff204060);
  const window = surface(400, 300, 0x80ffffff);
  const keys = [{}, {}];
  let n = 0;
  return Object.assign(d, {
    zero,
    c,
    lost: () => lost,
    /** A scene, the window somewhere else than before. */
    scene() {
      n++;
      this.c.present({
        ...{ width: d.size[0], height: d.size[1] },
        layers: [
          layer(keys[0], 0, 0, wall, { opaque: true }),
          layer(keys[1], 50 + n * 10, 60, window, { glass: GLASS }),
        ],
      });
    },
  });
}

test("screen: the compositor's frames are flipped to, each whole", async (t) => {
  const d = await desktop();
  t.check("there's a compositor", d.c !== null, d.said.join("; "));
  if (d.c === null) return;
  const seen = [];
  for (let i = 0; i < 12; i++) {
    d.scene();
    // Whatever the moment, all of one frame is shown.
    for (let k = 0; k < 8; k++) {
      await d.m.pass(2.1);
      const n = d.shown();
      if (n !== seen.at(-1)) seen.push(n);
    }
  }
  await d.m.pass(60);
  t.same("nothing's lost", d.lost(), null);
  t.check("one after another", seen.length > 6, seen.join());
  t.check(
    "in order, and whole",
    seen.every((n, i) => n !== null && (i === 0 || n > seen[i - 1])),
    seen.join(),
  );
  t.same("the last is there", d.shown(), d.frames.length);
  t.same("all of it is written back", d.card.display.behind(), 0);
  t.same("each was drawn", d.painted, d.frames.length);
  // And the framebuffer again.
  d.c.release();
  await d.m.pass(400);
  t.check("fb.c's surface", await ours(d));
  t.same("none of the frames", d.shown(), 0);
  // Another compositor may come.
  const again = await d.m.run(d.zero.k.createCompositor());
  t.check("again", again !== null);
  again?.release();
  await d.m.pass(400);
});

/** So many scenes, and time for them. */
async function draw(d, n) {
  for (let i = 0; i < n; i++) {
    d.scene();
    await d.m.pass(17);
  }
  await d.m.pass(60);
}

test("screen: a mode is chosen while the GPU composites", async (t) => {
  const d = await desktop({ options: { "arc.modes": "on" } });
  await draw(d, 3);
  const { adapter } = d.m.adapters.at(-1);
  for (const [width, height] of [
    [1280, 720],
    [1920, 1080],
  ]) {
    // (Scenes go on coming meanwhile, of the size before.)
    const set = adapter.set({ width, height, bpp: 32 });
    d.scene();
    d.fb = await d.m.run(set);
    t.check(`${width}x${height} is set`, d.fb !== null);
    d.size = [width, height];
    d.c.invalidate();
    await draw(d, 3);
    t.same(`${width}x${height}: a frame is there`, d.shown(), d.frames.length);
    t.same("its size", d.card.display.picture().width, width);
  }
  t.same("nothing's lost", d.lost(), null);
  t.same("underruns", d.card.display.underrunsSeen, 0);
  d.c.release();
  await d.m.pass(400);
  t.check("fb.c's surface", await ours(d));
});

test("screen: a batch that hangs costs the compositor, not the screen", async (t) => {
  const d = await desktop();
  await draw(d, 3);
  d.hangs = true;
  const began = d.m.now;
  d.scene();
  await d.m.pass(20000, () => d.lost() !== null);
  t.check("it's told", d.lost() !== null);
  t.check("soon", d.m.now - began < 2500, d.m.now - began);
  await d.m.pass(100);
  t.check("fb.c's surface", await ours(d));
  // The GPU isn't lost: what's asked for later is drawn.
  await d.m.pass(12000);
  d.hangs = false;
  for (const f of d.frames) f.done = true;
  const again = await d.m.run(d.zero.k.createCompositor());
  t.check("another may come", again !== null, d.said.join("; "));
  if (again === null) return;
  d.c = again;
  await draw(d, 2);
  t.same("and draws", d.shown(), d.frames.length);
});

test("screen: the GPU is lost while it composites", async (t) => {
  const d = await desktop();
  await draw(d, 3);
  d.hangs = true;
  d.card.faults.engineResetFails = true;
  d.scene();
  await d.m.pass(30000, () => d.lost() !== null);
  await d.m.pass(15000);
  t.check("it's told", d.lost() !== null);
  t.check("fb.c's surface", await ours(d));
  t.same(
    "and there's no other",
    await d.m.run(d.zero.k.createCompositor()),
    null,
  );
});

test("screen: a panic is seen, whoever composites", async (t) => {
  const d = await desktop();
  await draw(d, 3);
  const { fb } = d.m.adapters.at(-1);
  d.m.panic(() => d.m.deviceMemory(fb.address, 1920 * 1080 * 4).fill(0x77));
  await d.m.pass(40);
  const p = d.card.display.picture();
  t.check(
    "what fb.c drew",
    p.pixels.every((v) => v === 0x77777777),
  );
});

test("screen: the driver goes while the GPU composites", async (t) => {
  const d = await desktop();
  await draw(d, 3);
  d.m.atOnce(() => d.driver.remove());
  await d.m.pass(300);
  t.check("it's told", d.lost() !== null);
  const p = d.card.display.picture();
  t.check(
    "the firmware's picture",
    p.pixels.every((v, i) => v === d.card.display.bootPixels[i]),
  );
});

/** What an app draws, by name. */
function frame(k, width, height) {
  const c = new k.DeviceContext(width, height);
  c.Clear(0x102040);
  c.ColorFill(10, 10, 60, 40, 0xff0000);
  return c;
}
test("screen: gfx.tiles=off keeps the blitter out of it", async (t) => {
  // (Until pictures in tiles have been seen on the card: xe2/device.ts.)
  for (const tiles of ["on", "off"]) {
    const d = await desktop({ options: { "gfx.tiles": tiles } });
    d.scene();
    await d.m.pass(200);
    t.same(`${tiles}: a frame is there`, d.shown(), d.frames.length);
    const { k } = await d.agent(7);
    const device = await d.m.run(k.CreateDevice());
    const to = surface(333, 211, 0);
    await d.m.run(device.Present(frame(k, 333, 211), to));
    const { color } = d.frames.at(-1);
    t.check(
      `${tiles}: an app's is read back`,
      to.pixels.every((v) => v === color),
    );
    // (XY_BLOCK_COPY_BLT, by its first word's upper half, whatever its texels.)
    const copies = [...d.card.engines.done.keys()].some(
      (k) => (k & ~0x38) === 0x5040,
    );
    t.same(`${tiles}: the blitter copies`, copies, tiles === "on");
    device.Release();
    d.c.release();
    await d.m.pass(1000);
  }
});

test("screen: an app's frames are the card's, and are read back", async (t) => {
  const d = await Desk.boot();
  d.paint();
  const { k } = await d.agent(7);
  const [first] = await d.m.run(k.EnumAdapters());
  t.same(
    "the best there is",
    [first.DriverType, first.Id.slice(0, 3)],
    ["HAL", "xe:"],
  );
  const device = await d.m.run(k.CreateDevice());
  t.same("it has it", device.Adapter.Id, first.Id);
  for (const [w, h] of [
    [320, 240],
    [333, 211],
    [1920, 1080],
  ]) {
    const to = surface(w, h, 0);
    await d.m.run(device.Present(frame(k, w, h), to));
    const { color } = d.frames.at(-1);
    t.check(
      `${w}x${h}: all of it`,
      to.pixels.every((v) => v === color),
      to.pixels[0].toString(16),
    );
  }
  // One that hangs is told, and whoever has it draws with the CPU.
  d.hangs = true;
  const e = await t.throws("it says so", () =>
    d.m.run(device.Present(frame(k, 320, 240), surface(320, 240, 0))),
  );
  t.check("and why", /hung/.test(e?.message ?? ""), e?.message);
  device.Release();
  d.hangs = false;
  t.check(
    "in the log, too",
    d.said.some((s) => /the CPU draws/.test(s)),
    d.said.join("; "),
  );
  const other = await d.m.run(k.CreateDevice());
  t.same("another is the card's again", other.Adapter.DriverType, "HAL");
  other.Release();
  await d.m.pass(1000);
});

test("screen: only agent 0 may show anything", async (t) => {
  const d = await Desk.boot();
  const { k } = await d.agent(7);
  const [g] = await d.m.run(k.gpus());
  const c = await d.m.run(k.openNative(g));
  const { buffer } = await d.m.run(c.make(1920 * 1080 * 4, "vram"));
  let why = null;
  c.onLost = (w) => (why = w);
  c.show(buffer, { width: 1920, height: 1080, stride: 7680 }, [], () => {});
  await d.m.pass(100);
  t.check("it's let go of", /screen/.test(why ?? ""), why);
  // And agent 0 no picture that isn't one.
  const zero = await d.m.run(d.agents.get(0).k.openNative(g));
  const small = await d.m.run(zero.make(4096, "vram"));
  for (const p of [
    { width: 1920, height: 1080, stride: 7680 },
    { width: 10, height: 10, stride: 40 },
    { width: 20, height: 10, stride: 64 },
    { width: 10.5, height: 10, stride: 64 },
  ]) {
    let error = null;
    zero.show(small.buffer, p, [], (e) => (error = e));
    await d.m.pass(50);
    t.check(`${p.width}x${p.height}`, error !== null);
  }
  t.same("it isn't lost by that", zero.lost, null);
  t.check("fb.c's surface", await ours(d));
  zero.close();
  await d.m.pass(100);
});

test("screen: without gfx=arc everything is as it was", async (t) => {
  const d = await Desk.boot({ options: { gfx: undefined } });
  const { k } = d.agents.get(0);
  t.same("no compositor", await d.m.run(k.createCompositor()), null);
  const [a, b] = await d.m.run(k.EnumAdapters());
  t.same(
    "it's there, and says why not",
    [a.DriverType, a.Problem !== null],
    ["NULL", true],
  );
  t.same("the CPU draws", (await d.m.run(k.CreateDevice())).Adapter.Id, b.Id);
});
