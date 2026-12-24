// What cases use: the driver's modules, bundled by esbuild with what's below
// them replaced by the simulated machine (machine.mjs) and card (card.mjs),
// and loaded anew for each case.
//
//   import { test, boot } from "../rig.mjs";
//   test("the clock is asked for", async (t) => {
//     const { m, card, arc, dev } = await boot({ options: { arc: "look" } });
//     const { openRegisters } = arc["registers"];     // drivers/arc/registers.ts
//     ...
//     t.check("GMD_ID", card.peek(0xd8c) === 0x05004000);
//   });
//
// A case fails by a check(), by what it throws, and by whatever the machine
// or the card finds wrong (m.fail): what a case does wrong on purpose it
// says before, m.expect(/pattern/).
import esbuild from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";
import { Card } from "./card.mjs";
import { Machine } from "./machine.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const KERNEL = path.resolve(HERE, "../..");
const DRIVER = path.resolve(KERNEL, "../drivers/arc");

export const verbose = process.argv.includes("-v");

// ----------------------------------------------------------------- the kernel

/** Set while a bundle is loaded: whose it is. */
const T = (globalThis.__arctest = { machine: null });
const M = "const { machine: M } = globalThis.__arctest;";
const contents = {
  "jsos:intrinsics": `${M}
    export const print = (s) => M.print(s);
    export const timeNow = () => M.timeNow();
    export const bootOption = (name) => M.options[name];
    export const mapPhys = (at, n, uncached) => M.mapPhys(at, n, uncached);
    export const physRead = (at, width) => M.physRead(at, width);
    export const physWrite = (at, width, v) => M.physWrite(at, width, v);
    export const physWrite64 = (at, lo, hi) => M.physWrite64(at, lo, hi);
    export const deviceMemory = (at, n) => M.deviceMemory(at, n);
    export const dmaAlloc = (n, low, shared) => M.dmaAlloc(n, low, shared);
    export const sharedHandle = (b) => M.sharedHandle(b);
    export const sharedAdopt = (n) => M.sharedAdopt(n);
    export const irqEnable = (on) => M.irqEnable(on);
    export const fbPanicScreen = (w) => M.fbPanicScreen(w);
    export const machineInfo = () => ({ cpu: "simulated", memory: 32 * 2 ** 30, tscHz: 4e9, firmware: "uefi", bootPartition: null });
    export const agentId = () => 1, agentAlive = () => true;
    export const asm = { volatile: () => (M.fence(), {}) };`,
  "@/globals": `${M}
    export const queueMicrotask = globalThis.queueMicrotask;
    export const setInterval = (f, ms = 0) => M.every(f, ms);
    export const clearInterval = (n) => void M.timers.delete(n);
    export const setTimeout = (f, ms = 0) => M.every(f, ms, false);
    export const clearTimeout = clearInterval;
    export const onPeer = () => {}, postPeer = () => {}, deliverMessages = () => {};`,
  "@/hw/wait": `${M}
    export const sleep = (ms) => M.sleep(ms);
    export const timer = (ms) => {
      let live = true;
      return {
        done: new Promise((r) => M.every(() => live && r(), ms, false)),
        cancel: () => void (live = false),
      };
    };
    export const waitFor = () => { throw new Error("waitFor: nothing runs meanwhile, in an agent"); };`,
  "@/hw/driverlog": `${M}
    export const driverLog = () => ({
      line: (s) => M.line(s),
      kept: async (ms = 5000) => {
        await M.sleep(M.keeps ? 0.5 : ms);
        if (M.keeps) M.kept = M.log.length;
        return M.keeps;
      },
      lost: "it takes too long",
      over: (s) => { M.over = s; M.line("arc: " + s); },
    });`,
  "@/hw/firmware": `${M}
    export const firmware = async (name) => {
      await M.sleep(1);
      const f = M.files[name] ?? null;
      if (f instanceof Error) throw f;
      return f;
    };`,
  "@/hw/pci/bridges": `${M}
    const said = () => M.card.bridges.map((b) => ({ address: b.address, before: b.command, after: b.command }));
    export const bridgesAbove = async () => (await M.sleep(0.1), said());
    export const busMasterAbove = async () => {
      await M.sleep(0.1);
      const was = said();
      for (const b of M.card.bridges) b.command |= 4;
      return was.map((b) => ({ ...b, after: b.before | 4 }));
    };`,
  "@/hw/driver-agent": `${M} export const bootScreen = () => M.screen;`,
  "@/hw/irq/irq": `export const interruptsRunning = () => true;`,
  "@/hw/device": `
    import { pciBar, pciCommand } from "@/hw/pci/pci";
    import { Phys } from "@/hw/io";
    ${M}
    export class NotYet extends Error {}
    export class Device {
      children = []; parent = null; ids = []; resources = []; pci = null; lines = [];
      driver = null; instance = null; problem = null;
      constructor(bus, name, description) { Object.assign(this, { bus, name, description }); }
      add(d) { d.parent = this; this.children.push(d); return d; }
      path() { return this.place ?? (this.parent ? this.parent.path() : "") + "/" + this.name; }
      memBar(i) { const b = pciBar(this.pci, i); return new Phys(b.address, b.size, true); }
      bar(i) { return this.memBar(i); }
      pciEnable(master) { pciCommand(this.pci, master ? 6 : 2); }
      pciIntx(on) { pciCommand(this.pci, on ? 0 : 0x400, on ? 0x400 : 0); }
    }
    export const root = new Device("root", "", "The machine");
    export const addDevice = (parent, d) => parent.add(d);
    export const removeDevice = (d) => {
      const all = d.parent?.children ?? [];
      if (all.includes(d)) all.splice(all.indexOf(d), 1);
    };
    export const memoryOwner = () => null;`,
  "@/hw/pci/pci": `
    export const COMMAND_IO = 1, COMMAND_MEMORY = 2, COMMAND_BUS_MASTER = 4, COMMAND_INTX_DISABLE = 0x400;
    export const CAP_MSI = 5, CAP_PCIE = 0x10, CAP_MSIX = 0x11;
    export const pciCommand = (f, set, clear = 0) => {
      const old = f.config.u16(4);
      f.config.w16(4, (old | set) & ~clear & 0xffff);
      return old;
    };
    export const findCapability = (f, id) => f.capabilities.find((c) => c.id === id) ?? null;
    export const pciBar = (f, index) => f.bars.find((b) => b.index === index) ?? null;
    export const address = () => "0000:0c:00.0";`,
  "@/hw/pci/msi": `
    import { pciCommand } from "@/hw/pci/pci";
    ${M}
    export const pciVectors = (dev, name, handler, o = {}) => {
      if (!(o.kinds ?? ["msix", "msi", "intx"]).includes("msi")) throw new Error("it has MSI only");
      pciCommand(dev.pci, 4 | 0x400);
      M.handler = handler;
      M.card.msi = true;
      const line = {
        name, handler,
        free: () => { M.card.msi = false; M.handler = null; },
        mask: () => {},
      };
      dev.lines.push(line);
      return { kind: "msi", lines: [line] };
    };
    export const describeVectors = () => "MSI";`,
  "@/display-adapter": `${M}
    export const registerDisplayAdapter = (a, now, fb) => void M.adapters.push({ adapter: a, now, fb });
    export const displayModesChanged = (a) => void M.told.push(["displayModesChanged", a]);
    export const bootFramebuffer = () => M.screen;
    export const STANDARD_SIZES = [[640, 480], [800, 600], [1024, 768], [1280, 720], [1920, 1080]];`,
};
// (fbEdid: what the firmware read of the monitor.)
contents["jsos:intrinsics"] += `
    export const fbEdid = () => M.firmwareEdid;`;
const shims = {
  name: "shims",
  setup(b) {
    b.onResolve({ filter: /^(jsos:|@\/)/ }, (a) => {
      if (a.path in contents) return { path: a.path, namespace: "shim" };
      const at = path.join(KERNEL, "src", a.path.slice(2));
      for (const end of [".ts", ".tsx", "/index.ts"])
        if (fs.existsSync(at + end)) return { path: at + end };
      return undefined;
    });
    b.onLoad({ filter: /.*/, namespace: "shim" }, (a) => ({
      contents: contents[a.path],
      loader: "js",
      resolveDir: KERNEL,
    }));
  },
};

/** What of the kernel's own cases have beside the driver, under these names. */
const KERNELS = {
  edid: "@/hw/display/edid",
  dma: "@/hw/dma",
  device: "@/hw/device",
};
const BROKEN = new Set();
const options = (names, outfile) => ({
  stdin: {
    contents: `${names.map(([, f], i) => `import * as m${i} from ${JSON.stringify(f)};`).join("\n")}
      export default { ${names.map(([n], i) => `${JSON.stringify(n)}: m${i}`).join(", ")} };`,
    resolveDir: KERNEL,
    loader: "ts",
  },
  bundle: true,
  format: "esm",
  platform: "node",
  nodePaths: [path.join(KERNEL, "node_modules")],
  define: {
    __JSOS_ARCH__: '"x86_64"',
    __JSOS_USER_ARCH__: '"x86_64"',
    ...Object.fromEntries(
      ["setTimeout", "clearTimeout", "setInterval", "clearInterval"].map(
        (n) => [n, `__arctimers.${n}`],
      ),
    ),
  },
  banner: {
    js: `const __arctimers = ((M) => ({
      setTimeout: (f, ms = 0) => M.every(f, ms, false), clearTimeout: (n) => void M.timers.delete(n),
      setInterval: (f, ms = 0) => M.every(f, ms), clearInterval: (n) => void M.timers.delete(n),
    }))(globalThis.__arctest.machine);`,
  },
  outfile,
  plugins: [shims],
  logLevel: "silent",
});
let bundled = null;
function bundle() {
  bundled ??= (async () => {
    // Every module of the driver, under its path in drivers/arc, without .ts.
    const files = fs
      .readdirSync(DRIVER, { recursive: true })
      .filter((f) => f.endsWith(".ts") && f !== "main.ts")
      .map((f) => f.slice(0, -3));
    const names = [
      ...files.map((f) => [f, path.join(DRIVER, f)]),
      ...Object.entries(KERNELS).map(([n, f]) => [`kernel/${n}`, f]),
    ];
    const out = path.join(os.tmpdir(), `jsos-arctest-${process.pid}.mjs`);
    process.on("exit", () => fs.rmSync(out, { force: true }));
    // A module that can't be built (somebody's writing it) costs the cases that
    // need it, and no others.
    const without = new Set();
    for (;;) {
      const there = names.filter(([, f]) => !without.has(f));
      try {
        await esbuild.build(options(there, out));
        return out;
      } catch (e) {
        // What a shim hasn't got throws when it's called.
        let more = false;
        for (const x of e.errors ?? []) {
          const [, shim, name] =
            x.text.match(
              /^No matching export in "shim:(.*)" for import "(.*)"$/,
            ) ?? [];
          if (shim === undefined) continue;
          more = true;
          contents[shim] +=
            `\nexport const ${name} = () => { throw new Error("the rig has no ${name} of ${shim}"); };`;
        }
        if (more) continue;
        const bad = (e.errors ?? [])
          .map((x) => path.resolve(process.cwd(), x.location?.file ?? ""))
          .map((f) => f.replace(/\.ts$/, ""))
          .filter((f) => there.some(([, g]) => g === f));
        if (bad.length === 0) throw e;
        // Who imports it can't be built either, and is found the same way.
        for (const f of bad) {
          without.add(f);
          BROKEN.add(f + ".ts");
        }
        for (const x of e.errors.slice(0, 3))
          console.log(
            `(can't be built: ${x.location?.file}:${x.location?.line}: ${x.text})`,
          );
      }
    }
  })();
  return bundled;
}
let loads = 0;
/** The driver's modules by name ("registers", "display/plane"), loaded for that machine alone. */
export async function load(m) {
  const out = await bundle();
  T.machine = m;
  return (await import(`${pathToFileURL(out)}?${loads++}`)).default;
}

// ------------------------------------------------------------ a card to drive

export const PLACE = "/PCI0/00:03.1/0a:00.0/0b:01.0/0c:00.0";
/** The function as agent 0 would describe it. */
function pciFunction(card) {
  return {
    segment: 0,
    bus: 0x0c,
    device: 0,
    fn: 0,
    vendorId: 0x8086,
    deviceId: 0xe20b,
    classCode: 3,
    subclass: 0,
    progIf: 0,
    revision: 0,
    headerType: 0,
    subsystemVendor: 0x1849,
    subsystemId: 0x6020,
    bars: [
      {
        index: 0,
        kind: "memory",
        address: card.bar0,
        size: card.bar0Size,
        is64: true,
        prefetchable: false,
      },
      {
        index: 2,
        kind: "memory",
        address: card.bar2,
        size: card.bar2Size,
        is64: true,
        prefetchable: true,
      },
    ],
    capabilities: [
      { id: 0x10, offset: 0x40, name: "PCI Express" },
      { id: 0x05, offset: 0xac, name: "MSI" },
      { id: 0x01, offset: 0xd0, name: "Power Management" },
    ],
    interruptPin: 1,
    interruptLine: 0xff,
    secondaryBus: null,
    subordinateBus: null,
    host: { name: "PCI0", segment: 0, busStart: 0, busEnd: 255, windows: [] },
    upstream: null,
    config: {
      u8: (o) => card.config(o, 8),
      u16: (o) => card.config(o, 16),
      u32: (o) => card.config(o, 32),
      w8: (o, v) => card.configWrite(o, 8, v),
      w16: (o, v) => card.configWrite(o, 16, v),
      w32: (o, v) => card.configWrite(o, 32, v),
    },
  };
}

let machines = [];
/**
 * A machine with a card and the driver's modules:
 *   { m, card, arc: modules by name, dev, screen }.
 * `options`: boot options; `files`: firmware by name; `card`: Card's
 * options (faults, fuses, bridges, monitor, ...); `keeps`: whether the log
 * gets to the disk.
 */
export async function boot(o = {}) {
  // (Whom a case before had the driver write to is gone: peers.mjs.)
  if (globalThis.__arcpeers) globalThis.__arcpeers.post = () => true;
  const m = new Machine({
    verbose,
    options: o.options,
    files: o.files,
    keeps: o.keeps,
  });
  machines.push(m);
  const card = new Card(m, o.card);
  const { boot: b } = card.display;
  m.screen =
    o.screen === undefined
      ? {
          address: card.bar2 + b.vram,
          width: b.width,
          height: b.height,
          owner: PLACE,
        }
      : o.screen;
  const arc = await load(m);
  const dev = new arc["kernel/device"].Device(
    "pci",
    "0c:00.0",
    "Display controller: Intel e20b",
  );
  dev.place = PLACE;
  dev.pci = pciFunction(card);
  return { m, card, arc, dev, screen: m.screen };
}
/** BAR 0 as `pci` maps it, for cases that begin after that step. */
export function mapped({ m, card }) {
  m.mapPhys(card.bar0, card.bar0Size, true);
  return card.bar0;
}
/** A log that a case can look at: its `lines`. */
export function caseLog(m) {
  const lines = [];
  const say = (s) => void (lines.push(s), m.print(s));
  return {
    lines,
    step: async (n) => say(`step ${n}`),
    say,
    ok: (r) => say(`ok ${r ?? ""}`),
    stop: (w) => say(`STOP ${w}`),
  };
}

// ------------------------------------------------------------------- the cases

const cases = [];
export const test = (name, f) => void cases.push({ name, f });
/** Not written in the driver yet: the case says so, and isn't a failure. */
export class NotThere extends Error {}

/** Runs those whose name has `filter` in it; whether all went well. */
export async function runCases(filter = "") {
  let failed = 0;
  let checks = 0;
  const waiting = [];
  let before = [];
  // SHARE=2/4: the second of four parts, which can be run side by side. (Cases that are next to each other are alike, and take as long.)
  const [share, shares] = (process.env.SHARE ?? "1/1").split("/").map(Number);
  if (!(share >= 1 && share <= shares))
    throw new Error(`SHARE=${process.env.SHARE}: it's like 2/4`);
  const chosen = cases
    .filter(({ name }) => name.includes(filter))
    .filter((_, n) => n % shares === share - 1);
  for (const { name, f } of chosen) {
    if (verbose) console.log(`---- ${name}`);
    const began = performance.now();
    machines = [];
    // (A case before may have been others' agents (peers.mjs), on a machine that's gone by now.)
    const { __arcpeers: peers } = globalThis;
    if (peers !== undefined)
      Object.assign(peers, { hears: null, post: () => true });
    const bad = [];
    const t = {
      check(what, ok, detail = "") {
        checks++;
        if (!ok) bad.push(`${what}${detail === "" ? "" : ` (${detail})`}`);
      },
      same(what, got, right) {
        const [a, b] = [got, right].map((v) => JSON.stringify(v));
        this.check(what, a === b, a === b ? "" : `${a}, not ${b}`);
      },
      /** That it throws (or rejects), with a message like that. */
      async throws(what, f, like = /./) {
        let e = null;
        try {
          await f();
        } catch (x) {
          e = x;
        }
        this.check(
          what,
          e !== null && like.test(e.message),
          e === null ? "it didn't throw" : e.message,
        );
        return e;
      },
    };
    try {
      await f(t);
    } catch (e) {
      if (e instanceof NotThere || /not written$/.test(e?.message ?? "")) {
        waiting.push(`${name}: ${e.message}`);
        continue;
      }
      bad.push(`it threw ${e?.stack ?? e}`);
    }
    for (const m of machines) {
      bad.push(...m.wrong.map((w) => `the simulator: ${w}`));
      bad.push(
        ...m.missing().map((w) => `nobody minded, but should have: ${w}`),
      );
      if (m.longestOff > 0.5)
        bad.push(`interrupts were off for ${m.longestOff.toFixed(3)} ms`);
      if (!m.interrupts) bad.push("interrupts are still off");
    }
    // (Modules are never unloaded, and a driver's keep their machine: what's
    // in that goes, or each case would keep its card's memory for good. The
    // case before's, as what a case began may still end after it.)
    for (const m of before) for (const k of Object.keys(m)) m[k] = null;
    before = machines;
    if (process.argv.includes("-t"))
      console.log(
        `${(performance.now() - began).toFixed(0).padStart(6)} ms ${(process.memoryUsage().rss / 2 ** 20).toFixed(0).padStart(5)} MB  ${name}`,
      );
    if (bad.length > 0) {
      failed++;
      for (const b of bad.slice(0, 12)) console.log(`FAIL: ${name}: ${b}`);
      if (bad.length > 12) console.log(`      and ${bad.length - 12} more`);
    }
  }
  for (const w of waiting) console.log(`(waits for the driver: ${w})`);
  console.log(
    failed === 0
      ? `all of ${chosen.length - waiting.length} cases pass (${checks} checks)`
      : `${failed} cases failed`,
  );
  return failed === 0;
}
