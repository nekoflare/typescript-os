// The compositor (src/compositor/) on the host: scenes made by hand, drawn by
// the host's GPU through virglrenderer's test server (vtest.ts). What would
// be on the screen is read back here, and only here, and of each frame only
// what the compositor says is new, as a display would: so a screen that was
// drawn in parts has to be the same as one that's drawn whole.
//
//   node tests/virgl/compositortest.mjs [FOLDER] [SEED]     (from kernel/)
//
// FOLDER: where pictures go, to be looked at. Without a virgl_test_server or
// a GPU there's nothing to test.
import esbuild from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";
import zlib from "zlib";

const folder = process.argv[2] || null;
let state = Number(process.argv[3] ?? 1) >>> 0 || 1;
if (folder !== null) fs.mkdirSync(folder, { recursive: true });

const out = path.join(os.tmpdir(), `jsos-compositortest-${process.pid}.mjs`);
await esbuild.build({
  stdin: {
    contents: `
      export { GpuCompositor } from "./src/compositor/gpu";
      export { streakAt } from "./src/glass";
      export { VirglDevice } from "./src/gfx/virgl/device";
      export { openVtest } from "./tests/virgl/vtest";`,
    resolveDir: process.cwd(),
    loader: "ts",
  },
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: out,
  logLevel: "error",
  define: { __JSOS_ARCH__: '"x86_64"', __JSOS_USER_ARCH__: '"x86_64"' },
  plugins: [
    {
      name: "stand-ins",
      setup(b) {
        b.onResolve({ filter: /^(jsos:intrinsics|[@.]+\/globals)$/ }, () => ({
          path: "globals",
          namespace: "stand-in",
        }));
        b.onLoad({ filter: /.*/, namespace: "stand-in" }, () => ({
          contents: "module.exports = globalThis;",
          loader: "js",
        }));
      },
    },
  ],
});
const g = await import(out);
fs.unlinkSync(out);

// Two, as a compositor has a context of its own: one that's looked at for
// long, and those that draw one scene whole (whole), one after another.
let gpu;
let another;
try {
  gpu = await g.openVtest();
  another = await g.openVtest();
} catch (e) {
  console.log(`skipped: ${e.message}`);
  process.exit(0);
}
process.on("exit", () => [gpu, another].forEach((v) => v.close()));

let failures = 0;
let checks = 0;
function check(what, ok, detail = "") {
  checks++;
  if (ok) return;
  failures++;
  console.log(`FAIL: ${what}${detail === "" ? "" : ` (${detail})`}`);
}
/** 0 to n - 1. */
function random(n) {
  state ^= state << 13;
  state >>>= 0;
  state ^= state >>> 17;
  state ^= state << 5;
  state >>>= 0;
  return state % n;
}

// ---------------------------------------------------------------- pictures

function crc(b) {
  let c = ~0;
  for (const x of b) {
    c ^= x;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return ~c >>> 0;
}
function save(name, { width, height, pixels }) {
  if (folder === null) return;
  const rows = Buffer.alloc((width * 3 + 1) * height);
  let o = 0;
  for (let y = 0; y < height; y++) {
    o++;
    for (let x = 0; x < width; x++) {
      const p = pixels[y * width + x];
      rows[o++] = p >>> 16;
      rows[o++] = p >>> 8;
      rows[o++] = p;
    }
  }
  const chunk = (type, data) => {
    const b = Buffer.alloc(12 + data.length);
    b.writeUInt32BE(data.length, 0);
    b.write(type, 4, "latin1");
    data.copy(b, 8);
    b.writeUInt32BE(crc(b.subarray(4, 8 + data.length)), 8 + data.length);
    return b;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 2, 0, 0, 0], 8);
  fs.writeFileSync(
    path.join(folder, `${name}.png`),
    Buffer.concat([
      Buffer.from("\x89PNG\r\n\x1a\n", "latin1"),
      chunk("IHDR", head),
      chunk("IDAT", zlib.deflateSync(rows)),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  );
}
const at = (s, x, y) => s.pixels[y * s.width + x] & 0xffffff;
const hex = (c) => c.toString(16).padStart(6, "0");
/** The most a color's red, green or blue differ. */
function off(a, b) {
  let most = 0;
  for (const shift of [0, 8, 16])
    most = Math.max(
      most,
      Math.abs(((a >>> shift) & 255) - ((b >>> shift) & 255)),
    );
  return most;
}
/** How many pixels differ by more than `much`, and the first of them. */
function apart(a, b, much = 0) {
  let n = 0;
  let where = "";
  for (let i = 0; i < a.pixels.length; i++)
    if (off(a.pixels[i], b.pixels[i]) > much && n++ === 0) {
      const [x, y] = [i % a.width, Math.floor(i / a.width)];
      where = `at ${x}, ${y}: ${hex(at(a, x, y))}, ${hex(at(b, x, y))}`;
    }
  return { n, where };
}

// ---------------------------------------------------------------- a screen

/** A compositor, and what a display of it shows. */
class Shown {
  constructor(width, height, virgl = gpu) {
    this.screen = { width, height, pixels: new Uint32Array(width * height) };
    this.frames = 0;
    this.read = 0;
    this.lost = null;
    this.times = [];
    const device = new g.VirglDevice(virgl);
    // (The server stays, for the next.)
    device.destroy = () => {};
    this.device = device;
    this.compositor = new g.GpuCompositor(
      device,
      {
        // 0x1 | 0x4 | 0x10: read back, sampled, rendered into.
        CreateScreen: (w, h) =>
          device.createTexture({
            size: [w, h],
            format: "bgra8unorm",
            usage: 0x15,
          }),
        Show: (encoder, texture, box, times) => {
          this.frames++;
          this.read += (box.x1 - box.x0) * (box.y1 - box.y0);
          return device.Submit(
            encoder,
            texture,
            box,
            this.screen.pixels,
            times,
          );
        },
        Hide: () => {},
      },
      {
        size: () => this.screen,
        lost: (why) => (this.lost = why),
        onFrame: (t) => this.times.push(t),
      },
    );
  }
  resize(width, height) {
    this.screen = { width, height, pixels: new Uint32Array(width * height) };
    this.compositor.invalidate();
  }
  async rest() {
    const { compositor: c } = this;
    while ((c.busy || c.waiting) && this.lost === null)
      await new Promise((r) => setImmediate(r));
    if (this.lost !== null) {
      check("the compositor goes on", false, this.lost.slice(0, 3000));
      process.exit(1);
    }
  }
  async show(scene) {
    this.compositor.present(scene);
    for (const l of scene.layers) l.damage = [];
    await this.rest();
    return this.screen;
  }
}
/** A scene as one that's new shows it. */
async function whole(scene, width = scene.width, height = scene.height) {
  const s = new Shown(width, height, another);
  return { ...(await s.show(scene)) };
}

// ---------------------------------------------------------------- scenes

const SKY = {
  ...{ color: 0x74b8fc, alpha: 0.08, afterglow: 0.43, saturation: 1 },
  ...{ blur: 6, streaks: 0.35, radius: 7 },
};
const surface = (width, height, f) => {
  const pixels = new Uint32Array(width * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) pixels[y * width + x] = f(x, y);
  return { width, height, pixels };
};
const layer = (rect, s, more = {}) => ({
  ...{ key: {}, surface: s, rect, box: rect, damage: [], opaque: false },
  ...{ glass: null, opacity: 1, motion: null },
  ...more,
});
const solid = (x, y, w, h, color, more) =>
  layer(
    { x, y, w, h },
    surface(w, h, () => color >>> 0),
    more,
  );
/** A wallpaper with something to be blurred. */
const wallpaper = (w, h) =>
  layer(
    { x: 0, y: 0, w, h },
    surface(w, h, (x, y) => {
      const d = Math.hypot(x - w * 0.6, y - h * 0.7);
      if (d < h * 0.12) return 0xfffff2c0;
      if (Math.floor(d / 24) % 5 === 0) return 0xff8fd8f0;
      if (x % 80 < 3 || y % 80 < 3) return 0xffe8fff0;
      const [r, b] = [(x * 90) / w, 255 - (y * 90) / h];
      return (0xff000000 | (r << 16) | ((90 + (y * 120) / h) << 8) | b) >>> 0;
    }),
    { opaque: true },
  );
const SHADOW = 14;
/** A window with a frame of glass, and a shadow around it. */
function window(x, y, w, h, color = 0xfff8f8f8, more = {}) {
  const box = { x, y, w, h };
  const rect = { x: x - SHADOW, y: y - SHADOW };
  rect.w = w + 2 * SHADOW;
  rect.h = h + 2 * SHADOW;
  const s = surface(rect.w, rect.h, (sx, sy) => {
    const [px, py] = [sx - SHADOW, sy - SHADOW];
    const r = 7;
    const qx = Math.abs(px + 0.5 - w / 2) - w / 2 + r;
    const qy = Math.abs(py + 0.5 - h / 2) - h / 2 + r;
    const d =
      Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) +
      Math.min(Math.max(qx, qy), 0) -
      r;
    if (d > 0.5)
      return (Math.round(90 * Math.max(0, 1 - d / SHADOW) ** 2) << 24) >>> 0;
    if (px < 8 || px >= w - 8 || py < 30 || py >= h - 8) {
      if (d > -0.5) return 0xc0101820;
      if (d > -1.5) return 0x80808080;
      return 0;
    }
    return ((px >> 3) ^ (py >> 3)) & 1 ? color : 0xffffffff;
  });
  return layer(rect, s, { box, glass: SKY, ...more });
}
const scene = (width, height, ...layers) => ({ width, height, layers });
const move = (l, x, y) => {
  for (const k of ["rect", "box"])
    l[k] = { ...l[k], x: l[k].x + x, y: l[k].y + y };
};

// ---------------------------------------------------------------- cases

const [W, H] = [640, 400];
const desk = () => [
  wallpaper(W, H),
  window(60, 50, 320, 220),
  window(200, 120, 340, 220, 0xffffe0c0),
  layer(
    { x: 0, y: H - 40, w: W, h: 40 },
    surface(W, 40, (_x, y) =>
      y === 0 ? 0x99000000 : y === 1 ? 0x66666666 : 0,
    ),
    { glass: { ...SKY, radius: 0 } },
  ),
];

{
  const s = new Shown(W, H);
  const layers = desk();
  save("desktop", await s.show(scene(W, H, ...layers)));
  await s.show(scene(W, H, ...layers));
  check("nothing's drawn when nothing changed", s.frames === 1, `${s.frames}`);
  // Its content, where nothing's between it and the screen.
  check(
    "a window's pixels are as they were drawn",
    at(s.screen, 220, 160) ===
      (layers[2].surface.pixels[
        (160 - layers[2].rect.y) * layers[2].surface.width +
          220 -
          layers[2].rect.x
      ] &
        0xffffff),
  );
}

// What was measured of Windows 7: Sky's glass over one color.
{
  const plain = { ...SKY, streaks: 0, radius: 0 };
  for (const [under, wanted] of [
    [0x0a9ff8, 0x2782c2],
    [0xffffff, 0xb8dbfd],
    [0x000000, 0x090f14],
  ]) {
    const s = await whole(
      scene(
        160,
        120,
        solid(0, 0, 160, 120, 0xff000000 | under, { opaque: true }),
        solid(20, 20, 100, 80, 0, { glass: plain }),
      ),
    );
    const got = at(s, 70, 60);
    check(
      `glass over ${hex(under)} is ${hex(wanted)}`,
      off(got, wanted) <= 2,
      hex(got),
    );
    check("and there's none beside it", at(s, 10, 10) === under);
  }
  // Grayed, and with streaks.
  const s = await whole(
    scene(
      400,
      100,
      solid(0, 0, 400, 100, 0xffc02040, { opaque: true }),
      solid(0, 0, 400, 100, 0, {
        glass: {
          ...plain,
          alpha: 0,
          afterglow: 0,
          saturation: 0,
          streaks: 0.5,
        },
      }),
    ),
  );
  const gray = (0.299 * 0xc0 + 0.587 * 0x20 + 0.114 * 0x40) / 255;
  let worst = 0;
  for (let x = 0; x < 400; x++) {
    const t = (x + 0.5 + (100 - 50.5) * 0.5625) / 456.25;
    const v = Math.round((gray + (1 - gray) * 0.5 * g.streakAt(t)) * 255);
    worst = Math.max(worst, off(at(s, x, 50), v * 0x10101));
  }
  check("gray glass with streaks", worst <= 2, `${worst}`);
}

// A blur is a Gaussian: an edge behind glass becomes the error function.
{
  const erf = (x) => {
    let sum = 0;
    const n = 400;
    for (let i = 0; i < n; i++) sum += Math.exp(-((((i + 0.5) * x) / n) ** 2));
    return (sum * x * 2) / n / Math.sqrt(Math.PI);
  };
  const clear = { ...SKY, alpha: 0, afterglow: 0, streaks: 0, radius: 0 };
  for (const blur of [1, 3, 6, 12, 25, 40]) {
    for (const [name, half] of [
      ["across", (x) => x < 301],
      ["down", (_x, y) => y < 301],
    ]) {
      const s = await whole(
        scene(
          600,
          600,
          layer(
            { x: 0, y: 0, w: 600, h: 600 },
            surface(600, 600, (x, y) => (half(x, y) ? 0xff000000 : 0xffffffff)),
            { opaque: true },
          ),
          solid(0, 0, 600, 600, 0, { glass: { ...clear, blur } }),
        ),
      );
      let worst = 0;
      for (let i = 100; i < 500; i++) {
        const v = (erf((i + 0.5 - 301) / (blur * Math.SQRT2)) + 1) * 127.5;
        const got = name === "across" ? at(s, i, 300) : at(s, 300, i);
        worst = Math.max(worst, Math.abs((got & 255) - v));
      }
      check(`a blur of ${blur} ${name}`, worst <= 4, worst.toFixed(1));
    }
  }
}

// Order, opacity, corners.
{
  const red = solid(20, 20, 60, 60, 0xffff0000);
  const green = solid(40, 40, 60, 60, 0xff00ff00);
  const half = solid(60, 20, 60, 60, 0xff0000ff, { opacity: 0.5 });
  const back = solid(0, 0, 160, 120, 0xff404040, { opaque: true });
  const s = new Shown(160, 120);
  await s.show(scene(160, 120, back, red, green, half));
  check("the upper one's over the lower", at(s.screen, 50, 50) === 0x00ff00);
  check(
    "half of it shows",
    off(at(s.screen, 65, 30), 0x800080) <= 1 &&
      off(at(s.screen, 110, 30), 0x2020a0) <= 1,
    `${hex(at(s.screen, 65, 30))}, ${hex(at(s.screen, 110, 30))}`,
  );
  await s.show(scene(160, 120, back, green, red, half));
  check("and the other way round", at(s.screen, 50, 50) === 0xff0000);
  await s.show(scene(160, 120, back, green));
  check("what's gone is gone", at(s.screen, 25, 25) === 0x404040);
  await s.show(scene(160, 120, green));
  check("with nothing behind it's black", at(s.screen, 25, 25) === 0);

  const round = await whole(
    scene(
      160,
      120,
      back,
      solid(20, 20, 100, 80, 0, {
        glass: { ...SKY, color: 0xffffff, alpha: 1, streaks: 0, radius: 20 },
      }),
    ),
  );
  save("corners", round);
  const c = [at(round, 21, 21), at(round, 118, 98), at(round, 70, 21)];
  check(
    "corners are round",
    c[0] === 0x404040 && c[1] === 0x404040 && c[2] === 0xffffff,
    c.map(hex).join(),
  );
  let some = 0;
  for (let x = 20; x < 45; x++) {
    const v = at(round, x, 25) & 255;
    if (v > 0x40 && v < 0xff) some++;
  }
  check("and smooth", some >= 1 && some <= 6, `${some}`);
}

// Glass over glass shows the lower one's, and what's behind both.
{
  const clear = { ...SKY, alpha: 0.5, afterglow: 0, streaks: 0, radius: 0 };
  const s = await whole(
    scene(
      200,
      200,
      solid(0, 0, 200, 200, 0xff000000, { opaque: true }),
      solid(20, 20, 160, 160, 0, { glass: { ...clear, color: 0xff0000 } }),
      solid(40, 40, 120, 120, 0, { glass: { ...clear, color: 0x0000ff } }),
    ),
  );
  check(
    "glass over glass",
    off(at(s, 100, 100), 0x400080) <= 2,
    hex(at(s, 100, 100)),
  );
}

// Motion.
{
  const s = new Shown(W, H);
  const layers = desk();
  await s.show(scene(W, H, ...layers));
  const still = { ...s.screen, pixels: s.screen.pixels.slice() };
  layers[1].motion = { scale: 0.6, x: -40, y: 30, tilt: 35 };
  layers[1].opacity = 0.9;
  layers[2].motion = { scale: 1.15, x: 60, tilt: -30 };
  save("motion", await s.show(scene(W, H, ...layers)));
  const again = await whole(scene(W, H, ...layers));
  const d = apart(s.screen, again);
  check("motion in parts is the whole's", d.n === 0, `${d.n} ${d.where}`);
  layers[1].motion = { scale: 0.2, y: 150 };
  await s.show(scene(W, H, ...layers));
  save("small", s.screen);
  layers[1].motion = layers[2].motion = null;
  layers[1].opacity = 1;
  await s.show(scene(W, H, ...layers));
  const b = apart(s.screen, still);
  check("and when it's over all's as before", b.n === 0, `${b.n} ${b.where}`);

  // Its top away from who looks at it: that's narrower.
  const back = solid(0, 0, 400, 400, 0xff000000, { opaque: true });
  const t = await whole(
    scene(
      400,
      400,
      back,
      solid(100, 100, 200, 200, 0xffffffff, { motion: { tilt: 50 } }),
    ),
  );
  const width = (y) => {
    let n = 0;
    for (let x = 0; x < 400; x++) if (at(t, x, y) > 0x808080) n++;
    return n;
  };
  check(
    "what's tilted is seen in perspective",
    width(145) < 195 && width(255) > 205 && width(110) === 0,
    `${width(145)}, ${width(255)}`,
  );
}

// The screen's pixels: as they are for whole multiples, and all of it covered else.
{
  const dots = () =>
    layer(
      { x: 0, y: 0, w: 200, h: 120 },
      surface(
        200,
        120,
        (x, y) => (0xff000000 | (random(1 << 24) ^ (x + y))) >>> 0,
      ),
      { opaque: true },
    );
  const d = dots();
  for (const k of [1, 2, 3, 4]) {
    const s = await whole(scene(200, 120, d), 200 * k, 120 * k);
    let wrong = 0;
    for (let y = 0; y < 120 * k; y++)
      for (let x = 0; x < 200 * k; x++) {
        const p = d.surface.pixels[Math.floor(y / k) * 200 + Math.floor(x / k)];
        if (off(at(s, x, y), p) > 1) wrong++;
      }
    check(`${k} pixels for each are squares`, wrong === 0, `${wrong} aren't`);
  }
  const [w, h] = [Math.floor(W / 1.5), Math.floor(H / 1.5)];
  const layers = [wallpaper(w, h), window(50, 40, 260, 160)];
  const s = new Shown(W, H);
  await s.show(scene(w, h, ...layers));
  move(layers[1], 7, 3);
  await s.show(scene(w, h, ...layers));
  save("scaled", s.screen);
  const again = await whole(scene(w, h, ...layers), W, H);
  const a = apart(s.screen, again);
  check("at 150% parts are the whole's", a.n === 0, `${a.n} ${a.where}`);
}

// A pointer that the display doesn't draw is over everything.
{
  const s = new Shown(W, H);
  const layers = desk();
  await s.show(scene(W, H, ...layers));
  const without = { ...s.screen, pixels: s.screen.pixels.slice() };
  const pointer = solid(100, 90, 12, 20, 0xffff0000);
  s.compositor.point(pointer);
  await s.rest();
  check("the pointer's there", at(s.screen, 105, 100) === 0xff0000);
  s.compositor.point({ ...pointer, rect: { x: 300, y: 180, w: 12, h: 20 } });
  await s.rest();
  check(
    "and moves",
    at(s.screen, 105, 100) === at(without, 105, 100) &&
      at(s.screen, 305, 190) === 0xff0000,
  );
  s.compositor.point(null);
  await s.rest();
  const d = apart(s.screen, without);
  check("and is gone", d.n === 0, `${d.n} ${d.where}`);
}

// A GPU that's lost: that's said once, and nothing's drawn any more.
{
  const s = new Shown(W, H);
  const layers = desk();
  await s.show(scene(W, H, ...layers));
  const { presenter } = s.compositor;
  let hidden = 0;
  presenter.Show = () => Promise.reject(new Error("gone"));
  presenter.Hide = () => hidden++;
  move(layers[1], 5, 5);
  s.compositor.present(scene(W, H, ...layers));
  await new Promise((r) => setTimeout(r, 20));
  check("a lost GPU is told of", s.lost === "gone" && hidden === 1, s.lost);
  s.compositor.present(scene(W, H, ...layers));
  s.compositor.invalidate();
  s.compositor.release();
  await new Promise((r) => setTimeout(r, 200));
  check("once", hidden === 1, `${hidden}`);
}

// At random: what's drawn in parts, scene after scene, some of which come
// while another's drawn, is what a new compositor draws of the last.
{
  let s = new Shown(W, H);
  let layers = desk();
  let [w, h] = [W, H];
  for (let round = 0; round < 60; round++) {
    for (let n = 1 + random(4); n > 0; n--) {
      const l = layers[random(layers.length)];
      switch (random(9)) {
        case 0:
        case 1:
          if (!l.opaque) move(l, random(41) - 20, random(41) - 20);
          break;
        case 2:
        case 3: {
          // Some of its pixels.
          const { surface: p, rect } = l;
          const r = { x: random(rect.w), y: random(rect.h) };
          r.w = 1 + random(Math.min(90, rect.w - r.x));
          r.h = 1 + random(Math.min(70, rect.h - r.y));
          const a = l.opaque ? 255 : random(256);
          const v = random(a + 1);
          const color = ((a << 24) | (v << 16) | ((v >> 1) << 8) | v) >>> 0;
          for (let y = r.y; y < r.y + r.h; y++)
            p.pixels.fill(color, y * p.width + r.x, y * p.width + r.x + r.w);
          l.damage = [...l.damage, r];
          break;
        }
        case 4:
          // Raised.
          if (!l.opaque) layers = [...layers.filter((x) => x !== l), l];
          break;
        case 5:
          if (!l.opaque && layers.length > 2)
            layers = layers.filter((x) => x !== l);
          break;
        case 6: {
          const more = { glass: { ...SKY, blur: 1 + random(30) } };
          const [ww, wh] = [60 + random(300), 60 + random(200)];
          const [x, y] = [random(W) - 60, random(H) - 60];
          if (layers.length < 7)
            layers = [...layers, window(x, y, ww, wh, 0xffd0e8ff, more)];
          break;
        }
        case 7:
          if (!l.opaque) l.opacity = random(3) === 0 ? 1 : random(11) / 10;
          break;
        case 8:
          if (!l.opaque)
            l.motion =
              random(2) === 0
                ? null
                : {
                    ...{ scale: 0.3 + random(12) / 10, x: random(60) },
                    ...{ y: random(60) - 30, tilt: random(90) - 45 },
                  };
      }
      s.compositor.present(scene(w, h, ...layers));
      for (const x of layers) x.damage = [];
    }
    await s.rest();
    if (round % 20 === 19) {
      // Another mode: what was on the screen is nothing.
      [w, h] = [W - random(100), H - random(60)];
      s.resize(w, h);
      layers[0] = wallpaper(w, h);
      await s.show(scene(w, h, ...layers));
    }
    if (round % 3 !== 0) continue;
    const again = await whole(scene(w, h, ...layers));
    const d = apart(s.screen, again);
    check(
      `round ${round} in parts is the whole's`,
      d.n === 0,
      `${d.n} ${d.where}`,
    );
    if (d.n !== 0) {
      save(`round${round}`, s.screen);
      save(`round${round}-whole`, again);
      break;
    }
  }
  save("random", s.screen);
}

// How long it takes: a big window of glass, dragged over another.
for (const [w, h] of [
  [1280, 800],
  [1920, 1080],
]) {
  const s = new Shown(w, h);
  const over = window(100, 80, w * 0.6, h * 0.7);
  const layers = [wallpaper(w, h), window(200, 150, w * 0.5, h * 0.6), over];
  await s.show(scene(w, h, ...layers));
  s.times = [];
  s.read = 0;
  for (let i = 0; i < 120; i++) {
    move(over, i < 60 ? 5 : -5, i % 40 < 20 ? 3 : -3);
    await s.show(scene(w, h, ...layers));
  }
  if (folder !== null) save(`drag${w}`, s.screen);
  const mean = (f) =>
    (s.times.reduce((a, t) => a + f(t), 0) / s.times.length).toFixed(2);
  console.log(
    `${w} x ${h}: ${mean((t) => t.cpu)} ms of the CPU's and ${mean((t) => t.gpu ?? NaN)} ms of the GPU's a frame, ${Math.round(s.read / 120 / 1000)} thousand pixels new`,
  );
}

const said = (gpu.complaints + another.complaints)
  .split("\n")
  .filter((l) => l !== "" && !/^virgl_fence_set_fd|export fence/.test(l));
check(
  "the server has no complaints",
  said.length === 0,
  said.slice(0, 9).join("\n"),
);
console.log(failures === 0 ? `ok: ${checks} checks` : `${failures} failures`);
process.exit(failures === 0 ? 0 : 1);
