// Whose programs' memory is when the POSIX kernel ends (src/posix/service.ts),
// at the system's end or by a crash, while a GPU still writes there: nobody
// else's, before the GPU's driver says that it has let go of it, or the GPU
// is off the bus (src/gpu/ended.ts). Agent 0, the POSIX kernel's agent and
// the driver's each have the kernel's code of their own here, as they do;
// what's behind both kinds of GPU (native/gpu.ts, gpu.ts) is written here.
//
//   node tests/arc/endtest.mjs [-v]     (from kernel/)
import esbuild from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";

const KERNEL = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const VERBOSE = process.argv.includes("-v");
const T = (globalThis.__endtest = { machine: null, agent: 0 });
const M = "const { machine: M, agent: me } = globalThis.__endtest;";
const nothing = (name) => `export class ${name} { receive() {} stop() {} }`;
const contents = {
  "jsos:intrinsics": `${M}
    export const print = (s) => M.print(s);
    export const timeNow = () => M.now;
    export const machineInfo = () => ({ memory: 1 << 30 });
    export const agentAlive = (n) => M.agents.get(n)?.alive === true;`,
  "@/globals": `${M}
    export const queueMicrotask = globalThis.queueMicrotask;
    export const setInterval = (f, ms) => M.every(me, f, ms);
    export const clearInterval = (n) => M.never(n);
    export const onPeer = (f) => void M.agents.get(me).peers.push(f);
    export const postPeer = (to, kind, m) => M.post(me, to, kind, m);
    export const awaitPeer = () => { throw new Error("nobody waits so here"); };
    export class Worker {
      constructor() { this.agent = M.worker(this); }
      postMessage(m) { M.told(this, m); }
      terminate() { M.kill(this.agent); }
    }`,
  "@/clone": `export const deserialize = (x) => x;`,
  "@/fs/client": `${M}
    export const attach = () => {}, filesAgent = () => 99;
    export const detach = (agent) => M.detached(agent);`,
  "@/fs/service": `export const startFilesystem = async () => ({});`,
  "@/devnodes": `export const cardNodes = () => {};`,
  "@/hw/dma": `export const dmaPages = () => { throw new Error("none here"); };`,
  "@/hw/device": `${M}
    export class Device {}
    export const deviceAt = (path) => M.devices.get(path) ?? null;`,
  "@/hw/wait": `${M}
    export const sleep = (ms) => new Promise((r) => M.at(ms, r, me));`,
  "@/hw/pci/pci": `
    export const address = () => "0000:0c:00.0";
    export const COMMAND_BUS_MASTER = 4;
    export const pciCommand = (f, set, clear = 0) => {
      const was = f.command;
      if (!f.stuck) f.command = (was | set) & ~clear;
      return was;
    };`,
  "./netservice": nothing("NetService"),
  "./soundservice": nothing("SoundService"),
  "./serialservice": nothing("SerialService"),
};
const out = path.join(os.tmpdir(), `jsos-endtest-${process.pid}.mjs`);
await esbuild.build({
  stdin: {
    contents: `
      export { stopPrograms, runForSystem } from "./src/posix/service";
      export { addGpu, onGpu } from "./src/gpu/gpu";
      export { addNativeGpu } from "./src/gpu/native/gpu";
      export { openNative } from "./src/gpu/native/client";
      export { GpuClient, gpus } from "./src/gpu/client";`,
    resolveDir: KERNEL,
    loader: "ts",
  },
  bundle: true,
  format: "esm",
  platform: "node",
  define: {
    __JSOS_ARCH__: '"x86_64"',
    __JSOS_USER_ARCH__: '"x86_64"',
    "import.meta.url": '"file:///"',
  },
  outfile: out,
  plugins: [
    {
      name: "shims",
      setup(b) {
        b.onResolve({ filter: /^(jsos:|@\/|\.\/\w+service$)/ }, (a) =>
          a.path in contents ? { path: a.path, namespace: "shim" } : undefined,
        );
        b.onLoad({ filter: /.*/, namespace: "shim" }, (a) => ({
          contents: contents[a.path],
          loader: "js",
        }));
      },
    },
  ],
  logLevel: "error",
});
process.on("exit", () => fs.rmSync(out, { force: true }));

let failures = 0;
let checks = 0;
let label = "";
function check(what, ok, detail = "") {
  checks++;
  if (ok) return;
  failures++;
  console.log(`FAIL: ${label}: ${what}${detail === "" ? "" : ` (${detail})`}`);
}
const settle = () => new Promise((r) => setImmediate(r));
let loads = 0;

/** Agents, their mail and the clock; and the filesystem, which gives what an agent had to whoever's next. */
class Machine {
  now = 1000;
  agents = new Map();
  timers = [];
  order = 0;
  nextAgent = 0;
  printed = [];
  devices = new Map();
  /** Agents whose memory is others' by now, and when it was. */
  given = new Map();
  workers = [];

  agent() {
    const id = this.nextAgent++;
    this.agents.set(id, { alive: true, mail: [], peers: [] });
    return id;
  }
  async load(id = this.agent()) {
    Object.assign(T, { machine: this, agent: id });
    return { id, k: await import(`${pathToFileURL(out)}?${loads++}`) };
  }
  worker(w) {
    this.workers.push(w);
    return this.agent();
  }
  /** The POSIX kernel's agent is told something: its programs end when they're to. */
  told(w, m) {
    if (m.type === "stop")
      this.at(5, () => w.onmessage({ data: { type: "stopped" } }));
  }
  kill(id) {
    Object.assign(this.agents.get(id), { alive: false, mail: [] });
    this.timers = this.timers.filter((t) => t.agent !== id);
  }
  detached(agent) {
    check("it's given back once", !this.given.has(agent));
    this.given.set(agent, this.now);
  }
  print(s) {
    this.printed.push(s);
    if (VERBOSE) console.log(`  | ${s}`);
  }
  at(ms, f, agent = null) {
    const t = { at: this.now + ms, order: this.order++, f, agent };
    this.timers.push(t);
    return t;
  }
  every(agent, f, ms) {
    const n = ++this.order;
    const set = () => {
      const again = () => (set(), f());
      this.at(ms, again, agent).interval = n;
    };
    set();
    return n;
  }
  never(n) {
    this.timers = this.timers.filter((t) => t.interval !== n);
  }
  post(from, to, kind, m) {
    const a = this.agents.get(to);
    if (!a?.alive) return false;
    a.mail.push({ from, kind, data: structuredClone(m) });
    return true;
  }
  async run(ms, done = () => false) {
    const end = this.now + ms;
    for (;;) {
      await settle();
      if (done()) return true;
      const a = [...this.agents.values()].find((x) => x.mail.length > 0);
      if (a !== undefined) {
        const m = a.mail.shift();
        for (const f of a.peers) f(m.from, m.kind, m.data);
        continue;
      }
      this.timers.sort((x, y) => x.at - y.at || x.order - y.order);
      if (this.timers.length === 0 || this.timers[0].at > end) {
        this.now = end;
        return done();
      }
      const t = this.timers.shift();
      this.now = Math.max(this.now, t.at);
      t.f();
    }
  }
  async wait(p) {
    let r = null;
    p.then(
      (value) => (r = { value }),
      (error) => (r = { error }),
    );
    if (!(await this.run(20000, () => r !== null)))
      throw new Error("no answer");
    if (r.error) throw r.error;
    return r.value;
  }
}

/**
 * The machine with the POSIX kernel, which draws with a GPU of that kind (null:
 * there's none): what it was given writes to the kernel's memory until its
 * queue has ended, which takes `ending` ms (Infinity: it never does; null: it
 * fails).
 */
async function boot(kind, { ending = 300 } = {}) {
  const m = new Machine();
  const zero = await m.load();
  const pci = { command: 7, stuck: false };
  const gpu = { writes: false, pci };
  let gone = () => {};
  let driver = null;
  const over = () =>
    new Promise((go, fail) => {
      if (ending === Infinity) return;
      if (ending === null) return fail(new Error("it can't be ended"));
      m.at(ending, () => ((gpu.writes = false), go()));
    });
  if (kind !== null) {
    driver = await m.load();
    const dev = { pci, path: () => "/pci/gpu" };
    m.devices.set("/pci/gpu", dev);
    if (kind === "xe") {
      let last = 0;
      gone = driver.k.addNativeGpu(dev, {
        facts: {},
        space: async () => ++last,
        endSpace: async () => {},
        adopt: () => ++last,
        free: async () => {},
        queue: async () => ++last,
        endQueue: over,
        bind: async () => {},
        run: () => ((gpu.writes = true), new Promise(() => {})),
        used: () => 0,
      });
    } else {
      // In order: it's idle once what it does last is done.
      const none = () => {};
      gone = driver.k.addGpu(dev, {
        capabilities: new Map(),
        ranges: 16,
        openContext: none,
        closeContext: none,
        attach: none,
        create: none,
        back: none,
        destroy: none,
        transfer: () => (gpu.writes = true),
        screen: null,
        idle: (done) => void over().then(done, none),
      });
    }
    await m.run(1);
  }
  zero.k.runForSystem("/usr/bin/draws", [], {});
  await m.run(1);
  const w = m.workers[0];
  if (kind !== null) {
    const p = await m.load(w.agent);
    const [g] = await m.wait(p.k.gpus());
    if (kind === "xe") {
      const c = await m.wait(p.k.openNative(g));
      const space = c.space(false);
      const pages = c.adopt([{ phys: 0x100000, length: 4096 }]);
      const what = { buffer: pages, offset: 0 };
      const b = { va: 0, size: 4096, pat: 1, write: true, what };
      const bound = c.bind(space, [b], [], () => {});
      c.run(c.queue(space, 0, {}), 0, [bound], () => {});
    } else {
      const c = await m.wait(p.k.GpuClient.open(g));
      const r = c.create({});
      c.back(r, [{ phys: 0x100000, length: 4096 }]);
      c.transfer(0, r, {}, false, () => {});
    }
    await m.run(20);
    check("the GPU writes to a program's memory", gpu.writes);
  }
  /** What's to hold at every moment. */
  const writing = () => gpu.writes && (pci.command & 4) !== 0;
  const look = () => {
    if (m.given.has(w.agent) && writing() && !m.harmed) {
      m.harmed = true;
      check("a GPU writes to memory that's somebody else's", false);
    }
    m.at(1, look);
  };
  look();
  return {
    m,
    zero,
    driver,
    gpu,
    w,
    gone: (why) => ((pci.command &= ~4), gone(why)),
    given: () => m.given.has(w.agent),
    kept: () => m.printed.filter((l) => /stays taken/.test(l)).length,
  };
}
/** Both ways the POSIX kernel ends. */
const WAYS = {
  "the system's end": (b) => b.zero.k.stopPrograms(),
  "a crash": async (b) =>
    b.w.onerror({ message: "it failed", preventDefault() {} }),
};

async function test(what, f) {
  label = what;
  const before = failures;
  try {
    await f();
  } catch (e) {
    check(e.stack, false);
  }
  console.log(`${failures === before ? "ok" : "FAILED"}: ${what}`);
}

for (const [way, end] of Object.entries(WAYS)) {
  for (const kind of ["xe", "virgl"]) {
    await test(`${way}: ${kind}, which takes a while`, async () => {
      const b = await boot(kind);
      const over = end(b);
      await b.m.run(250);
      check("not while it writes", !b.given());
      await b.m.wait(over);
      await b.m.run(500);
      check("it's given back then", b.given() && !b.gpu.writes);
      check("nothing's said", b.kept() === 0);
    });
    await test(`${way}: ${kind}, which never ends it`, async () => {
      const b = await boot(kind, { ending: Infinity });
      const from = b.m.now;
      await b.m.wait(end(b));
      check("the system's end goes on", b.m.now - from < 3000, b.m.now - from);
      await b.m.run(10000);
      check("it stays taken", !b.given());
      check("that's said once", b.kept() === 1, b.kept());
    });
    await test(`${way}: ${kind}, which is given up meanwhile`, async () => {
      const b = await boot(kind, { ending: kind === "xe" ? Infinity : 200 });
      const over = end(b);
      await b.m.run(100);
      check("not yet", !b.given());
      b.gone("it doesn't answer");
      await b.m.wait(over);
      await b.m.run(300);
      check("it's off the bus, and it's given back", b.given());
    });
    await test(`${way}: ${kind}, whose driver ends meanwhile`, async () => {
      const b = await boot(kind, { ending: Infinity });
      const over = end(b);
      await b.m.run(100);
      b.m.kill(b.driver.id);
      await b.m.wait(over);
      await b.m.run(100);
      check("it's off the bus", (b.gpu.pci.command & 4) === 0);
      check("it's given back", b.given());
    });
    await test(`${way}: ${kind}, whose driver ended, and that stays on the bus`, async () => {
      const b = await boot(kind, { ending: Infinity });
      b.gpu.pci.stuck = true;
      b.m.kill(b.driver.id);
      await b.m.wait(end(b));
      await b.m.run(5000);
      check("it stays taken", !b.given() && b.kept() === 1);
    });
  }
  await test(`${way}: xe, which can't end a queue`, async () => {
    const b = await boot("xe", { ending: null });
    await b.m.wait(end(b));
    await b.m.run(5000);
    check("it stays taken", !b.given() && b.kept() === 1);
  });
  await test(`${way}: no GPU`, async () => {
    const b = await boot(null);
    const from = b.m.now;
    await b.m.wait(end(b));
    await b.m.run(1);
    check("it's given back at once", b.given() && b.m.now - from < 10);
  });
}
console.log(`${checks} checks, ${failures} failures`);
process.exit(failures === 0 ? 0 : 1);
