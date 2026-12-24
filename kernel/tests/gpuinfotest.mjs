// GPUInfo (src/shell/apps/gpuinfo/) on the host, with what an Intel Arc's
// driver says of its simulated card (tests/arc/): which adapter it opens
// with, that the card's badge is there in every look, that each fact and
// sensor is shown, and that the driver is asked only while a page shows what
// it says. And how a card's link to the computer is found (cards.ts).
//
//   node tests/gpuinfotest.mjs [--png DIR]     (from kernel/; pictures of its pages, too)
import esbuild from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";
import zlib from "zlib";
import { fontFiles } from "../tools/fontmodules.mjs";
import { GUC_FILE, makeFirmware } from "./arc/guc.mjs";
import { PLACE, boot } from "./arc/rig.mjs";

const at = process.argv.indexOf("--png");
const pictures = at < 0 ? null : path.resolve(process.argv[at + 1]);

let failures = 0;
let checks = 0;
function check(what, ok, detail = "") {
  checks++;
  if (ok) return;
  failures++;
  console.log(`FAIL: ${what}${detail === "" ? "" : ` (${detail})`}`);
}
const same = (what, got, right) => {
  const [a, b] = [got, right].map((v) => JSON.stringify(v));
  check(what, a === b, `${a}, not ${b}`);
};

// ---- The driver, on its simulated card ----

const DRIVER_AGENT = 7;
async function driven(arc) {
  const rig = await boot({
    options: { arc },
    files: { [GUC_FILE]: makeFirmware() },
  });
  const { start, readOptions } = rig.arc.arc;
  const driver = start(
    rig.dev,
    readOptions((n) => rig.m.options[n]),
  );
  await rig.m.pass(120000, () => rig.m.over !== undefined);
  return { m: rig.m, driver };
}

// ---- The app's modules, over what's told here ----

/** What the app asks of other agents, and what it's told. */
const told = (globalThis.__gpuinfo = {
  gpus: [],
  driver: null,
  m: null,
  options: {},
  asked: [],
});
const SHIMS = {
  "jsos:intrinsics": `
    import fs from "fs";
    const T = globalThis.__gpuinfo;
    const fonts = ${JSON.stringify(fontFiles().map((f) => path.resolve(f)))};
    const read = (f) => f !== undefined && fs.existsSync(f) ? new Uint8Array(fs.readFileSync(f)) : undefined;
    export const fontFile = (i) => read(fonts[i]);
    export const imageFile = (i) => read(T.images?.[i]);
    export const print = (s) => console.log(s);
    export const timeNow = () => performance.now();
    export const bootOption = (n) => T.options[n];
    export const machineInfo = () => ({ cpu: "AMD Ryzen 5 3600", memory: 32 * 2 ** 30, tscHz: 4e9, firmware: "uefi", bootPartition: null });
    export const agentId = () => 3, agentAlive = () => true;
    export const fbWidth = () => 0, fbHeight = () => 0, fbScreenWidth = () => 1920, fbScreenHeight = () => 1080, fbScale = () => 1, fbBpp = () => 32;
    const none = new Int32Array(4);
    export const fbBackBuffer = () => new Uint32Array(0), fbDirty = () => none, fbFlushed = () => none;
    export const fbPresent = () => {}, fbCursor = () => {}, fbCursorImage = () => {};
    export const fbIconFile = () => undefined;`,
  "@/globals": `
    export const { setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask, performance, console } = globalThis;
    export const setImmediate = globalThis.setImmediate, MessageChannel = undefined;
    export const onPeer = () => {}, postPeer = () => false;`,
  "@/hw/link": `
    const T = globalThis.__gpuinfo;
    export const handle = () => {}, tell = () => true, askNow = () => null, onAgentEnded = () => {}, isDriverAgent = () => false;
    export async function ask(to, name, path) {
      T.asked.push(name);
      if (to === 0 && name === "gpu.list") return structuredClone(T.gpus);
      if (to === 0 && name === "driver.agent") return path === ${JSON.stringify(PLACE)} && T.driver !== null ? ${DRIVER_AGENT} : null;
      if (to === ${DRIVER_AGENT} && name === "driver.facts") return structuredClone(T.driver.facts());
      if (to === ${DRIVER_AGENT} && name === "driver.sensors") return structuredClone(T.driver.sensors());
      throw new Error("nobody answers " + name);
    }`,
};
const src = path.resolve("src");
const out = path.join(os.tmpdir(), `jsos-gpuinfotest-${process.pid}.mjs`);
async function bundle() {
  for (;;)
    try {
      return await esbuild.build({
        stdin: {
          contents: `
            export * as fb from "@/fb";
            export { render } from "@/react-fb";
            export { ThemeContext, rootTextStyle, themeFor, themeState } from "@/shell/theme";
            export { WMContext } from "@/shell/wm";
            export { View } from "@/react-fb";
            export { GpuInfo, GPUINFO_W, GPUINFO_H } from "@/shell/apps/gpuinfo";
            export { badgeOf } from "@/shell/apps/gpuinfo/badge";
            export { busOf } from "@/shell/apps/gpuinfo/cards";
            export { IMAGE_FILES } from "@/pictures";
            export { ART_FILES } from "@/image";
            export { createElement as h, useState } from "react";`,
          resolveDir: process.cwd(),
          loader: "ts",
        },
        bundle: true,
        format: "esm",
        platform: "node",
        outfile: out,
        logLevel: "silent",
        jsx: "automatic",
        define: {
          "process.env.NODE_ENV": '"production"',
          __JSOS_ARCH__: '"x86_64"',
          __JSOS_USER_ARCH__: '"x86_64"',
        },
        banner: {
          js: `import { createRequire as __cr } from "module"; const require = __cr(${JSON.stringify(path.resolve("package.json"))});`,
        },
        plugins: [
          {
            name: "shims",
            setup(b) {
              b.onResolve({ filter: /^(jsos:|@\/|\.)/ }, (a) => {
                const full = a.path.startsWith("@/")
                  ? path.join(src, a.path.slice(2))
                  : a.path.startsWith(".")
                    ? path.resolve(a.resolveDir, a.path)
                    : a.path;
                const name = full.startsWith(src + path.sep)
                  ? `@/${path.relative(src, full).replace(/\.ts$/, "")}`
                  : full;
                if (name in SHIMS) return { path: name, namespace: "shim" };
                if (!name.startsWith("@/")) return undefined;
                for (const end of [
                  "",
                  ".ts",
                  ".tsx",
                  "/index.ts",
                  "/index.tsx",
                ])
                  if (
                    fs.statSync(full + end, { throwIfNoEntry: false })?.isFile()
                  )
                    return { path: full + end };
                return undefined;
              });
              b.onLoad({ filter: /.*/, namespace: "shim" }, (a) => ({
                contents: SHIMS[a.path],
                loader: "js",
                resolveDir: process.cwd(),
              }));
            },
          },
        ],
      });
    } catch (e) {
      // What a shim hasn't got throws when it's called.
      const missing = (e.errors ?? []).map((x) =>
        x.text.match(/^No matching export in "shim:(.*)" for import "(.*)"$/),
      );
      if (missing.length === 0 || missing.includes(null)) throw e;
      for (const [, shim, name] of new Map(
        missing.map((m) => [m[2], m]),
      ).values())
        SHIMS[shim] +=
          `\nexport const ${name} = () => { throw new Error("there's no ${name} here"); };`;
    }
}
await bundle();
const app = await import(out);
fs.unlinkSync(out);
const { fb, h, useState } = app;
told.images = [...app.IMAGE_FILES, ...app.ART_FILES].map((f) =>
  path.resolve("images", f),
);

// ---- A window with it ----

function writePng(file, s) {
  const raw = Buffer.alloc(s.height * (s.width * 3 + 1));
  for (let y = 0; y < s.height; y++)
    for (let x = 0; x < s.width; x++)
      raw.writeUIntBE(
        s.pixels[y * s.width + x] & 0xffffff,
        y * (s.width * 3 + 1) + 1 + x * 3,
        3,
      );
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
  head.set([8, 2, 0, 0, 0], 8);
  fs.mkdirSync(pictures, { recursive: true });
  fs.writeFileSync(
    path.join(pictures, file),
    Buffer.concat([
      Buffer.from("\x89PNG\r\n\x1a\n", "latin1"),
      chunk("IHDR", head),
      chunk("IDAT", zlib.deflateSync(raw)),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  );
}

const real = (ms) => new Promise((r) => setTimeout(r, ms));
/** Until that's so: a second or so, but the computer may have a lot to do. */
async function until(ok) {
  for (let i = 0; i < 400 && !ok(); i++) await real(25);
}
/** The app as its agent shows it (app-agent.ts), told of those cards. */
async function open(look, cards) {
  let surface = fb.newSurface(app.GPUINFO_W, app.GPUINFO_H);
  let resize = null;
  let root = null;
  let last = "";
  const wm = {
    fit(_id, w, height) {
      surface = fb.newSurface(w, height);
      root.resize(surface);
      resize([w, height]);
    },
  };
  function Window() {
    const [[width, height], set] = useState([surface.width, surface.height]);
    resize = set;
    const state = app.themeState(app.themeFor(look), () => {});
    return h(
      app.ThemeContext.Provider,
      { value: state },
      h(
        app.WMContext.Provider,
        { value: wm },
        h(
          app.View,
          {
            style: {
              ...{ width, height, backgroundColor: state.colors.base },
              ...app.rootTextStyle(look, state.colors),
            },
          },
          h(app.GpuInfo, {
            ...{ id: 1, width, height },
            arg: JSON.stringify(cards),
          }),
        ),
      ),
    );
  }
  root = app.render(h(Window), {
    screen: fb.newScreen(surface, { present() {}, cursor() {} }),
    onUncaughtError: (e) => (last = String(e?.stack ?? e)),
  });
  await until(() => "gpuinfo-card" in root.testIds() || last !== "");
  const w = {
    get surface() {
      return surface;
    },
    text: (id) => root.testIds()[id]?.text ?? "",
    async tab(name) {
      const t = root.testIds()[`gpuinfo-tab-${name.replace(/ /g, "")}`];
      const [x, y] = [t.rect.x + 8, t.rect.y + 8];
      root.pointer(x, y, 0);
      root.pointer(x, y, 1);
      root.pointer(x, y, 0);
      root.pointer(2, 2, 0);
      const page = name === "Graphics Card" ? "card" : name.toLowerCase();
      await until(() => `gpuinfo-${page}` in root.testIds());
    },
    close: () => root.unmount(),
  };
  check(`${look}: it's drawn`, last === "", last);
  return w;
}

// ---- What it shows ----

const CARD = {
  ...{ path: PLACE, name: "Intel Arc B580 (Battlemage G21)" },
  ...{ vendor: "Intel", vendorId: 0x8086, deviceId: 0xe20b },
  ...{ subvendor: "ASRock", subsystemId: 0x6020, revision: 0 },
  ...{ bus: "PCIe x8 4.0 @ x8 3.0", driver: "arc", aperture: 16 * 2 ** 30 },
  mode: "1920 x 1080, 32 bit, 100 Hz",
};
const LOOKS = ["classic", "original", "modern", "aero"];
/** Whether the page shows that field with that value. */
const field = (page, name, value) => page.includes(`${name} | ${value}`);

/** With `arc=` that and, if `draws`, gfx=arc. */
async function shown(arc, draws, looks) {
  const { m, driver } = await driven(arc);
  const gpu = { kind: "xe", agent: DRIVER_AGENT, gpu: 1, path: PLACE };
  Object.assign(told, {
    driver,
    gpus: arc === "gpu" ? [{ ...gpu, pci: "0000:0c:00.0", screen: true }] : [],
    options: { arc, ...(draws ? { gfx: "arc" } : {}) },
  });
  const what = `arc=${arc}${draws ? " gfx=arc" : ""}`;
  for (const look of looks) {
    const w = await open(look, [CARD]);
    const save = (page) =>
      pictures === null
        ? null
        : writePng(
            `gpuinfo-${look}-${arc}${draws ? "-gfx" : ""}-${page}.png`,
            w.surface,
          );
    const on = `${what}, ${look}`;
    // (What the driver says comes a moment later.)
    await until(() => /Max Clock \| \d/.test(w.text("gpuinfo-card")));
    let page = w.text("gpuinfo-card");
    await real(50);
    save("card");
    check(
      `${on}: it opens with the Arc`,
      field(
        page,
        "Name",
        arc === "gpu" ? "Intel Arc B580 Graphics" : CARD.name,
      ),
      page,
    );
    for (const [name, value] of [
      ["GPU", "Xe2 (Battlemage)"],
      ["Subvendor", "ASRock"],
      ["Device ID", "8086 E20B"],
      ["Bus Interface", CARD.bus],
      ["Memory Size", "12 GiB"],
      ["Resizable BAR", "On"],
      ["Max Clock", "2850 MHz"],
      ...(arc !== "gpu"
        ? []
        : [
            ["Xe-Cores", "20"],
            ["Vector Engines", "160"],
            ["Memory Type", "GDDR6"],
            ["Bus Width", "192 bit"],
            ["Firmware", "GuC 70.72.1"],
            ["API", draws ? "Xe2 (HAL)" : "None"],
          ]),
    ])
      check(`${on}: ${name}`, field(page, name, value), page);
    // (The badge, which has colors the page's gray, black and white hasn't.)
    const { pixels, width } = w.surface;
    let blue = 0;
    for (let y = 30; y < 100; y++)
      for (let x = width - 80; x < width - 10; x++) {
        const c = pixels[y * width + x];
        if ((c & 255) - ((c >>> 16) & 255) > 60) blue++;
      }
    check(`${on}: the badge`, blue > 300, blue);

    const reads = () => told.asked.filter((n) => n === "driver.sensors").length;
    await w.tab("Sensors");
    m.now += 1000;
    const [before, began] = [reads(), performance.now()];
    await until(() => reads() >= before + 2);
    const took = performance.now() - began;
    check(`${on}: it's read each second`, took > 900 && took < 9000, took);
    // (The graphs are drawn twice a second.)
    await real(600);
    page = w.text("gpuinfo-sensors");
    save("sensors");
    for (const name of [
      ...["GPU Clock", "GPU Temperature", "Memory Temperature"],
      ...(arc === "gpu" ? ["GPU Load", "Memory Used"] : []),
      ...["Frame Rate", "Frame Time", "GPU Time", "Triangles"],
    ])
      check(`${on}: the sensor ${name}`, page.includes(`${name} | `), page);
    check(`${on}: 38 °C`, field(page, "GPU Temperature", "38 °C"), page);

    await w.tab("Advanced");
    page = w.text("gpuinfo-advanced");
    save("advanced");
    check(`${on}: the versions`, field(page, "Graphics IP", "20.01 A0"), page);
    const read = reads();
    await real(1300);
    same(`${on}: nothing's read for a page without it`, reads(), read);
    w.close();
    await real(50);
    told.asked.length = 0;
  }
  await real(1200);
  same(`${what}: nor once it's closed`, told.asked, []);
}
await shown("gpu", true, LOOKS);
await shown("gpu", false, ["classic"]);
await shown("look", false, ["classic"]);

// Without a driver that says anything: as ever.
Object.assign(told, { driver: null, gpus: [], options: {} });
{
  const w = await open("classic", [{ ...CARD, name: "QEMU Standard VGA" }]);
  if (pictures !== null) writePng("gpuinfo-classic-other.png", w.surface);
  const page = w.text("gpuinfo-card");
  check("another card first", field(page, "Name", "QEMU Standard VGA"), page);
  check("what nobody says", field(page, "Memory Size", "Unknown"), page);
  check(
    "its lines",
    page.includes("Max Texture") && !page.includes("Xe-Cores"),
    page,
  );
  same("no taller", w.surface.height, app.GPUINFO_H);
  w.close();
}
{
  const w = await open("classic", []);
  const page = w.text("gpuinfo-card");
  check("no card: the CPU", field(page, "API", "Software (HEL)"), page);
  w.close();
}
for (const [a, file] of [
  [
    { Vendor: "Intel", Architecture: null, Description: CARD.name },
    "gpu/intel-arc-2.png",
  ],
  [
    { Vendor: "Intel", Architecture: "xe-hpg", Description: "Intel Arc A770" },
    "gpu/intel-arc.png",
  ],
  [{ Vendor: "AMD", Architecture: null, Description: "AMD device 744c" }, null],
])
  same(`the badge of ${a.Description}`, app.badgeOf(a), file);

// ---- A card's link ----

/** A function with a PCI Express capability at 0x40: its port's type, and its link's speed and lanes, as it can be and as it is. */
const express = (vendorId, type, can, does, upstream = null) => {
  const words = new Map([
    [0x42, type << 4],
    [0x4c, can[0] | (can[1] << 4)],
    [0x52, does[0] | (does[1] << 4)],
  ]);
  const u16 = (o) => (words.get(o) ?? 0) & 0xffff;
  return {
    ...{ vendorId, upstream, segment: 0, bus: 1, device: 0, fn: 0 },
    capabilities: [{ id: 0x10, offset: 0x40 }],
    config: { u16, u32: (o) => words.get(o) ?? 0 },
  };
};
const [ENDPOINT, ROOT, UP, DOWN] = [0, 4, 5, 6];
const port = express(0x1022, ROOT, [3, 16], [3, 8]);
{
  // The user's Arc: its switch's upstream port has the slot, and the links inside say x1 1.1.
  const up = express(0x8086, UP, [4, 8], [3, 8], port);
  const down = express(0x8086, DOWN, [1, 1], [1, 1], up);
  const arc = express(0x8086, ENDPOINT, [1, 1], [1, 1], down);
  same("a card with a switch", app.busOf(arc), "PCIe x8 4.0 @ x8 3.0");
  const other = express(0x10de, ENDPOINT, [4, 16], [4, 4], down);
  same(
    "one behind another's switch",
    app.busOf(other),
    "PCIe x16 4.0 @ x4 4.0",
  );
  const plain = express(0x10de, ENDPOINT, [4, 16], [3, 16], port);
  same("one in a slot", app.busOf(plain), "PCIe x16 4.0 @ x16 3.0");
}

console.log(
  failures === 0
    ? `GPUInfo shows what it's told (${checks} checks)`
    : `${failures} of ${checks} checks failed`,
);
process.exit(failures === 0 ? 0 : 1);
