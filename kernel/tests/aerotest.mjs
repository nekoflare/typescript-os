// What the aero look is drawn with, on the host (src/react-fb.ts, src/fb.ts,
// src/glass.ts, src/motion.ts): trees of windows with glass, soft light and
// text on it, changed at random. After every frame what's on the screen has
// to be what drawing the same tree on a new screen gives, and react-fb's own
// check (verify) has to find nothing; then the same with a compositor that's
// simulated: it keeps the layers it's given, takes from them only what the
// scene says is damaged, and puts them over each other as the scene says,
// which has to come to the same picture. Then what a compositor needn't be
// told (moving and fading repaint nothing), what glass looks like by the
// numbers, and motion on the virtual clock.
//
//   node tests/aerotest.mjs [SEED [ROUNDS]] [--png DIR]     (from kernel/)
//
// --png draws pictures to look at into DIR, and says how long glass takes.
import esbuild from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";
import zlib from "zlib";
import { fontFiles } from "../tools/fontmodules.mjs";

const args = process.argv.slice(2);
const png = args.indexOf("--png");
const pictures = png < 0 ? null : args.splice(png, 2)[1];
const SEED = Number(args[0] ?? 1);
const ROUNDS = Number(args[1] ?? 150);

const W = 480;
const H = 320;

// ---- The modules, on a clock of the test's ----

const INTRINSICS = `
import fs from "fs";
const files = ${JSON.stringify(fontFiles().map((f) => path.resolve(f)))};
export function fontFile(i) {
  const f = files[i];
  if (f === undefined || !fs.existsSync(f)) return undefined;
  return new Uint8Array(fs.readFileSync(f));
}
export const print = (s) => console.log(s);
export const timeNow = () => performance.now();
const back = new Uint32Array(${W * H});
const dirty = new Int32Array(4);
const flushed = new Int32Array(4);
export const presented = { n: 0 };
export const fbBackBuffer = () => back;
export const fbWidth = () => ${W};
export const fbHeight = () => ${H};
export const fbDirty = () => dirty;
export const fbFlushed = () => flushed;
export const fbPresent = () => { presented.n++; dirty.fill(0); };
export const fbCursor = () => {};
export const fbCursorImage = () => {};
export const fbIconFile = () => undefined;`;

const GLOBALS = `
let clock = 0;
let seq = 0;
let timers = [];
export const performance = { now: () => clock };
export function setTimeout(fn, ms = 0, ...args) {
  timers.push({ id: ++seq, at: clock + Math.max(0, ms), fn, args });
  return seq;
}
export function clearTimeout(id) { timers = timers.filter((t) => t.id !== id); }
export const queueMicrotask = globalThis.queueMicrotask;
export const console = globalThis.console;
// (React's scheduler goes by setTimeout then.)
export const setImmediate = undefined;
export const MessageChannel = undefined;
/** Runs what's due in the next ms milliseconds, and what that starts. */
export async function pass(ms) {
  const until = clock + ms;
  for (;;) {
    for (let i = 0; i < 10; i++) await null;
    const next = timers.reduce((a, t) => a === null || t.at < a.at || (t.at === a.at && t.id < a.id) ? t : a, null);
    if (next === null || next.at > until) break;
    timers = timers.filter((t) => t !== next);
    clock = Math.max(clock, next.at);
    next.fn(...next.args);
  }
  clock = until;
}`;

const shims = { "jsos:intrinsics": INTRINSICS, globals: GLOBALS };
const out = path.join(os.tmpdir(), `jsos-aerotest-${process.pid}.mjs`);
await esbuild.build({
  stdin: {
    contents: `
      export * as fb from "./src/fb";
      export * as R from "./src/react-fb";
      export * as motion from "./src/motion";
      export * as glass from "./src/glass";
      export { createElement as h, useState } from "react";
      export { pass, performance as clock } from "./src/globals";
      export { presented } from "jsos:intrinsics";`,
    resolveDir: process.cwd(),
    loader: "ts",
  },
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: out,
  logLevel: "error",
  define: { "process.env.NODE_ENV": '"production"' },
  inject: ["./src/globals.ts"],
  plugins: [
    {
      name: "shims",
      setup(b) {
        const shim = (name) => () => ({ path: name, namespace: "shim" });
        b.onResolve({ filter: /^jsos:intrinsics$/ }, shim("jsos:intrinsics"));
        b.onResolve({ filter: /\/globals(\.ts)?$/ }, shim("globals"));
        b.onLoad({ filter: /.*/, namespace: "shim" }, (a) => ({
          contents: shims[a.path],
          loader: "js",
          resolveDir: process.cwd(),
        }));
      },
    },
  ],
});
const { fb, R, motion, glass, h, useState, pass, clock, presented } =
  await import(out);
fs.unlinkSync(out);
const { View, Text } = R;

let failures = 0;
let checks = 0;
function check(ok, what) {
  checks++;
  if (ok) return;
  failures++;
  if (failures <= 30) console.log(`FAIL: ${what}`);
}

// ---- Randomness and pictures ----

let state = SEED >>> 0 || 1;
const rnd = () => {
  state = (state + 0x6d2b79f5) >>> 0;
  let t = state;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const int = (a, b) => a + Math.floor(rnd() * (b - a + 1));
const pick = (a) => a[int(0, a.length - 1)];
const chance = (p) => rnd() < p;

function writePng(name, s) {
  const raw = Buffer.alloc(s.height * (s.width * 4 + 1));
  for (let y = 0; y < s.height; y++)
    for (let x = 0; x < s.width; x++) {
      const c = s.pixels[y * s.width + x];
      const at = y * (s.width * 4 + 1) + 1 + x * 4;
      raw[at] = (c >>> 16) & 255;
      raw[at + 1] = (c >>> 8) & 255;
      raw[at + 2] = c & 255;
      raw[at + 3] = c >>> 24;
    }
  const chunk = (type, data) => {
    const b = Buffer.alloc(data.length + 12);
    b.writeUInt32BE(data.length, 0);
    b.write(type, 4, "latin1");
    data.copy(b, 8);
    b.writeUInt32BE(
      zlib.crc32(b.subarray(4, data.length + 8)),
      data.length + 8,
    );
    return b;
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(s.width, 0);
  head.writeUInt32BE(s.height, 4);
  head.set([8, 6, 0, 0, 0], 8);
  fs.mkdirSync(pictures, { recursive: true });
  fs.writeFileSync(
    path.join(pictures, name),
    Buffer.concat([
      Buffer.from("\x89PNG\r\n\x1a\n", "latin1"),
      chunk("IHDR", head),
      chunk("IDAT", zlib.deflateSync(raw)),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  );
}

/** How the pictures differ: by how much at most, in how many pixels by more than `tol`, and where the first is. */
function difference(a, b, tol) {
  let most = 0;
  let n = 0;
  let at = "";
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue;
    let d = 0;
    for (const s of [0, 8, 16])
      d = Math.max(d, Math.abs(((a[i] >>> s) & 255) - ((b[i] >>> s) & 255)));
    most = Math.max(most, d);
    if (d > tol && n++ === 0)
      at = ` at ${i % W}, ${Math.floor(i / W)}: ${(a[i] >>> 0).toString(16)}, not ${(b[i] >>> 0).toString(16)}`;
  }
  return { most, n, at };
}

const screenOf = (w, h) => {
  const s = fb.newSurface(w, h);
  return fb.newScreen(s, { present() {}, cursor() {} });
};

/** What drawing `element` once, on a screen of its own, gives. */
async function drawnOnce(element, w = W, h = H) {
  const s = screenOf(w, h);
  const root = R.render(element, { screen: s });
  await pass(100);
  root.unmount();
  await pass(20);
  return s;
}

// ---- Trees at random ----

const color = () => int(0, 0xffffff);
const radii = () =>
  chance(0.4) ? int(0, 9) : [int(0, 12), int(0, 12), int(0, 12), int(0, 12)];
const stops = () => {
  const n = int(1, 5);
  const at = Array.from({ length: n }, () => rnd()).sort((a, b) => a - b);
  if (n > 2 && chance(0.5)) at[1] = at[2];
  return at.map((t) => ({ at: t, color: color(), alpha: int(0, 255) }));
};
const glassAtRandom = () => ({
  color: color(),
  alpha: rnd() * 0.6,
  ...(chance(0.6) ? { afterglow: rnd() * 0.5 } : {}),
  blur: pick([0, 1, 3, 4, 8, 8, 8, 12, 20]),
  saturation: rnd(),
  streaks: chance(0.3) ? 0 : rnd() * 0.5,
  radius: int(0, 10),
});

/** A box with what soft light there is. */
function softStyle() {
  const s = { borderRadius: radii() };
  if (chance(0.5)) s.gradient = stops();
  else if (chance(0.7)) {
    s.backgroundColor = color();
    if (chance(0.6)) s.backgroundAlpha = int(0, 255);
  } else s.backgroundGradient = [color(), color()];
  if (chance(0.5)) {
    s.borderWidth = int(1, 3);
    s.borderColor = color();
    if (chance(0.6)) s.borderAlpha = int(0, 255);
  }
  if (chance(0.4)) s.innerBorder = { color: color(), alpha: int(0, 255) };
  if (chance(0.4))
    s.glow = {
      color: color(),
      alpha: int(0, 255),
      radius: int(1, 40),
      ...(chance(0.5) ? { x: int(-10, 60), y: int(-10, 40) } : {}),
    };
  return s;
}

let nextId = 1;
function newWindow() {
  return {
    id: nextId++,
    x: int(-40, W - 30),
    y: int(-20, H - 30),
    w: int(40, 260),
    h: int(30, 200),
    glass: chance(0.6) ? glassAtRandom() : undefined,
    opacity: chance(0.15) ? rnd() : undefined,
    shadow: chance(0.6) ? int(1, 16) : 0,
    radius: int(0, 9),
    opaque: chance(0.3) ? color() : null,
    client: chance(0.8) ? color() : null,
    buttons: Array.from({ length: int(0, 3) }, softStyle),
    title: pick(["Computer", "Notepad", "שלום Files", "A long title, longer"]),
    hidden: false,
  };
}

const model = () => ({
  wallpaper: [color(), color()],
  icons: Array.from({ length: 4 }, () => ({
    x: int(0, W - 40),
    y: int(0, H - 40),
    s: softStyle(),
  })),
  wins: Array.from({ length: int(1, 4) }, newWindow),
  bar: { ...glassAtRandom(), radius: 0 },
  barStyle: softStyle(),
  barLayer: chance(0.5),
  menu: false,
  veil: null,
  dots: false,
});

function windowOf(w) {
  return h(
    View,
    {
      key: w.id,
      layer: true,
      hidden: w.hidden,
      ref: (b) => boxes.set(w.id, b),
      style: {
        position: "absolute",
        left: w.x,
        top: w.y,
        width: w.w,
        height: w.h,
        padding: 6,
        paddingTop: 24,
        borderRadius: w.radius,
        ...(w.shadow ? { shadow: w.shadow } : {}),
        ...(w.opaque !== null ? { backgroundColor: w.opaque } : {}),
        ...(w.glass !== undefined ? { glass: { ...w.glass } } : {}),
        ...(w.opacity !== undefined ? { opacity: w.opacity } : {}),
        ...(w.motion !== undefined ? { motion: { ...w.motion } } : {}),
      },
    },
    h(
      Text,
      {
        numberOfLines: 1,
        style: {
          position: "absolute",
          left: 0,
          top: 0,
          right: 0,
          padding: 4,
          paddingLeft: 12,
          fontSize: 12,
          color: 0,
          textGlow: { color: 0xffffff, alpha: 200, radius: 9 },
        },
      },
      w.title,
    ),
    h(
      View,
      {
        style: {
          flexGrow: 1,
          flexDirection: "row",
          gap: 4,
          ...(w.client !== null ? { backgroundColor: w.client } : {}),
        },
      },
      w.buttons.map((s, i) =>
        h(View, { key: i, style: { width: 46, height: 24, ...s } }),
      ),
    ),
  );
}

const boxes = new Map();

function tree(m) {
  return h(
    View,
    { style: { flexGrow: 1 } },
    h(
      View,
      { style: { flexGrow: 1, backgroundGradient: m.wallpaper } },
      m.icons.map((ic, i) =>
        h(
          View,
          {
            key: `i${i}`,
            style: {
              position: "absolute",
              left: ic.x,
              top: ic.y,
              width: 40,
              height: 40,
              ...ic.s,
            },
          },
          h(Text, { style: { fontSize: 11, textAlpha: 170 } }, `icon ${i}`),
        ),
      ),
      m.wins.flatMap((w, i) =>
        i === 1 && m.dots
          ? [
              h(View, {
                key: "dots",
                style: {
                  position: "absolute",
                  left: 30,
                  top: 40,
                  width: 200,
                  height: 90,
                  backgroundColor: 0x3399ff,
                  backgroundAlpha: 70,
                  borderWidth: 2,
                  borderColor: 0x3399ff,
                },
              }),
              windowOf(w),
            ]
          : [windowOf(w)],
      ),
    ),
    h(
      View,
      {
        layer: m.barLayer,
        style: {
          position: "absolute",
          left: 0,
          right: 0,
          bottom: 0,
          height: 30,
          flexDirection: "row",
          gap: 4,
          ...(m.barLayer ? { glass: m.bar } : { backgroundColor: 0x203040 }),
        },
      },
      h(View, { style: { width: 60, ...m.barStyle } }),
      h(
        Text,
        {
          style: {
            fontSize: 11,
            color: 0xffffff,
            textGlow: { color: 0, alpha: 120, radius: 4 },
          },
        },
        m.wins.map((w) => w.title).join(" | "),
      ),
    ),
    m.veil !== null
      ? h(
          View,
          {
            style: {
              position: "absolute",
              left: 0,
              top: 0,
              right: 0,
              bottom: 0,
              backgroundColor: 0,
              backgroundAlpha: m.veil,
            },
          },
          h(View, {
            layer: true,
            style: {
              position: "absolute",
              left: 100,
              top: 80,
              width: 120,
              height: 70,
              shadow: 10,
              backgroundColor: 0xf0f0f0,
              borderRadius: 6,
            },
          }),
        )
      : null,
    m.menu
      ? h(
          View,
          {
            style: {
              position: "absolute",
              left: 20,
              bottom: 24,
              width: 90,
              height: 120,
              ...m.barStyle,
            },
          },
          h(Text, { style: { textAlpha: 200 } }, "Programs"),
        )
      : null,
  );
}

/** Changes something of m, in place; returns what. */
function change(m) {
  const w = m.wins.length ? pick(m.wins) : null;
  const what = pick([
    "move",
    "move",
    "resize",
    "raise",
    "title",
    "client",
    "button",
    "opacity",
    "tint",
    "glass",
    "shadow",
    "hide",
    "open",
    "close",
    "icon",
    "icon",
    "wallpaper",
    "bar",
    "barLayer",
    "menu",
    "veil",
    "dots",
  ]);
  if (what === "open" && m.wins.length < 6) m.wins.push(newWindow());
  else if (what === "icon") {
    const ic = pick(m.icons);
    if (chance(0.5)) ic.s = softStyle();
    else ic.x = int(0, W - 40);
  } else if (what === "wallpaper") m.wallpaper = [color(), color()];
  else if (what === "bar") m.bar = { ...glassAtRandom(), radius: 0 };
  else if (what === "barLayer") m.barLayer = !m.barLayer;
  else if (what === "menu") m.menu = !m.menu;
  else if (what === "dots") m.dots = !m.dots;
  else if (what === "veil") m.veil = m.veil === null ? int(1, 255) : null;
  else if (w === null) return what;
  else if (what === "move") {
    w.x += int(-30, 30);
    w.y += int(-30, 30);
  } else if (what === "resize") {
    w.w = int(40, 260);
    w.h = int(30, 200);
  } else if (what === "raise") {
    m.wins = [...m.wins.filter((x) => x !== w), w];
  } else if (what === "title") w.title = pick(["Paint", "Computer", "نص", ""]);
  else if (what === "client") w.client = chance(0.3) ? null : color();
  else if (what === "button" && w.buttons.length)
    w.buttons[int(0, w.buttons.length - 1)] = softStyle();
  else if (what === "opacity") w.opacity = chance(0.5) ? undefined : rnd();
  else if (what === "tint" && w.glass !== undefined)
    w.glass = { ...w.glass, color: color(), alpha: rnd() * 0.6 };
  else if (what === "glass")
    w.glass = w.glass === undefined ? glassAtRandom() : undefined;
  else if (what === "shadow") w.shadow = int(0, 16);
  else if (what === "hide") w.hidden = !w.hidden;
  else if (what === "close") m.wins = m.wins.filter((x) => x !== w);
  return what;
}

// ---- The compositor, simulated ----

class FakeCompositor {
  textures = new Map();
  scenes = [];
  invalidated = 0;
  released = 0;
  screen = fb.newSurface(W, H);
  present(scene) {
    this.scenes.push(scene);
    check(scene.width === W && scene.height === H, "the scene's size");
    const was = this.textures;
    this.textures = new Map();
    scene.layers.forEach((l, i) => {
      check(l.opaque === (i === 0), `layer ${i} opaque: ${l.opaque}`);
      check(
        l.surface.width >= l.rect.w && l.surface.height >= l.rect.h,
        `layer ${i}'s surface is smaller than it`,
      );
      let t = was.get(l.key);
      if (
        t === undefined ||
        t.of !== l.surface ||
        t.width !== l.rect.w ||
        t.height !== l.rect.h
      ) {
        // The screen's surface is told of anew each time, but has the same pixels.
        const same =
          t !== undefined &&
          t.of.pixels === l.surface.pixels &&
          t.width === l.rect.w &&
          t.height === l.rect.h;
        if (!same) {
          t = fb.newSurface(l.rect.w, l.rect.h);
          t.pixels.fill(0xffff00ff); // what nobody drew
          const all = l.damage.some(
            (d) => d.w === l.rect.w && d.h === l.rect.h,
          );
          check(all, `layer ${i} is new, but not all damaged`);
        }
        t.of = l.surface;
      }
      for (const d of l.damage) {
        check(
          d.x >= 0 &&
            d.y >= 0 &&
            d.x + d.w <= l.rect.w &&
            d.y + d.h <= l.rect.h,
          `layer ${i}'s damage sticks out of it`,
        );
        for (let y = d.y; y < d.y + d.h; y++)
          t.pixels.set(
            l.surface.pixels.subarray(
              y * l.surface.width + d.x,
              y * l.surface.width + d.x + d.w,
            ),
            y * t.width + d.x,
          );
      }
      this.textures.set(l.key, t);
    });
    // Over each other, as they'd be without it.
    fb.target(this.screen);
    fb.clip();
    for (const l of scene.layers) {
      const o = Math.round(l.opacity * 255);
      if (l.glass !== null && o > 0) {
        const x0 = Math.max(0, l.box.x);
        const y0 = Math.max(0, l.box.y);
        const x1 = Math.min(W, l.box.x + l.box.w);
        const y1 = Math.min(H, l.box.y + l.box.h);
        if (x0 < x1 && y0 < y1)
          fb.backdrop(
            l.glass,
            l.box.x,
            l.box.y,
            l.box.w,
            l.box.h,
            o,
            [{ x0, y0, x1, y1 }],
            W,
            H,
          );
      }
      fb.compose(this.textures.get(l.key), l.rect.x, l.rect.y, o);
    }
    fb.target();
  }
  invalidate() {
    this.invalidated++;
    this.textures.clear();
  }
  release() {
    this.released++;
  }
  /** The damage of the scenes since the last call, in pixels, by layer. */
  damage() {
    const n = this.scenes.map((s) =>
      s.layers.map((l) => l.damage.reduce((a, d) => a + d.w * d.h, 0)),
    );
    this.scenes = [];
    return n;
  }
}

// ---- The tests ----

let m = model();
let setTree = () => {};
function App() {
  const [t, set] = useState(() => tree(m));
  setTree = set;
  return t;
}
const problems = [];
const root = R.render(h(App), {
  verify: (p) => {
    if (p.kind === "stale") problems.push(p);
  },
});
await pass(100);
const screen = fb.currentScreen();

async function step(k, composited) {
  const did = [];
  for (let i = int(1, 3); i > 0; i--) did.push(change(m));
  setTree(tree(m));
  await pass(20);
  const want = await drawnOnce(tree(m));
  const name = `${composited ? "composited" : "in memory"}, round ${k} (${did.join(", ")})`;
  for (const p of problems.splice(0))
    check(
      false,
      `${name}: verify: ${p.pixels} stale pixels in ${p.x}, ${p.y}, ${p.w} x ${p.h}`,
    );
  const got = composited ? composited.screen.pixels : screen.pixels;
  // (What's in a layer of its own only for a compositor is blended twice, and so rounded; then blurred, or faded over glass.)
  const faded = m.wins.some(
    (w) => !w.hidden && w.glass !== undefined && w.opacity !== undefined,
  );
  const d = difference(got, want.pixels, composited ? (faded ? 64 : 4) : 0);
  check(
    d.n === 0,
    `${name}: ${d.n} pixels differ, by ${d.most} at most${d.at}`,
  );
  if (d.n > 0 && pictures) {
    writePng("got.png", { pixels: got, width: W, height: H });
    writePng("want.png", want);
  }
}

for (let k = 0; k < ROUNDS; k++) {
  if (k % 40 === 39) m = model();
  await step(k, null);
}
check(presented.n > 0, "the framebuffer is presented without a compositor");

const fake = new FakeCompositor();
let told = 0;
R.onCompositor(() => told++);
R.setCompositor(fake);
check(R.hasCompositor() && told === 1, "the listeners hear of a compositor");
await pass(50);
const before = presented.n;
for (let k = 0; k < ROUNDS; k++) {
  if (k % 40 === 39) m = model();
  await step(k, fake);
}
check(
  presented.n === before,
  "the framebuffer isn't presented with a compositor",
);

// What a compositor is told, and what's repainted for it.
{
  m = model();
  m.barLayer = true;
  m.dots = m.menu = false;
  m.veil = null;
  const g = { ...glassAtRandom(), blur: 8 };
  m.wins = [newWindow(), newWindow(), newWindow()].map((w, i) => ({
    ...w,
    x: 40 + 60 * i,
    y: 30 + 30 * i,
    w: 180,
    h: 120,
    glass: g,
    opacity: undefined,
    client: 0xffffff,
  }));
  const show = async () => {
    setTree(tree(m));
    await pass(20);
  };
  await show();
  await pass(50);
  fake.damage();
  const quiet = async (what, f, expect) => {
    f();
    await show();
    const scenes = fake.scenes;
    const n = fake.damage();
    check(
      n.length === 1 && n[0].every((d, i) => (expect ?? []).includes(i) || !d),
      `${what}: damage ${JSON.stringify(n)}`,
    );
    return scenes[scenes.length - 1];
  };
  const order = (s) =>
    s.layers
      .slice(1)
      .map((l) => m.wins.findIndex((w) => boxes.get(w.id) === l.key));
  let s = await quiet("moving", () => (m.wins[1].x += 7));
  check(s.layers.length === 5, `${s.layers.length} layers, not 5`);
  check(order(s).join() === "0,1,2,-1", `the order is ${order(s)}`);
  check(s.layers[2].box.x === m.wins[1].x, "the box is where it moved");
  s = await quiet("fading", () => (m.wins[1].opacity = 0.5));
  check(Math.abs(s.layers[2].opacity - 0.5) < 0.01, "the opacity");
  s = await quiet("motion", () => (m.wins[1].motion = { scale: 0.9, tilt: 5 }));
  check(s.layers[2].motion.tilt === 5, "the motion");
  s = await quiet(
    "tinting",
    () => (m.wins[1].glass = { ...g, color: 0x123456 }),
  );
  check(s.layers[2].glass.color === 0x123456, "the glass");
  const top = m.wins[0];
  // (The bar has their titles, in their order.)
  s = await quiet("raising", () => (m.wins = [...m.wins.slice(1), top]), [4]);
  check(order(s).join() === "0,1,2,-1", `raised, the order is ${order(s)}`);
  const box = boxes.get(top.id);
  R.pose(box, { opacity: 0.25, motion: { y: 9 } });
  await pass(20);
  s = fake.scenes[fake.scenes.length - 1];
  check(
    fake
      .damage()
      .flat()
      .every((d) => d === 0) &&
      s.layers[3].motion.y === 9 &&
      Math.abs(s.layers[3].opacity - 0.25) < 0.01,
    "pose shows it so and repaints nothing",
  );
  R.pose(box, null);
  await pass(20);
  fake.damage();
  // The same again: nothing to show.
  await show();
  check(fake.damage().length === 0, "a frame that changes nothing is shown");
  // What an app in another agent does.
  R.redraw(box, 40, 50, 10, 10);
  await pass(20);
  const n = fake.damage();
  check(
    n.length === 1 && n[0][3] > 0 && n[0][3] <= 11 * 11 && n[0][0] === 0,
    `redraw: damage ${JSON.stringify(n)}`,
  );
  // What comes after the windows and has no layer gets one.
  s = await quiet("a menu", () => (m.menu = true), [5]);
  check(s.layers.length === 6, "the menu has a layer");
  await quiet("no menu", () => (m.menu = false));
  s = await quiet("a veil", () => (m.veil = 90), [5, 6]);
  check(s.layers.length === 7, "the veil has a layer, and what's in it");
  m.veil = null;
  await show();
  // Motion, on the clock.
  const seen = [];
  const from = clock.now();
  let done = -1;
  motion.animate(
    200,
    motion.easeOut,
    (t) => seen.push(t),
    () => (done = clock.now() - from),
  );
  await pass(400);
  check(
    seen.length > 8 &&
      seen.length < 16 &&
      seen[seen.length - 1] === 1 &&
      seen.every((t, i) => i === 0 || t >= seen[i - 1]),
    `animate: ${seen}`,
  );
  check(done >= 200 && done < 220, `animate was done after ${done} ms`);
  root.resize({ pixels: screen.pixels, width: W, height: H });
  await pass(20);
  check(fake.invalidated === 1, "a resize invalidates");
}
R.setCompositor(null);
await pass(50);
check(fake.released === 1 && told === 2, "the compositor is let go");
{
  const want = await drawnOnce(tree(m));
  const d = difference(screen.pixels, want.pixels, 0);
  check(d.n === 0, `without the compositor: ${d.n} pixels differ${d.at}`);
  const seen = [];
  motion.animate(200, motion.easeOut, (t) => seen.push(t));
  check(seen.join() === "1", `animate without a compositor: ${seen}`);
}
root.unmount();
await pass(50);

// Glass by the numbers.
{
  const flat = async (behind, g) => {
    const s = await drawnOnce(
      h(
        View,
        { style: { flexGrow: 1, backgroundColor: behind } },
        h(View, {
          layer: true,
          style: {
            position: "absolute",
            left: 50,
            top: 50,
            width: 200,
            height: 100,
            glass: g,
          },
        }),
      ),
    );
    return s.pixels[100 * W + 150] & 0xffffff;
  };
  const near = (a, b, tol) =>
    [0, 8, 16].every(
      (s) => Math.abs(((a >>> s) & 255) - ((b >>> s) & 255)) <= tol,
    );
  const plain = {
    color: 0x74b8fc,
    alpha: 0,
    blur: 8,
    saturation: 1,
    streaks: 0,
    radius: 0,
  };
  // Windows 7's own, measured: its Sky over this blue.
  const sky = await flat(0x0a9ff8, { ...plain, alpha: 0.08, afterglow: 0.43 });
  check(near(sky, 0x2782c2, 2), `Sky over 0a9ff8 is ${sky.toString(16)}`);
  for (const c of [0x000000, 0xffffff, 0x0a9ff8, 0x808080]) {
    const same = await flat(c, plain);
    check(
      near(same, c, 1),
      `clear glass over ${c.toString(16)}: ${same.toString(16)}`,
    );
    const tinted = await flat(c, { ...plain, alpha: 1 });
    check(near(tinted, 0x74b8fc, 1), `opaque glass: ${tinted.toString(16)}`);
  }
}

// ---- Pictures, and how long it takes ----

if (pictures !== null) {
  const w = 900;
  const ht = 560;
  const paper = fb.newSurface(w, ht);
  for (let y = 0; y < ht; y++)
    for (let x = 0; x < w; x++) {
      const t = Math.sin(x / 70 + Math.sin(y / 50) * 2);
      const v = Math.sin((x + y) / 23) > 0.6 ? 60 : 0;
      const r = Math.round(120 + 100 * t);
      const g = Math.round(90 + (120 * y) / ht + v / 2);
      const b = Math.round(200 - 90 * t);
      paper.pixels[y * w + x] =
        (0xff000000 | (r << 16) | (Math.min(255, g) << 8) | b) >>> 0;
    }
  const aero = {
    color: 0x74b8fc,
    alpha: 0.08,
    afterglow: 0.43,
    blur: 8,
    saturation: 1,
    streaks: 0.35,
    radius: 7,
  };
  const button = (extra) => ({
    borderRadius: 3,
    borderWidth: 1,
    borderColor: 0x000000,
    borderAlpha: 140,
    innerBorder: { color: 0xffffff, alpha: 130 },
    gradient: [
      { at: 0, color: 0xffffff, alpha: 130 },
      { at: 0.48, color: 0xffffff, alpha: 50 },
      { at: 0.48, color: 0x000000, alpha: 25 },
      { at: 1, color: 0xffffff, alpha: 70 },
    ],
    ...extra,
  });
  const win = (left, top, title) =>
    h(
      View,
      {
        layer: true,
        style: {
          position: "absolute",
          left,
          top,
          width: 460,
          height: 300,
          padding: 8,
          paddingTop: 30,
          borderRadius: 7,
          borderWidth: 1,
          borderColor: 0,
          borderAlpha: 170,
          innerBorder: { color: 0xffffff, alpha: 150 },
          shadow: 16,
          glass: aero,
        },
      },
      h(
        Text,
        {
          style: {
            position: "absolute",
            left: 0,
            top: 0,
            padding: 8,
            paddingX: 14,
            fontFamily: "segoe",
            fontSize: 13,
            color: 0,
            textGlow: { color: 0xffffff, alpha: 210, radius: 12 },
          },
        },
        title,
      ),
      h(
        View,
        {
          style: {
            position: "absolute",
            right: 8,
            top: 0,
            flexDirection: "row",
          },
        },
        h(View, {
          style: {
            width: 28,
            height: 19,
            ...button({ borderRadius: [0, 0, 0, 5] }),
          },
        }),
        h(View, {
          style: { width: 26, height: 19, ...button({ borderRadius: 0 }) },
        }),
        h(View, {
          style: {
            width: 47,
            height: 19,
            ...button({
              borderRadius: [0, 0, 5, 0],
              gradient: [
                { at: 0, color: 0xe8a598, alpha: 230 },
                { at: 0.48, color: 0xcc6654, alpha: 230 },
                { at: 0.48, color: 0xb02a10, alpha: 230 },
                { at: 1, color: 0xdf8d5b, alpha: 230 },
              ],
              glow: { color: 0xffc080, alpha: 200, radius: 10 },
            }),
          },
        }),
      ),
      h(View, {
        style: {
          flexGrow: 1,
          backgroundColor: 0xffffff,
          borderWidth: 1,
          borderColor: 0x506070,
        },
      }),
    );
  const desktop = h(
    View,
    { style: { flexGrow: 1 }, image: paper },
    win(60, 40, "Documents"),
    win(330, 170, "Computer - glass over glass"),
    h(
      View,
      {
        layer: true,
        style: {
          position: "absolute",
          left: 0,
          right: 0,
          bottom: 0,
          height: 40,
          flexDirection: "row",
          paddingLeft: 60,
          gap: 4,
          glass: { ...aero, radius: 0 },
          gradient: [
            { at: 0, color: 0xffffff, alpha: 120 },
            { at: 0.04, color: 0xffffff, alpha: 40 },
            { at: 1, color: 0x000000, alpha: 60 },
          ],
        },
      },
      [0, 1, 2].map((i) =>
        h(View, {
          key: i,
          style: {
            width: 60,
            height: 40,
            ...button(
              i === 1
                ? { glow: { color: 0x80d0ff, alpha: 230, radius: 34 } }
                : {},
            ),
          },
        }),
      ),
    ),
  );
  const s = await drawnOnce(desktop, w, ht);
  const shown = { pixels: s.pixels, width: w, height: ht };
  writePng("glass.png", shown);
  const zoom = fb.newSurface(700, 400);
  for (let y = 0; y < 400; y++)
    for (let x = 0; x < 700; x++)
      zoom.pixels[y * 700 + x] =
        s.pixels[(165 + (y >> 2)) * w + 620 + (x >> 2)];
  writePng("glass-zoom.png", zoom);
  const time = (name, W, H, areas, g) => {
    const t = fb.newSurface(W, H);
    t.pixels.fill(0xff336699);
    fb.target(t);
    const n = 200;
    let start = 0;
    for (let i = -50; i < n; i++) {
      if (i === 0) start = performance.now();
      fb.backdrop(g, 0, 0, W, H, 255, areas, W, H);
    }
    console.log(
      `${name}: ${((performance.now() - start) / n).toFixed(2)} ms (node)`,
    );
    fb.target();
  };
  time(
    "a taskbar, 1280 x 40",
    1280,
    800,
    [{ x0: 0, y0: 760, x1: 1280, y1: 800 }],
    aero,
  );
  time(
    "the frame of a window, 800 x 600",
    1280,
    800,
    [
      { x0: 0, y0: 0, x1: 800, y1: 30 },
      { x0: 0, y0: 30, x1: 8, y1: 592 },
      { x0: 792, y0: 30, x1: 800, y1: 592 },
      { x0: 0, y0: 592, x1: 800, y1: 600 },
    ],
    aero,
  );
  void glass;
}

console.log(`aerotest: ${checks} checks, ${failures} failed (seed ${SEED})`);
process.exit(failures ? 1 : 0);
