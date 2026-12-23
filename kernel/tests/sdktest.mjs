// tsos:driver as drivers from outside get it (src/hw/sdk/v1.ts), on the host:
// the module is given false layers (a device whose registers are bytes, network
// cards and sound outputs that write down what they're told), and drivers written
// here. What it promises (../packages/driver-sdk/api/1.d.ts) is checked: how a
// start may end, that a driver's throw stays the device's problem, what's refused,
// and that all is taken back, in order. And that what's made of abi.txt and api/
// is what they say.
//
//   node tests/sdktest.mjs     (from kernel/)
import { spawnSync } from "child_process";
import esbuild from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";
import v8 from "v8";
import vm from "vm";
import { said as triedSays } from "../../packages/driver-sdk/src/log.ts";
import { readBuiltins } from "../tools/sdk.mjs";

v8.setFlagsFromString("--allow-natives-syntax");
const runMicrotasks = new Function("%PerformMicrotaskCheckpoint()");
let checks = 0;
let failures = 0;
function fail(msg) {
  failures++;
  console.log(`FAIL: ${msg}`);
}
function same(what, got, want) {
  checks++;
  const [g, w] = [JSON.stringify(got), JSON.stringify(want)];
  if (g !== w) fail(`${what}: ${g}, not ${w}`);
}
function throws(what, why, f) {
  checks++;
  try {
    f();
  } catch (e) {
    if (!why.test(String(e))) fail(`${what}: ${e}`);
    return;
  }
  fail(`${what}: it doesn't throw`);
}

/** The same of what gives a promise. */
async function throwsLater(what, why, f) {
  let threw = null;
  await f().catch((e) => (threw = e));
  throws(what, why, () => {
    if (threw !== null) throw threw;
  });
}

// ---------------------------------------------------------------- the false layers

/** What happened, in order. */
let events = [];
let printed = [];
const happened = () => events.splice(0);
const said = () => printed.splice(0);
let nextPhys = 0x100000;
const nics = [];
const pcms = [];
const ports = [];
/** What the agent answers, and what the agent of USB's controllers does. */
const handlers = new Map();
let asked = async () => null;
const layers = {
  print: (s) => void printed.push(s),
  runMicrotasks,
  timeNow: () => performance.now(),
  asm: { volatile: () => void events.push("barrier") },
  dmaAlloc: (n, bits, shared) => {
    const size = Math.ceil(n / 4096) * 4096;
    const phys = nextPhys;
    nextPhys += size;
    events.push(`dmaAlloc ${size} ${bits}${shared ? " shared" : ""}`);
    const buffer = shared ? new SharedArrayBuffer(size) : new ArrayBuffer(size);
    return { bytes: shared ? buffer : new Uint8Array(buffer), phys };
  },
  tell: (to, name, ...args) => void events.push([to, name, ...args].join(" ")),
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  timer: (ms) => {
    let t;
    const done = new Promise((r) => (t = setTimeout(r, ms)));
    return { done, cancel: () => clearTimeout(t) };
  },
  COMMAND_IO: 1,
  COMMAND_MEMORY: 2,
  COMMAND_BUS_MASTER: 4,
  pciBar: (f, n) => f.bars[n] ?? null,
  pciCommand: (f, set, clear = 0) => {
    f.command = (f.command & ~clear) | set;
    events.push(`command ${f.command}`);
    return f.command;
  },
  pciVectors: (dev, _name, handler, { max, kinds }) => {
    events.push(`vectors ${max} ${kinds ?? ""}`);
    dev.raise = handler;
    const line = {
      free: () => events.push("line freed"),
      mask: () => events.push("masked"),
    };
    dev.lines.push(line);
    return { kind: kinds?.[0] ?? "msi", lines: [line] };
  },
  describeVectors: () => "MSI",
  addNic: (_dev, ops) => {
    const nic = { name: `eth${nics.length}`, ops, link: false };
    for (const f of ["received", "droppedByCard"])
      nic[f] = (...a) => events.push(`${f} ${a.map(String).join(" ")}`);
    nic.setLink = (...a) => {
      nic.link = a[0];
      events.push(`setLink ${a.map(String).join(" ")}`);
    };
    nics.push(nic);
    return nic;
  },
  removeNic: (nic) => void events.push(`remove ${nic.name}`),
  addPcm: (_dev, ops) => {
    const pcm = { name: "hw0", ops, elapsed: () => events.push("elapsed") };
    pcms.push(pcm);
    return pcm;
  },
  removePcm: (pcm) => void events.push(`remove ${pcm.name}`),
  handle: (name, f) => void handlers.set(name, f),
  ask: (_to, name, ...args) => asked(name, ...args),
  Device: class {
    parent = null;
    lines = [];
    constructor(_bus, name) {
      this.name = name;
    }
    add(child) {
      child.parent = this;
      return child;
    }
    path() {
      if (this.parent === null) return "/";
      const up = this.parent.path();
      return `${up === "/" ? "" : up}/${this.name}`;
    }
  },
  addSerial: (dev, kind, ops) => {
    const port = {
      name: `${kind}0`,
      dev,
      ops,
      room: async () => {},
      received: (b) => events.push(`received ${b}`),
      changed: (s, e) => events.push(`changed ${JSON.stringify([s, e])}`),
    };
    ports.push(port);
    return port;
  },
  removeSerial: (port) => void events.push(`remove ${port.name}`),
};
globalThis.layers = layers;
const FALSE =
  /^(jsos:intrinsics|@\/(aud\/pcm|hw\/(link|device)|serial|hw\/pci\/(msi|pci)|hw\/wait|net\/nic))$/;
const out = path.join(os.tmpdir(), `jsos-sdktest-${process.pid}.mjs`);
await esbuild.build({
  stdin: {
    contents: `export * from "./v1"; export { serveUsb } from "./usb";
export { hideOthers } from "./hide";`,
    resolveDir: "src/hw/sdk",
  },
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: out,
  logLevel: "error",
  define: { __JSOS_ARCH__: '"x86_64"' },
  alias: { "@/hw/dma": "./src/hw/dma.ts", "@/loader": "./src/loader" },
  plugins: [
    {
      name: "layers",
      setup(build) {
        build.onResolve({ filter: FALSE }, () => ({
          path: "layers",
          namespace: "layers",
        }));
        build.onLoad({ filter: /.*/, namespace: "layers" }, () => ({
          contents: `export const { ${Object.keys(layers).join(", ")} } = globalThis.layers;`,
        }));
      },
    },
  ],
});
const { hideOthers, interface1, serveUsb } = await import(out);
fs.unlinkSync(out);

/** A device of false registers: BAR 0 memory of 256 bytes, BAR 1 ports of 16. */
function device() {
  const mem = (size) => {
    const v = new DataView(new ArrayBuffer(size));
    return {
      length: size,
      u8: (at) => v.getUint8(at),
      u16: (at) => v.getUint16(at, true),
      u32: (at) => v.getUint32(at, true),
      w8: (at, x) => v.setUint8(at, x),
      w16: (at, x) => v.setUint16(at, x, true),
      w32: (at, x) => v.setUint32(at, x, true),
    };
  };
  const ports = { size: 16 };
  const under = mem(16);
  for (const [i, w] of [
    [8, "u8"],
    [16, "u16"],
    [32, "u32"],
  ]) {
    ports[`in${i}`] = (at) => under[w](at);
    ports[`out${i}`] = (at, x) => under[w.replace("u", "w")](at, x);
  }
  const bars = [mem(256), ports];
  return {
    path: () => "/PCI0/00:05.0",
    lines: [],
    bar: (n) => bars[n],
    pci: {
      vendorId: 0x1234,
      deviceId: 0x11e8,
      revision: 0x10,
      subsystemVendor: 0x1af4,
      subsystemId: 0x1100,
      classCode: 0,
      subclass: 0xff,
      progIf: 0,
      config: mem(4096),
      command: 0,
      bars: [{ kind: "memory" }, { kind: "io" }],
    },
  };
}

/** A driver whose start is this, and what it's given. */
const define = (start, change = {}) => {
  const made = interface1("x");
  made.module.defineDriver({
    name: "x",
    title: "X",
    manufacturer: "Y",
    class: "System",
    matches: [{ vendor: 1, device: 2 }],
    start,
    ...change,
  });
  return made;
};
/** (In a task of its own, as the agent probes: in a promise's job none of the others runs.) */
const probe = (start) =>
  new Promise((resolve, reject) =>
    setTimeout(() => {
      const { driver, module } = define((dev) => start(dev, module));
      const dev = device();
      happened();
      said();
      try {
        resolve({ dev, module, inst: driver().probe(dev) });
      } catch (e) {
        reject(e);
      }
    }),
  );
const settled = () => new Promise((r) => setTimeout(r, 5));
const NOTHING_LEFT = ["command 0"]; // (bus mastering off)

// ---------------------------------------------------------------- how a start may end

{
  const { inst } = await probe(() => ({ status: () => "fine" }));
  same("at once", [inst.status(), inst.ready === undefined], ["fine", true]);
  same("its line", said(), ["x: /PCI0/00:05.0: started"]);
}
{
  const { inst } = await probe(async () => ({}));
  same("async, without waiting", inst.ready === undefined, true);
  same("no status", inst.status(), "");
}
same("null", (await probe(() => null)).inst, null);
same("null, async", (await probe(async () => null)).inst, null);
same(
  "null, after what's settled",
  (
    await probe(async () => {
      for (let i = 0; i < 20; i++) await null;
      return null;
    })
  ).inst,
  null,
);
same("what's left", happened(), NOTHING_LEFT);
await throwsLater("a throw", /^Error: no$/, () =>
  probe(() => {
    throw new Error("no");
  }),
);
same("a throw's line", said(), ["x: /PCI0/00:05.0: failed: Error: no"]);
await throwsLater("a throw before the first await", /^Error: no$/, () =>
  probe(async () => {
    throw new Error("no");
  }),
);
await throwsLater("a throw after what's settled", /^Error: no$/, () =>
  probe(async () => {
    for (let i = 0; i < 20; i++) await Promise.resolve();
    throw new Error("no");
  }),
);
await throwsLater("something else", /start: its options/, () => probe(() => 5));
await throwsLater("an unknown option", /start: unknown option "sttus"/, () =>
  probe(() => ({ sttus: () => "" })),
);
{
  const { inst, module } = await probe(async (_d, m) => {
    await m.sleep(1);
    return { status: () => "later" };
  });
  same("while it starts", inst.status(), "starting");
  await inst.ready;
  same("once it has", inst.status(), "later");
  same("the kernel's interface", module.kernelInterface, 1);
}
{
  const { inst, dev } = await probe(async (d, m) => {
    d.busMaster();
    d.interrupts(() => {});
    m.addNetwork(d, { description: "N", mac: new Uint8Array(6), send() {} });
    await m.sleep(1);
    throw new RangeError("too late");
  });
  happened();
  said();
  await inst.ready;
  await settled();
  same("a late throw", inst.status(), "RangeError: too late");
  same("its line", said(), ["x: /PCI0/00:05.0: failed: RangeError: too late"]);
  same("what's taken back", happened(), [
    `remove ${nics.at(-1).name}`,
    "line freed",
    "command 0",
    "0 device.problem /PCI0/00:05.0 RangeError: too late",
  ]);
  same("and its lines", dev.lines.length, 0);
}
{
  const { inst } = await probe(async (_d, m) => {
    await m.sleep(1);
    return null;
  });
  await inst.ready;
  same("a late null", inst.status(), "Error: start gave null, late");
}
{
  let gone = null;
  const { inst } = await probe(async (d, m) => {
    await m.sleep(1);
    gone = d.gone;
    return { stop: () => void events.push("stop") };
  });
  inst.remove();
  happened();
  await inst.ready;
  same("unplugged while it starts", [gone, happened()], [true, ["stop"]]);
}

// ---------------------------------------------------------------- the device

{
  let d;
  const { inst, dev } = await probe((x) => ((d = x), { stop: () => {} }));
  same(
    "what it is",
    [d.path, d.vendor, d.subsystemDevice, d.subclass],
    ["/PCI0/00:05.0", 0x1234, 0x1100, 0xff],
  );
  const r = d.bar(0);
  r.write32(8, -1);
  same(
    "registers",
    [r.size, r.read32(8), r.read16(10), r.read8(12)],
    [256, 0xffffffff, 0xffff, 0],
  );
  same("the same BAR", d.bar(0) === r, true);
  same("its decoding", dev.pci.command, 2);
  d.bar(1).write16(2, 0x12345);
  same("ports", d.bar(1).read32(0), 0x23450000);
  for (const at of [-4, 2, 254, 256, 1.5, NaN, "0", undefined])
    throws(`read32(${at})`, /RangeError: BAR 0: there's no 32-bit/, () =>
      r.read32(at),
    );
  throws("no such BAR", /has no BAR 2/, () => d.bar(2));
  throws("no BAR's number", /RangeError/, () => d.bar(6));
  same("a change", Reflect.set(d, "vendor", 1), false);

  happened();
  const a = d.dma(10);
  const b = d.dma(100, { align: 256, addressBits: 28 });
  same("small pieces of a page", happened(), ["dmaAlloc 4096 32"]);
  same(
    "theirs",
    [b.address - a.address, a.bytes.length, a.words.length],
    [192, 10, 2],
  );
  a.bytes[0] = 1;
  same("the same memory", a.words[0], 1);
  same("not at the page's beginning", a.bytes.byteOffset, 64);
  const big = d.dma(5000, { addressBits: 64 });
  same(
    "a big one",
    [big.bytes.length, happened()],
    [5000, ["dmaAlloc 8192 64"]],
  );
  for (const [n, o] of [
    [4096, {}],
    [4090, {}],
    [8, { align: 4096 }],
  ])
    same(`${n} bytes, a page's`, d.dma(n, o).address % 4096, 0);
  happened();
  throws("no size", /RangeError: dma: its size/, () => d.dma(0));
  throws("no power of two", /power of two/, () => d.dma(1, { align: 48 }));
  throws("an unknown option", /dma: unknown option "below4G"/, () =>
    d.dma(1, { below4G: true }),
  );

  let vector = null;
  const irq = d.interrupts((v) => (vector = v), { max: 2, kinds: ["msi"] });
  same("interrupts", [irq.kind, irq.count, irq.description], ["msi", 1, "MSI"]);
  dev.raise(1);
  same("one", vector, 1);
  throws("twice", /has the device's already/, () => d.interrupts(() => {}));
  d.config.write16(4, 7);
  inst.remove();
  dev.raise(3);
  same("none after its end", vector, 1);
  for (const [what, f] of [
    ["read32", () => r.read32(0)],
    ["write8", () => r.write8(0, 1)],
    ["config", () => d.config.write16(4, 7)],
  ])
    throws(`${what} after its end`, /isn't the driver's any more/, f);
  throws("nothing of a device that's gone", /isn't the driver's any more/, () =>
    d.dma(1),
  );
  same("gone", d.gone, true);

  happened();
  await probe((x) => {
    const m = x.dma(20);
    same("memory again", [m.address, m.bytes[0]], [a.address, 0]);
    happened();
    x.interrupts(() => {}, { max: 2048 });
    same("not all vectors", happened(), ["vectors 32 "]);
    return { stop: () => x.config.read32(0) };
  }).then(({ inst }) => {
    said();
    inst.remove();
    same("stop has its registers", said(), []);
  });
}

// ---------------------------------------------------------------- throws

{
  let d;
  const { inst, dev } = await probe((x) => {
    d = x;
    x.interrupts(() => {
      throw new TypeError("oops");
    });
    return {
      status: () => "running",
      stop: () => {
        throw 1;
      },
    };
  });
  said();
  happened();
  dev.raise(0);
  dev.raise(0);
  await settled();
  same("a throw is said once", said(), [
    "x: /PCI0/00:05.0: interrupt: TypeError: oops",
  ]);
  same(
    "and is the device's problem",
    [inst.status(), happened()],
    [
      "interrupt: TypeError: oops",
      ["0 device.problem /PCI0/00:05.0 interrupt: TypeError: oops"],
    ],
  );
  d.problem(null);
  same("until it isn't", inst.status(), "running");
  d.problem("the cable");
  d.problem("the cable");
  same("a problem is said once", said(), [
    "x: /PCI0/00:05.0: problem: the cable",
  ]);
  d.problem(null);
  inst.remove();
  same("a stop that throws", happened(), ["line freed", "command 0"]);
}

// A pin that's raised until the device is told to stop.
{
  const { dev } = await probe((d) => {
    d.interrupts(
      () => {
        throw new Error("a bug");
      },
      { kinds: ["intx"] },
    );
    return {};
  });
  happened();
  dev.raise(0);
  same("a throw turns its pin off", happened(), ["masked"]);
}
{
  const { dev, inst } = await probe((d) => {
    d.interrupts(() => {}, { kinds: ["intx"] });
    return {};
  });
  const raise = (ms, status) => {
    dev.pci.config.w16(6, status);
    const until = performance.now() + ms;
    for (let n = 0; n < 70000 || performance.now() < until; n++) dev.raise(0);
  };
  happened();
  said();
  raise(2100, 0);
  same("many interrupts", happened(), []);
  raise(100, 8);
  same("a busy moment", happened(), []);
  raise(2100, 8);
  same("one that never stops", happened().slice(0, 1), ["masked"]);
  same("its line", said().slice(0, 1), [
    "x: /PCI0/00:05.0: problem: Its interrupt never stops, so it's off.",
  ]);
  same("its problem", /never stops/.test(inst.status()), true);
}

// ---------------------------------------------------------------- network cards

{
  let net;
  let sent = null;
  const { inst } = await probe((d, m) => {
    const card = {
      description: "Card",
      mac: Uint8Array.of(2, 0, 0, 0, 0, 1),
      send(frame) {
        sent = [this === card, frame.length];
        return true;
      },
      multicast: (g) => void events.push(`groups ${g.length}`),
    };
    net = m.addNetwork(d, card);
    throws("a device of another's", /isn't one that start was given/, () =>
      m.addNetwork({}, card),
    );
    throws("5 bytes", /mac is 6 bytes/, () =>
      m.addNetwork(d, { ...card, mac: new Uint8Array(5) }),
    );
    throws("offload", /addNetwork: unknown option "offload"/, () =>
      m.addNetwork(d, { ...card, offload: true }),
    );
    return {};
  });
  const { ops, name } = nics.at(-1);
  same("its name", net.name, name);
  same("no link yet", [ops.transmit(new Uint8Array(60)), sent], [false, null]);
  net.link({ mbps: 100, fullDuplex: false });
  for (const n of [59, 1515])
    same(`${n} bytes`, [ops.transmit(new Uint8Array(n)), sent], [false, null]);
  same(
    "a frame out",
    [ops.transmit(new Uint8Array(60)), sent],
    [true, [true, 60]],
  );
  happened();
  ops.multicast([new Uint8Array(6)]);
  const ring = Uint8Array.of(9, 8, 7);
  net.received(ring.subarray(1));
  net.link({ mbps: 100, fullDuplex: true });
  net.link(null);
  net.dropped(2);
  same("what comes in", happened(), [
    "groups 1",
    "received 8,7",
    "setLink true 100 Mb/s full duplex",
    "setLink false",
    "droppedByCard 2",
  ]);
  inst.remove();
  happened();
  net.received(ring);
  same("nothing after its end", [ops.transmit(ring), happened()], [false, []]);
}

// ---------------------------------------------------------------- sound

{
  let sound;
  let stream;
  await probe((d, m) => {
    sound = m.addSound(d, {
      description: "Out",
      rates: [48000],
      channels: 2,
      start: (s) => void (stream = s),
      position: () => 12.7,
      stop: () => {},
    });
    return {};
  });
  const { ops } = pcms.at(-1);
  happened();
  const ring = ops.start({ rate: 48000, channels: 2 }, 2048, 512);
  same("a ring that's shared", happened(), ["dmaAlloc 8192 32 shared"]);
  same("its size", [ring.length, stream.ring.bytes.length], [4096, 8192]);
  ring[0] = 0x102;
  same("the same memory", stream.ring.bytes[0], 2);
  ops.start({ rate: 48000, channels: 1 }, 2048, 512);
  same("the same again, silent", [happened(), stream.ring.bytes[0]], [[], 0]);
  same("where it is", ops.position(), 12);
  same("no volume", ops.setVolume, undefined);
  sound.elapsed();
  same("a period", happened(), ["elapsed"]);
  for (const [frames, period, channels] of [
    [2048, 16, 2],
    [2048, 2048, 2],
    [66 * 64, 64, 2],
    [8 << 16, 1 << 16, 2],
    [1024, 32, 1],
  ])
    throws(`a ring of ${frames} by ${period}`, /no driver is asked/, () =>
      ops.start({ rate: 48000, channels }, frames, period),
    );
}

// ---------------------------------------------------------------- USB, serial ports

{
  const about = {
    path: "/PCI0/00:04.0/1-1/1-1:1.0",
    vendor: 0x403,
    product: 0x6001,
    release: 0x400,
    manufacturerName: "QEMU",
    productName: "QEMU USB SERIAL",
    serialNumber: "1",
    speed: "full",
    number: 0,
    class: 0xff,
    subclass: 0xff,
    protocol: 0xff,
    endpoints: [
      { address: 0x81, type: 2, packetSize: 64 },
      { address: 2, type: 2, packetSize: 64 },
      { address: 0x83, type: 1, packetSize: 64 },
    ],
    descriptors: Uint8Array.of(9, 4),
  };
  /** A driver of USB devices, and how its agent answers that of the controllers (7). */
  const serve = (start) => {
    const made = interface1("u");
    made.module.defineUsbDriver({
      name: "u",
      title: "U",
      manufacturer: "Y",
      class: "Ports",
      matches: [{ vendor: 0x403 }],
      start: (dev) => start(dev, made.module),
    });
    let idle;
    serveUsb(made.driver(), (f) => (idle = f));
    happened();
    said();
    const call = (name, ...args) => handlers.get(`sdk.usb.${name}`)(7, ...args);
    return { start: () => call("start", 5, about), call, idle: () => idle() };
  };
  /** (As probe: in a task of its own.) */
  const task = (f) =>
    new Promise((resolve, reject) =>
      setTimeout(() => {
        try {
          resolve(f());
        } catch (e) {
          reject(e);
        }
      }),
    );

  let d;
  let serial;
  let words = "ready";
  const calls = [];
  const u = serve((dev, m) => {
    d = dev;
    const note =
      (name, result) =>
      async (...args) => {
        calls.push(`${name} ${JSON.stringify(args)}`);
        await m.sleep(1);
        calls.push(`${name} done`);
        return result;
      };
    const port = {
      description: "Port",
      open: note("open", {
        rate: 9600,
        dataBits: 8,
        parity: "none",
        stopBits: 1,
        rtscts: false,
      }),
      close: note("close"),
      setLine: note("setLine"),
      setModem: note("setModem"),
      setBreak: async () => {
        throw new RangeError("no breaks");
      },
      write: note("write"),
    };
    throws("a PCI function's sound", /isn't for a device on this bus/, () =>
      m.addSound(dev, {}),
    );
    throws("a port's options", /addSerial: unknown option "baud"/, () =>
      m.addSerial(dev, { ...port, baud: 1 }),
    );
    serial = m.addSerial(dev, port);
    return { status: () => words, stop: () => void events.push("stop") };
  });
  same("its answer", await task(u.start), { status: "ready", ready: false });
  same(
    "an interface",
    [d.path, d.release, d.productName, d.endpoints.map((e) => e.direction)],
    [about.path, 0x400, "QEMU USB SERIAL", ["in", "out", "in"]],
  );
  const [input, output, iso] = d.endpoints;

  asked = async (...args) => {
    calls.push(JSON.stringify(args));
    return Uint8Array.of(1);
  };
  await d.controlOut({ type: "vendor", to: "device", request: 3, value: 26 });
  await d.controlIn({ type: "class", to: "interface", request: 1 }, 8);
  await d.write(output, Uint8Array.of(7));
  same("what's read", [...(await d.read(input, 64))], [1]);
  await d.clearHalt(input);
  const setup = (requestType, request, value, length) => ({
    requestType,
    request,
    value,
    index: 0,
    length,
  });
  same(
    "what's asked",
    calls.splice(0).map((c) => JSON.parse(c)),
    [
      ["sdk.usb.control", 5, setup(0x40, 3, 26, 0), {}],
      ["sdk.usb.control", 5, setup(0xa1, 1, 0, 8), null],
      ["sdk.usb.transfer", 5, 2, { 0: 7 }],
      ["sdk.usb.transfer", 5, 0x81, 64],
      ["sdk.usb.clear", 5, 0x81],
    ],
  );
  await throwsLater("the wrong way", /TypeError: read: the endpoint goes/, () =>
    d.read(output, 1),
  );
  await throwsLater("not an endpoint", /isn't one of the interface's/, () =>
    d.read({ ...input }, 1),
  );
  await throwsLater("isochronous", /isochronous/, () => d.read(iso, 1));
  await throwsLater("nothing", /RangeError: read: its length/, () =>
    d.read(input, 0),
  );
  await throwsLater("a type", /controlOut: type is/, () =>
    d.controlOut({ type: "vender", to: "device", request: 1 }),
  );
  asked = async () => {
    throw Object.assign(new Error("it stalled"), { fault: "stall" });
  };
  same(
    "a stall",
    await d.read(input, 1).catch((e) => [e.name, e.status, e.message]),
    ["UsbError", "stall", "it stalled"],
  );

  const { ops, dev } = ports.at(-1);
  same("its port", [serial.name, dev.path()], ["ttyUSB0", about.path]);
  const line = { rate: 1, dataBits: 8, parity: "none", stopBits: 1 };
  const all = [
    ops.open(line, true, false),
    ops.setLine(line),
    ops.setBreak(true).catch(String),
    ops.close(),
  ];
  const got = await Promise.all(all);
  same("lines", [got[0].rate, got[1].rate], [9600, 1]);
  same("a refusal is whose asked", got[2], "RangeError: no breaks");
  same(
    "one after another",
    calls
      .splice(0)
      .map((c) => c.split(" ").slice(0, 1).concat(c.endsWith("done"))),
    ["open", "setLine", "close"].flatMap((n) => [
      [n, false],
      [n, true],
    ]),
  );
  happened();
  serial.received(Uint8Array.of(1, 2));
  serial.lines({ cts: true });
  serial.event("break");
  throws("no such line", /unknown option "dtr"/, () =>
    serial.lines({ dtr: true }),
  );
  same("what comes", happened(), [
    "received 1,2",
    'changed [{"cts":true},[]]',
    'changed [{},["break"]]',
  ]);

  u.idle();
  words = "ttyUSB0";
  u.idle();
  u.idle();
  same("a status is said once", happened(), ["7 sdk.usb.says 5 ttyUSB0"]);
  d.problem("odd");
  await settled();
  same("a problem", happened(), ["7 sdk.usb.problem 5 odd"]);
  handlers.get("sdk.usb.stop")(6, 5);
  same("another agent's stop", d.gone, false);
  u.call("stop", 5);
  same("its end", [d.gone, happened()], [true, ["stop", "remove ttyUSB0"]]);
  same("nothing after", await d.read(input, 1).catch((e) => e.status), "gone");

  same("not taken", await task(serve(() => null).start), null);
  await throwsLater("a throw", /^Error: no$/, () =>
    task(
      serve(() => {
        throw new Error("no");
      }).start,
    ),
  );
  const late = serve(async (_d, m) => void (await m.sleep(1)));
  same("later", (await task(late.start)).ready, true);
}

// ---------------------------------------------------------------- the driver

for (const [what, why, change] of [
  ["name", /name is a-z/, { name: "X y" }],
  ["class", /class is "Net"/, { class: "Disk" }],
  ["matches", /matches nothing/, { matches: [] }],
  ["a match", /unknown option "usb"/, { matches: [{ usb: {} }] }],
  ["start", /start is a function/, { start: undefined }],
])
  throws(`a driver's ${what}`, why, () => define(() => null, change));
{
  const { module } = define(() => null);
  throws("two drivers", /called twice/, () => module.defineDriver({}));
  throws("two kinds", /called twice/, () => module.defineUsbDriver({}));
  said();
  module.log("a\nb");
  same("the log", said(), ["x: a", "x: b"]);
  let n = 0;
  module.timer(1, () => n++);
  module.timer(1, () => n++).cancel();
  await settled();
  same("timers", n, 1);
}

// ---------------------------------------------------------------- the built-ins

// Node's, in a world of their own, as a kernel that has more: what's left is in builtins.txt.
{
  const lines = readBuiltins();
  const left = JSON.parse(
    vm.runInNewContext(
      `const hide = ${hideOthers
        .toString()
        .replace(/unnamed\d*\(/g, "unnamed(")
        .replace(/OF_FUNCTIONS\d*/g, "OF_FUNCTIONS")};
const OF_FUNCTIONS = ["length", "name", "prototype"];
const of = Object.getPrototypeOf;
const unnamed = (name) => ({
  "%TypedArray%": of(Uint8Array),
  "%TypedArray%.prototype": of(Uint8Array.prototype),
  "%Iterator%.prototype": of(of([].values())),
  "%Generator%.prototype": of(function* () {}.prototype),
})[name];
globalThis.crypto = {};
globalThis[Symbol("mine")] = 1;
const { stringify } = JSON;
hide(globalThis, ${JSON.stringify([...lines, "2 Proxy", "2 Array.prototype findLast"])}, 1);
stringify({
  globals: Reflect.ownKeys(globalThis).map(String),
  array: Reflect.ownKeys(Array.prototype).map(String),
  iterator: Reflect.ownKeys(of(of([].values()))).map(String),
  found: [typeof Proxy, typeof crypto, typeof [].findLast, [3, 1, 2].sort().join()],
})`,
    ),
  );
  const names = (of) =>
    lines
      .map((l) => l.split(" "))
      .filter(([, name]) => name === of)
      .flatMap((l) => l.slice(2));
  same(
    "globals",
    left.globals.sort(),
    [
      ...new Set(
        lines.map((l) => l.split(" ")[1]).filter((n) => /^\w+$/.test(n)),
      ),
    ].sort(),
  );
  const symbol = (n) => n.replace(/^@@(.*)/, "Symbol(Symbol.$1)");
  same(
    "arrays",
    left.array.sort(),
    names("Array.prototype").map(symbol).sort(),
  );
  same("iterators", left.iterator, ["Symbol(Symbol.iterator)"]);
  same("typeof", left.found, ["undefined", "undefined", "undefined", "1,2,3"]);
}

// ---------------------------------------------------------------- the log that \`tsos-driver try\` reads

for (const [line, want] of [
  ["x: /PCI0/00:05.0: started", true],
  ["x: /PCI0/00:05.0: not taken", null],
  ["x: /PCI0/00:05.0: failed: Error: no", false],
  ["x: /PCI0/00:05.0: problem: the cable", false],
  ["x: /PCI0/00:05.0: interrupt: TypeError: oops", false],
  ["x: timer: Error: no", false],
  ["x: Uncaught Error: no", false],
  ["x: it hangs, and is ended", false],
  ["devices: x failed on /PCI0/00:05.0: x: no", false],
  ["drivers: /boot/drivers/other/x.inf, line 3: what?", false],
  ["x: anything: else", null],
  ["y: /PCI0/00:05.0: failed: Error: no", null],
])
  same(`try on "${line}"`, triedSays("x", line)?.ok ?? null, want);

// ---------------------------------------------------------------- what's made of abi.txt and api/

{
  checks++;
  const r = spawnSync("node", ["tools/sdk.mjs", "--check"], {
    encoding: "utf8",
  });
  if (r.status !== 0) fail(r.stderr);
}

console.log(`${checks} checks, ${failures} failures`);
process.exit(failures ? 1 : 0);
