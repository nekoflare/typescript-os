// The AHCI driver and the ATA and ATAPI layer above it (src/block/ata/) on
// the host, against a simulated controller whose disks and CD drives do what
// QEMU's don't: take their time after a reset (and end whatever is in slot 0
// with the FIS they send then), lose commands, fail them in every way there
// is, get swapped for others, spin up slowly. The clock is simulated, too.
//
//   node tests/atatest.mjs [-v]     (from kernel/)
import esbuild from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";

const verbose = process.argv.includes("-v");

// ---------------------------------------------------------------- the clock

let now = 0;
let nextTurn = 0;
let events = [];
/** Calls `f` in `ms`. */
const after = (ms, f) => {
  const e = { at: now + Math.max(0, ms), turn: nextTurn++, f };
  events.push(e);
  return () => (events = events.filter((x) => x !== e));
};
const jobs = () => new Promise((r) => setImmediate(r));
/** Lets time pass until `p` settles: what it comes to. */
async function run(p, ms = 1e6) {
  let how = null;
  p.then(
    (value) => (how = { value }),
    (error) => (how = { error }),
  );
  const end = now + ms;
  for (;;) {
    await jobs();
    if (how !== null) break;
    let e = null;
    for (const x of events)
      if (e === null || x.at < e.at || (x.at === e.at && x.turn < e.turn))
        e = x;
    if (e === null || e.at > end) throw new Error("it never ends");
    events = events.filter((x) => x !== e);
    now = e.at;
    e.f();
  }
  if ("error" in how) throw how.error;
  return how.value;
}
const pass = (ms) => run(new Promise((r) => after(ms, r)));

// ---------------------------------------------------------------- the machine

const memory = [];
let nextPhys = 0x200000000;
let nextLow = 0x1000000;
function dmaAlloc(bytes, below4G) {
  bytes = (bytes + 4095) & ~4095;
  const phys = below4G ? nextLow : nextPhys;
  if (below4G) nextLow += bytes;
  else nextPhys += bytes;
  const m = { bytes: new Uint8Array(bytes), phys };
  memory.push(m);
  return m;
}
/** The memory at a physical address, on to the end of its piece. */
function at(phys) {
  const m = memory.find(
    (m) => phys >= m.phys && phys < m.phys + m.bytes.length,
  );
  if (m === undefined) throw new Error(`DMA at ${phys.toString(16)}`);
  return m.bytes.subarray(phys - m.phys);
}
const r32 = (b, o) => new DataView(b.buffer, b.byteOffset).getUint32(o, true);
const w32 = (b, o, v) =>
  new DataView(b.buffer, b.byteOffset).setUint32(o, v >>> 0, true);

const ABAR = 0xf0000000;
const [ERR, DRQ, DF, DRDY, BSY] = [0x01, 0x08, 0x20, 0x40, 0x80];
const [DHRS, PCS, PRCS, TFES] = [1, 1 << 6, 1 << 22, 1 << 30];
const [N, X] = [1 << 16, 1 << 26];

/** A port, and what's in it (`dev`: null for nothing). */
class Port {
  regs = { is: 0, ie: 0, cmd: 0, tfd: 0x7f, sig: -1, det: 0, sctl: 0, serr: 0 };
  ci = 0;
  clb = 0;
  clbu = 0;
  /** Counts resets: what a device was at before one is over. */
  life = 0;
  constructor(hba, dev) {
    this.hba = hba;
    this.dev = dev;
  }
  /** The link comes up, and the device's first FIS when it's ready. */
  connect(first) {
    const life = ++this.life;
    const { regs, dev } = this;
    regs.tfd = 0x7f;
    regs.det = 0;
    regs.serr |= N;
    if (dev === null) return;
    after(1, () => {
      if (life !== this.life) return;
      regs.det = 3;
      regs.tfd = BSY;
      regs.serr |= N | X;
      dev.reset?.();
      this.hba.raise();
      after(first ? (dev.spinUp ?? 1) : (dev.resetMs ?? 1), () => {
        if (life !== this.life) return;
        regs.tfd = DRDY | 0x10;
        regs.sig = dev.atapi ? 0xeb140101 : 0x101;
        // (It has no BSY, DRQ or ERR: what's in slot 0 is done.)
        this.ci = 0;
      });
    });
  }
  /** Another device (or none) in it, while it runs. */
  swap(dev) {
    this.dev = dev;
    this.connect(true);
    this.hba.raise();
  }
  read(o) {
    const { regs } = this;
    switch (o) {
      case 0x10:
        return regs.is | (regs.serr & N ? PRCS : 0) | (regs.serr & X ? PCS : 0);
      case 0x14:
        return regs.ie;
      case 0x18:
        return (
          regs.cmd | (regs.cmd & 1 ? 1 << 15 : 0) | ((regs.cmd & 16) << 10)
        );
      case 0x20:
        return regs.tfd;
      case 0x24:
        return regs.sig;
      case 0x28:
        return regs.det ? regs.det | 0x130 : 0;
      case 0x2c:
        return regs.sctl;
      case 0x30:
        return regs.serr;
      case 0x38:
        return this.ci;
    }
    return 0;
  }
  write(o, v) {
    const { regs } = this;
    switch (o) {
      case 0x00:
        this.clb = v;
        break;
      case 0x04:
        this.clbu = v;
        break;
      case 0x10:
        regs.is &= ~v;
        break;
      case 0x14:
        regs.ie = v;
        break;
      case 0x18:
        if (!(v & 1)) this.ci = 0;
        // CLO: the HBA's idea of the status only.
        if (v & 8) regs.tfd &= ~(BSY | DRQ);
        regs.cmd = v & ~0xc008;
        break;
      case 0x2c:
        if ((regs.sctl & 15) === 1 && (v & 15) === 0) this.connect(false);
        else if ((v & 15) === 1) {
          this.life++;
          regs.det = 0;
          regs.tfd = 0x7f;
        }
        regs.sctl = v;
        break;
      case 0x30:
        regs.serr &= ~v;
        break;
      case 0x38:
        if (regs.cmd & 1 && v & 1) this.issue();
    }
    this.hba.raise();
  }
  issue() {
    this.ci = 1;
    const { dev, regs, life } = this;
    // A device that isn't back from its reset hears nothing.
    if (dev === null || regs.det !== 3 || regs.sig === -1) return;
    if (this.busy) return;
    const list = at(this.clbu * 2 ** 32 + this.clb);
    const flags = r32(list, 0);
    const table = at(r32(list, 12) * 2 ** 32 + r32(list, 8));
    const n = flags >>> 16 ? r32(table, 0x8c) + 1 : 0;
    const data =
      n > 0
        ? at(r32(table, 0x84) * 2 ** 32 + r32(table, 0x80)).subarray(0, n)
        : new Uint8Array(0);
    const f = table.slice(0, 20);
    const c = {
      op: f[2],
      features: f[3],
      lba: f[4] + f[5] * 2 ** 8 + f[6] * 2 ** 16 + f[8] * 2 ** 24,
      count: f[12] | (f[13] << 8),
      cdb: flags & 32 ? table.slice(0x40, 0x50) : null,
      data,
    };
    const a = dev.command(c);
    if (a === "hang") return void (regs.tfd = BSY | DRDY);
    regs.tfd = BSY | DRDY;
    after(a.ms ?? 1, () => {
      if (life !== this.life || !(regs.cmd & 1)) return;
      regs.tfd = (a.status ?? DRDY | 0x10) | ((a.error ?? 0) << 8);
      w32(list, 4, a.bytes ?? n);
      if (regs.tfd & ERR) regs.is |= TFES;
      else {
        regs.is |= DHRS;
        this.ci = 0;
      }
      this.hba.raise();
    });
  }
  get busy() {
    return (this.regs.tfd & BSY) !== 0;
  }
}

class Hba {
  ghc = 0;
  handler = null;
  storms = 0;
  waits = false;
  constructor(devices, id = [0x8086, 0x2922]) {
    this.ports = devices.map((d) => new Port(this, d));
    this.id = id;
  }
  get is() {
    let v = 0;
    this.ports.forEach((p, i) => (v |= p.read(0x10) & p.regs.ie ? 1 << i : 0));
    return v;
  }
  read(o) {
    if (o >= 0x100) return this.ports[(o - 0x100) >> 7].read(o & 0x7f);
    if (o === 0) return (1 << 31) | (1 << 24); // S64A, SCLO
    if (o === 4) return this.ghc;
    if (o === 8) return this.is;
    if (o === 12) return (1 << this.ports.length) - 1;
    return o === 16 ? 0x10301 : 0;
  }
  write(o, v) {
    if (o >= 0x100) return this.ports[(o - 0x100) >> 7].write(o & 0x7f, v);
    if (o !== 4) return;
    if (v & 1) for (const p of this.ports) p.connect(true);
    this.ghc = v & ~1;
    this.raise();
  }
  /** The interrupt is a level: it comes again for as long as there's something. */
  raise() {
    if (this.waits) return;
    this.waits = true;
    after(0, () => {
      const up = () => this.ghc & 2 && this.is !== 0 && this.handler !== null;
      let i = 0;
      for (; up() && i < 100; i++) this.handler();
      // (On a real one it goes on. Here it's enough to know.)
      if (i === 100) this.storms++;
      this.waits = false;
    });
  }
}
let hba;

const words = (o) => {
  const b = new Uint8Array(512);
  for (const [w, v] of Object.entries(o)) {
    b[w * 2] = v;
    b[w * 2 + 1] = v >> 8;
  }
  return b;
};
const text = (b, w, n, s) => {
  s = s.padEnd(n * 2);
  for (let i = 0; i < n * 2; i++) b[w * 2 + (i ^ 1)] = s.charCodeAt(i);
};

/** A disk of 1000 sectors; `next` has what's to go wrong with a command (its answer), by its number, once each. */
class AtaDev {
  atapi = false;
  sectors = new Map();
  log = [];
  next = {};
  constructor(serial, more = {}) {
    this.serial = serial;
    Object.assign(this, more);
  }
  command(c) {
    this.log.push(c.op);
    const wrong = this.next[c.op]?.shift();
    if (wrong !== undefined) return wrong;
    if (this.deaf) return "hang";
    if (c.op === 0xec) {
      const id = words({
        49: 0x300,
        60: 1000,
        82: 0x20,
        83: 0x6400,
        85: 0x20,
        86: 0x400,
        100: 1000,
        106: this.sectorWords ? 0x5000 : 0,
        117: this.sectorWords ?? 0,
      });
      text(id, 10, 10, this.serial);
      text(id, 27, 20, "SIMULATED DISK");
      c.data.set(id);
    } else if (c.op === 0x25)
      for (let i = 0; i < c.count; i++)
        c.data.fill(this.sectors.get(c.lba + i) ?? 0, i * 512, (i + 1) * 512);
    else if (c.op === 0x35)
      for (let i = 0; i < c.count; i++)
        this.sectors.set(c.lba + i, c.data[i * 512]);
    else if (c.op !== 0xea && c.op !== 0xe0) return { status: 0x51, error: 4 };
    return {};
  }
}

/** A CD drive: `medium` is null, or a number that all its bytes are. */
class CdDev {
  atapi = true;
  medium = null;
  attentions = [0x29];
  sense = [0, 0, 0];
  /** When it's ready. */
  readyAt = 0;
  next = {};
  log = [];
  /** A transfer by DMA that isn't a multiple of 16 bytes hangs it. */
  command(c) {
    if (c.op === 0xa1) {
      const id = words({ 0: 0x8580, 49: 0x300, 62: 0x8000, 80: 0xf0 });
      text(id, 10, 10, "CD1");
      text(id, 27, 20, "SIMULATED CD");
      c.data.set(id);
      return {};
    }
    const op = c.cdb[0];
    this.log.push(op);
    const check = (key, asc, ascq = 0) => {
      this.sense = [key, asc, ascq];
      return { status: 0x51, error: key << 4, bytes: 0 };
    };
    if (c.features & 1 && c.data.length % 16) return "hang";
    if (c.features & 1 && c.data.length && !(c.features & 4)) return "hang";
    if (op === 3) {
      c.data[0] = 0x70;
      [c.data[2], c.data[12], c.data[13]] = this.sense;
      return {};
    }
    if (this.attentions.length) return check(6, this.attentions.shift());
    if (this.medium === null) return check(2, 0x3a);
    if (now < this.readyAt) return check(2, 4, 1);
    const wrong = this.next[op]?.shift();
    if (wrong !== undefined) return wrong;
    if (op === 0x25) c.data.set([0, 0, 0, 99, 0, 0, 8, 0]);
    if (op === 0x28) c.data.fill(this.medium);
    return {};
  }
  reset() {
    this.attentions = [0x29];
  }
  insert(medium, ms = 0) {
    this.medium = medium;
    this.readyAt = now + ms;
    if (medium !== null) this.attentions.push(0x28);
  }
}

// ---------------------------------------------------------------- the driver

globalThis.sim = {
  now: () => now,
  sleep: (ms) => new Promise((r) => after(ms, r)),
  timer(ms) {
    let cancel;
    const done = new Promise((r) => (cancel = after(ms, r)));
    return { done, cancel };
  },
  read: (a) => hba.read(a - ABAR) >>> 0,
  write: (a, v) => hba.write(a - ABAR, v),
  dmaAlloc,
  print: (s) => verbose && console.log(`  [${now}] ${s}`),
  vectors(handler, kinds) {
    hba.handler = handler;
    hba.kinds = kinds;
  },
  abar: ABAR,
};
const shim = {
  "jsos:intrinsics": `
    export const timeNow = () => sim.now();
    export const bootOption = () => undefined;
    export const clockVirtual = () => false;
    export const print = (s) => sim.print(s);
    export const machineInfo = () => ({ memory: 1 << 30 });
    export const mapPhys = () => {};
    export const physRead = (a) => sim.read(a);
    export const physWrite = (a, w, v) => sim.write(a, v);
    export const dmaAlloc = (n, low) => sim.dmaAlloc(n, low);
    export const asm = { volatile() {} };`,
  "hw/wait": `export const { sleep, timer } = sim;`,
  "hw/link": `
    export const isDriverAgent = () => false;
    export const handle = () => {};
    export const tell = () => false;
    export const ask = () => Promise.reject(new Error("no agents here"));
    export const askNow = () => { throw new Error("no agents here"); };`,
  "hw/irq/irq": `export const interruptsRunning = () => true;`,
  "hw/pci/msi": `
    export const pciVectors = (d, name, handler, o) => (sim.vectors(handler, o.kinds), {});
    export const describeVectors = () => "MSI";`,
  "hw/device": `
    import { Phys } from "@/hw/io";
    export const deviceAt = () => null;
    export const addDevice = (p, d) => d;
    export class Device {
      constructor(bus, name, description) { Object.assign(this, { bus, name, description }); }
      pciEnable() {}
      memBar() { return new Phys(sim.abar, 0x1100, true); }
    }`,
};
const out = path.join(os.tmpdir(), `jsos-atatest-${process.pid}.mjs`);
await esbuild.build({
  stdin: {
    contents: `
      export { ahciDriver } from "./src/block/ata/ahci";
      export { allDisks, findDisk, removeDisk } from "./src/block/disk";
      export { Device } from "@/hw/device";`,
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
        b.onResolve(
          {
            filter:
              /^jsos:intrinsics$|\/hw\/(wait|link|irq\/irq|pci\/msi|device)$/,
          },
          (a) => ({
            path: a.path.replace(/^.*\/hw\//, "hw/"),
            namespace: "shim",
          }),
        );
        b.onLoad({ filter: /.*/, namespace: "shim" }, (a) => ({
          contents: shim[a.path],
          loader: "js",
          resolveDir: process.cwd(),
        }));
      },
    },
  ],
  logLevel: "error",
});
const k = await import(out);
fs.unlinkSync(out);

/** Starts the driver on a controller with these devices in its ports; `settled` once it has them all. */
function start(devices, id) {
  events = [];
  for (const d of [...k.allDisks()]) k.removeDisk(d);
  hba = new Hba(devices, id);
  const dev = new k.Device("pci", "00:1f.2", "AHCI");
  dev.pci = { vendorId: hba.id[0], deviceId: hba.id[1], revision: 0 };
  const inst = k.ahciDriver.probe(dev);
  return { inst, settled: inst.ready };
}
const names = () =>
  k
    .allDisks()
    .map((d) => `${d.name}:${d.serial}`)
    .join(" ");

// ---------------------------------------------------------------- the cases

let failures = 0;
const is = (what, got, want) => {
  const [g, w] = [got, want].map((v) => JSON.stringify(v));
  if (g !== w) throw new Error(`${what}: ${g}, not ${w}`);
};
const failsAs = async (p, fault) => {
  try {
    await run(p);
  } catch (e) {
    is("the fault", e.fault, fault);
    return;
  }
  throw new Error(`it succeeded, where "${fault}" was due`);
};
async function test(what, f) {
  try {
    await f();
    is("interrupts that didn't stop", hba.storms, 0);
    if (verbose) console.log(`${what}: ok`);
  } catch (e) {
    failures++;
    console.log(`${what}: FAILED: ${verbose ? e.stack : e.message}`);
  }
}
const sectors = (n, v) => new Uint8Array(n * 512).fill(v);
const WRITE = 0x35;
const READ = 0x25;
const FLUSH = 0xea;
const count = (d, op) => d.log.filter((x) => x === op).length;

await test("two disks", async () => {
  const [a, b] = [new AtaDev("A", { spinUp: 300 }), new AtaDev("B")];
  await run(start([a, null, b]).settled);
  is("disks", names(), "sda:A sdb:B");
  const d = k.findDisk("sda");
  await run(d.write(5, 3, sectors(3, 7)));
  await run(d.flush());
  const into = sectors(3, 0);
  await run(d.read(5, 3, into));
  is("what's read", into, sectors(3, 7));
  is("commands", a.log, [0xec, WRITE, FLUSH, READ]);
  await run(d.stop());
  is("stopped by", a.log.slice(-2), [FLUSH, 0xe0]);
});

await test("a write that's lost, on a disk that resets slowly", async () => {
  const a = new AtaDev("A", { resetMs: 4000 });
  await run(start([a]).settled);
  a.next[WRITE] = ["hang"];
  await run(k.findDisk("sda").write(1, 1, sectors(1, 9)));
  is("what's on the disk", a.sectors.get(1), 9);
});

await test("a link that goes down and comes back", async () => {
  const a = new AtaDev("A");
  await run(start([a]).settled);
  hba.ports[0].swap(a);
  await pass(100);
  await run(k.findDisk("sda").write(1, 1, sectors(1, 9)));
  is("what's on the disk", a.sectors.get(1), 9);
});

await test("another disk in the port", async () => {
  for (const busy of [false, true]) {
    const [a, b] = [new AtaDev("A"), new AtaDev("B")];
    await run(start([a]).settled);
    const d = k.findDisk("sda");
    let p = null;
    if (busy) {
      a.next[WRITE] = ["hang"];
      p = d.write(1, 1, sectors(1, 9));
      p.catch(() => {});
      await pass(10);
    }
    hba.ports[0].swap(b);
    await pass(100);
    await failsAs(p ?? d.write(1, 1, sectors(1, 9)), "gone");
    is("what the other one got", b.sectors.size, 0);
    is("disks", names(), "");
  }
});

await test("no disk in the port, then the same again", async () => {
  const a = new AtaDev("A");
  await run(start([a]).settled);
  hba.ports[0].swap(null);
  const t = now;
  await failsAs(k.findDisk("sda").write(1, 1, sectors(1, 9)), "gone");
  if (now - t > 5000) throw new Error(`it took ${now - t} ms`);
  hba.ports[0].swap(a);
  await run(k.findDisk("sda").write(1, 1, sectors(1, 9)));
  is("what's on the disk", a.sectors.get(1), 9);
});

await test("errors", async () => {
  const a = new AtaDev("A");
  await run(start([a]).settled);
  const d = k.findDisk("sda");
  // A CRC error (ICRC and ABRT) is worth another try.
  a.next[WRITE] = [{ status: 0x51, error: 0x84 }];
  await run(d.write(1, 1, sectors(1, 1)));
  is("what's on the disk", a.sectors.get(1), 1);
  // A device fault without ERR is an error, too.
  a.next[WRITE] = [{ status: DRDY | DF }];
  await run(d.write(2, 1, sectors(1, 2)));
  is("what's on the disk", a.sectors.get(2), 2);
  // What it refuses isn't tried again.
  a.log = [];
  a.next[WRITE] = [{ status: 0x51, error: 4 }];
  await failsAs(d.write(3, 1, sectors(1, 3)), "io");
  is("writes", count(a, WRITE), 1);
  // Nor a flush it failed: the next would succeed without what it lost.
  a.next[FLUSH] = [{ status: 0x51, error: 0x10 }];
  await failsAs(d.flush(), "media");
  is("flushes", count(a, FLUSH), 1);
  // One that got no answer is.
  a.next[FLUSH] = ["hang"];
  await run(d.flush());
});

await test("disks that are in others' way", async () => {
  const slow = new AtaDev("SLOW", { spinUp: 25000 });
  const { settled } = start([
    new AtaDev("DEAF", { deaf: true }),
    new AtaDev("ODD", { sectorWords: 260 }),
    slow,
    new AtaDev("ROOT"),
  ]);
  await pass(3000);
  is("disks after 3 s", names(), "sda:ROOT");
  await run(settled);
  is("disks in the end", names(), "sda:ROOT sdb:SLOW");
});

await test("a driver that's stopped", async () => {
  const [a, b] = [new AtaDev("A"), new AtaDev("B", { spinUp: 1000 })];
  const { inst, settled } = start([a, b]);
  await pass(500);
  const d = k.findDisk("sda");
  a.next[WRITE] = ["hang"];
  const w = d.write(1, 1, sectors(1, 9));
  w.catch(() => {});
  await pass(10);
  inst.remove();
  await failsAs(w, "gone");
  await run(settled);
  await pass(60000);
  is("commands", a.log, [0xec, WRITE]);
  is("disks", names(), "");
});

const block = (v) => new Uint8Array(2048).fill(v);
await test("a CD that's slow, retried and changed", async () => {
  const cd = new CdDev();
  cd.medium = 1;
  await run(start([cd]).settled);
  is("disks", names(), "sr0:CD1");
  const d = k.findDisk("sr0");
  is("blocks", d.sectors, 100);
  const into = block(0);
  // The reset after a command that got no answer isn't another medium; nor are the seconds it takes to spin up again.
  cd.next[0x28] = ["hang"];
  const p = d.read(3, 1, into);
  await pass(20000);
  cd.readyAt = now + 15000;
  await run(p);
  is("what's read", into, block(1));
  // Less than was asked for isn't what's on it.
  cd.next[0x28] = [{ bytes: 1024 }];
  await run(d.read(3, 1, into));
  is("what's read", into, block(1));
  is("the disk is the same", k.findDisk("sr0") === d, true);
  cd.insert(2, 8000);
  await pass(5000);
  await failsAs(d.read(3, 1, into), "gone");
  await pass(7000);
  await run(k.findDisk("sr0").read(3, 1, into));
  is("what's read of the next", into, block(2));
  cd.insert(null);
  await pass(3000);
  is("blocks of none", k.findDisk("sr0").sectors, 0);
});

await test("a drive that's empty at first", async () => {
  const cd = new CdDev();
  await run(start([cd, new AtaDev("A")]).settled);
  is("disks", names(), "sr0:CD1 sda:A");
  is("blocks", k.findDisk("sr0").sectors, 0);
  cd.insert(5, 12000);
  await pass(20000);
  is("blocks", k.findDisk("sr0").sectors, 100);
});

await test("an SB600", async () => {
  nextPhys = NaN;
  await run(start([new AtaDev("A")], [0x1002, 0x4380]).settled);
  nextPhys = 0x300000000;
  is("disks", names(), "sda:A");
  is("sectors in a command", k.findDisk("sda").maxSectors, 255);
  is("interrupts", hba.kinds, ["intx"]);
});

console.log(
  failures ? `atatest: ${failures} failed` : "atatest: all of them passed",
);
process.exit(failures ? 1 : 0);
