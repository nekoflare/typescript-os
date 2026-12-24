// Agents that draw by @/gfx, on the simulated machine beside the driver's:
// agent 0, whose the screen is, with the compositor (src/compositor/), and
// apps'. What they have of the kernel is bundled by esbuild, as the rig's.
// Nothing simulates what shaders draw: a painter is told of each draw, and
// fills the target with a color of the frame's own, so that it's seen where
// a picture went, and whether all of it did.
import esbuild from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";
import { pathToFileURL } from "url";
import { placesOf } from "../xe2/state/tiles.mjs";
import { GUC_FILE, makeFirmware } from "./guc.mjs";
import { link, peers } from "./peers.mjs";
import { KERNEL, boot } from "./rig.mjs";

const FILE = makeFirmware();
export const DRIVER = 1;

/** Set while an agent is loaded: which. */
const T = (globalThis.__arcdesk = { agent: null });
const A = "const { agent: A } = globalThis.__arcdesk;";
const contents = {
  "jsos:intrinsics": `${A}
    export const print = (s) => A.print(s);
    export const timeNow = () => A.m.timeNow();
    export const bootOption = (name) => A.m.options[name];
    export const agentId = () => A.n;
    export const agentAlive = () => true;
    export const machineInfo = () => ({ memory: 32 * 2 ** 30, cpu: "" });
    export const sharedHandle = (b) => A.m.sharedHandle(b);
    export const sharedAdopt = (n) => A.m.sharedAdopt(n);
    export const fbScreenWidth = () => A.desk.size[0], fbScreenHeight = () => A.desk.size[1];
    export const asm = { volatile: () => ({}) };`,
  "@/globals": `${A}
    export const queueMicrotask = globalThis.queueMicrotask;
    export const performance = { now: () => A.m.now };
    export const setInterval = (f, ms = 0) => A.m.every(f, ms);
    export const setTimeout = (f, ms = 0) => A.m.every(f, ms, false);
    export const clearInterval = (n) => void A.m.timers.delete(n);
    export const clearTimeout = clearInterval;
    export const onPeer = (f) => void (A.hears = f);
    export const postPeer = (to, kind, v) => A.post(to, kind, v);
    export const awaitPeer = () => { throw new Error("nobody waits so here"); };`,
  "@/display": `${A} export const followPointer = (f) => void (A.follower = f);`,
  "@/fb": `
    export const INVERT = 0xffffff;
    export const newSurface = (width, height) => ({ width, height, pixels: new Uint32Array(width * height) });`,
  "@/hw/dma": `export const dmaPages = () => { throw new Error("that's the driver's"); };`,
  "@/hw/pci/pci": `export const address = () => "0000:0c:00.0";`,
  "@/hw/device": `export class Device {}`,
};
/** Devices are looked into: what's drawn into which picture (Desk.next). */
const XE2 = "@/gfx/xe2/device";
contents[XE2] = `${A}
    import { createDevice as make } from "${XE2}";
    export { compiling } from "${XE2}";
    export const createDevice = async (...a) => A.desk.spy(await make(...a));`;
const shims = {
  name: "shims",
  setup(b) {
    b.onResolve({ filter: /^(jsos:|@\/)/ }, (a) =>
      a.path in contents && !(a.path === XE2 && a.namespace === "shim")
        ? { path: a.path, namespace: "shim" }
        : undefined,
    );
    b.onLoad({ filter: /.*/, namespace: "shim" }, (a) => ({
      contents: contents[a.path],
      loader: "js",
      resolveDir: KERNEL,
    }));
  },
};
let bundled = null;
function bundle() {
  bundled ??= (async () => {
    const out = path.join(os.tmpdir(), `jsos-arcdesk-${process.pid}.mjs`);
    process.on("exit", () => fs.rmSync(out, { force: true }));
    await esbuild.build({
      stdin: {
        contents: `
          import "./src/gpu/gpu";
          export { createCompositor } from "./src/compositor";
          export { CreateDevice, EnumAdapters } from "./src/gfx/device";
          export { DeviceContext } from "./src/gfx/context";
          export { drawsAs } from "./src/gfx/log";
          export { serialize } from "./src/clone";
          export { gpus } from "./src/gpu/client";
          export { openNative } from "./src/gpu/native/client";
          export { openArc } from "./src/gpu/native/hal";`,
        resolveDir: KERNEL,
        loader: "ts",
      },
      bundle: true,
      format: "esm",
      platform: "node",
      alias: { "@": path.join(KERNEL, "src") },
      define: { __JSOS_ARCH__: '"x86_64"', __JSOS_USER_ARCH__: '"x86_64"' },
      outfile: out,
      plugins: [shims],
      logLevel: "error",
    });
    return out;
  })();
  return bundled;
}
let loads = 0;

class Agent {
  hears = null;
  follower = null;
  constructor(desk, n) {
    Object.assign(this, { desk, m: desk.m, n });
  }
  print(s) {
    this.desk.said.push(s);
    this.m.print(`[${this.n}] ${s}`);
  }
  post(to, kind, v) {
    return this.desk.post(this.n, to, kind, this.k.serialize(v));
  }
}

const rgb = (n) => (0xff000000 | (Math.imul(n, 0x3c6ef3) & 0xffffff)) >>> 0;

export class Desk {
  /** What agents printed. */
  said = [];
  /** The mode fb.c is in. */
  size = [1920, 1080];
  agents = new Map();
  /** A color for each frame, and the picture it's drawn into: where that is, and how it lies there. */
  frames = [];
  /** What's drawn never ends. */
  hangs = false;
  post(from, to, kind, bytes) {
    const at = () => {
      if (to === DRIVER) return peers.hears(from, kind, bytes);
      const a = this.agents.get(to);
      a?.hears?.(from, kind, bytes);
    };
    if (to !== DRIVER && to !== 0 && !this.agents.has(to)) return false;
    // (What came for an agent that isn't there yet waits.)
    if (to !== DRIVER && !this.agents.has(to))
      this.early.push(() => this.m.every(at, 0.02, false));
    else this.m.every(at, 0.02, false);
    return true;
  }
  early = [];

  /** The driver with all its steps done, and nobody that draws. */
  static async boot(o = {}) {
    await link();
    const d = new Desk();
    peers.post = () => true;
    const rig = await boot({
      options: { arc: "gpu", gfx: "arc", log: "10", ...o.options },
      files: { [GUC_FILE]: FILE },
      card: o.card,
    });
    Object.assign(d, rig);
    const { m, arc, dev } = rig;
    // (Agent 0 is told of the GPU before a case has it.)
    const serialize = async () => (await d.agent(0)).k.serialize;
    const write = await serialize();
    peers.post = (to, kind, v) => d.post(DRIVER, to, kind, write(v));
    d.driver = arc["arc"].arcDriver.probe(dev);
    await m.run(d.driver.ready, 300000);
    await m.pass(5);
    return d;
  }
  async agent(n) {
    const a = new Agent(this, n);
    T.agent = a;
    a.k = await import(`${pathToFileURL(await bundle())}?${loads++}`);
    this.agents.set(n, a);
    for (const f of this.early.splice(0)) f();
    return a;
  }

  // -------------------------------------------------------------- painting

  /** From now on draws are painted: `targets`, whose own textures are drawn to, in the order frames come. */
  paint() {
    this.painted = 0;
    this.card.engines.draws = (space) => {
      const f = this.frames.find((f) => !f.done);
      if (this.hangs) return "hang";
      if (f === undefined) return;
      f.done = true;
      this.fill(space, f);
    };
  }
  fill(space, { address, lay, color }) {
    const texels = new Uint32Array(lay.size / 4);
    const { across, down } = placesOf({ ...lay, bytes: 4 });
    for (const y of down)
      for (let x = 0; x < across.length; x += 4)
        texels[(across[x] + y) / 4] = color;
    const all = new Uint8Array(texels.buffer);
    const r = this.card.memory.spaceWrite(space, address, all, "a painter");
    if (r?.bad !== undefined)
      this.m.fail(`a target isn't there: ${r.bad.toString(16)}`);
    this.painted++;
  }
  /** Each frame of a device is one of ours. */
  spy(xe2) {
    const { device } = xe2;
    for (const how of ["Show", "Submit"]) {
      const real = device[how].bind(device);
      device[how] = (encoder, texture, ...rest) => {
        this.next(texture);
        return real(encoder, texture, ...rest);
      };
    }
    return xe2;
  }
  /** The next frame is drawn into `texture` (of xe2/device.ts). */
  next(texture) {
    const { block, lay } = texture;
    const n = this.frames.length + 1;
    const f = {
      ...{ address: block.address, lay },
      ...{ color: rgb(n), n, done: false },
    };
    this.frames.push(f);
    return f;
  }
  /** Which frame the monitor shows all of: 0 if it's none's; null if it's of several, or something isn't written back. */
  shown() {
    const p = this.card.display.picture();
    if (p === null) return null;
    const [first] = p.pixels;
    const f = this.frames.find((f) => f.color === first);
    if (f === undefined) return 0;
    return p.pixels.every((v) => v === first) ? f.n : null;
  }
}
