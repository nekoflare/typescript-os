// What the log says drawing with the card takes (gfx/frame-log.ts, and who
// uses it): when there's a line, on a clock of the case's, and what's in it,
// on the whole driver and the simulated card (../desk.mjs).
import esbuild from "esbuild";
import path from "node:path";
import { Desk } from "../desk.mjs";
import { KERNEL, test } from "../rig.mjs";

const surface = (width, height) => ({
  ...{ width, height },
  pixels: new Uint32Array(width * height),
});
const layer = (s) => {
  const rect = { x: 0, y: 0, w: s.width, h: s.height };
  return {
    ...{ key: s, surface: s, rect, box: rect },
    damage: [{ x: 0, y: 0, w: 64, h: 64 }],
    ...{ opaque: true, glass: null, opacity: 1, motion: null },
  };
};
const app = (k, width = 320, height = 200) => {
  const c = new k.DeviceContext(width, height);
  c.Clear(0x102040);
  c.ColorFill(10, 10, 60, 40, 0xff0000);
  return [c, surface(width, height), 1.5];
};
/** The numbers of a line of frames: how many, in how long, and by name the mean and the worst. */
function numbers(line) {
  const m = /: (\d+) frames in ([\d.]+) s, ([\d.]+) a second; .*?: (.*)$/.exec(
    line,
  );
  if (m === null) return null;
  const parts = [...m[4].matchAll(/([A-Za-z ]+) ([\d.]+) \(([\d.]+)\)/g)];
  return {
    ...{ frames: Number(m[1]), seconds: Number(m[2]), rate: Number(m[3]) },
    parts: Object.fromEntries(
      parts.map(([, name, mean, worst]) => [
        name.trim(),
        [Number(mean), Number(worst)],
      ]),
    ),
  };
}

/** The FrameLog alone, on a clock of the case's. */
async function alone(options) {
  const T = (globalThis.__framelog = {
    now: 1000,
    timers: new Map(),
    said: [],
  });
  const { outputFiles } = await esbuild.build({
    entryPoints: [path.join(KERNEL, "src/gfx/frame-log.ts")],
    ...{ bundle: true, format: "esm", write: false, logLevel: "error" },
    plugins: [
      {
        name: "shims",
        setup(b) {
          b.onResolve({ filter: /^(jsos:|@\/)/ }, (a) => ({
            ...{ path: a.path, namespace: "shim" },
          }));
          b.onLoad({ filter: /.*/, namespace: "shim" }, () => ({
            contents: `const T = globalThis.__framelog;
              let last = 0;
              export const print = (s) => void T.said.push(s);
              export const performance = { now: () => T.now };
              export const setTimeout = (f, ms) => (T.timers.set(++last, { at: T.now + ms, f }), last);
              export const clearTimeout = (n) => void T.timers.delete(n);`,
          }));
        },
      },
    ],
  });
  const code = `${outputFiles[0].text}\n// ${loads++}`;
  const { FrameLog } = await import(
    `data:text/javascript,${encodeURIComponent(code)}`
  );
  const pass = (ms) => {
    for (const until = T.now + ms; ;) {
      const [due] = [...T.timers]
        .filter(([, { at }]) => at <= until)
        .sort(([, x], [, y]) => x.at - y.at);
      if (due === undefined) return void (T.now = until);
      T.timers.delete(due[0]);
      T.now = Math.max(T.now, due[1].at);
      due[1].f();
    }
  };
  const log = new FrameLog({
    ...{ name: "gfx: x", before: "app", after: "vblank", ...options },
  });
  return {
    ...{ T, log, pass, said: T.said },
    /** For so long, a frame each so many ms that takes `all`. */
    draw(ms, each, all = 4) {
      for (const until = T.now + ms; T.now < until;) {
        log.begin(320, 200, 4);
        pass(all);
        const parts = { before: 1, cpu: all / 4, gpu: null, after: all / 2 };
        log.done({ ...parts, all });
        pass(each - all);
      }
    },
  };
}
let loads = 0;

test("frame log: when there's a line", async (t) => {
  const d = await alone();
  const { log, said, T } = d;
  log.compile("vs");
  log.compiled("vs", 10, 1024);
  log.compile("trace");
  log.compiled("trace", 300, 20480);
  log.compiled("fs", 20, 1024);
  t.same("what's begun, once", said.splice(0), [
    "gfx: x: compiling shaders, first vs",
  ]);
  d.draw(1, 10, 8);
  t.same("the first frame", said, [
    "gfx: x: 320x200, 4 samples a pixel; 3 shaders compiled in 330 ms (trace in 300), 22.0 KiB of code in all; the first frame took 8.0 ms",
  ]);
  d.draw(23000, 10);
  t.same("after 2 s, and each 10", said.length, 4);
  t.same(
    "of all the time",
    said.slice(1).map((s) => Math.round(numbers(s).seconds)),
    [2, 10, 10],
  );
  t.same(
    "a line",
    said[3],
    "gfx: x: 320x200, 4 samples a pixel: 1000 frames in 10.0 s, 100.0 a second; ms each, and the worst: app 1.0 (1.0), CPU 1.0 (1.0), vblank 2.0 (2.0), all 4.0 (4.0)",
  );
  // The worst is of its own ten seconds only.
  d.pass(20000);
  const before = said.length;
  d.draw(1, 100, 90);
  d.draw(21000, 10);
  t.same("the worst", numbers(said[before]).parts.all[1], 90);
  t.same("is over", numbers(said[before + 1]).parts.all[1], 4);
  // One who draws no more is quiet, but for the last of it.
  d.pass(300000);
  const quiet = said.length;
  d.pass(300000);
  t.same("nothing, of nothing", said.length, quiet);
  t.same("and no timers", T.timers.size, 0);
  log.compile("late");
  log.compiled("late", 50, 1024);
  t.same("another, later", said.splice(quiet), [
    "gfx: x: compiling shaders, first late",
  ]);
  d.draw(500, 10);
  log.end();
  t.same("what was left", said.length, quiet + 1);
  t.check("with what's new", /1 shaders .*late/.test(said.at(-1)), said.at(-1));
  t.same("no timers", T.timers.size, 0);
  // Ended in the middle of a frame, and once more.
  log.begin(1, 1, 1);
  log.end();
  log.end();
  t.same("nothing more", [said.length, T.timers.size], [quiet + 1, 0]);
});

test("frame log: few frames, and one that doesn't come", async (t) => {
  const d = await alone({ least: 30 });
  const { log, said } = d;
  d.draw(1, 500);
  d.draw(120000, 500);
  t.check("a caret's", said.length <= 4, said.join("; "));
  const before = said.length;
  d.draw(600000, 60000);
  t.check("a clock's", said.length - before <= 11, said.length - before);
  log.begin(320, 200, 1);
  d.pass(30000);
  const late = said.filter((s) => /isn't there after/.test(s));
  t.same("late, once", late.length, 1);
  t.check("soon", Number(/after (\d+)/.exec(late[0])?.[1]) < 10001, late[0]);
  log.done({ before: null, cpu: 1, gpu: 1, after: 1, all: 30000 });
  d.pass(60000);
  t.check("and it's there", / 30000 \(30000\)/.test(said.at(-1)), said.at(-1));
});

test("frame log: an app's device, and the compositor", async (t) => {
  const d = await Desk.boot();
  d.paint();
  const { k } = await d.agent(7);
  k.drawsAs("doom-rt");
  const device = await d.m.run(k.CreateDevice());
  d.said.length = 0;
  const lines = async (first, last, least) => {
    const [compiling, start, frames, ...more] = d.said;
    t.same("three lines", more, []);
    t.check(
      "what's begun",
      /: compiling shaders, first \w+$/.test(compiling),
      compiling,
    );
    t.check("the first frame's", first.test(start), start);
    const n = numbers(frames);
    t.check("all frames'", n !== null && n.frames >= least, frames);
    const { CPU, GPU, all, [last]: after } = n.parts;
    t.check("their parts", GPU !== undefined, d.said[2]);
    t.check("are of the whole", CPU[0] + after[0] <= all[0] + 0.2, d.said[2]);
    return n;
  };
  for (const until = d.m.now + 2100; d.m.now < until;) {
    await d.m.run(device.Present(...app(k)));
    await d.m.pass(80);
  }
  const n = await lines(
    /^gfx: doom-rt: Intel Arc B580 Graphics: 320x200, 4 samples a pixel; \d+ shaders compiled in [\d.]+ ms \(\w+ in [\d.]+\), [\d.]+ KiB of code in all; the first frame took [\d.]+ ms$/,
    "reading back",
    20,
  );
  t.same("the app's part", n.parts.app, [1.5, 1.5]);
  device.Release();
  await d.m.pass(1000);

  const zero = d.agents.get(0).k;
  const c = await d.m.run(zero.createCompositor());
  d.said.length = 0;
  const wall = surface(1920, 1080);
  for (const until = d.m.now + 2100; d.m.now < until;) {
    c.present({ width: 1920, height: 1080, layers: [layer(wall)] });
    await d.m.pass(100);
  }
  const m = await lines(
    /^compositor: Intel Arc B580 Graphics: 1920x1080; \d+ shaders /,
    "vblank",
    15,
  );
  t.check("it takes scenes", m.parts.scenes !== undefined, d.said[2]);
  t.check("a vblank isn't far", m.parts.vblank[1] < 34, d.said[2]);
  c.release();
  await d.m.pass(400);
});
