// The e1000 driver (drivers/e1000) on the host, against a simulated card:
// what QEMU's can't show, as it sends a frame inside the write of the tail
// and resets at once. This one sends when it's told to, takes a full ring
// for an empty one, loads its EEPROM a while after a reset (over what was
// written meanwhile), gets stuck, and is taken away at any moment. The
// driver and net/nic.ts are the kernel's own, bundled by esbuild; a driver's
// agent and agent 0 are both here, so what one tells the other is a call.
// Time is virtual: it passes when nothing is left to do.
//
//   node tests/e1000test.mjs [-v]     (from kernel/; -v prints what the kernel prints)
import esbuild from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";
import { pathToFileURL } from "url";

const VERBOSE = process.argv.includes("-v");

const T = (globalThis.__e1000test = {
  verbose: VERBOSE,
  now: 0,
  timers: [],
  dma: [],
  handlers: new Map(),
  /** Which agent runs: the driver's, or (inside a call to it) agent 0. */
  driver: true,
  /** Called while the driver waits for agent 0. */
  onAsk: null,
  onVectors: null,
});

const contents = {
  "jsos:intrinsics": `
    export const print = (s) => { if (T.verbose) console.log("  | " + s); };`,
  "@/hw/wait": `
    export const sleep = (ms) => new Promise((done) => T.timers.push({ at: T.now + ms, done }));`,
  "@/hw/link": `
    const as = (driver, f) => { const was = T.driver; T.driver = driver; try { return f(); } finally { T.driver = was; } };
    export const isDriverAgent = () => T.driver;
    export const onAgentEnded = () => {};
    export const handle = (name, f) => void T.handlers.set(name, f);
    export const tell = (to, name, ...args) => { as(to !== 0, () => T.handlers.get(name)(to === 0 ? 1 : 0, ...args)); return true; };
    export const askNow = (to, name, args) => {
      const r = as(to !== 0, () => T.handlers.get(name)(1, ...args));
      T.onAsk?.(name);
      return r;
    };`,
  "@/hw/device": `export const root = {}; export const deviceAt = () => root;`,
  "@/hw/irq/irq": `export const interruptsRunning = () => true;`,
  "@/hw/pci/msi": `
    export const pciVectors = (dev, name, h, opts) => {
      T.kinds = opts.kinds;
      T.interrupt = h;
      T.onVectors?.();
      const line = { free() { T.freed++; } };
      dev.lines.push(line);
      return { kind: opts.kinds[0], lines: [line] };
    };
    export const describeVectors = () => "an interrupt";`,
  "@/hw/pci/pci": `
    export const CAP_PCIE = 0x10;
    export const findCapability = (f, id) => f.capabilities.find((c) => c.id === id) ?? null;`,
  "@/hw/dma": `
    let next = 0x100000;
    export const dmaPages = (bytes, below4G = false) => {
      const u8 = new Uint8Array(Math.ceil(bytes / 4096) * 4096);
      const u32 = new Uint32Array(u8.buffer);
      const phys = (below4G ? 0 : 0x200000000) + next;
      next += u8.length;
      const b = { u8, phys, below4G, w64(o, v) { u32[o >>> 2] = v % 4294967296; u32[(o >>> 2) + 1] = Math.floor(v / 4294967296); } };
      T.dma.push(b);
      return b;
    };
    export const dmaBarrier = () => {};`,
};
const out = path.join(os.tmpdir(), `jsos-e1000test-${process.pid}.mjs`);
await esbuild.build({
  stdin: {
    contents: `
      export { e1000Driver } from "../drivers/e1000/e1000";
      export { allNics } from "./src/net/nic";`,
    resolveDir: process.cwd(),
    loader: "ts",
  },
  bundle: true,
  format: "esm",
  platform: "node",
  define: { __JSOS_ARCH__: '"x86_64"', __JSOS_USER_ARCH__: '"x86_64"' },
  outfile: out,
  plugins: [
    {
      name: "shims",
      setup(b) {
        b.onResolve({ filter: /^(jsos:|@\/hw\/)/ }, (a) =>
          a.path in contents ? { path: a.path, namespace: "shim" } : undefined,
        );
        b.onLoad({ filter: /.*/, namespace: "shim" }, (a) => ({
          contents: `const T = globalThis.__e1000test;${contents[a.path]}`,
          loader: "js",
        }));
      },
    },
  ],
  logLevel: "error",
});
const { e1000Driver, allNics } = await import(pathToFileURL(out));
fs.unlinkSync(out);

// ---------------------------------------------------------------- time, checks

const settle = () => new Promise((r) => setImmediate(r));
/** Lets `ms` go by, or less if `until()` holds: whether it did. */
async function pass(ms, until = () => false) {
  const end = T.now + ms;
  for (;;) {
    await settle();
    if (until()) return true;
    T.timers.sort((a, b) => a.at - b.at);
    if (!T.timers.length || T.timers[0].at > end) {
      T.now = end;
      return false;
    }
    const t = T.timers.shift();
    T.now = Math.max(T.now, t.at);
    t.done();
  }
}

let failures = 0;
let checks = 0;
function check(what, ok, detail = "") {
  checks++;
  if (ok) {
    if (VERBOSE) console.log(`ok   ${what}`);
    return;
  }
  failures++;
  console.log(`FAIL ${what}${detail !== "" ? `: ${detail}` : ""}`);
}

// ---------------------------------------------------------------- the card

const CTRL = 0x0,
  STATUS = 0x8,
  EECD = 0x10,
  CTRL_EXT = 0x18,
  ICR = 0xc0,
  IMS = 0xd0,
  IMC = 0xd8,
  RCTL = 0x100,
  TCTL = 0x400,
  RDBAL = 0x2800,
  RDH = 0x2810,
  RDT = 0x2818,
  TDBAL = 0x3800,
  TDH = 0x3810,
  TDT = 0x3818,
  TXDCTL = 0x3828,
  TARC0 = 0x3840,
  MTA = 0x5200,
  RAL0 = 0x5400,
  MANC = 0x5820,
  GCR = 0x5b00,
  GCR2 = 0x5b64;
const RST = 1 << 26;
const MAC = [0x52, 0x54, 0x00, 0x12, 0x34, 0x56];
/** How long the simulated card's EEPROM takes to load after a reset. */
const LOAD = 4;

class Card {
  regs = new Map();
  /** Whether it sends what's queued as it's queued; frames it sent; what it did wrong. */
  sending = true;
  link = true;
  gone = false;
  sent = [];
  wrong = [];
  resets = 0;
  busMaster = false;
  loading = 0;
  command = [];
  config = new Map([[0x50, 0x42]]); // Link Control: ASPM L1 on
  constructor(id) {
    this.id = id;
    this.pcie = id === 0x10d3;
    // As firmware that used it left it.
    this.regs.set(RCTL, 2);
    this.regs.set(TCTL, 2);
  }
  get(r) {
    return this.regs.get(r) ?? 0;
  }
  /** What the EEPROM's load has done by now. */
  load() {
    if (this.loading === 0 || T.now < this.loading) return;
    this.loading = 0;
    this.regs.set(CTRL, 1 << 11); // (speed forced, by its defaults)
    this.regs.set(RAL0, 0x12005452);
    this.regs.set(RAL0 + 4, 0x80005634);
    this.regs.set(MANC, 1 << 13);
    this.regs.set(EECD, 1 << 9);
  }
  read(r) {
    if (this.gone) return 0xffffffff;
    this.load();
    if (r === STATUS)
      return (
        (this.link && this.get(CTRL) & (1 << 6) ? 0x83 : 0x81) |
        (this.pcie && !(this.get(CTRL) & 4) ? 1 << 19 : 0)
      );
    const v = this.get(r);
    if (r === ICR) this.regs.set(ICR, 0);
    return v;
  }
  write(r, v) {
    if (this.gone) return;
    this.load();
    if (r === CTRL && v & RST) return this.reset(false);
    if (this.loading && r !== IMC)
      this.wrong.push(`0x${r.toString(16)} written while the EEPROM loads`);
    if (r === IMS) v |= this.get(IMS);
    if (r === IMC) return void this.regs.set(IMS, 0);
    this.regs.set(r, v >>> 0);
    if (r === TDT && this.sending) this.send();
  }
  /** (By its I/O ports: an address, then the data.) */
  out32(off, v) {
    if (off === 0) this.ioAddress = v;
    else if (this.ioAddress === CTRL && v & RST) this.reset(true);
  }
  reset(byPorts) {
    this.resets++;
    if (this.get(RCTL) & 2 || this.get(TCTL) & 2)
      this.wrong.push("reset while it was receiving or sending");
    if (this.pcie && !(this.get(CTRL) & 4))
      this.wrong.push("reset with PCIe requests outstanding");
    if (byPorts === this.pcie) this.wrong.push("reset the wrong way");
    this.regs.clear();
    this.sending = true;
    this.loading = T.now + LOAD;
  }
  at(phys) {
    const b = T.dma.find((b) => phys >= b.phys && phys < b.phys + b.u8.length);
    return b.u8.subarray(phys - b.phys);
  }
  slot(base, i) {
    const d = this.at(
      this.get(base) + this.get(base + 4) * 4294967296 + i * 16,
    );
    const v = new DataView(d.buffer, d.byteOffset, 16);
    const phys = v.getUint32(0, true) + v.getUint32(4, true) * 4294967296;
    return { v, buffer: this.at(phys) };
  }
  /** Sends up to `n` frames: from the head to the tail, where nothing is left if they're the same. */
  send(n = Infinity) {
    if (!(this.get(TCTL) & 2)) return;
    for (; n > 0 && this.get(TDH) !== this.get(TDT); n--) {
      const { v, buffer } = this.slot(TDBAL, this.get(TDH));
      this.sent.push(buffer.slice(0, v.getUint16(8, true)));
      v.setUint8(12, 1);
      this.regs.set(TDH, (this.get(TDH) + 1) % 64);
    }
  }
  receive(frame) {
    if (!(this.get(RCTL) & 2) || this.get(RDH) === this.get(RDT)) return;
    const { v, buffer } = this.slot(RDBAL, this.get(RDH));
    buffer.set(frame);
    v.setUint16(8, frame.length, true);
    v.setUint8(12, 3);
    this.regs.set(RDH, (this.get(RDH) + 1) % 128);
    this.interrupt(1 << 7);
  }
  interrupt(cause) {
    this.regs.set(ICR, this.get(ICR) | cause);
    if (this.get(IMS) & cause) T.interrupt();
  }
  setLink(up) {
    this.link = up;
    this.interrupt(1 << 2);
  }
}

/** A card with the driver on it: its device, what probe() gave, and agent 0's Nic. */
function bind(id) {
  const card = new Card(id);
  T.dma.length = 0;
  T.freed = 0;
  T.onAsk = T.onVectors = null;
  const dev = {
    name: "00:03.0",
    path: () => "/PCI0/00:03.0",
    lines: [],
    pci: {
      deviceId: id,
      capabilities: card.pcie ? [{ id: 0x10, offset: 0x40 }] : [],
      config: {
        u16: (o) => card.config.get(o),
        w16: (o, v) => card.config.set(o, v),
      },
    },
    pciEnable(master) {
      if (master && (card.resets === 0 || card.get(RCTL) & 2))
        card.wrong.push("bus mastering on before the reset");
    },
    memBar: () => ({
      u32: (r) => card.read(r),
      w32: (r, v) => card.write(r, v),
    }),
    io: () => card,
  };
  const instance = e1000Driver.probe(dev);
  const remove = () => {
    instance.remove();
    for (const l of dev.lines.splice(0)) l.free();
  };
  return { card, dev, instance, remove };
}
const started = async (id) => {
  const c = bind(id);
  await pass(1000);
  return { ...c, nic: allNics()[0] };
};
const frame = (n, length = 100) => new Uint8Array(length).fill(n);

// ---------------------------------------------------------------- the tests

for (const id of [0x100e, 0x100f, 0x10d3]) {
  const name = id.toString(16);
  const { card, instance, nic, remove } = await started(id);
  check(`${name}: starts`, nic?.link === true, instance.status());
  check(`${name}: resets as it should`, !card.wrong.length, card.wrong[0]);
  check(`${name}: its address`, String([...nic.mac]) === String(MAC));
  check(
    `${name}: its interrupt`,
    String(T.kinds) === (card.pcie ? "msi,intx" : "intx,msi"),
  );
  check(
    `${name}: its memory`,
    T.dma.every((b) => b.below4G === !card.pcie),
  );
  check(
    `${name}: speed and duplex are the PHY's`,
    (card.get(CTRL) & ((1 << 5) | (1 << 11) | (1 << 12) | 4)) === 0,
  );
  if (card.pcie) {
    const has = (r, bits) => (card.get(r) & bits) >>> 0 === bits >>> 0;
    check(
      `${name}: its errata`,
      has(GCR, (1 << 22) | (1 << 27)) &&
        has(GCR2, 1) &&
        has(TXDCTL, 1 << 22) &&
        has(TARC0, 1 << 26) &&
        has(CTRL_EXT, 1 << 22),
    );
    check(`${name}: no ASPM`, card.config.get(0x50) === 0x40);
  } else check(`${name}: ARP is ours`, (card.get(MANC) & (1 << 13)) === 0);

  // Both ways, a few times around both rings.
  const got = [];
  nic.onFrame = (f) => got.push(f[0]);
  const all = Array.from({ length: 300 }, (_, i) => i & 0xff);
  for (const i of all) {
    nic.send(frame(i));
    card.receive(frame(i));
  }
  check(`${name}: sends`, String(card.sent.map((f) => f[0])) === String(all));
  check(`${name}: receives`, String(got) === String(all));

  remove();
  check(`${name}: goes`, !allNics().length && T.freed === 1);
  check(`${name}: is off`, card.get(RCTL) === 0 && card.get(TCTL) === 0);
}

{
  const { card, nic, remove } = await started(0x100e);
  card.sending = false;
  for (let i = 0; i < 70; i++) nic.send(frame(i));
  check(
    "a full ring: the tail isn't the head",
    card.get(TDT) !== card.get(TDH),
  );
  await pass(1);
  check(
    "a full ring: what was refused is dropped, not sent",
    nic.stats.txPackets === 63 &&
      nic.stats.txBytes === 6300 &&
      nic.stats.txDropped === 7,
    JSON.stringify(nic.stats),
  );
  await pass(1500);
  card.send(1); // (slow, but it's going)
  await pass(1500);
  check("a slow card isn't reset", card.resets === 1);
  card.sending = true;
  card.send();
  nic.send(frame(99));
  check(
    "a full ring: all goes out, in order",
    card.sent.length === 64 &&
      card.sent.every((f, i) => f[0] === (i === 63 ? 99 : i)),
  );
  remove();
}

{
  const { card, instance, nic, remove } = await started(0x10d3);
  nic.multicast([Uint8Array.of(0x33, 0x33, 0, 0, 0, 1)]);
  const table = () => {
    const words = [];
    for (let i = 0; i < 128; i++) words.push(card.get(MTA + i * 4));
    return String(words);
  };
  const before = table();
  card.sending = false;
  nic.send(frame(1));
  await pass(5000);
  check("stuck: it's reset", card.resets === 2 && !card.wrong.length);
  check("stuck: the groups are there again", table() === before);
  nic.send(frame(2));
  check("stuck: it sends again", card.sent.at(-1)?.[0] === 2);
  await pass(10000);
  check("stuck: once", card.resets === 2 && nic.link, instance.status());

  card.sent.length = 0;
  card.sending = false;
  nic.send(frame(3));
  card.setLink(false);
  check("no link: agent 0 knows", !nic.link);
  await pass(1000);
  card.setLink(true);
  nic.send(frame(4));
  check(
    "no link: what was queued then isn't sent later",
    nic.link && String(card.sent.map((f) => f[0])) === "4",
  );

  card.setLink(false);
  await pass(1000);
  check("no link and nothing queued: no reset", card.resets === 3);
  card.setLink(true);

  card.gone = true;
  T.interrupt();
  check(
    "gone: says so",
    !nic.link && /gone/.test(instance.status()) && nic.stats.rxDropped === 0,
    instance.status(),
  );
  remove();
  check("gone: and goes", !allNics().length);
}

{
  // Let go at each moment of its start: nothing of it is left.
  const bad = [];
  for (let ms = 0; ms < 60; ms++) {
    const { card, remove } = bind(0x10d3);
    await pass(ms);
    remove();
    await pass(1000);
    const left = [RCTL, TCTL, IMS].some((r) => card.get(r) !== 0);
    if (left || allNics().length || T.freed > 1) bad.push(ms);
  }
  check("let go while it starts", !bad.length, `after ${bad} ms`);
  for (const what of ["onVectors", "onAsk"]) {
    const { card, dev, remove } = bind(0x100e);
    T[what] = () => {
      T[what] = null;
      remove();
    };
    await pass(1000);
    check(
      `let go in ${what}`,
      T[what] === null &&
        [RCTL, TCTL, IMS].every((r) => card.get(r) === 0) &&
        !allNics().length &&
        !dev.lines.length &&
        T.freed === 1,
    );
  }
}

console.log(`e1000test: ${checks - failures} of ${checks} checks passed`);
process.exit(failures ? 1 : 0);
