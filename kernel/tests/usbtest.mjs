// The USB core and class drivers on the host, against devices simulated
// here: what QEMU can't be (high speed and SuperSpeed hubs, a TT per port,
// over-currents, devices that fail to enumerate or draw too much, pens,
// touchscreens and touchpads, media keys, USB floppy drives on CBI, the
// storage devices quirks are for, CDs of a device's driver, serial
// converters of every kind and CDC ACM's) and what it
// won't do wrong (Bulk-Only devices that stall, lose their phase, stop
// answering, say more came than did; units that don't answer or have to
// be started; UAS commands that hang, or fail with their data still to
// come). The host controller is a fake one that hands transfers to the
// simulated devices; a UHCI controller is simulated besides, at its
// registers and its schedule in memory, for uhci.ts to drive the same
// devices a packet at a time, and so are an EHCI and an xHCI one. The core (usb/core.ts), the hub,
// HID, storage and serial drivers, the device tree, the block layer and the
// serial layer are the kernel's own, bundled by esbuild with jsos:intrinsics, hw/wait, hw/link,
// hw/input/inputdev and hw/acpi/events replaced by what's here. Time runs ten times
// as fast as it says. The OHCI driver (usb/ohci.ts) runs at the end against
// a simulated OHCI controller, which walks the driver's lists in memory.
//
//   node tests/usbtest.mjs [-v]     (from kernel/; -v prints what the kernel prints)
import esbuild from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";

const VERBOSE = process.argv.includes("-v");
const SPEED = 10;
globalThis.__usbtest = {
  log: [],
  input: [],
  power: [],
  leds: null,
  verbose: VERBOSE,
  options: {},
  // DMA memory handed out (a simulated controller reads it by address), interrupt handlers, and what agent 0 would say of PCI's functions.
  dma: [],
  mmio: [],
  irqs: [],
  pciFunctions: null,
  // Being a driver's agent, and what's told agent 0 then.
  driverAgent: false,
  told: [],
};

const shims = {
  name: "shims",
  setup(b) {
    b.onResolve({ filter: /^jsos:intrinsics$/ }, () => ({
      path: "intrinsics",
      namespace: "shim",
    }));
    b.onResolve({ filter: /^@\/globals$/ }, () => ({
      path: "globals",
      namespace: "shim",
    }));
    b.onResolve(
      {
        filter:
          /(^|\/)(wait|link|io|irq|pci|resource|inputdev|events|aml|fdt|dma|msi)$/,
      },
      (a) => {
        const m = /\/src\/hw\/(?:\w+\/)*(\w+)$/.exec(
          a.path.startsWith("@/")
            ? path.resolve("src", a.path.slice(2))
            : path.resolve(a.resolveDir, a.path),
        );
        return m ? { path: m[1], namespace: "shim" } : undefined;
      },
    );
    const T = "globalThis.__usbtest";
    const contents = {
      intrinsics: `
        export const print = (s) => { ${T}.log.push(s); if (${T}.verbose) console.log("  | " + s); };
        export const timeNow = () => performance.now() * ${SPEED};
        export const wallClock = () => Date.now();
        export const machineInfo = () => ({ memory: 1 << 30 });
        export const bootOption = (n) => ${T}.options[n];`,
      globals: `
        export const setTimeout = (f, ms) => globalThis.setTimeout(f, ms / ${SPEED});
        export const clearTimeout = (h) => globalThis.clearTimeout(h);`,
      wait: `
        export const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms) / ${SPEED}));
        export function timer(ms) {
          let h; const done = new Promise((r) => { h = setTimeout(r, Math.max(0, ms) / ${SPEED}); });
          return { done, cancel: () => clearTimeout(h) };
        }
        export const waitFor = () => { throw new Error("waitFor on the host"); };`,
      link: `
        export const handlers = new Map();
        export const isDriverAgent = () => ${T}.driverAgent;
        export const onAgentEnded = () => {};
        export const handle = (name, f) => void handlers.set(name, f);
        export const tell = (to, name, ...args) => (${T}.driverAgent ? (${T}.told.push([name, ...args]), true) : false);
        export const tellDriverAgents = () => {};
        export const ask = (to, name) => name === "pci.functions" && ${T}.pciFunctions ? Promise.resolve(${T}.pciFunctions) : Promise.reject(new Error("no agents here"));
        export const askNow = (to, name) => { if (${T}.driverAgent && name === "nic.add") return "eth9"; throw new Error("no agents here"); };
        export const askDriverAgents = (name, args) => [handlers.get(name)(1, ...args)];`,
      io: `
        export function hex(v, n = 0) { let s = v.toString(16); while (s.length < n) s = "0" + s; return "0x" + s; }
        // (Registers are a simulated controller's, by address.)
        export class Phys {
          constructor(base, length) {
            this.base = base; this.length = length;
            this.of = ${T}.mmio.find((m) => base >= m.base && base < m.base + m.length);
          }
          u32(o) { return this.of.read(this.base - this.of.base + o) >>> 0; }
          w32(o, v) { this.of.write(this.base - this.of.base + o, v >>> 0); }
        }
        const no = () => { throw new Error("no ports here"); };
        export const inb = no, inw = no, inl = no, outb = no, outw = no, outl = no;`,
      irq: `export const requestIrq = () => { throw new Error("no interrupts here"); }; export const interruptsRunning = () => false;`,
      pci: `
        export const COMMAND_IO = 1, COMMAND_MEMORY = 2, COMMAND_BUS_MASTER = 4, COMMAND_INTX_DISABLE = 0x400;
        export const pciBar = () => null; export const pciCommand = () => 0;`,
      resource: `export const describeResource = () => "";`,
      inputdev: `
        export const emitInput = (events) => void ${T}.input.push(...events);
        export const watchLeds = (f) => { ${T}.leds = f; f({ numLock: true, capsLock: false, scrollLock: false }); return () => { ${T}.leds = null; }; };`,
      events: `export const powerButton = (how) => void ${T}.power.push(how);`,
      aml: ``,
      fdt: ``,
      msi: `export const pciVectors = (dev, name, h) => { ${T}.irqs.push({ dev, h }); return { kind: "msi", lines: [] }; }; export const describeVectors = () => "MSI";`,
      // DMA memory: plain memory, at made-up physical addresses (a page apart, from 1 MiB), listed for the simulated UHCI to find.
      dma: `
        let next = 0x100000;
        export class DmaBuffer {
          constructor(u8, phys) { this.u8 = u8; this.u32 = new Uint32Array(u8.buffer, u8.byteOffset, u8.length >>> 2); this.phys = phys; }
          get size() { return this.u8.length; }
          slice(off, n) { return new DmaBuffer(new Uint8Array(this.u8.buffer, this.u8.byteOffset + off, n), this.phys + off); }
          r32(o) { return this.u32[o >>> 2]; } w32(o, v) { this.u32[o >>> 2] = v; }
          r64(o) { return this.u32[(o >>> 2) + 1] * 4294967296 + this.u32[o >>> 2]; }
          w64(o, v) { this.u32[o >>> 2] = v % 4294967296; this.u32[(o >>> 2) + 1] = Math.floor(v / 4294967296); }
          clear() { this.u8.fill(0); }
        }
        export const dmaPages = (bytes) => { next = Math.max(next, ${T}.dmaFrom ?? 0); const n = Math.ceil(bytes / 4096) * 4096; const b = new DmaBuffer(new Uint8Array(n), next); next += n; ${T}.dma.push(b); return b; };
        export const dmaChunk = (bytes) => dmaPages(bytes);
        export const dmaBarrier = () => {};
        export const memory = () => next;`,
    };
    b.onLoad({ filter: /.*/, namespace: "shim" }, (a) => ({
      contents: contents[a.path],
      loader: "js",
    }));
  },
};

const entry = `
  export { usbAddHost, usbDropHost, usbDevices, lsusb } from "./src/usb/core";
  export { hubDriver } from "./src/usb/hub";
  export { hidDriver } from "./src/usb/hid";
  export { storageDriver } from "./src/usb/storage";
  export { UsbError } from "./src/usb/hcd";
  export { Device, root, addDevice, registerDriver, bindDrivers, allDevices } from "./src/hw/device";
  export { allDisks, findDisk } from "./src/block/disk";
  export { parseReportDescriptor } from "./src/usb/hidreport";
  export { ProducerRing, Xhci } from "./src/usb/xhci";
  export { Phys } from "./src/hw/io";
  export { Uhci } from "./src/usb/uhci";
  export { Ehci, ehciDriver, ehciFirst } from "./src/usb/ehci";
  export { quirksOf } from "./src/usb/quirks";
  export { STORAGE_QUIRKS, STORAGE_QUIRK_NAMES } from "./src/usb/storagequirks";
  export { parseString, parseConfiguration } from "./src/usb/descriptors";
  export { ftdiDriver, ftdiDivisor, ftdiVariant } from "../drivers/ftdi/ftdi";
  export { pl2303Driver, pl2303Rate, pl2303Variant } from "../drivers/pl2303/pl2303";
  export { ch34xDriver, ch34xRate } from "../drivers/ch34x/ch34x";
  export { cp210xDriver } from "../drivers/cp210x/cp210x";
  export { acmDriver } from "../drivers/acm/acm";
  export { allSerialPorts, findSerial, SERIAL_WINDOW } from "./src/serial";
  export { SerialService } from "./src/posix/serialservice";
  export { cdcNetDriver, parseNtb, parseMac } from "../drivers/cdcnet/cdcnet";
  export { rndisDriver, parsePackets } from "../drivers/cdcnet/rndis";
  export { addNic, allNics, formatMac, onNic, removeNic } from "./src/net/nic";
`;
const out = path.join(os.tmpdir(), `jsos-usbtest-${process.pid}.mjs`);
await esbuild.build({
  stdin: { contents: entry, resolveDir: process.cwd(), loader: "ts" },
  bundle: true,
  format: "esm",
  platform: "node",
  define: { __JSOS_ARCH__: '"x86_64"', __JSOS_USER_ARCH__: '"x86_64"' },
  outfile: out,
  plugins: [shims],
  logLevel: "error",
});
const k = await import(out);
fs.unlinkSync(out);
const T = globalThis.__usbtest;

// ---------------------------------------------------------------- checks

let failures = 0;
let checks = 0;
function check(what, ok, detail = "") {
  checks++;
  if (ok) {
    if (VERBOSE) console.log(`ok   ${what}`);
    return;
  }
  failures++;
  console.log(`FAIL ${what}${detail ? `: ${detail}` : ""}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms / SPEED));
/** Waits (kernel time) until `f()` holds, or `ms` passes: whether it did. */
async function until(f, ms = 3000) {
  for (let t = 0; t < ms; t += 10) {
    if (f()) return true;
    await sleep(10);
  }
  return f();
}
const logged = (re) => T.log.some((l) => re.test(l));
const node = (name) => k.allDevices().find((d) => d.name === name) ?? null;
const device = (name) => k.usbDevices().find((d) => d.name === name) ?? null;

// ---------------------------------------------------------------- descriptors

const le16 = (v) => [v & 0xff, (v >> 8) & 0xff];
const bytes = (...parts) => Uint8Array.from(parts.flat(Infinity));

function deviceDescriptor(o) {
  return bytes(
    18,
    1,
    le16(o.usb ?? 0x200),
    o.cls ?? 0,
    o.sub ?? 0,
    o.proto ?? 0,
    o.mps0 ?? 64,
    le16(o.vid ?? 0x1234),
    le16(o.pid ?? 0x5678),
    le16(o.release ?? 0x100),
    1,
    2,
    o.serial === false ? 0 : 3,
    o.configs?.length ?? 1,
  );
}
function endpoint(e) {
  const d = [7, 5, e.addr, e.type, le16(e.mps ?? 64), e.interval ?? 0];
  if (e.companion) d.push(6, 0x30, e.burst ?? 0, e.streams ?? 0, 0, 0);
  return [d, ...(e.extra ?? [])];
}
function configuration(c, value) {
  const body = [];
  for (const i of c.interfaces) {
    body.push(
      [
        9,
        4,
        i.number ?? 0,
        i.alt ?? 0,
        i.endpoints.length,
        i.cls,
        i.sub ?? 0,
        i.proto ?? 0,
        0,
      ],
      ...(i.extra ?? []),
    );
    for (const e of i.endpoints) body.push(endpoint(e));
  }
  const flat = body.flat(Infinity);
  const n = new Set(c.interfaces.map((i) => i.number ?? 0)).size;
  return bytes(
    9,
    2,
    le16(9 + flat.length),
    n,
    value,
    0,
    c.attributes ?? 0x80,
    (c.maxPower ?? 100) / (c.superSpeed ? 8 : 2),
    flat,
  );
}
function stringDescriptor(s) {
  const out = [2 + s.length * 2, 3];
  for (const ch of s) out.push(...le16(ch.charCodeAt(0)));
  return bytes(out);
}

// HID report descriptor items: main, global and local, the value in as few bytes as it fits.
function item(prefix, v = null) {
  if (v === null) return [prefix];
  const size =
    v >= -128 && v <= 255 && !(v > 127 && (prefix & 0xfc) === 0x14)
      ? 1
      : v >= -32768 && v <= 65535
        ? 2
        : 4;
  const code = size === 4 ? 3 : size;
  const out = [prefix | code];
  for (let i = 0; i < size; i++) out.push((v >> (8 * i)) & 0xff);
  return out;
}
const H = {
  page: (v) => item(0x04, v),
  min: (v) => item(0x14, v),
  max: (v) => item(0x24, v),
  size: (v) => item(0x74, v),
  id: (v) => item(0x84, v),
  count: (v) => item(0x94, v),
  usage: (v) => item(0x08, v),
  umin: (v) => item(0x18, v),
  umax: (v) => item(0x28, v),
  input: (v) => item(0x80, v),
  output: (v) => item(0x90, v),
  feature: (v) => item(0xb0, v),
  collection: (v) => item(0xa0, v),
  end: () => [0xc0],
};
const DATA_VAR = 0x02;
const DATA_VAR_REL = 0x06;
const DATA_ARRAY = 0x00;
const CONST = 0x01;

// ---------------------------------------------------------------- simulated devices

const stall = () => new k.UsbError("stall", "stall");

/** A device: its descriptors, the standard requests; classes add theirs. */
class Model {
  constructor(o) {
    this.o = o;
    this.speed = o.speed ?? "high";
    this.desc = deviceDescriptor(o);
    this.configs = (o.configs ?? [o.config]).map((c, i) =>
      configuration({ ...c, superSpeed: this.speed === "super" }, i + 1),
    );
    this.strings = [
      "",
      o.manufacturer ?? "Test",
      o.product ?? "Device",
      o.serialNumber ?? "SN1",
    ];
    this.config = 0;
    this.alts = new Map();
    this.requests = [];
    this.failEnumerations = o.failEnumerations ?? 0;
    this.selfPowered = o.selfPowered ?? false;
  }
  /** Reset: back at address 0, unconfigured. */
  reset() {
    this.config = 0;
    this.alts.clear();
  }
  async control(s, data) {
    this.requests.push({ ...s, data });
    if ((s.requestType & 0x60) !== 0) return this.classRequest(s, data);
    switch (s.request) {
      case 6: {
        const type = s.value >> 8;
        const index = s.value & 0xff;
        let d;
        if (type === 1) {
          if (this.failEnumerations > 0 && s.length === 18) {
            this.failEnumerations--;
            throw new k.UsbError("transaction", "USB transaction error");
          }
          d = this.desc;
        } else if (type === 2) d = this.configs[index];
        else if (type === 3)
          d =
            index === 0
              ? bytes(4, 3, le16(0x409))
              : this.strings[index] !== undefined
                ? stringDescriptor(this.strings[index])
                : null;
        else d = this.descriptor(type, index, s);
        if (d === null || d === undefined) throw stall();
        return d.slice(0, s.length);
      }
      case 9:
        this.config = s.value;
        this.alts.clear();
        return new Uint8Array(0);
      case 11: {
        const ok =
          this.configs[this.config - 1] !== undefined &&
          this.hasAlt(s.index, s.value);
        if (!ok) throw stall();
        this.alts.set(s.index, s.value);
        return new Uint8Array(0);
      }
      case 0:
        return bytes(this.selfPowered ? 1 : 0, 0);
      case 1:
      case 3:
        return new Uint8Array(0);
    }
    throw stall();
  }
  hasAlt(iface, alt) {
    return (this.o.configs ?? [this.o.config])[this.config - 1].interfaces.some(
      (i) => (i.number ?? 0) === iface && (i.alt ?? 0) === alt,
    );
  }
  descriptor() {
    return null;
  }
  async classRequest() {
    throw stall();
  }
  async transfer() {
    throw stall();
  }
}

/** Something to wait on: interrupt IN reports, as they're given. */
class Queue {
  constructor() {
    this.items = [];
    this.waiters = [];
  }
  push(x) {
    const w = this.waiters.shift();
    if (w) w(x);
    else this.items.push(x);
  }
  /** The next item; its promise's abandon() takes the wait back (a transfer called off). */
  take() {
    if (this.items.length) return Promise.resolve(this.items.shift());
    let w;
    const p = new Promise((r) => this.waiters.push((w = r)));
    p.abandon = () => {
      const i = this.waiters.indexOf(w);
      if (i >= 0) this.waiters.splice(i, 1);
    };
    return p;
  }
}

// Hubs.
const HUB_DESC = 0x29;
const SS_HUB_DESC = 0x2a;

class HubModel extends Model {
  constructor(o) {
    const ss = o.speed === "super";
    const multi = o.multiTT === true;
    const intr = {
      addr: 0x81,
      type: 3,
      mps: 2,
      interval: ss ? 8 : 12,
      companion: ss,
    };
    const interfaces = [
      {
        number: 0,
        alt: 0,
        cls: 9,
        sub: 0,
        proto: o.speed === "high" ? 1 : 0,
        endpoints: [intr],
      },
    ];
    if (multi)
      interfaces.push({
        number: 0,
        alt: 1,
        cls: 9,
        sub: 0,
        proto: 2,
        endpoints: [intr],
      });
    super({
      ...o,
      usb: ss ? 0x300 : 0x200,
      cls: 9,
      proto: ss ? 3 : multi ? 2 : o.speed === "high" ? 1 : 0,
      mps0: ss ? 9 : 64,
      config: {
        interfaces,
        attributes: o.selfPowered ? 0xc0 : 0x80,
        maxPower: ss ? 96 : 100,
      },
    });
    this.ss = ss;
    this.n = o.ports ?? 4;
    this.ports = [];
    for (let p = 0; p <= this.n; p++)
      this.ports.push({
        child: null,
        status: 0,
        change: 0,
        indicator: 0,
        stuck: false,
      });
    this.changes = new Queue();
    this.pending = 0;
    this.depth = -1;
    this.status = 0;
    this.change = 0;
  }
  powerBit() {
    return this.ss ? 1 << 9 : 1 << 8;
  }
  plug(p, child, { stuck = false } = {}) {
    const port = this.ports[p];
    port.child = child;
    port.stuck = stuck;
    // (In eSS.Disabled it sees nothing.)
    if (this.ss && ((port.status >> 5) & 0xf) === 4) return;
    if (port.status & this.powerBit()) {
      port.status |= 1;
      if (this.ss)
        port.status = (port.status & ~(0xf << 5)) | ((stuck ? 6 : 0) << 5);
      port.change |= 1;
      this.notify(p);
    }
  }
  unplug(p) {
    const port = this.ports[p];
    port.child = null;
    port.status &= ~(1 | 2 | 4);
    port.change |= 1;
    this.notify(p);
  }
  overCurrent(p, on) {
    const port = this.ports[p];
    if (on) {
      port.status = (port.status | 8) & ~(this.powerBit() | 1 | 2);
    } else port.status &= ~8;
    port.change |= 8;
    this.notify(p);
  }
  /** Too much current from all its ports together: they lose their power (USB 2.0 11.12.5). */
  hubOverCurrent(on) {
    this.status = on ? 2 : 0;
    this.change = 2;
    for (const port of this.ports.slice(1))
      if (on) port.status &= ~(this.powerBit() | 1 | 2);
    this.notify(0);
  }
  notify(p) {
    this.pending |= 1 << p;
    if (this.changes.waiters.length) {
      const bits = this.pending;
      this.pending = 0;
      this.changes.push(bits);
    }
  }
  descriptor() {
    return null;
  }
  async classRequest(s, data) {
    const recipient = s.requestType & 0x1f;
    const port = this.ports[s.index & 0xff];
    if (s.request === 6 && recipient === 0) {
      const type = s.value >> 8;
      if (type !== (this.ss ? SS_HUB_DESC : HUB_DESC)) throw stall();
      const chars = (this.o.indicators ? 0x80 : 0) | 0x01; // individual power switching
      const d = this.ss
        ? bytes(
            12,
            SS_HUB_DESC,
            this.n,
            le16(chars),
            50,
            0,
            0,
            le16(this.o.delay ?? 0),
            0,
            0,
          )
        : bytes(9, HUB_DESC, this.n, le16(chars), 50, 0, 0, 0xff);
      return d.slice(0, s.length);
    }
    if (s.request === 12) {
      this.depth = s.value;
      return new Uint8Array(0);
    }
    if (s.request === 0 && recipient === 0)
      return bytes(le16(this.status), le16(this.change));
    if (s.request === 1 && recipient === 0) {
      this.change &= ~(1 << s.value);
      return new Uint8Array(0);
    }
    if (s.request === 0 && recipient === 3) {
      if (port === undefined) throw stall();
      return bytes(le16(port.status), le16(port.change)).slice(0, s.length);
    }
    if ((s.request === 3 || s.request === 1) && recipient === 3)
      return this.feature(
        s.request === 3,
        s.value,
        s.index & 0xff,
        s.index >> 8,
      );
    throw stall();
  }
  async feature(set, f, p, selector) {
    const port = this.ports[p];
    if (port === undefined) throw stall();
    if (!set && f >= 16) {
      // Change bits.
      const bit = { 16: 0, 17: 1, 18: 2, 19: 3, 20: 4, 29: 5, 25: 6, 26: 7 }[f];
      port.change &= ~(1 << bit);
      return new Uint8Array(0);
    }
    if (f === 8) {
      if (set) {
        port.status |= this.powerBit();
        if (port.child) {
          port.status |= 1;
          if (this.ss)
            port.status =
              (port.status & ~(0xf << 5)) | ((port.stuck ? 6 : 0) << 5);
          port.change |= 1;
        }
        if (port.child) setTimeout(() => this.notify(p), 1);
      } else port.status &= ~(this.powerBit() | 1 | 2);
      return new Uint8Array(0);
    }
    if (f === 4 || f === 28) {
      if (!set || !port.child) return new Uint8Array(0);
      const warm = f === 28;
      port.status |= 16;
      this.requests.push({ reset: p, warm });
      setTimeout(() => {
        port.status &= ~16;
        if (this.ss && port.stuck && !warm) {
          port.change |= 1 << 4;
          this.notify(p);
          return;
        }
        port.stuck = false;
        port.status |= 2;
        if (this.ss) port.status &= ~(0xf << 5);
        else {
          port.status &= ~((1 << 9) | (1 << 10));
          if (port.child.speed === "low") port.status |= 1 << 9;
          if (port.child.speed === "high") port.status |= 1 << 10;
        }
        // (A warm reset has the link connect anew.)
        port.change |= warm ? (1 << 5) | 1 : 1 << 4;
        port.child.reset();
        this.notify(p);
      }, 2);
      return new Uint8Array(0);
    }
    if (f === 2) {
      if (set) port.status |= 4;
      else {
        port.status &= ~4;
        port.change |= 4;
      }
      return new Uint8Array(0);
    }
    if (f === 5 && set) {
      port.status = (port.status & ~(0xf << 5)) | (selector << 5);
      if (selector === 4) {
        port.status &= ~3;
        port.change |= 1;
        setTimeout(() => this.notify(p), 1);
      }
      if (selector === 5 && port.child) this.plug(p, port.child);
      return new Uint8Array(0);
    }
    if (f === 1 && !set) {
      port.status &= ~2;
      return new Uint8Array(0);
    }
    if (f === 22 && set) {
      port.indicator = selector;
      return new Uint8Array(0);
    }
    throw stall();
  }
  async transfer(ep, length) {
    if (ep !== 0x81) throw stall();
    let bits = this.pending;
    if (bits === 0) bits = await this.changes.take();
    else this.pending = 0;
    const out = new Uint8Array(Math.max(1, Math.ceil((this.n + 1) / 8)));
    for (let p = 0; p <= this.n; p++)
      if (bits & (1 << p)) out[p >> 3] |= 1 << (p & 7);
    return out.slice(0, length);
  }
}

// HID devices. Options: `out` an interrupt OUT endpoint (what comes there
// is in `outs`), `hidAfter` the HID descriptor after the endpoints',
// `endpoints` others, `noReportEntry` a HID descriptor without the report
// descriptor's, `features` what GET_REPORT gives by feature report ID,
// `failSetIdle` SET_IDLE failing as transactions do.
class HidModel extends Model {
  constructor(o) {
    const hidDesc = o.noReportEntry
      ? [9, 0x21, 0x11, 0x01, 0, 0, 0, 0, 0]
      : [9, 0x21, 0x11, 0x01, 0, 1, 0x22, le16(o.report.flat(Infinity).length)];
    const endpoints = o.endpoints ?? [
      { addr: 0x81, type: 3, mps: 64, interval: 4 },
      ...(o.out ? [{ addr: 0x02, type: 3, mps: 8, interval: 4 }] : []),
    ];
    if (o.hidAfter)
      endpoints[endpoints.length - 1] = {
        ...endpoints[endpoints.length - 1],
        extra: [hidDesc],
      };
    super({
      ...o,
      config: {
        interfaces: [
          {
            number: 0,
            alt: 0,
            cls: 3,
            sub: o.boot ? 1 : 0,
            proto: o.boot ?? 0,
            extra: o.hidAfter ? [] : [hidDesc],
            endpoints,
          },
        ],
        attributes: 0xa0,
      },
    });
    this.report = Uint8Array.from(o.report.flat(Infinity));
    this.reports = new Queue();
    this.sets = [];
    this.outs = [];
  }
  descriptor(type, index, s) {
    if (type === 0x22) {
      if (this.o.noReportDescriptor) throw stall();
      return this.report;
    }
    return null;
  }
  async classRequest(s, data) {
    if (s.request === 0x01) {
      const got = this.o.features?.[s.value & 0xff];
      if (s.value >> 8 === 3 && got) return Uint8Array.from(got);
      throw stall();
    }
    if (s.request === 0x0a || s.request === 0x0b || s.request === 0x09) {
      this.sets.push({
        request: s.request,
        value: s.value,
        data: data ? Uint8Array.from(data) : null,
      });
      if (s.request === 0x0a && this.o.failSetIdle)
        throw new k.UsbError("transaction", "USB transaction error");
      return new Uint8Array(0);
    }
    throw stall();
  }
  async transfer(ep, data) {
    if (ep === 0x02 && this.o.out) {
      this.outs.push(Uint8Array.from(data));
      await sleep(5);
      return new Uint8Array(0);
    }
    if (ep !== 0x81) throw stall();
    return this.reports.take();
  }
  send(...b) {
    this.reports.push(Uint8Array.from(b.flat(Infinity)));
  }
}

// A USB floppy drive: CBI with UFI commands, 1.44 MB.
class FloppyModel extends Model {
  constructor(o = {}) {
    super({
      ...o,
      speed: "full",
      config: {
        interfaces: [
          {
            number: 0,
            alt: 0,
            cls: 8,
            sub: 4,
            proto: 0,
            endpoints: [
              { addr: 0x81, type: 2, mps: 64 },
              { addr: 0x02, type: 2, mps: 64 },
              { addr: 0x83, type: 3, mps: 2, interval: 32 },
            ],
          },
        ],
      },
    });
    this.media = new Uint8Array(2880 * 512);
    for (let i = 0; i < this.media.length; i++) this.media[i] = (i * 7) & 0xff;
    this.sense = [6, 0x28, 0]; // a medium changed, at first
    this.command = null;
    this.commands = [];
    this.faults = [];
  }
  setSense(key, asc, ascq = 0) {
    this.sense = [key, asc, ascq];
  }
  async classRequest(s, data) {
    if (s.request !== 0 || data === undefined) throw stall();
    if (data.length !== 12) throw stall();
    const c = Uint8Array.from(data);
    this.commands.push(c[0]);
    // A read that fails: a medium error.
    if (c[0] === 0x28 && this.faults[0] === "medium") {
      this.faults.shift();
      this.setSense(3, 0x11);
      this.status = [0x11, 0];
      this.data = null;
      this.out = null;
      return new Uint8Array(0);
    }
    const lba = (c[2] << 24) | (c[3] << 16) | (c[4] << 8) | c[5];
    const count = (c[7] << 8) | c[8];
    this.status = [0, 0];
    this.data = null;
    this.out = null;
    const fail = (key, asc) => {
      this.setSense(key, asc);
      this.status = [asc, 0];
    };
    switch (c[0]) {
      case 0x00:
        if (this.sense[0] === 6) this.status = [this.sense[1], 0];
        else this.setSense(0, 0);
        break;
      case 0x03:
        this.data = bytes(
          0x70,
          0,
          this.sense[0],
          0,
          0,
          0,
          0,
          10,
          0,
          0,
          0,
          0,
          this.sense[1],
          this.sense[2],
          0,
          0,
          0,
          0,
        );
        this.setSense(0, 0);
        break;
      case 0x12:
        // (Its status is the ASC and ASCQ it has, which INQUIRY leaves alone: a medium changed, at first.)
        this.status = [this.sense[1], this.sense[2]];
        this.data = bytes(
          0,
          0x80,
          0,
          1,
          31,
          0,
          0,
          0,
          [..."TEAC    "].map((x) => x.charCodeAt(0)),
          [..."FD-05PUB        "].map((x) => x.charCodeAt(0)),
          [..."1026"].map((x) => x.charCodeAt(0)),
        );
        break;
      case 0x25:
        this.data = bytes(0, 0, 0x0b, 0x3f, 0, 0, 2, 0);
        break;
      case 0x28:
        this.data = this.media.slice(lba * 512, (lba + count) * 512);
        break;
      case 0x2a:
        this.out = { lba, length: count * 512 };
        break;
      case 0x5a:
        this.data = bytes(
          0,
          6,
          0x1e,
          this.o.writeProtected ? 0x80 : 0,
          0,
          0,
          0,
          0,
        );
        break;
      case 0x1b:
      case 0x1e:
        break;
      default:
        fail(5, 0x20); // invalid command operation code
    }
    return new Uint8Array(0);
  }
  async transfer(ep, data) {
    if (ep === 0x81) {
      if (this.data === null) throw stall();
      const d = this.data.slice(0, data);
      this.data = null;
      return d;
    }
    if (ep === 0x02) {
      if (this.out === null) throw stall();
      this.media.set(data.subarray(0, this.out.length), this.out.lba * 512);
      this.out = null;
      return new Uint8Array(0);
    }
    if (ep === 0x83) return bytes(this.status);
    throw stall();
  }
}

// A stick on Bulk-Only, with faults to inject: what the CSW says
// ("stall-data", "phase", "bad-csw", "hang", "short": half the data and a
// residue of 0, { check: [key, asc, ascq], deferred }: a failed command), units that
// don't answer (deadLuns), and the like of the quirks' devices.
class StickModel extends Model {
  constructor(o = {}) {
    super({
      ...o,
      config: {
        interfaces: [
          {
            number: 0,
            alt: 0,
            cls: 8,
            sub: o.sub ?? 6,
            proto: o.proto ?? 0x50,
            endpoints: [
              { addr: 0x81, type: 2, mps: 512 },
              { addr: 0x02, type: 2, mps: 512 },
            ],
          },
        ],
        maxPower: o.maxPower ?? 200,
      },
    });
    this.blocks = o.blocks ?? 2048;
    this.media = new Uint8Array(this.blocks * 512);
    this.faults = [];
    this.resets = 0;
    this.csw = null;
    this.halted = new Set();
    this.inFlight = null;
    this.commands = [];
    /** Every command block, as it came, and the LUN of its CBW. */
    this.cdbs = [];
    /** What REQUEST SENSE says next: [key, asc, ascq], or null. */
    this.sense = null;
    this.deferred = false;
    this.started = !o.needsStart;
    this.becoming = o.becoming ?? 0;
  }
  reset() {
    super.reset();
    this.csw = null;
    this.halted.clear();
    this.data = null;
    this.out = null;
  }
  async classRequest(s) {
    if (s.request === 0xfe) {
      if (this.o.maxLun === null) throw stall();
      return bytes(this.o.maxLun ?? 0);
    }
    if (s.request === 0xff) {
      if (this.o.deafToResets) throw stall();
      this.resets++;
      this.csw = null;
      this.data = null;
      this.out = null;
      return new Uint8Array(0);
    }
    throw stall();
  }
  async control(s, data) {
    // CLEAR_FEATURE(ENDPOINT_HALT).
    if (s.requestType === 2 && s.request === 1) this.halted.delete(s.index);
    return super.control(s, data);
  }
  cbw(b) {
    const v = new DataView(b.buffer, b.byteOffset);
    const tag = v.getUint32(4, true);
    const length = v.getUint32(8, true);
    const lun = b[13];
    const c = b.subarray(15, 15 + b[14]);
    const lba = (c[2] << 24) | (c[3] << 16) | (c[4] << 8) | c[5];
    const count = (c[7] << 8) | c[8];
    const dead = (this.o.deadLuns ?? []).includes(lun);
    this.data = null;
    this.out = null;
    let status = 0;
    const fault = c[0] === 0x03 ? null : (this.faults.shift() ?? null);
    this.commands.push(c[0]);
    this.cdbs.push({ lun, cdb: Uint8Array.from(c) });
    const check = (key, asc, ascq = 0) => {
      this.sense = [key, asc, ascq];
      this.deferred = false;
      status = 1;
    };
    if (dead && c[0] !== 0x03) status = 1;
    else if (!this.started && (c[0] === 0x00 || c[0] === 0x28)) check(2, 4, 2);
    else if (this.becoming > 0 && c[0] === 0x00) {
      this.becoming--;
      check(2, 4, 1);
    } else
      switch (c[0]) {
        case 0x1b:
          if (c[4] & 1) this.started = true;
          break;
        case 0x00:
        case 0x1e:
        case 0x35:
          break;
        case 0x03: {
          // (A unit that doesn't answer has sense data that isn't.)
          const s = this.sense ?? [0, 0, 0];
          const d = new Uint8Array(18);
          if (!dead) {
            d[0] = this.deferred ? 0x71 : 0x70;
            d[2] = s[0];
            d[7] = 10;
            d[12] = s[1];
            d[13] = s[2];
          }
          this.data = d;
          if (!this.o.stickyUa || s[0] !== 6) this.sense = null;
          break;
        }
        case 0x12:
          if (this.o.stickyUa && this.sense && this.sense[0] === 6) {
            status = 1;
            break;
          }
          this.data = bytes(
            this.o.type ?? 0,
            this.o.fixed ? 0 : 0x80,
            6,
            2,
            31,
            0,
            0,
            0,
            [..."JSOS    TEST STICK      0001"].map((x) => x.charCodeAt(0)),
          );
          break;
        case 0x25: {
          const last = this.o.capacityCount ? this.blocks : this.blocks - 1;
          this.data = bytes(
            (last >>> 24) & 0xff,
            (last >> 16) & 0xff,
            (last >> 8) & 0xff,
            last & 0xff,
            0,
            0,
            2,
            0,
          );
          break;
        }
        case 0x1a:
          this.data = bytes(3, 0, 0, 0);
          break;
        case 0x28:
          this.data = this.media.slice(lba * 512, (lba + count) * 512);
          break;
        case 0x2a:
          this.out = { lba, length: count * 512 };
          break;
        default:
          check(5, 0x20);
      }
    // A check condition injected: the data goes as it would if it's only NO SENSE or RECOVERED ERROR.
    if (fault !== null && fault.check) {
      check(...fault.check);
      this.deferred = fault.deferred === true;
      if (fault.check[0] > 1 || this.deferred) this.data = this.out = null;
    }
    // A failed command's data that won't come (or go): its pipe stalls (BOT 6.7.2, 6.7.3).
    if (status === 1 && length > 0 && this.data === null && this.out === null)
      this.halted.add(b[12] & 0x80 ? 0x81 : 0x02);
    // (Or its status comes at once, in place of its data.)
    if (fault === "csw-for-data") {
      check(3, 0x11);
      this.data = null;
    }
    this.csw = { tag, length, done: 0, status, fault };
    if (fault === "stall-data" && (this.data || this.out))
      this.halted.add(this.data ? 0x81 : 0x02);
  }
  async transfer(ep, data) {
    if (this.halted.has(ep)) throw stall();
    if (ep === 0x02 && this.out === null && this.csw === null) {
      this.cbw(data);
      return new Uint8Array(0);
    }
    const csw = this.csw;
    if (csw && csw.fault === "hang") return new Promise(() => {});
    if (ep === 0x02 && this.out !== null) {
      this.media.set(data.subarray(0, this.out.length), this.out.lba * 512);
      csw.done = this.out.length;
      this.out = null;
      return new Uint8Array(0);
    }
    if (ep === 0x81 && this.data !== null) {
      const short = csw.fault === "short";
      const d = this.data.slice(
        0,
        short ? Math.min(data, this.data.length) >> 1 : data,
      );
      // (A short one says it all came.)
      csw.done = short ? csw.length : d.length;
      this.data = null;
      return d;
    }
    if (ep === 0x81 && csw !== null) {
      this.csw = null;
      const b = new Uint8Array(13);
      const v = new DataView(b.buffer);
      v.setUint32(0, this.o.cswSignature ?? 0x53425355, true);
      v.setUint32(4, csw.fault === "bad-csw" ? csw.tag + 1 : csw.tag, true);
      v.setUint32(8, csw.length - csw.done, true);
      b[12] = csw.fault === "phase" ? 2 : csw.status;
      return b;
    }
    throw stall();
  }
}

// A UAS disk, Bulk-Only in its alternate setting 0: at high speed its
// status pipe says when a command's data can go (Read and Write Ready
// IUs); at SuperSpeed a command's data and status are on its tag's
// stream. Faults: "hang" (a command never answered), "check" (a read that
// fails, its data never coming), "response" (a Response IU: it doesn't take
// the command), "data-error" (its data lost, which halts the data IN pipe,
// every stream of it, until it's cleared). Task management is recorded, and
// answered with abortCode (ABORT TASK) and resetCode (LOGICAL UNIT RESET).
class UasModel extends Model {
  constructor(o = {}) {
    const ss = o.speed === "super";
    const mps = ss ? 1024 : 512;
    const pipe = (addr, id) => ({
      addr,
      type: 2,
      mps,
      companion: ss,
      streams: ss ? 5 : 0,
      extra: [[4, 0x24, id, 0]],
    });
    super({
      ...o,
      config: {
        interfaces: [
          {
            number: 0,
            alt: 0,
            cls: 8,
            sub: 6,
            proto: 0x50,
            endpoints: [
              { addr: 0x85, type: 2, mps, companion: ss },
              { addr: 0x06, type: 2, mps, companion: ss },
            ],
          },
          {
            number: 0,
            alt: 1,
            cls: 8,
            sub: 6,
            proto: 0x62,
            endpoints: [
              pipe(0x01, 1),
              pipe(0x82, 2),
              pipe(0x83, 3),
              pipe(0x04, 4),
            ],
          },
        ],
        maxPower: 200,
      },
    });
    this.blocks = 4096;
    this.media = new Uint8Array(this.blocks * 512);
    for (let i = 0; i < this.media.length; i++) this.media[i] = (i * 3) & 0xff;
    this.faults = [];
    /** Task management functions, as they came: { fn, target, lun }. */
    this.tasks = [];
    this.commands = [];
    this.luns = new Set();
    this.full = 0;
    this.resets = 0;
    this.queues();
  }
  async control(s, data) {
    if (s.requestType === 2 && s.request === 1 && s.index === 0x83) {
      this.halted = false;
      this.clears++;
    }
    return super.control(s, data);
  }
  queues() {
    this.halted = false;
    this.clears = 0;
    this.running = new Set();
    // By stream (0: none): status IUs, data to send, writes waited for.
    this.status = new Map();
    this.dataIn = new Map();
    this.dataOut = new Map();
  }
  reset() {
    super.reset();
    this.resets++;
    this.queues();
  }
  queue(map, s) {
    if (!map.has(s)) map.set(s, new Queue());
    return map.get(s);
  }
  senseIu(tag, status, sense = []) {
    const iu = new Uint8Array(16 + sense.length);
    iu[0] = 0x03;
    iu[2] = tag >> 8;
    iu[3] = tag;
    iu[6] = status;
    iu[14] = sense.length >> 8;
    iu[15] = sense.length;
    iu.set(sense, 16);
    return iu;
  }
  /** A command IU or a task management IU. */
  iu(b) {
    const tag = (b[2] << 8) | b[3];
    const ss = this.speed === "super";
    const s = ss ? tag : 0;
    const status = this.queue(this.status, s);
    if (b[0] === 0x05) {
      const fn = b[4];
      this.tasks.push({ fn, target: (b[6] << 8) | b[7], lun: b[9] });
      const code =
        fn === 0x01 ? (this.o.abortCode ?? 0) : (this.o.resetCode ?? 0);
      status.push(bytes(0x04, 0, tag >> 8, tag & 0xff, 0, 0, 0, code));
      return;
    }
    const c = b.subarray(16);
    this.commands.push(c[0]);
    this.luns.add((b[8] << 8) | b[9]);
    const lba = (c[2] << 24) | (c[3] << 16) | (c[4] << 8) | c[5];
    const count = (c[7] << 8) | c[8];
    const fault = this.faults.shift() ?? null;
    if (fault === "hang") return;
    if (fault === "response") {
      status.push(bytes(0x04, 0, tag >> 8, tag & 0xff, 0, 0, 0, 0x02));
      return;
    }
    if (fault === "data-error") {
      this.halted = true;
      for (const key of [...this.slot.inFlight.keys()])
        if (key % 256 === 0x83)
          this.slot.failAll(new k.UsbError("transaction", "lost"), key);
      return;
    }
    // More commands than it has room for (`room`): TASK SET FULL.
    if (this.running.size >= (this.o.room ?? Infinity)) {
      this.full++;
      status.push(this.senseIu(tag, 0x28));
      return;
    }
    this.running.add(tag);
    const good = this.senseIu(tag, 0);
    const send = (data) => {
      if (!ss) status.push(bytes(0x06, 0, tag >> 8, tag & 0xff));
      this.queue(this.dataIn, s).push({ data, after: good, status });
    };
    if (fault === "check") {
      const sense = new Uint8Array(18);
      sense[0] = 0x70;
      sense[2] = 3;
      sense[7] = 10;
      sense[12] = 0x11;
      status.push(this.senseIu(tag, 2, sense));
      return;
    }
    switch (c[0]) {
      case 0x12:
        if (c[1] & 1) {
          const sense = new Uint8Array(18);
          sense[0] = 0x70;
          sense[2] = 5;
          sense[7] = 10;
          sense[12] = 0x24;
          status.push(this.senseIu(tag, 2, sense));
        } else
          send(
            bytes(
              0,
              0,
              6,
              2,
              31,
              0,
              0,
              0,
              [..."JSOS    UAS DISK        0001"].map((x) => x.charCodeAt(0)),
            ),
          );
        break;
      case 0x25: {
        const last = this.blocks - 1;
        send(bytes(0, 0, (last >> 8) & 0xff, last & 0xff, 0, 0, 2, 0));
        break;
      }
      case 0x1a:
        send(bytes(3, 0, 0, 0));
        break;
      case 0xa0: {
        const luns = this.o.luns ?? [[0]];
        if (this.o.attention) {
          this.o.attention = false;
          const sense = new Uint8Array(18);
          sense[0] = 0x70;
          sense[2] = 6;
          sense[7] = 10;
          sense[12] = 0x29;
          status.push(this.senseIu(tag, 2, sense));
          break;
        }
        const list = new Uint8Array(8 + 8 * luns.length);
        list[3] = 8 * luns.length;
        luns.forEach((l, i) => list.set(l, 8 + 8 * i));
        send(list);
        break;
      }
      case 0x28:
        send(this.media.slice(lba * 512, (lba + count) * 512));
        break;
      case 0x2a:
        if (!ss) status.push(bytes(0x07, 0, tag >> 8, tag & 0xff));
        this.queue(this.dataOut, s).push({ lba, after: good, status });
        break;
      default:
        status.push(good);
    }
  }
  /** What a wait for `p` comes to, `then`; still one a transfer can call off. */
  waiting(p, then) {
    const q = p.then(then);
    q.abandon = p.abandon;
    return q;
  }
  transfer(ep, data, opts = {}) {
    const s = opts.stream ?? 0;
    if (ep === 0x01) {
      this.iu(data);
      return Promise.resolve(new Uint8Array(0));
    }
    if (ep === 0x82)
      return this.waiting(this.queue(this.status, s).take(), (iu) => {
        if (iu[0] === 3 && iu[6] !== 0x28)
          this.running.delete((iu[2] << 8) | iu[3]);
        return iu;
      });
    if (ep === 0x83 && this.halted) return Promise.reject(stall());
    if (ep === 0x83)
      return this.waiting(this.queue(this.dataIn, s).take(), async (d) => {
        if (this.o.room) await sleep(20);
        d.status.push(d.after);
        return d.data.slice(0, data);
      });
    if (ep === 0x04)
      return this.waiting(this.queue(this.dataOut, s).take(), (w) => {
        this.media.set(data, w.lba * 512);
        w.status.push(w.after);
        return new Uint8Array(0);
      });
    return Promise.reject(stall());
  }
}

/** A device of a vendor's own class: nothing drives it. */
class VendorModel extends Model {
  constructor(o = {}) {
    super({
      ...o,
      config: {
        interfaces: [
          {
            number: 0,
            alt: 0,
            cls: 0xff,
            endpoints: [
              { addr: 0x81, type: 2, mps: 512 },
              ...(o.out ? [{ addr: 0x02, type: 2, mps: 64 }] : []),
            ],
          },
        ],
        attributes: 0xa0,
      },
    });
  }
}

// ---------------------------------------------------------------- the host controller

/** A slot: the core's HcDevice, handing everything to a model. */
class Slot {
  constructor(hc, model, route, speed) {
    this.hc = hc;
    this.model = model;
    this.route = route;
    this.speed = speed;
    this.endpoints = [];
    this.hub = null;
    this.inFlight = new Map();
    this.streams = 0;
    this.released = false;
  }
  check() {
    if (this.released) throw new k.UsbError("gone", "released");
    if (this.model.suspended)
      throw new k.UsbError("transaction", "the device is suspended");
  }
  async setAddress() {
    this.check();
    this.model.address = ++this.hc.addresses;
    return this.model.address;
  }
  /** Fails what's in flight (on `key`, or everywhere). */
  failAll(e, key) {
    for (const [kk, set] of [...this.inFlight])
      if (key === undefined || kk === key) for (const f of [...set]) f(e);
  }
  async resetDevice() {
    this.failAll(new k.UsbError("cancelled", "reset"));
    this.endpoints = [];
  }
  async setMaxPacket0() {}
  /** `p`, in flight on `key` (any number at once), until it settles, fails, or is called off. */
  guard(key, p, ms) {
    return new Promise((resolve, reject) => {
      let set = this.inFlight.get(key);
      if (!set) this.inFlight.set(key, (set = new Set()));
      let h = null;
      const end = () => {
        if (h) clearTimeout(h);
        if (!set.has(fail)) return false;
        set.delete(fail);
        if (set.size === 0 && this.inFlight.get(key) === set)
          this.inFlight.delete(key);
        return true;
      };
      const fail = (e) => {
        if (!end()) return;
        // (A model's wait for what it hasn't got yet is taken back.)
        p.abandon?.();
        reject(e);
      };
      set.add(fail);
      if (ms !== undefined)
        h = setTimeout(
          () => fail(new k.UsbError("timeout", "the transfer timed out")),
          ms / SPEED,
        );
      p.then(
        (v) => {
          if (end()) resolve(v);
        },
        (e) => {
          if (end()) reject(e);
        },
      );
    });
  }
  async control(setup, data, ms = 5000) {
    this.check();
    return this.guard(0, this.model.control(setup, data), ms);
  }
  async setHub(info) {
    this.hub = info;
  }
  async configure(eps) {
    this.check();
    this.endpoints = eps.map((e) => e.address);
    (this.configured ??= []).push(this.endpoints);
  }
  async setStreams(eps, n) {
    this.streams = n;
    return n;
  }
  async transfer(ep, data, opts = {}) {
    this.check();
    if (!this.endpoints.includes(ep))
      throw new k.UsbError("error", `endpoint ${ep} isn't configured`);
    const key = ep + (opts.stream ?? 0) * 256;
    this.transfers = (this.transfers ?? 0) + 1;
    return this.guard(key, this.model.transfer(ep, data, opts), opts.ms);
  }
  async isochronous(ep, packets, opts = {}) {
    this.check();
    if (!this.endpoints.includes(ep) || !this.model.isochronous)
      throw new k.UsbError("error", `endpoint ${ep} isn't isochronous`);
    return this.guard(
      ep,
      this.model.isochronous(ep, packets, opts, this.hc.frameNumber()),
      opts.ms,
    );
  }
  async cancel(ep, stream) {
    const e = new k.UsbError("cancelled", "called off");
    if (stream !== undefined) this.failAll(e, ep + stream * 256);
    else
      for (const key of [...this.inFlight.keys()])
        if (key % 256 === ep) this.failAll(e, key);
  }
  async resetEndpoint() {}
  async release() {
    this.released = true;
    this.failAll(new k.UsbError("gone", "released"));
    this.hc.released++;
  }
}

class FakeHc {
  constructor(ports) {
    this.name = "fake 0";
    this.ports = ports;
    this.root = [];
    for (let p = 0; p <= ports; p++)
      this.root.push({
        model: null,
        enabled: false,
        suspended: false,
        changes: 0,
        seen: 0,
        protocol: p > ports / 2 ? 3 : 2,
      });
    this.onPortChange = null;
    this.addresses = 0;
    this.released = 0;
    this.slots = [];
  }
  plug(p, model) {
    const port = this.root[p];
    port.model = model;
    port.enabled = false;
    port.changes++;
    this.onPortChange?.(p);
  }
  unplug(p) {
    const port = this.root[p];
    port.model = null;
    port.enabled = false;
    port.changes++;
    this.onPortChange?.(p);
  }
  portState(p) {
    const port = this.root[p];
    const changed = port.changes !== port.seen;
    port.seen = port.changes;
    return {
      connected: port.model !== null,
      enabled: port.enabled,
      speed: port.model?.speed ?? null,
      suspended: port.suspended,
      overCurrent: false,
      changed,
    };
  }
  portProtocol(p) {
    return this.root[p].protocol === 3 ? "USB 3.0" : "USB 2.0";
  }
  async resetPort(p) {
    const port = this.root[p];
    if (!port.model) return null;
    await sleep(10);
    port.model.reset();
    port.enabled = true;
    port.suspended = false;
    return port.model.speed;
  }
  async disablePort(p) {
    this.root[p].enabled = false;
  }
  async suspendPort(p) {
    this.root[p].suspended = true;
    this.root[p].model.suspended = true;
  }
  async resumePort(p) {
    this.root[p].suspended = false;
    this.root[p].model.suspended = false;
  }
  /** The device woke itself (remote wakeup): its port is in U0 again. */
  wake(p) {
    this.root[p].suspended = false;
    this.root[p].model.suspended = false;
    this.onPortChange?.(p);
  }
  portPower(p) {
    return this.root[p].protocol === 3 ? 900 : 500;
  }
  frameNumber() {
    return Math.floor(performance.now() * SPEED) % 4294967296;
  }
  async newDevice(route, speed) {
    let m = this.root[route.rootPort].model;
    for (const p of route.hubPorts) m = m.ports[p].child;
    if (!m) throw new Error("no device there");
    const s = new Slot(this, m, route, speed);
    m.slot = s;
    this.slots.push(s);
    return s;
  }
}

// ---------------------------------------------------------------- the tests

// --- xHCI's producer rings: segments linked, the last back to the first toggling the cycle bit, as a controller follows them.
{
  const ring = new k.ProducerRing(false, 3);
  const segs = ring.segments;
  const at = (phys) => {
    const s = segs.find((m) => phys >= m.phys && phys < m.phys + m.size);
    return { s, off: phys - s.phys };
  };
  let dq = segs[0].phys;
  let cycle = 1;
  let consumed = 0;
  let ok = true;
  let why = "";
  /** The controller: takes what's its (cycle bit), following links. */
  const consume = () => {
    for (;;) {
      const { s, off } = at(dq);
      const control = s.r32(off + 12);
      if ((control & 1) !== cycle) return;
      const type = (control >>> 10) & 0x3f;
      if (type === 6) {
        if (control & 2) cycle ^= 1;
        dq = s.r64(off);
        continue;
      }
      if (s.r32(off) !== consumed) {
        ok = false;
        why = `TRB ${consumed} came as ${s.r32(off)}`;
      }
      consumed++;
      dq += 16;
    }
  };
  let full = false;
  for (let i = 0; i < 2000; i++) {
    if (ring.room() === 0) {
      full = true;
      consume();
      ring.retire();
    }
    ring.push(i, 0, 0, 1 << 10);
  }
  consume();
  check(
    "a ring of 3 segments: 2000 TRBs come to the controller in order, round it several times",
    ok && consumed === 2000,
    why || `${consumed} consumed`,
  );
  check(
    "it fills, and says so (room 0) rather than overrunning",
    full && ring.capacity === 3 * 255 - 1,
  );
  let threw = false;
  const small = new k.ProducerRing(false, 1);
  try {
    for (let i = 0; i <= small.capacity; i++) small.push(i, 0, 0, 1 << 10);
  } catch {
    threw = true;
  }
  check("a push onto a full ring throws", threw);
}

for (const d of [k.hubDriver, k.hidDriver, k.storageDriver])
  k.registerDriver(d);
k.bindDrivers();
const hcNode = k.addDevice(k.root, new k.Device("pci", "00:03.0", "fake xHCI"));
const hc = new FakeHc(8);
await k.usbAddHost(hc, hcNode);

async function settled() {
  // What's queued on the bus, and drivers' starts: until nothing's been
  // said for 600 ms (a port's debounce is 300 ms of silence).
  for (let i = 0, quiet = 0; quiet < 3 && i < 50; i++) {
    const said = T.log.length;
    await sleep(200);
    await Promise.all(
      k
        .allDevices()
        .map((d) => d.instance?.ready)
        .filter((r) => r),
    );
    quiet = T.log.length === said ? quiet + 1 : 0;
  }
}

// --- A high speed hub with a TT per port, a SuperSpeed hub, and what's on them.
{
  const hs = new HubModel({
    speed: "high",
    ports: 4,
    multiTT: true,
    selfPowered: true,
    indicators: true,
    product: "HS Hub",
  });
  const kbd = new HidModel({
    speed: "low",
    product: "Low Keyboard",
    boot: 1,
    report: bootKeyboard(),
  });
  const fsMouse = new HidModel({
    speed: "full",
    product: "Full Mouse",
    boot: 2,
    report: bootMouse(),
  });
  hs.ports[1].child = null;
  hc.plug(1, hs);
  await settled();
  hs.plug(1, kbd);
  hs.plug(3, fsMouse);
  await settled();
  const hub = device("1-1");
  check(
    "high speed hub enumerated",
    hub !== null && hub.downstream !== null,
    T.log.slice(-5).join(" | "),
  );
  check(
    "its TT per port chosen (SET_INTERFACE to alternate setting 1)",
    hs.alts.get(0) === 1 && hub?.multiTT === true,
  );
  check(
    "the controller told it's a multi-TT hub",
    hs.slot?.hub?.multiTT === true && hs.slot?.hub?.ports === 4,
  );
  check("a low speed keyboard behind it", device("1-1.1")?.speed === "low");
  const kslot = kbd.slot;
  check(
    "which goes through the hub's TT, on its port",
    kslot?.route.tt?.hub === hs.slot &&
      kslot?.route.tt?.port === 1 &&
      kslot?.route.tt?.multi === true,
    JSON.stringify(kslot?.route.tt?.port),
  );
  check(
    "route string down the hub",
    kslot?.route.rootPort === 1 && kslot?.route.hubPorts.join(".") === "1",
  );
  check(
    "a full speed mouse on port 3, its TT port 3",
    fsMouse.slot?.route.tt?.port === 3,
  );
  check(
    "lsusb says the TT per port",
    k.lsusb(true).some((l) => /a transaction translator each/.test(l)),
  );

  // Unplugged from the hub, then the hub itself.
  hs.unplug(3);
  await settled();
  check(
    "a device unplugged from a hub is gone",
    device("1-1.3") === null && node("1-1.3") === null,
  );
  // Over-current on port 1: the keyboard's power goes; when it's over, the port is powered again and the keyboard comes back.
  hs.overCurrent(1, true);
  await settled();
  check("over-current printed", logged(/hub 1-1: port 1: over-current$/));
  check("its device gone", device("1-1.1") === null);
  hs.overCurrent(1, false);
  await settled();
  await settled();
  check(
    "powered again after it",
    (hs.ports[1].status & (1 << 8)) !== 0,
    hs.ports[1].status.toString(16),
  );
  check(
    "and its device enumerated again",
    device("1-1.1") !== null,
    T.log.slice(-6).join(" | "),
  );
  hc.unplug(1);
  await settled();
  check(
    "a hub unplugged takes what's behind it",
    device("1-1") === null &&
      device("1-1.1") === null &&
      node("1-1.1") === null,
  );
}

{
  const ss = new HubModel({
    speed: "super",
    ports: 2,
    selfPowered: true,
    product: "SS Hub",
  });
  const stuckStick = new StickModel({ speed: "super", product: "SS Stick" });
  hc.plug(5, ss);
  await settled();
  const hub = device("1-5");
  check(
    "SuperSpeed hub enumerated",
    hub !== null && hub.downstream !== null,
    T.log.slice(-5).join(" | "),
  );
  check("told its depth (SET_HUB_DEPTH 0)", ss.depth === 0);
  ss.plug(2, stuckStick, { stuck: true });
  await settled();
  await settled();
  check(
    "a stuck link gets a warm reset",
    ss.requests.some((r) => r.reset === 2 && r.warm),
    JSON.stringify(ss.requests.filter((r) => r.reset)),
  );
  check(
    "and its device comes up",
    device("1-5.2") !== null,
    T.log.slice(-6).join(" | "),
  );
  check(
    "its disk",
    k.allDisks().some((d) => d.model.includes("TEST STICK")),
  );
  hc.unplug(5);
  await settled();
}

// --- Enumeration that fails, and power.
{
  const flaky = new VendorModel({ product: "Flaky", failEnumerations: 1 });
  hc.plug(2, flaky);
  await settled();
  check(
    "a device that failed once is tried again",
    device("1-2") !== null &&
      logged(/1-2: enumeration failed \(.*\); trying again/),
  );
  hc.unplug(2);
  await settled();
  const broken = new VendorModel({ product: "Broken", failEnumerations: 99 });
  hc.plug(2, broken);
  await settled();
  await settled();
  const n = node("1-2");
  check(
    "one that always fails is an unknown device",
    n !== null &&
      n.description === "Unknown USB device" &&
      /enumeration failed/.test(n.problem ?? ""),
    n?.problem,
  );
  check("its port disabled", hc.root[2].enabled === false);
  hc.unplug(2);
  await settled();
  check("and gone when it's unplugged", node("1-2") === null);

  const hungry = new StickModel({ product: "Hungry", maxPower: 500 });
  const bus = new HubModel({
    speed: "high",
    ports: 2,
    selfPowered: false,
    product: "Bus-powered hub",
  });
  hc.plug(3, bus);
  await settled();
  bus.plug(1, hungry);
  await settled();
  const h = device("1-3.1");
  check(
    "a device that wants more than a bus-powered hub's port has isn't configured",
    h !== null &&
      h.configuration === null &&
      /needs 500 mA/.test(h.unconfigured),
    h?.unconfigured,
  );
  check("and says so", /not configured/.test(node("1-3.1")?.problem ?? ""));
  hc.unplug(3);
  await settled();

  // Two configurations: the vendor-specific one first, a standard one second: the standard one is chosen.
  const two = new Model({
    product: "Two configs",
    configs: [
      { interfaces: [{ number: 0, alt: 0, cls: 0xff, endpoints: [] }] },
      {
        interfaces: [
          {
            number: 0,
            alt: 0,
            cls: 3,
            sub: 0,
            proto: 0,
            extra: [[9, 0x21, 0x11, 1, 0, 1, 0x22, 0, 0]],
            endpoints: [{ addr: 0x81, type: 3, mps: 8, interval: 10 }],
          },
        ],
      },
    ],
  });
  hc.plug(4, two);
  await settled();
  check(
    "of two configurations, the one that isn't vendor-specific",
    device("1-4")?.configuration?.value === 2,
    String(device("1-4")?.configuration?.value),
  );
  hc.unplug(4);
  await settled();
}

// --- SET_INTERFACE, suspend and resume.
{
  const audio = new Model({
    product: "Alt settings",
    config: {
      interfaces: [
        { number: 0, alt: 0, cls: 0xff, endpoints: [] },
        {
          number: 0,
          alt: 1,
          cls: 0xff,
          endpoints: [{ addr: 0x81, type: 1, mps: 192, interval: 1 }],
        },
      ],
    },
  });
  hc.plug(6, audio);
  await settled();
  const d = device("1-6");
  const iface = await d.setInterface(0, 1);
  check(
    "SET_INTERFACE to alternate setting 1",
    audio.alts.get(0) === 1 && iface.alternate === 1,
  );
  check(
    "its endpoints configured with the controller",
    audio.slot.endpoints.includes(0x81),
  );
  check(
    "its node's link says the setting",
    node("1-6:1.0")?.usb?.interface?.alternate === 1,
  );
  await d.setInterface(0, 0);
  check(
    "and back",
    audio.alts.get(0) === 0 && !audio.slot.endpoints.includes(0x81),
  );
  // Nothing drives it: it's suspended after two seconds.
  await until(() => d.suspended, 4000);
  check(
    "a device no driver has is suspended after it's idle",
    d.suspended && hc.root[6].suspended,
  );
  check(
    "lsusb says so",
    k.lsusb(false).some((l) => /Alt settings \(suspended\)/.test(l)),
  );
  await d.controlIn(0, 0, 0, 0, 2);
  check("talking to it resumes it", !d.suspended && !hc.root[6].suspended);
  await until(() => d.suspended, 4000);
  hc.wake(6);
  await settled();
  check("a remote wakeup is seen", !d.suspended && logged(/usb 1-6: woke up/));
  hc.unplug(6);
  await settled();
}

// --- Suspend and resume through a hub's port (a USB 2 hub's PORT_SUSPEND, a SuperSpeed one's link state U3).
for (const speed of ["high", "super"]) {
  const hub = new HubModel({
    speed,
    ports: 2,
    selfPowered: true,
    product: `${speed} hub`,
  });
  const idle = new VendorModel({
    product: "Idle",
    speed: speed === "super" ? "super" : "high",
  });
  hc.plug(6, hub);
  await settled();
  hub.plug(2, idle);
  await settled();
  const d = device("1-6.2");
  await until(() => d?.suspended === true, 4000);
  const port = hub.ports[2];
  const suspendedThere =
    speed === "super"
      ? ((port.status >> 5) & 0xf) === 3
      : (port.status & 4) !== 0;
  check(
    `a ${speed === "super" ? "SuperSpeed" : "USB 2"} hub's port suspended`,
    d?.suspended === true && suspendedThere,
    port.status.toString(16),
  );
  await d?.controlIn(0, 0, 0, 0, 2);
  const awake =
    speed === "super"
      ? ((port.status >> 5) & 0xf) === 0
      : (port.status & 4) === 0;
  check(
    `and resumed through it`,
    d?.suspended === false && awake,
    port.status.toString(16),
  );
  hc.unplug(6);
  await settled();
}

// --- HID: media and power keys, boot fallback, quirks, digitizers, unbinding.
function bootKeyboard() {
  return [
    5, 1, 9, 6, 0xa1, 1, 5, 7, 0x19, 0xe0, 0x29, 0xe7, 0x15, 0, 0x25, 1, 0x75,
    1, 0x95, 8, 0x81, 2, 0x95, 1, 0x75, 8, 0x81, 1, 0x95, 5, 0x75, 1, 5, 8,
    0x19, 1, 0x29, 5, 0x91, 2, 0x95, 1, 0x75, 3, 0x91, 1, 0x95, 6, 0x75, 8,
    0x15, 0, 0x26, 0xff, 0, 5, 7, 0x19, 0, 0x29, 0xff, 0x81, 0, 0xc0,
  ];
}
function bootMouse() {
  return [
    5, 1, 9, 2, 0xa1, 1, 9, 1, 0xa1, 0, 5, 9, 0x19, 1, 0x29, 3, 0x15, 0, 0x25,
    1, 0x95, 3, 0x75, 1, 0x81, 2, 0x95, 1, 0x75, 5, 0x81, 1, 5, 1, 9, 0x30, 9,
    0x31, 0x15, 0x81, 0x25, 0x7f, 0x75, 8, 0x95, 2, 0x81, 6, 0xc0, 0xc0,
  ];
}
const keyEvents = () =>
  T.input
    .filter((e) => e.type === "key")
    .map((e) => `${e.code}${e.down ? "+" : "-"}`);
{
  // A keyboard with report IDs: 1 the keys, 2 consumer controls (a 16-bit array), 3 system controls.
  const report = [
    H.page(1),
    H.usage(6),
    H.collection(1),
    H.id(1),
    H.page(7),
    H.umin(0xe0),
    H.umax(0xe7),
    H.min(0),
    H.max(1),
    H.size(1),
    H.count(8),
    H.input(DATA_VAR),
    H.size(8),
    H.count(6),
    H.min(0),
    H.max(0xff),
    H.umin(0),
    H.umax(0xff),
    H.input(DATA_ARRAY),
    H.end(),
    H.page(0x0c),
    H.usage(1),
    H.collection(1),
    H.id(2),
    H.min(0),
    H.max(0x3ff),
    H.umin(0),
    H.umax(0x3ff),
    H.size(16),
    H.count(2),
    H.input(DATA_ARRAY),
    H.end(),
    H.page(1),
    H.usage(0x80),
    H.collection(1),
    H.id(3),
    H.umin(0x81),
    H.umax(0x83),
    H.min(0),
    H.max(1),
    H.size(1),
    H.count(3),
    H.input(DATA_VAR),
    H.count(5),
    H.input(CONST),
    H.end(),
  ];
  const kbd = new HidModel({ product: "Media Keyboard", report });
  hc.plug(7, kbd);
  await settled();
  check(
    "a keyboard with media and power keys",
    /keyboard, media keys, power keys/.test(
      node("1-7:1.0")?.instance?.status() ?? "",
    ),
    node("1-7:1.0")?.instance?.status(),
  );
  T.input.length = 0;
  kbd.send(1, 0, 0, 4, 0, 0, 0, 0, 0); // A down
  kbd.send(2, le16(0xe9), 0, 0); // volume up down
  kbd.send(1, 0, 0, 0, 0, 0, 0, 0, 0); // A up: volume up stays held (another report's)
  kbd.send(2, 0, 0, 0, 0);
  kbd.send(2, le16(0xcd), le16(0xe2)); // play/pause and mute together
  kbd.send(2, 0, 0, 0, 0);
  kbd.send(3, 1); // power
  kbd.send(3, 0);
  await sleep(50);
  check(
    "keys from both reports, each as it comes and goes",
    keyEvents().join(" ") ===
      "KeyA+ AudioVolumeUp+ KeyA- AudioVolumeUp- MediaPlayPause+ AudioVolumeMute+ MediaPlayPause- AudioVolumeMute- Power+ Power-",
    keyEvents().join(" "),
  );
  check(
    "the power key presses the power button",
    T.power.length === 1 && /usbhid 1-7/.test(T.power[0]),
  );
  // Unbound (its driver let go): its interrupt transfer is called off.
  const n = node("1-7:1.0");
  n.instance.remove();
  await sleep(20);
  check(
    "an unbound HID driver's interrupt transfer is called off",
    kbd.slot.inFlight.size === 0,
    `${kbd.slot.inFlight.size} in flight`,
  );
  hc.unplug(7);
  await settled();
}
{
  // A boot keyboard whose report descriptor can't be read: the boot protocol.
  const kbd = new HidModel({
    product: "Boot only",
    boot: 1,
    report: bootKeyboard(),
    noReportDescriptor: true,
  });
  hc.plug(7, kbd);
  await settled();
  check(
    "a boot keyboard without a report descriptor runs the boot protocol",
    kbd.sets.some((s) => s.request === 0x0b && s.value === 0) &&
      /boot protocol/.test(node("1-7:1.0")?.instance?.status() ?? ""),
    node("1-7:1.0")?.instance?.status(),
  );
  T.input.length = 0;
  kbd.send(0x02, 0, 0x05, 0, 0, 0, 0, 0); // shift + B
  await sleep(20);
  check(
    "its reports read as the boot layout",
    keyEvents().join(" ") === "ShiftLeft+ KeyB+",
    keyEvents().join(" "),
  );
  T.input.length = 0;
  kbd.send(0, 0, 0x7c, 0, 0, 0, 0, 0); // Copy, past the 101 keys
  await sleep(20);
  check(
    "the boot layout has every key of the page",
    keyEvents().join(" ") === "ShiftLeft- KeyB- Copy+",
    keyEvents().join(" "),
  );
  hc.unplug(7);
  await settled();
  // The quirks option: the boot protocol even with a report descriptor, and no SET_IDLE.
  T.options["usbhid.quirks"] = "1234:5678:boot+noidle";
  const q = new HidModel({ product: "Quirky", boot: 2, report: bootMouse() });
  hc.plug(7, q);
  await settled();
  check(
    "usbhid.quirks: boot and noidle",
    q.sets.some((s) => s.request === 0x0b && s.value === 0) &&
      !q.sets.some((s) => s.request === 0x0a) &&
      !q.requests.some((r) => r.value === 0x2200),
  );
  delete T.options["usbhid.quirks"];
  hc.unplug(7);
  await settled();
}
{
  // A descriptor with a usage range backwards and a maximum that's only right unsigned.
  const report = [
    H.page(1),
    H.usage(2),
    H.collection(1),
    H.page(9),
    H.umin(3),
    H.umax(1),
    H.min(0),
    H.max(1),
    H.size(1),
    H.count(3),
    H.input(DATA_VAR),
    H.count(5),
    H.input(CONST),
    H.page(1),
    H.usage(0x30),
    H.usage(0x31),
    H.min(0),
    [0x26, 0xff, 0xff],
    H.size(16),
    H.count(2),
    H.input(DATA_VAR),
    H.end(),
  ];
  const t = new HidModel({ product: "Odd tablet", report });
  hc.plug(7, t);
  await settled();
  T.input.length = 0;
  t.send(1, le16(0xc000), le16(0x4000)); // button 1; X, Y unsigned as the maximum says
  await sleep(20);
  const p = T.input.find((e) => e.type === "position");
  check(
    "a backwards usage range and an unsigned maximum read as meant",
    p !== undefined && p.buttons === 1 && Math.abs(p.x - 0.75) < 0.01,
    JSON.stringify(p),
  );
  hc.unplug(7);
  await settled();
}
{
  // A touchscreen: two fingers a report, contact count; its Input Mode set to multi-input.
  const finger = [
    H.page(0x0d),
    H.usage(0x22),
    H.collection(2),
    H.usage(0x42),
    H.min(0),
    H.max(1),
    H.size(1),
    H.count(1),
    H.input(DATA_VAR),
    H.count(7),
    H.input(CONST),
    H.usage(0x51),
    H.max(255),
    H.size(8),
    H.count(1),
    H.input(DATA_VAR),
    H.page(1),
    H.usage(0x30),
    H.usage(0x31),
    H.min(0),
    H.max(4095),
    H.size(16),
    H.count(2),
    H.input(DATA_VAR),
    H.end(),
  ];
  const report = [
    H.page(0x0d),
    H.usage(4),
    H.collection(1),
    H.id(1),
    ...finger,
    ...finger,
    H.page(0x0d),
    H.usage(0x54),
    H.min(0),
    H.max(10),
    H.size(8),
    H.count(1),
    H.input(DATA_VAR),
    H.end(),
    H.page(0x0d),
    H.usage(0x0e),
    H.collection(1),
    H.usage(0x23),
    H.collection(2),
    H.id(2),
    H.usage(0x52),
    H.usage(0x53),
    H.min(0),
    H.max(10),
    H.size(8),
    H.count(2),
    H.feature(DATA_VAR),
    H.end(),
    H.end(),
  ];
  const ts = new HidModel({ product: "Touchscreen", report });
  hc.plug(7, ts);
  await settled();
  check(
    "a touchscreen",
    /touchscreen/.test(node("1-7:1.0")?.instance?.status() ?? ""),
    node("1-7:1.0")?.instance?.status(),
  );
  const mode = ts.sets.find((s) => s.request === 0x09 && s.value === 0x302);
  check(
    "its Input Mode set to multi-input",
    mode !== undefined && mode.data[1] === 2,
    JSON.stringify(mode),
  );
  T.input.length = 0;
  const f = (tip, id, x, y) => [tip, id, le16(x), le16(y)];
  ts.send(1, f(1, 7, 1024, 2048), f(0, 0, 0, 0), 1); // finger 7 down
  ts.send(1, f(1, 7, 1100, 2048), f(1, 9, 3000, 100), 2); // and finger 9: 7 stays the pointer
  // Hybrid mode: three fingers over two reports (count 3, then 0).
  ts.send(1, f(1, 9, 3000, 100), f(1, 4, 10, 10), 3);
  ts.send(1, f(1, 7, 1200, 2048), f(0, 0, 0, 0), 0);
  ts.send(1, f(0, 7, 1200, 2048), f(0, 9, 3000, 100), 2); // all up
  await sleep(30);
  const ps = T.input
    .filter((e) => e.type === "position")
    .map(
      (e) => `${Math.round(e.x * 4096)},${Math.round(e.y * 4096)}:${e.buttons}`,
    );
  check(
    "the first finger is the pointer, the left button held, frames gathered",
    ps.join(" ") === "1024,2048:1 1100,2048:1 1200,2048:1 1200,2048:0",
    ps.join(" "),
  );
  hc.unplug(7);
  await settled();
}
{
  // A pen: in range, tip, barrel.
  const report = [
    H.page(0x0d),
    H.usage(2),
    H.collection(1),
    H.usage(0x20),
    H.collection(0),
    H.usage(0x42),
    H.usage(0x44),
    H.usage(0x45),
    H.usage(0x32),
    H.min(0),
    H.max(1),
    H.size(1),
    H.count(4),
    H.input(DATA_VAR),
    H.count(4),
    H.input(CONST),
    H.page(1),
    H.usage(0x30),
    H.usage(0x31),
    H.min(0),
    H.max(1000),
    H.size(16),
    H.count(2),
    H.input(DATA_VAR),
    H.end(),
    H.end(),
  ];
  const pen = new HidModel({ product: "Pen", report });
  hc.plug(7, pen);
  await settled();
  T.input.length = 0;
  pen.send(0b1000, le16(500), le16(250)); // hovering
  pen.send(0b1001, le16(500), le16(250)); // tip down
  pen.send(0b1010, le16(510), le16(250)); // barrel
  pen.send(0b0000, le16(510), le16(250)); // out of range
  await sleep(30);
  const ps = T.input.filter((e) => e.type === "position").map((e) => e.buttons);
  check(
    "a pen: hover, tip as the left button, barrel as the right, out of range",
    ps.join(",") === "0,1,2,0",
    ps.join(","),
  );
  hc.unplug(7);
  await settled();
}
{
  // A pen and a touchscreen in one interface, the screen's fingers one a
  // report, with no count; X and Y in a physical collection of their own;
  // the pen's Device Mode has it say it's a pen, not several inputs.
  const bit = (...usages) => [
    H.page(0x0d),
    ...usages.map((u) => H.usage(u)),
    H.min(0),
    H.max(1),
    H.size(1),
    H.count(usages.length),
    H.input(DATA_VAR),
    H.count(8 - usages.length),
    H.input(CONST),
  ];
  const xy = [
    H.page(1),
    H.collection(0),
    H.usage(0x30),
    H.usage(0x31),
    H.min(0),
    H.max(4095),
    H.size(16),
    H.count(2),
    H.input(DATA_VAR | 0x40), // with a null state
    H.end(),
  ];
  const screen = [
    H.page(0x0d),
    H.usage(4),
    H.collection(1),
    H.id(1),
    H.usage(0x22),
    H.collection(2),
    ...bit(0x42),
    H.usage(0x51),
    H.max(255),
    H.size(8),
    H.count(1),
    H.input(DATA_VAR),
    ...xy,
    H.end(),
    H.end(),
  ];
  const mode = (id) => [
    H.page(0x0d),
    H.usage(0x0e),
    H.collection(1),
    H.id(id),
    H.usage(0x52),
    H.usage(0x53),
    H.min(0),
    H.max(3),
    H.size(8),
    H.count(2),
    H.feature(DATA_VAR),
    H.end(),
  ];
  const stylus = [
    H.page(0x0d),
    H.usage(2),
    H.collection(1),
    H.id(2),
    H.usage(0x20),
    H.collection(0),
    ...bit(0x42, 0x44, 0x5a, 0x45, 0x32),
    ...xy,
    H.end(),
    H.end(),
  ];
  const both = new HidModel({
    product: "Pen and Touch",
    report: [...screen, ...stylus],
  });
  hc.plug(7, both);
  await settled();
  const said = async (f) => {
    T.input.length = 0;
    f();
    await sleep(30);
    return T.input
      .filter((e) => e.type === "position")
      .map(
        (e) =>
          `${Math.round(e.x * 4096)},${Math.round(e.y * 4096)}:${e.buttons}`,
      )
      .join(" ");
  };
  const finger = (tip, id, x, y) => both.send(1, tip, id, le16(x), le16(y));
  const pen = (bits, x, y) => both.send(2, bits, le16(x), le16(y));
  let got = await said(() => {
    finger(1, 1, 100, 100);
    finger(1, 2, 3000, 3000); // another finger: the first stays the pointer
    finger(1, 1, 110, 100);
    finger(0, 2, 3000, 3000);
    finger(0, 1, 110, 100);
  });
  check(
    "a touchscreen that reports a finger at a time: the pointer stays the first one's",
    got === "100,100:1 100,100:1 110,100:1 110,100:1 110,100:0",
    got,
  );
  got = await said(() => {
    pen(0b10000, 500, 500); // in range
    finger(1, 1, 2000, 2000); // the palm
    pen(0b10001, 510, 500);
    finger(0, 1, 2000, 2000);
    pen(0b10100, 520, 500); // its second barrel button
    pen(0b11000, 530, 500); // its eraser
    pen(0, 0xffff, 0xffff); // gone: no position (null)
  });
  check(
    "a palm on the screen while the pen's there moves nothing; the pen's tip, second barrel button and eraser, and it gone without a position",
    got === "500,500:0 510,500:1 520,500:4 530,500:1 530,500:0",
    got,
  );
  hc.unplug(7);
  await settled();
  for (const [name, report, want] of [
    ["Pen", [...stylus, ...mode(3)], 1],
    ["Fingers", [...screen, ...mode(3)], 2],
  ]) {
    const m = new HidModel({ product: name, report });
    hc.plug(7, m);
    await settled();
    const set = m.sets.find((s) => s.request === 0x09 && s.value === 0x303);
    check(
      `Device Mode for ${name === "Pen" ? "a pen: a single input" : "what tells its contacts apart: several"}`,
      set?.data[1] === want && set.data[2] === 0,
      JSON.stringify(set),
    );
    hc.unplug(7);
    await settled();
  }
}
{
  // A touchpad: one finger moves, two scroll, its button clicks.
  const finger = [
    H.page(0x0d),
    H.usage(0x22),
    H.collection(2),
    H.usage(0x47),
    H.usage(0x42),
    H.min(0),
    H.max(1),
    H.size(1),
    H.count(2),
    H.input(DATA_VAR),
    H.count(6),
    H.input(CONST),
    H.usage(0x51),
    H.max(255),
    H.size(8),
    H.count(1),
    H.input(DATA_VAR),
    H.page(1),
    H.usage(0x30),
    H.usage(0x31),
    H.min(0),
    H.max(1000),
    H.size(16),
    H.count(2),
    H.input(DATA_VAR),
    H.end(),
  ];
  const report = [
    H.page(0x0d),
    H.usage(5),
    H.collection(1),
    H.id(1),
    ...finger,
    ...finger,
    H.page(0x0d),
    H.usage(0x54),
    H.min(0),
    H.max(5),
    H.size(8),
    H.count(1),
    H.input(DATA_VAR),
    H.page(9),
    H.usage(1),
    H.min(0),
    H.max(1),
    H.size(1),
    H.count(1),
    H.input(DATA_VAR),
    H.count(7),
    H.input(CONST),
    H.end(),
    H.page(0x0d),
    H.usage(0x0e),
    H.collection(1),
    H.id(2),
    H.usage(0x52),
    H.min(0),
    H.max(10),
    H.size(8),
    H.count(1),
    H.feature(DATA_VAR),
    H.end(),
  ];
  const pad = new HidModel({ product: "Touchpad", report });
  hc.plug(7, pad);
  await settled();
  const mode = pad.sets.find((s) => s.request === 0x09 && s.value === 0x302);
  check(
    "a touchpad's Input Mode set to the touchpad's (3)",
    mode !== undefined && mode.data[1] === 3,
    JSON.stringify(mode),
  );
  T.input.length = 0;
  const f = (on, id, x, y) => [on ? 3 : 0, id, le16(x), le16(y)];
  const none = f(false, 0, 0, 0);
  pad.send(1, f(1, 1, 500, 500), none, 1, 0); // down: no move yet
  pad.send(1, f(1, 1, 510, 495), none, 1, 0); // 10 right, 5 up
  pad.send(1, f(1, 1, 510, 495), none, 1, 1); // click
  pad.send(1, f(1, 1, 510, 495), none, 1, 0);
  pad.send(1, f(1, 1, 510, 495), f(1, 2, 600, 495), 2, 0); // a second finger
  pad.send(1, f(1, 1, 510, 595), f(1, 2, 600, 595), 2, 0); // both down a tenth: scroll
  await sleep(30);
  const ms = T.input
    .filter((e) => e.type === "move")
    .map((e) => `${e.dx},${e.dy},${e.buttons},${e.wheel}`);
  check(
    "a touchpad moves, clicks and scrolls",
    ms.join(" ") === "10,-5,0,0 0,0,1,0 0,0,0,0 0,0,0,-2",
    ms.join(" "),
  );
  hc.unplug(7);
  await settled();
}
{
  // A boot keyboard in the report protocol, with an interrupt OUT endpoint, that fails SET_IDLE.
  const kbd = new HidModel({
    product: "Keyboard",
    boot: 1,
    report: bootKeyboard(),
    out: true,
    failSetIdle: true,
  });
  hc.plug(7, kbd);
  await settled();
  const order = kbd.sets.map((s) => `${s.request}:${s.value}`).join(" ");
  check(
    "SET_PROTOCOL (the report protocol), then SET_IDLE; a SET_IDLE that fails is gone on from",
    order.startsWith("11:1 10:0") &&
      /^keyboard \(5 LEDs\)$/.test(node("1-7:1.0")?.instance?.status() ?? ""),
    `${order}; ${node("1-7:1.0")?.instance?.status()}`,
  );
  T.input.length = 0;
  kbd.send(0, 0, 0x04, 0, 0, 0, 0, 0); // A
  kbd.send(0x02, 0, 1, 1, 1, 1, 1, 1); // Shift, and too many keys
  kbd.send(0x02, 0, 0x04, 0x7c, 0, 0, 0, 0); // A still, and Copy
  kbd.send(0, 0, 0, 0, 0, 0, 0, 0);
  await sleep(30);
  check(
    "a phantom state leaves the keys as they were, but for the modifiers",
    keyEvents().join(" ") === "KeyA+ ShiftLeft+ Copy+ KeyA- ShiftLeft- Copy-",
    keyEvents().join(" "),
  );
  const outs0 = kbd.outs.length;
  T.leds({ numLock: false, capsLock: false, scrollLock: false });
  T.leds({ numLock: false, capsLock: true, scrollLock: false });
  T.leds({
    numLock: true,
    capsLock: true,
    scrollLock: false,
    compose: true,
    kana: true,
  });
  await sleep(100);
  const outs = kbd.outs.map((o) => o[0]);
  check(
    "LEDs on the interrupt OUT endpoint, Compose and Kana too; changes on the way come to one report",
    outs0 === 1 &&
      outs.join(",") === "1,0,27" &&
      !kbd.sets.some((s) => s.request === 0x09),
    outs.join(","),
  );
  hc.unplug(7);
  await settled();
}
{
  // A boot keyboard whose report descriptor won't parse (report ID 0): the boot protocol.
  const kbd = new HidModel({
    product: "Report ID 0",
    boot: 1,
    report: [
      H.page(1),
      H.usage(6),
      H.collection(1),
      H.id(0),
      H.size(8),
      H.count(1),
      H.input(DATA_VAR),
      H.end(),
    ],
  });
  hc.plug(7, kbd);
  await settled();
  check(
    "a boot keyboard whose report descriptor won't parse runs the boot protocol",
    kbd.sets.some((s) => s.request === 0x0b && s.value === 0) &&
      /boot protocol/.test(node("1-7:1.0")?.instance?.status() ?? ""),
    node("1-7:1.0")?.instance?.status(),
  );
  hc.unplug(7);
  await settled();
}
{
  // Keys in two reports, a 6-key array and a bitmap: whichever says a key, the other may let it go.
  const report = [
    H.page(1),
    H.usage(6),
    H.collection(1),
    H.id(1),
    H.page(7),
    H.umin(0xe0),
    H.umax(0xe7),
    H.min(0),
    H.max(1),
    H.size(1),
    H.count(8),
    H.input(DATA_VAR),
    H.size(8),
    H.count(6),
    H.max(0xff),
    H.umin(0),
    H.umax(0xff),
    H.input(DATA_ARRAY),
    H.id(2),
    H.umin(0x04),
    H.umax(0x23),
    H.max(1),
    H.size(1),
    H.count(32),
    H.input(DATA_VAR),
    H.end(),
  ];
  const kbd = new HidModel({ product: "NKRO", report, hidAfter: true });
  hc.plug(7, kbd);
  await settled();
  check(
    "a HID descriptor after the endpoints' is found",
    /^keyboard$/.test(node("1-7:1.0")?.instance?.status() ?? ""),
    node("1-7:1.0")?.instance?.status(),
  );
  T.input.length = 0;
  kbd.send(1, 0, 0, 0x04, 0, 0, 0, 0, 0); // A, in the array
  kbd.send(2, 0x01, 0, 0, 0); // A, in the bitmap: no news
  kbd.send(2, 0, 0, 0, 0); // let go, in the bitmap
  kbd.send(1, 0, 0, 0, 0, 0, 0, 0, 0);
  await sleep(30);
  check(
    "a key's state is one, whichever report says it",
    keyEvents().join(" ") === "KeyA+ KeyA-",
    keyEvents().join(" "),
  );
  hc.unplug(7);
  await settled();
}
{
  // A mouse: buttons as an array, button 32, a wheel and AC Pan; and a gamepad besides.
  const report = [
    H.page(1),
    H.usage(2),
    H.collection(1),
    H.id(1),
    H.usage(1),
    H.collection(0),
    H.page(9),
    H.umin(1),
    H.umax(3),
    H.min(1),
    H.max(3),
    H.size(8),
    H.count(2),
    H.input(DATA_ARRAY),
    H.usage(32),
    H.min(0),
    H.max(1),
    H.size(1),
    H.count(1),
    H.input(DATA_VAR),
    H.count(7),
    H.input(CONST),
    H.page(1),
    H.usage(0x30),
    H.usage(0x31),
    H.usage(0x38),
    H.min(-127),
    H.max(127),
    H.size(8),
    H.count(3),
    H.input(DATA_VAR_REL),
    H.page(0x0c),
    H.usage(0x238),
    H.count(1),
    H.input(DATA_VAR_REL),
    H.end(),
    H.end(),
    H.page(1),
    H.usage(5),
    H.collection(1),
    H.id(2),
    H.page(9),
    H.umin(1),
    H.umax(8),
    H.min(0),
    H.max(1),
    H.size(1),
    H.count(8),
    H.input(DATA_VAR),
    H.page(1),
    H.usage(0x30),
    H.usage(0x31),
    H.max(255),
    H.size(8),
    H.count(2),
    H.input(DATA_VAR),
    H.page(0x0c),
    H.usage(0x223),
    H.max(1),
    H.size(1),
    H.count(1),
    H.input(DATA_VAR),
    H.count(7),
    H.input(CONST),
    H.end(),
  ];
  const m = new HidModel({ product: "Mouse and gamepad", report });
  hc.plug(7, m);
  await settled();
  check(
    "a mouse with 32 buttons, a wheel and a horizontal one, and a gamepad",
    node("1-7:1.0")?.instance?.status() ===
      "mouse (32 buttons, wheel, horizontal wheel), game controller (unused)",
    node("1-7:1.0")?.instance?.status(),
  );
  T.input.length = 0;
  m.send(2, 0xff, 10, 20, 1); // the gamepad: every button, its stick, Home
  m.send(1, 1, 3, 1, 5, 0xfd, 0xff, 2); // buttons 1, 3 and 32; moved; wheel and pan
  m.send(1, 0, 0, 0, 0, 0, 0, 0);
  await sleep(30);
  const ev = T.input.map((e) =>
    e.type === "move"
      ? `${e.dx},${e.dy},${e.buttons},${e.wheel},${e.pan}`
      : e.type,
  );
  check(
    "array buttons, button 32, the wheel and AC Pan; the gamepad is no pointer",
    ev.join(" ") === `5,-3,${(2 ** 31 + 5).toString()},1,2 0,0,0,0,0`,
    ev.join(" "),
  );
  hc.unplug(7);
  await settled();
}
{
  // A touchscreen's Input Mode report with a field of its own besides: what GET_REPORT said of it is kept.
  const report = [
    H.page(0x0d),
    H.usage(4),
    H.collection(1),
    H.id(1),
    H.usage(0x22),
    H.collection(2),
    H.usage(0x42),
    H.min(0),
    H.max(1),
    H.size(1),
    H.count(1),
    H.input(DATA_VAR),
    H.count(7),
    H.input(CONST),
    H.page(1),
    H.usage(0x30),
    H.usage(0x31),
    H.max(4095),
    H.size(16),
    H.count(2),
    H.input(DATA_VAR),
    H.end(),
    H.end(),
    H.page(0x0d),
    H.usage(0x0e),
    H.collection(1),
    H.id(2),
    H.usage(0x52),
    H.max(10),
    H.size(8),
    H.count(1),
    H.feature(DATA_VAR),
    H.page(0xff00),
    H.usage(1),
    H.max(255),
    H.feature(DATA_VAR),
    H.end(),
  ];
  const ts = new HidModel({
    product: "Touchscreen",
    report,
    features: { 2: [2, 0, 0x5a] },
  });
  hc.plug(7, ts);
  await settled();
  const mode = ts.sets.find((s) => s.request === 0x09 && s.value === 0x302);
  check(
    "Device Mode set, the rest of its report as GET_REPORT said",
    mode !== undefined && [...mode.data].join(",") === "2,1,90",
    JSON.stringify(mode),
  );
  hc.unplug(7);
  await settled();
}
{
  // Quirks from the table: HID that isn't input, a keyboard run in the boot protocol, an Apple ISO keyboard, a trackball's vendor buttons.
  const ups = new HidModel({
    product: "UPS",
    vid: 0x051d,
    pid: 0x0002,
    report: [
      H.page(0x84),
      H.usage(4),
      H.collection(1),
      H.size(8),
      H.count(1),
      H.feature(DATA_VAR),
      H.end(),
    ],
  });
  hc.plug(7, ups);
  await settled();
  check(
    "an APC UPS isn't bound",
    node("1-7:1.0") !== null &&
      node("1-7:1.0").driver === null &&
      !ups.requests.some((r) => r.value === 0x2200),
  );
  hc.unplug(7);
  await settled();
  const k70 = new HidModel({
    product: "K70",
    vid: 0x1b1c,
    pid: 0x1b09,
    boot: 1,
    report: bootKeyboard(),
  });
  hc.plug(7, k70);
  await settled();
  check(
    "a Corsair K70 runs the boot protocol",
    k70.sets.some((s) => s.request === 0x0b && s.value === 0) &&
      !k70.requests.some((r) => r.value === 0x2200),
  );
  hc.unplug(7);
  await settled();
  const iso = new HidModel({
    product: "Apple ISO",
    vid: 0x05ac,
    pid: 0x0250,
    boot: 1,
    report: bootKeyboard(),
  });
  hc.plug(7, iso);
  await settled();
  T.input.length = 0;
  iso.send(0, 0, 0x35, 0x64, 0, 0, 0, 0);
  await sleep(20);
  check(
    "an Apple ISO keyboard's two keys swapped back",
    keyEvents().join(" ") === "IntlBackslash+ Backquote+",
    keyEvents().join(" "),
  );
  hc.unplug(7);
  await settled();
  const ball = new HidModel({
    product: "SlimBlade",
    vid: 0x047d,
    pid: 0x2041,
    report: [
      H.page(1),
      H.usage(2),
      H.collection(1),
      H.page(9),
      H.umin(1),
      H.umax(2),
      H.min(0),
      H.max(1),
      H.size(1),
      H.count(2),
      H.input(DATA_VAR),
      H.page(0xff00),
      H.umin(1),
      H.umax(2),
      H.input(DATA_VAR),
      H.count(4),
      H.input(CONST),
      H.page(1),
      H.usage(0x30),
      H.usage(0x31),
      H.min(-127),
      H.max(127),
      H.size(8),
      H.count(2),
      H.input(DATA_VAR_REL),
      H.end(),
    ],
  });
  hc.plug(7, ball);
  await settled();
  T.input.length = 0;
  ball.send(0b0100, 0, 0); // the vendor page's 1: right
  ball.send(0b1001, 0, 0); // button 1 and the vendor page's 2: left and middle
  await sleep(20);
  check(
    "a Kensington SlimBlade's vendor buttons are its right and middle",
    T.input.map((e) => e.buttons).join(",") === "2,5",
    T.input.map((e) => e.buttons).join(","),
  );
  hc.unplug(7);
  await settled();
}
{
  // Interfaces it can't drive aren't taken: no interrupt IN endpoint; neither a report descriptor nor a boot layout.
  const mouse = [
    H.page(1),
    H.usage(2),
    H.collection(1),
    H.page(9),
    H.usage(1),
    H.min(0),
    H.max(1),
    H.size(8),
    H.count(1),
    H.input(DATA_VAR),
    H.end(),
  ];
  const noIn = new HidModel({
    product: "No IN",
    report: mouse,
    endpoints: [{ addr: 0x02, type: 3, mps: 8, interval: 4 }],
  });
  hc.plug(7, noIn);
  await settled();
  check(
    "a HID interface without an interrupt IN endpoint isn't taken",
    node("1-7:1.0")?.driver === null &&
      /no interrupt IN endpoint/.test(node("1-7:1.0")?.problem ?? ""),
    node("1-7:1.0")?.problem,
  );
  hc.unplug(7);
  await settled();
  const noDesc = new HidModel({
    product: "No report descriptor",
    report: mouse,
    noReportEntry: true,
  });
  hc.plug(7, noDesc);
  await settled();
  check(
    "nor one with neither a report descriptor nor a boot layout",
    node("1-7:1.0")?.driver === null &&
      /no report descriptor/.test(node("1-7:1.0")?.problem ?? ""),
    node("1-7:1.0")?.problem,
  );
  hc.unplug(7);
  await settled();
}
{
  // Report descriptors, as parsed.
  const p = (...items) => k.parseReportDescriptor(bytes(items));
  const usagesOf = (d, i = 0) => d.reports[0].fields[i].usages.join(",");
  const u = (page, id) => page * 65536 + id;
  const delimited = p(
    H.page(1),
    [0xa9, 1],
    H.usage(0x30),
    H.usage(0x40),
    [0xa9, 0],
    H.usage(0x31),
    H.size(8),
    H.count(2),
    H.input(DATA_VAR),
  );
  check(
    "a delimited set's first usage is the one",
    usagesOf(delimited) === `${u(1, 0x30)},${u(1, 0x31)}`,
    usagesOf(delimited),
  );
  const late = p(
    H.page(9),
    H.usage(0x30),
    H.usage(0x31),
    H.page(1),
    H.size(8),
    H.count(2),
    H.input(DATA_VAR),
  );
  const mixed = p(
    H.page(9),
    H.usage(1),
    H.page(1),
    H.usage(0x30),
    H.size(8),
    H.count(2),
    H.input(DATA_VAR),
  );
  check(
    "usages take a Usage Page after them, unless another usage came after it",
    usagesOf(late) === `${u(1, 0x30)},${u(1, 0x31)}` &&
      usagesOf(mixed) === `${u(9, 1)},${u(1, 0x30)}`,
    `${usagesOf(late)} ${usagesOf(mixed)}`,
  );
  const extended = p(
    [0x07, 0x09, 0x00, 0x01, 0x00],
    H.usage(1),
    [0x0b, 0x38, 0x02, 0x0c, 0x00],
    H.size(8),
    H.count(2),
    H.input(DATA_VAR),
  );
  check(
    "a 32-bit usage page is its low half; a 32-bit usage has its own page",
    usagesOf(extended) === `${u(9, 1)},${u(12, 0x238)}`,
    usagesOf(extended),
  );
  const nested = p(
    H.page(1),
    H.usage(6),
    H.collection(1),
    H.page(0x0c),
    H.usage(1),
    H.collection(1),
    H.usage(0xe9),
    H.max(1),
    H.size(1),
    H.count(1),
    H.input(DATA_VAR),
    H.end(),
    H.page(7),
    H.usage(4),
    H.input(DATA_VAR),
    H.end(),
  );
  const f = nested.reports[0].fields;
  check(
    "a field's application is the innermost one",
    f[0].application === u(12, 1) &&
      f[1].application === u(1, 6) &&
      nested.applications.length === 2,
  );
  const phys = p(
    H.page(1),
    H.usage(0x30),
    H.max(4000),
    [0x46, 0xe8, 0x03], // Physical Maximum 1000
    [0x55, 0x0e], // Unit Exponent -2
    [0x65, 0x11], // Unit: centimetres
    H.size(16),
    H.count(1),
    H.input(DATA_VAR),
    [0x45, 0], // Physical Maximum 0
    H.usage(0x31),
    H.input(DATA_VAR),
  );
  const [px, py] = phys.reports[0].fields;
  check(
    "physical ranges, units and exponents; none is the logical range",
    px.physicalMax === 1000 &&
      px.unitExponent === -2 &&
      px.unit === 0x11 &&
      py.physicalMin === 0 &&
      py.physicalMax === 4000,
    JSON.stringify([px.physicalMax, px.unitExponent, px.unit, py.physicalMax]),
  );
  const throws = (...items) => {
    try {
      p(...items);
      return false;
    } catch {
      return true;
    }
  };
  check(
    "what can't be read throws: a data field's range backwards, report ID 0, a report over 64 KiB, no reports",
    throws(H.min(10), H.max(5), H.size(8), H.count(1), H.input(DATA_VAR)) &&
      !throws(H.min(10), H.max(5), H.size(8), H.count(1), H.input(CONST)) &&
      throws(H.id(0), H.size(8), H.count(1), H.input(DATA_VAR)) &&
      throws(H.size(32), H.count(20000), H.input(DATA_VAR)) &&
      throws(H.page(1), H.usage(2), H.collection(1), H.end()),
  );
}

// --- Storage: a floppy drive on CBI, a stick that misbehaves.
{
  const floppy = new FloppyModel({ product: "USB Floppy" });
  hc.plug(8, floppy);
  await settled();
  const disk = k.allDisks().find((d) => d.model.includes("FD-05PUB"));
  check(
    "a USB floppy drive on CBI: its disk",
    disk !== undefined && disk.sectors === 2880 && disk.sectorSize === 512,
    k
      .allDisks()
      .map((d) => `${d.name} ${d.model}`)
      .join(", "),
  );
  check(
    "UFI's INQUIRY passes whatever ASC its status says (a medium changed)",
    disk !== undefined && floppy.commands[0] === 0x12,
  );
  check(
    "UFI's MODE SENSE(10), as (6) isn't there (and isn't sent)",
    floppy.commands.includes(0x5a) && !floppy.commands.includes(0x1a),
  );
  if (disk) {
    const b = new Uint8Array(1024);
    await disk.read(10, 2, b);
    check(
      "read through CBI",
      b[0] === ((10 * 512 * 7) & 0xff) &&
        b[513] === (((10 * 512 + 513) * 7) & 0xff),
    );
    const w = new Uint8Array(512).fill(0x5a);
    await disk.write(100, 1, w);
    check(
      "written through CBI",
      floppy.media[100 * 512] === 0x5a &&
        floppy.media[100 * 512 + 511] === 0x5a,
    );
    // A command the drive fails: its status says the ASC, REQUEST SENSE the key.
    floppy.faults.push("medium");
    let fault = null;
    await disk.read(20, 1, new Uint8Array(512)).catch((e) => (fault = e.fault));
    check(
      "a read the drive fails: its status the ASC, REQUEST SENSE the key (a medium error)",
      fault === "media" &&
        floppy.commands.slice(-2).join() === [0x28, 0x03].join(),
      String(fault),
    );
    await disk.flush();
    check(
      "UFI has no SYNCHRONIZE CACHE: it isn't sent",
      !floppy.commands.includes(0x35),
    );
    check("ejectable", disk.ejectable);
    await disk.eject();
    check(
      "ejected: START STOP UNIT with LoEj, after PREVENT ALLOW",
      floppy.commands.includes(0x1e) &&
        floppy.commands.includes(0x1b) &&
        disk.gone,
    );
  }
  hc.unplug(8);
  await settled();
}
{
  const stick = new StickModel({ product: "Stick" });
  hc.plug(8, stick);
  await settled();
  const disk = k
    .allDisks()
    .find((d) => d.device?.path().includes("1-8") && d.parent === null);
  check("a Bulk-Only stick", disk !== undefined && disk.sectors === 2048);
  check(
    "its transfers up to 120 KiB at high speed",
    disk?.maxSectors === 240,
    String(disk?.maxSectors),
  );
  if (disk) {
    const b = new Uint8Array(512);
    stick.media.fill(9, 0, 4096);
    stick.faults.push("stall-data");
    let ok = true;
    await disk.read(0, 1, b).catch(() => (ok = false));
    check(
      "a stalled data stage is cleared, the status read, the read tried again",
      ok && b[0] === 9 && stick.commands.filter((c) => c === 0x28).length === 2,
    );
    stick.faults.push("phase");
    await disk.read(1, 1, b).catch(() => {});
    check(
      "a phase error gets a reset recovery",
      stick.resets >= 1 && logged(/a phase error: a reset recovery/),
    );
    stick.faults.push("bad-csw");
    await disk.read(2, 1, b).catch(() => {});
    check(
      "a status that makes no sense too",
      logged(/its status makes no sense: a reset recovery/),
    );
    await disk.read(3, 1, b);
    check("and it goes on after", b[0] === 9);
    // A stick that stops answering and won't take the class's reset: its port is reset, and it goes on.
    stick.o.deafToResets = true;
    const before = T.log.length;
    stick.faults.push("hang");
    const r = disk.read(4, 1, b);
    await r.catch(() => {});
    await until(
      () => T.log.slice(before).some((l) => /usb 1-8: resetting it/.test(l)),
      8000,
    );
    check(
      "one that hangs and won't take a reset recovery: its port is reset",
      T.log.slice(before).some((l) => /the reset recovery failed/.test(l)) &&
        T.log.slice(before).some((l) => /usb 1-8: resetting it/.test(l)),
      T.log.slice(before).join(" | "),
    );
    stick.o.deafToResets = false;
    await settled();
    await disk.read(5, 1, b);
    check(
      "still the same device after its reset, and it reads",
      device("1-8") !== null && !disk.gone && b[0] === 9,
    );
    await disk.stop();
    check(
      "stopped (spun down) as before the power goes: START STOP UNIT",
      stick.commands[stick.commands.length - 1] === 0x1b,
    );
  }
  hc.unplug(8);
  await settled();
  check("its disk goes with it", disk?.gone === true);
}

// --- Storage: what devices get wrong (with quirks and without), units that fail or have to be started, a CD to leave, subclasses, unplugging, UAS.
{
  const disksOn = (port) =>
    k
      .allDisks()
      .filter(
        (d) => d.device?.path().includes(`1-${port}:`) && d.parent === null,
      );
  const plug = async (port, model) => {
    hc.plug(port, model);
    await settled();
    return disksOn(port);
  };
  const unplug = async (port) => {
    hc.unplug(port);
    await settled();
  };
  const quirked = async (quirks, o) => {
    T.options["usbstorage.quirks"] = `1234:5678:${quirks}`;
    const s = new StickModel({ product: "Quirky", ...o });
    const disks = await plug(8, s);
    delete T.options["usbstorage.quirks"];
    return { s, disk: disks[0] };
  };
  const sq = (v, p, r) =>
    [
      ...k.quirksOf(
        k.STORAGE_QUIRKS,
        k.STORAGE_QUIRK_NAMES,
        "usbstorage.quirks",
        v,
        p,
        r,
      ),
    ]
      .sort()
      .join();
  check(
    "storage quirks by a range of releases (Y-E Data's FlashBuster-U: CB before 0.80)",
    sq(0x057b, 0, 0x0050) === "cb,notur,stickyua,ufi" &&
      sq(0x057b, 0, 0x0080) === "cbi,notur,stickyua,ufi" &&
      sq(0x057b, 0, 0x0100) === "cbi,stickyua,ufi",
    `${sq(0x057b, 0, 0x0050)} | ${sq(0x057b, 0, 0x0080)} | ${sq(0x057b, 0, 0x0100)}`,
  );
  check(
    "and by a release (Sony's cameras of 5.00 pad RBC's commands to 12 bytes)",
    sq(0x054c, 0x0010, 0x0500) === "cb,pad12,rbc" &&
      sq(0x054c, 0x0010, 0x0400) === "cb,rbc",
  );

  // GET MAX LUN's 0xff isn't 16 units.
  {
    const s = new StickModel({ product: "LUN FF", maxLun: 0xff });
    const disks = await plug(8, s);
    check(
      "GET MAX LUN answering 0xff: one unit",
      disks.length === 1 && s.cdbs.every((c) => c.lun === 0),
      `${disks.length} disks`,
    );
    await unplug(8);
  }
  // Two units, the first of which doesn't answer.
  {
    const s = new StickModel({ product: "Two", maxLun: 1, deadLuns: [0] });
    const disks = await plug(8, s);
    check(
      "two units, one that doesn't answer: the other's disk is there",
      disks.length === 1 &&
        s.cdbs.some((c) => c.lun === 1 && c.cdb[0] === 0x25) &&
        logged(/usb-storage 1-8:1\.0: unit 0: /),
      `${disks.length} disks`,
    );
    await unplug(8);
  }
  // Data that doesn't all come, under a CSW that says it did; NO SENSE and RECOVERED ERROR.
  {
    const s = new StickModel({ product: "Liar" });
    const [disk] = await plug(8, s);
    s.media.fill(7, 0, 4096);
    s.faults.push("short");
    let fault = null;
    await disk.read(0, 8, new Uint8Array(4096)).catch((e) => (fault = e.fault));
    check(
      "half the data under a CSW that says it all came: the bytes that came count (the read fails)",
      fault === "io",
      String(fault),
    );
    s.faults.push("csw-for-data");
    await disk.read(3, 1, new Uint8Array(512)).catch((e) => (fault = e.fault));
    check(
      "a CSW in place of the data: it's the command's status, and nothing's reset",
      fault === "media" && s.resets === 0,
      `${fault}, ${s.resets}`,
    );
    const b = new Uint8Array(512);
    let ok = true;
    s.faults.push({ check: [1, 0x17, 1] });
    await disk.read(1, 1, b).catch(() => (ok = false));
    const reads = () => s.commands.filter((c) => c === 0x28).length;
    const before = reads();
    s.faults.push({ check: [0, 0x5d, 0] });
    await disk.read(2, 1, b).catch(() => (ok = false));
    check(
      "a failed CSW whose sense is RECOVERED ERROR, or NO SENSE with something to say, went through",
      ok && b[0] === 7 && reads() === before + 1,
    );
    s.faults.push({ check: [0x0b, 0x47, 0] });
    await disk.read(3, 1, b).catch(() => (ok = false));
    check("an ABORTED COMMAND is tried again", ok && b[0] === 7);
    // Unplugged while a read is under way: the read fails as gone.
    s.faults.push("hang");
    const r = disk.read(4, 1, b).then(
      () => null,
      (e) => e.fault,
    );
    await sleep(100);
    hc.unplug(8);
    check("unplugged under a read: it fails as gone", (await r) === "gone");
    await settled();
  }
  // A disk that has to be started, and one that takes its time to be ready.
  {
    const s = new StickModel({ product: "Spun Down", needsStart: true });
    const [disk] = await plug(8, s);
    const start = s.cdbs.findIndex((c) => c.cdb[0] === 0x1b && c.cdb[4] & 1);
    check(
      "NOT READY, 04h/02h: START STOP UNIT, then its disk",
      disk !== undefined &&
        start >= 0 &&
        s.cdbs.findIndex((c) => c.cdb[0] === 0x25) > start,
    );
    await unplug(8);
    const t = new StickModel({ product: "Slow", becoming: 5 });
    const [slow] = await plug(8, t);
    check(
      "NOT READY, 04h/01h: asked again until it's ready",
      slow !== undefined &&
        t.commands.filter((c) => c === 0x00).length >= 6 &&
        !t.commands.includes(0x1b),
    );
    await unplug(8);
  }
  // Quirks: commands that aren't sent, or are answered here.
  {
    let { s, disk } = await quirked("notur+nostartstop+nosynccache");
    await disk?.flush();
    await disk?.stop();
    check(
      "notur, nostartstop, nosynccache: no TEST UNIT READY, START STOP UNIT or SYNCHRONIZE CACHE sent",
      disk !== undefined &&
        ![0x00, 0x1b, 0x35].some((c) => s.commands.includes(c)),
      s.commands.map((c) => c.toString(16)).join(" "),
    );
    await unplug(8);
    ({ s, disk } = await quirked("notur"));
    check(
      "notur alone: START STOP UNIT in its place",
      disk !== undefined &&
        !s.commands.includes(0x00) &&
        s.cdbs.some((c) => c.cdb[0] === 0x1b && c.cdb[4] & 1),
    );
    await unplug(8);
    ({ s, disk } = await quirked("noinquiry"));
    check(
      "noinquiry: none sent, and it's a removable disk by its product string",
      disk !== undefined &&
        !s.commands.includes(0x12) &&
        disk.removable &&
        disk.model.includes("Quirky"),
      disk?.model,
    );
    await unplug(8);
    ({ s, disk } = await quirked("capacityoffbyone", { capacityCount: true }));
    check(
      "capacityoffbyone: READ CAPACITY's block count taken for one",
      disk?.sectors === 2048,
      String(disk?.sectors),
    );
    await unplug(8);
    ({ s, disk } = await quirked("cswsignature", { cswSignature: 0x55425355 }));
    check(
      "cswsignature: Olympus's CSW signature taken",
      disk !== undefined && s.resets === 0,
    );
    await unplug(8);
    ({ s, disk } = await quirked("nogetmaxlun+shuttle", { maxLun: 1 }));
    check(
      "shuttle: its vendor request first; nogetmaxlun: one unit, not asked",
      disk !== undefined &&
        s.requests.some((r) => r.requestType === 0xc0 && r.request === 1) &&
        !s.requests.some((r) => r.request === 0xfe && r.requestType === 0xa1) &&
        s.cdbs.every((c) => c.lun === 0),
    );
    await unplug(8);
    T.options["usbstorage.quirks"] = "1234:5678:stickyua";
    s = new StickModel({ product: "Sticky", stickyUa: true });
    s.sense = [6, 0x29, 0];
    [disk] = await plug(8, s);
    delete T.options["usbstorage.quirks"];
    check(
      "stickyua: the unit attention REQUEST SENSE doesn't clear passes INQUIRY",
      disk !== undefined,
    );
    await unplug(8);
    s = new StickModel({ product: "Sticky", stickyUa: true });
    s.sense = [6, 0x29, 0];
    [disk] = await plug(8, s);
    check("and without it, INQUIRY fails", disk === undefined);
    await unplug(8);
    ({ s, disk } = await quirked("ignore"));
    check(
      "ignore: not bound",
      disk === undefined && node("1-8:1.0")?.driver === null,
    );
    await unplug(8);
  }
  // Subclasses: ATAPI's and UFI's 12-byte blocks (UFI's LUN in them), RBC's, QIC-157's; what isn't storage isn't driven.
  {
    let s = new StickModel({ product: "ATAPI", sub: 2 });
    let disks = await plug(8, s);
    check(
      "ATAPI on Bulk-Only: 12-byte command blocks, and no MODE SENSE(6)",
      disks.length === 1 &&
        s.cdbs.every((c) => c.cdb.length === 12) &&
        !s.commands.includes(0x1a),
    );
    await unplug(8);
    s = new StickModel({ product: "UFI", sub: 4, maxLun: 1 });
    disks = await plug(8, s);
    check(
      "UFI on Bulk-Only: its LUN in the command blocks, REQUEST SENSE's too",
      disks.length === 2 &&
        s.cdbs.every((c) => c.cdb.length === 12 && c.cdb[1] >> 5 === c.lun) &&
        s.cdbs.some((c) => c.lun === 1 && c.cdb[0] === 0x03),
    );
    await unplug(8);
    s = new StickModel({ product: "RBC", sub: 1 });
    disks = await plug(8, s);
    check(
      "RBC: driven, its commands as long as they are",
      disks.length === 1 && s.cdbs.some((c) => c.cdb.length === 6),
    );
    await unplug(8);
    s = new StickModel({ product: "QIC", sub: 3 });
    disks = await plug(8, s);
    check(
      "QIC-157: as ATAPI",
      disks.length === 1 && s.cdbs.every((c) => c.cdb.length === 12),
    );
    await unplug(8);
    s = new StickModel({ product: "IEEE 1667", sub: 8 });
    disks = await plug(8, s);
    check(
      "a subclass it doesn't know: not driven",
      disks.length === 0 && s.cdbs.length === 0,
    );
    await unplug(8);
  }
  // A CD of its driver: in a first configuration of two, and one known to be ejected.
  {
    const storage = {
      interfaces: [
        {
          number: 0,
          alt: 0,
          cls: 8,
          sub: 6,
          proto: 0x50,
          endpoints: [
            { addr: 0x81, type: 2, mps: 512 },
            { addr: 0x02, type: 2, mps: 512 },
          ],
        },
      ],
    };
    const modem = {
      interfaces: [
        {
          number: 0,
          alt: 0,
          cls: 0xff,
          endpoints: [{ addr: 0x83, type: 2, mps: 512 }],
        },
      ],
    };
    let s = new StickModel({
      product: "Modem",
      type: 5,
      configs: [storage, modem],
    });
    let disks = await plug(8, s);
    check(
      "a CD in its first configuration of two: put in its second",
      disks.length === 0 &&
        s.config === 2 &&
        logged(/a CD in its first configuration: configuration 2 instead/),
      String(s.config),
    );
    await unplug(8);
    s = new StickModel({ product: "WLAN", vid: 0x0bda, pid: 0x1a2b, type: 5 });
    disks = await plug(8, s);
    check(
      "a CD of its driver known to be ejected (Realtek's): TEST UNIT READY, START STOP UNIT with LoEj, unconfigured",
      disks.length === 0 &&
        s.config === 0 &&
        s.cdbs.some((c) => c.cdb[0] === 0x1b && c.cdb[4] === 2) &&
        device("1-8")?.unconfigured === "ejected its driver's CD",
      `${s.config} ${device("1-8")?.unconfigured}`,
    );
    await unplug(8);
  }
  // UAS at SuperSpeed (streams), then at high speed (Read and Write Ready IUs).
  {
    const u = new UasModel({ product: "UAS", speed: "super" });
    const [disk] = await plug(6, u);
    check(
      "a UAS disk at SuperSpeed: its streams, one for task management",
      disk !== undefined &&
        disk.sectors === 4096 &&
        disk.describe().includes("UAS (32 streams)"),
      disk?.describe(),
    );
    if (disk) {
      const b = new Uint8Array(1024);
      await disk.read(8, 2, b);
      const w = new Uint8Array(512).fill(0xa5);
      await disk.write(100, 1, w);
      check(
        "read and written through UAS",
        b[0] === ((8 * 512 * 3) & 0xff) && u.media[100 * 512 + 7] === 0xa5,
      );
      // A check condition while the read's data waits: what's left of it is called off at once.
      u.faults.push("check");
      const resets = u.resets;
      const t0 = performance.now();
      let fault = null;
      await disk.read(9, 1, b).catch((e) => (fault = e.fault));
      const ms = (performance.now() - t0) * SPEED;
      check(
        "a check condition on a read: it fails as its sense says, without waiting for its data",
        fault === "media" &&
          ms < 5000 &&
          u.tasks.length === 0 &&
          u.resets === resets,
        `${fault}, ${Math.round(ms)} ms`,
      );
      // A command that's never answered: aborted, not the device reset; then it reads.
      u.faults.push("hang");
      let ok = true;
      await disk.read(10, 1, b).catch(() => (ok = false));
      check(
        "a command that times out: ABORT TASK with its tag, no reset, then it's done again",
        ok &&
          u.tasks.length === 1 &&
          u.tasks[0].fn === 1 &&
          u.tasks[0].target >= 1 &&
          u.tasks[0].target <= 32 &&
          u.resets === resets &&
          b[0] === ((10 * 512 * 3) & 0xff),
        JSON.stringify(u.tasks),
      );
      u.o.abortCode = 5;
      u.faults.push("hang");
      await disk.read(11, 1, b).catch(() => (ok = false));
      check(
        "ABORT TASK failed: LOGICAL UNIT RESET, still no reset",
        ok &&
          u.tasks.map((x) => x.fn).join() === "1,1,8" &&
          u.resets === resets,
        JSON.stringify(u.tasks),
      );
      u.o.resetCode = 5;
      u.faults.push("hang");
      await disk.read(12, 1, b).catch(() => (ok = false));
      check(
        "and that failed too: the device is reset, and it goes on",
        ok &&
          u.tasks.map((x) => x.fn).join() === "1,1,8,1,8" &&
          u.resets === resets + 1 &&
          b[0] === ((12 * 512 * 3) & 0xff),
        JSON.stringify(u.tasks),
      );
    }
    await unplug(6);
    // One that takes three commands at once, whichever unit they're for.
    const f = new UasModel({ product: "UAS Few", speed: "super", room: 3 });
    const [few] = await plug(6, f);
    if (few) {
      const bs = Array.from({ length: 24 }, () => new Uint8Array(512));
      const t0 = performance.now();
      const done = await Promise.all(
        bs.map((b, i) =>
          few.read(20 + i, 1, b).then(
            () => b[0] === (((20 + i) * 512 * 3) & 0xff),
            () => false,
          ),
        ),
      );
      const ms = (performance.now() - t0) * SPEED;
      check(
        "a unit whose task set is full is given fewer commands at once, and they all go",
        done.every((x) => x) && f.full > 0 && f.full < 40 && ms < 3000,
        `${done.filter((x) => x).length} of 24, ${f.full} refused, ${Math.round(ms)} ms`,
      );
    }
    await unplug(6);
    // Its units: 0, 2 and 300 (flat space addressing); the others can't be reached, or are there twice.
    const many = new UasModel({
      product: "UAS Many",
      speed: "super",
      attention: true,
      luns: [
        [0],
        [0, 2],
        [0x41, 0x2c],
        [0, 2],
        [1, 5],
        [0, 1, 0, 3],
        [0xc1, 1],
      ],
    });
    const units = await plug(6, many);
    check(
      "REPORT LUNS, asked again after a unit attention: the units a command can name, as it names them",
      units.length === 3 &&
        [...many.luns].sort((a, b) => a - b).join() === "0,2,16684" &&
        units.some((x) => x.describe().includes("unit 300")),
      `${units.length}: ${[...many.luns].join()}`,
    );
    await unplug(6);
    const h = new UasModel({ product: "UAS HS" });
    const [hs] = await plug(7, h);
    if (hs) {
      const b = new Uint8Array(1024);
      await hs.read(8, 2, b);
      await hs.write(200, 1, new Uint8Array(512).fill(0x3c));
    }
    check(
      "a UAS disk at high speed: Read and Write Ready IUs, 256 KiB a command",
      hs !== undefined &&
        hs.describe().endsWith("UAS") &&
        hs.maxSectors === 512 &&
        h.media[200 * 512] === 0x3c,
      `${hs?.describe()} ${hs?.maxSectors}`,
    );
    await unplug(7);
  }
}

// --- Quirks: the tables, the boot options, what they do to a device.
{
  const table = {
    "1234:0001": ["a"],
    "1234:0001:0150": ["b"],
    "1234:*": ["c"],
  };
  const of = (v, p, r) =>
    [...k.quirksOf(table, ["a", "b", "c", "d"], "test.quirks", v, p, r)]
      .sort()
      .join("");
  check(
    "quirks by vendor and product, and the vendor's",
    of(0x1234, 1, 0x100) === "ac" && of(0x1234, 2, 0x100) === "c",
  );
  check("and by its bcdDevice too", of(0x1234, 1, 0x150) === "abc");
  check("none for another vendor", of(0x4321, 1, 0x150) === "");
  T.options["test.quirks"] = "4321:0001:d+nonsense,4321:*:a";
  check(
    "the boot option adds known ones",
    of(0x4321, 1) === "ad" && of(0x4321, 2) === "a",
  );
  delete T.options["test.quirks"];

  // A device whose strings mustn't be asked for.
  const mute = new VendorModel({ product: "Mute", vid: 0x046d, pid: 0xc032 });
  hc.plug(7, mute);
  await settled();
  check(
    "a device with the nostrings quirk: no string descriptor asked for",
    device("1-7") !== null &&
      device("1-7").product === "" &&
      !mute.requests.some((r) => r.request === 6 && r.value >> 8 === 3),
  );
  hc.unplug(7);
  await settled();

  // One that's put in its second configuration.
  const iface = (cls) => ({
    interfaces: [
      {
        number: 0,
        alt: 0,
        cls,
        endpoints: [{ addr: 0x81, type: 2, mps: 512 }],
      },
    ],
  });
  const second = new VendorModel({
    product: "Second",
    vid: 0x0bda,
    pid: 0x8196,
    configs: [iface(2), iface(0xff)],
  });
  hc.plug(7, second);
  await settled();
  check(
    "one with the secondconfig quirk is in its second configuration",
    second.config === 2,
    String(second.config),
  );
  hc.unplug(7);
  await settled();
  T.options["usb.quirks"] = "1234:5678:secondconfig";
  const plain = new VendorModel({
    product: "Plain",
    configs: [iface(2), iface(0xff)],
  });
  hc.plug(7, plain);
  await settled();
  check(
    "so is one the usb.quirks= boot option says it of",
    plain.config === 2,
    String(plain.config),
  );
  delete T.options["usb.quirks"];
  hc.unplug(7);
  await settled();
}

// --- A full speed device behind a high speed hub whose transfers fail: the hub's TT is cleared.
{
  class Lossy extends VendorModel {
    async transfer() {
      throw new k.UsbError("transaction", "USB transaction error");
    }
  }
  const hs = new HubModel({
    speed: "high",
    ports: 4,
    multiTT: true,
    selfPowered: true,
    product: "TT Hub",
  });
  const lossy = new Lossy({ product: "Lossy", speed: "full" });
  hc.plug(7, hs);
  await settled();
  hs.plug(2, lossy);
  await settled();
  const d = device("1-7.2");
  const before = hs.requests.length;
  const e = await d?.transfer(0x81, 64).catch((x) => x);
  await until(() => hs.requests.slice(before).some((r) => r.request === 8));
  const clear = hs.requests.slice(before).find((r) => r.request === 8);
  check(
    "a lost bulk transfer fails as it did",
    e instanceof k.UsbError && e.status === "transaction",
  );
  check(
    "and its TT buffer is cleared: CLEAR_TT_BUFFER for its endpoint, on its port",
    clear !== undefined &&
      clear.requestType === 0x23 &&
      clear.index === 2 &&
      clear.value === (1 | (d.address << 4) | (2 << 11) | (1 << 15)),
    JSON.stringify(clear),
  );
  hc.unplug(7);
  await settled();
}

// --- The core: what waits for what, and what devices are told.
{
  // A control transfer that's lost behind a TT: its buffer cleared (the data stage went IN), and the device's next request waits for that.
  const hs = new HubModel({
    speed: "high",
    ports: 4,
    selfPowered: true,
    product: "Slow TT",
  });
  const m = new VendorModel({ product: "Behind It", speed: "full" });
  hc.plug(7, hs);
  await settled();
  hs.plug(2, m);
  await settled();
  const d = device("1-7.2");
  const order = [];
  const { classRequest } = hs;
  const cleared = [];
  hs.classRequest = async (s, data) => {
    if (s.request !== 8) return classRequest.call(hs, s, data);
    cleared.push(s.value);
    order.push("clearing");
    await sleep(100);
    order.push("cleared");
    return new Uint8Array(0);
  };
  m.classRequest = async (s) => {
    order.push(s.request === 1 ? "lost" : "next");
    if (s.request === 1) throw new k.UsbError("transaction", "lost");
    return bytes(1);
  };
  const lost = d.controlIn(0x40, 1, 0, 0, 1).catch((e) => e.status);
  await lost;
  await d.controlIn(0x40, 2, 0, 0, 1);
  check(
    "a lost control transfer's TT buffers are cleared (the default pipe's, both ways), and the device's next request waits for that",
    order.join() === "lost,clearing,cleared,clearing,cleared,next" &&
      cleared.join() === `${(d.address << 4) | (1 << 15)},${d.address << 4}`,
    `${order.join()} ${cleared.join()}`,
  );
  hc.unplug(7);
  await settled();
}
{
  // Clearing a halt: the device first, then the controller, transfers waiting.
  const m = new VendorModel({ product: "Halting" });
  hc.plug(3, m);
  await settled();
  const d = device("1-3");
  const order = [];
  let refuse = false;
  const { control } = m;
  m.control = async (s, data) => {
    if (s.request === 1 && s.requestType === 2) {
      order.push("device");
      await sleep(20);
      if (refuse) throw stall();
      return new Uint8Array(0);
    }
    return control.call(m, s, data);
  };
  m.transfer = async () => {
    order.push("transfer");
    return bytes(1);
  };
  m.slot.resetEndpoint = async () => void order.push("controller");
  const clear = d.clearHalt(0x81);
  const t = d.transfer(0x81, 1);
  await Promise.all([clear, t]);
  refuse = true;
  const failed = await d.clearHalt(0x81).catch((e) => e.status);
  check(
    "clearHalt: CLEAR_FEATURE, then the controller's side, then what was queued meanwhile; refused, the controller's stays as it is",
    order.join() === "device,controller,transfer,device" && failed === "stall",
    `${order.join()} ${failed}`,
  );

  // A request as it's being suspended: it waits, and the device is woken for it; one that comes in time calls the suspend off.
  const { suspendPort } = hc;
  let suspends = 0;
  hc.suspendPort = async (p) => {
    suspends++;
    await sleep(100);
    return suspendPort.call(hc, p);
  };
  refuse = false;
  const going = d.suspend();
  await sleep(50);
  const got = await d.controlIn(0, 0, 0, 0, 2).catch((e) => e.status);
  await going;
  const woken = got.length === 2 && !d.suspended && suspends === 1;
  const slow = m.control;
  m.control = async (s, data) => {
    if (s.request === 3) await sleep(50); // (arming its remote wakeup)
    return slow.call(m, s, data);
  };
  const off = d.suspend();
  await sleep(20);
  const other = d.controlIn(0, 0, 0, 0, 2);
  await Promise.all([off, other]);
  check(
    "a request while its port is being suspended wakes it after; one before that keeps it awake",
    woken && !d.suspended && suspends === 1,
    `${got} ${d.suspended} ${suspends}`,
  );
  // A port that can't be suspended isn't asked at every turn.
  suspends = 0;
  hc.suspendPort = async () => {
    suspends++;
    throw new k.UsbError("error", "it won't");
  };
  await sleep(20000);
  check(
    "a suspend that keeps failing is tried again later and later",
    suspends >= 2 && suspends <= 4,
    String(suspends),
  );
  hc.suspendPort = suspendPort;
  hc.unplug(3);
  await settled();
}
{
  // SET_ISOCH_DELAY: each link's 40 ns, and the hub's own delay.
  const ssh = new HubModel({
    speed: "super",
    ports: 2,
    selfPowered: true,
    product: "SS Hub",
    delay: 360,
  });
  const ss = new VendorModel({ product: "SS", speed: "super" });
  hc.plug(7, ssh);
  await settled();
  ssh.plug(1, ss);
  await settled();
  const delays = [ssh, ss].map(
    (x) => x.requests.find((r) => r.request === 49)?.value,
  );
  check(
    "SuperSpeed devices are told how long packets take to them; one that refuses is used all the same",
    delays.join() === "40,440" && device("1-7.1") !== null,
    delays.join(),
  );
  hc.unplug(7);
  await settled();

  // One that lists no languages: no strings asked for as it's enumerated, US English's when one's needed; and a second configuration its port has too little power for.
  const iface = {
    number: 0,
    cls: 0xff,
    endpoints: [{ addr: 0x81, type: 2, mps: 512 }],
  };
  const m = new Model({
    product: "Wordless",
    configs: [
      { interfaces: [iface], maxPower: 100 },
      { interfaces: [iface], maxPower: 510 },
    ],
  });
  const { control } = m;
  const asked = [];
  m.control = async (s, data) => {
    if (s.request === 6 && s.value >> 8 === 3) {
      asked.push([s.value & 0xff, s.index]);
      if ((s.value & 0xff) === 0) return bytes(2, 3);
    }
    return control.call(m, s, data);
  };
  hc.plug(3, m);
  await settled();
  const d = device("1-3");
  const during = asked.length;
  const name = await d.string(2);
  check(
    "a device that lists no languages is asked for a string in US English, and only when it's needed",
    during === 1 && name === "Wordless" && asked.at(-1).join() === "2,1033",
    JSON.stringify(asked),
  );
  const no = await d.chooseConfiguration(2).catch((e) => e.message);
  check(
    "a configuration its port has too little power for isn't set",
    /needs 510 mA, and its port has 500 mA/.test(no) && m.config === 1,
    String(no),
  );
  hc.unplug(3);
  await settled();
}
{
  // A reset another part's driver asks for: a keyboard is set up again, what it held let go of; a driver that can't go on has the device found anew.
  const kb = new HidModel({
    product: "Part of More",
    boot: 1,
    report: bootKeyboard(),
  });
  hc.plug(3, kb);
  await settled();
  const n = node("1-3:1.0");
  T.input.length = 0;
  kb.send(0, 0, 5, 0, 0, 0, 0, 0);
  await until(() => T.input.length > 0);
  const setUps = () => kb.sets.filter((s) => s.request === 0x0b).length;
  const before = setUps();
  await device("1-3").reset(7);
  await settled();
  check(
    "a keyboard whose device was reset for another part of it: set up again, its keys let go of",
    node("1-3:1.0") === n &&
      setUps() === before + 1 &&
      T.input
        .filter((e) => e.type === "key")
        .map((e) => e.code + (e.down ? "+" : "-"))
        .join(" ") === "KeyB+ KeyB-",
    `${setUps() - before} ${JSON.stringify(T.input)}`,
  );
  delete n.instance.reset;
  const was = device("1-3");
  const gone = await was.reset(7).catch((e) => e.status);
  await settled();
  check(
    "a driver that can't go on after that: the device is taken away and found anew",
    gone === "gone" && was.gone && device("1-3") !== null,
    String(gone),
  );
  hc.unplug(3);
  await settled();
}

// --- Strings and configurations, as they're parsed.
{
  const str = (...units) => bytes(2 + units.length * 2, 3, units.map(le16));
  check(
    "a string with a surrogate pair",
    k.parseString(str(0x41, 0xd83d, 0xde00, 0x42)) === "A\u{1f600}B",
  );
  check(
    "a lone surrogate is U+FFFD",
    k.parseString(str(0x41, 0xd800, 0x42)) === "A\ufffdB",
  );
  check(
    "it ends at a NUL; control characters are ?, trailing spaces go",
    k.parseString(str(0x41, 0x07, 0x42, 0x20, 0x20, 0, 0x43)) === "A?B",
  );
  check(
    "byte-swapped units, for swapunicode",
    k.parseString(str(0x4100, 0x4200), true) === "AB",
  );
  check(
    "what isn't a string descriptor is null",
    k.parseString(bytes(4, 2, 0, 0)) === null,
  );

  const c = k.parseConfiguration(
    configuration(
      {
        interfaces: [
          {
            number: 0,
            cls: 1,
            extra: [[8, 0x0b, 0, 2, 1, 0, 0, 0]],
            endpoints: [
              { addr: 0x81, type: 3, mps: 8, interval: 10 },
              { addr: 0x81, type: 3, mps: 8, interval: 10 },
              { addr: 0x00, type: 0, mps: 8 },
            ],
          },
          {
            number: 1,
            cls: 1,
            endpoints: [{ addr: 0x02, type: 1, mps: 1023, interval: 1 }],
          },
        ],
      },
      1,
    ),
    "full",
  );
  const eps = c.interfaces[0].endpoints;
  check(
    "an interface association",
    c.associations.length === 1 &&
      c.associations[0].first === 0 &&
      c.associations[0].count === 2,
  );
  check(
    "endpoint 0 and a repeated endpoint dropped",
    eps.length === 1 && eps[0].address === 0x81,
  );
  check(
    "a full speed interrupt endpoint's interval: 10 frames, as 8 (2^6 x 125 us)",
    eps[0].periodLog2 === 6 && eps[0].bytesPerInterval === 8,
  );
  check(
    "a full speed isochronous one's: 1 frame",
    c.interfaces[1].endpoints[0].periodLog2 === 3 &&
      c.interfaces[1].endpoints[0].maxPacket === 1023,
  );
  const hsBulk = k.parseConfiguration(
    configuration(
      {
        interfaces: [
          { number: 0, cls: 8, endpoints: [{ addr: 0x01, type: 2, mps: 100 }] },
        ],
      },
      1,
    ),
    "high",
  );
  check(
    "a high speed bulk endpoint's packets are 512 bytes",
    hsBulk.interfaces[0].endpoints[0].maxPacket === 512,
  );
}

// --- Network adapters: CDC ECM, CDC NCM, RNDIS, and one known by its IDs.
{
  k.registerDriver(k.cdcNetDriver);
  k.registerDriver(k.rndisDriver);
  const CS = 0x24;
  const le32 = (v) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, v >>> 24];
  const u32 = (b, o) =>
    (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
  const u16 = (b, o) => b[o] | (b[o + 1] << 8);
  /** A frame of `n` bytes to us, filled with `fill`. */
  const frame = (n, fill) => {
    const f = new Uint8Array(n).fill(fill);
    f.set([2, 0xaa, 0xbb, 0xcc, 0xdd, 0xee]);
    return f;
  };
  const notifyEp = { addr: 0x81, type: 3, mps: 8, interval: 4 };
  const bulkEps = [
    { addr: 0x82, type: 2, mps: 512 },
    { addr: 0x03, type: 2, mps: 512 },
  ];

  /** A network function: notifications, transfers in as they're given, transfers out kept. */
  class NetModel extends Model {
    constructor(o) {
      super(o);
      this.notifications = new Queue();
      this.incoming = new Queue();
      this.sent = [];
      this.reads = 0;
      this.shortages = 0;
      this.outDelay = 0;
      this.filter = null;
      this.classRequests = [];
    }
    async transfer(ep, data, opts) {
      if (ep === 0x81) return (await this.notifications.take()).slice(0, data);
      if (ep === 0x82) {
        if (this.shortages > 0) {
          this.shortages--;
          throw new Error("out of DMA memory");
        }
        this.reads++;
        const d = await this.incoming.take();
        this.reads--;
        return d.slice(0, data);
      }
      if (ep === 0x03) {
        this.sent.push({ data: data.slice(), opts });
        if (this.outDelay) await sleep(this.outDelay);
        return new Uint8Array(0);
      }
      throw stall();
    }
  }

  /** CDC ECM, or NCM: a union of interfaces 0 and 1, an Ethernet descriptor whose address is string 4. */
  class CdcModel extends NetModel {
    constructor(o = {}) {
      const ncm = o.ncm === true;
      super({
        ...o,
        cls: 2,
        config: {
          interfaces: [
            {
              number: 0,
              cls: 2,
              sub: ncm ? 0x0d : 0x06,
              extra: [
                [5, CS, 0x00, 0x10, 0x01],
                [5, CS, 0x06, 0, 1],
                [13, CS, 0x0f, 4, 0, 0, 0, 0, le16(1514), 0, 0, 0],
                ...(ncm ? [[6, CS, 0x1a, 0x00, 0x01, 0x09]] : []),
              ],
              endpoints: [notifyEp],
            },
            { number: 1, alt: 0, cls: 0x0a, proto: ncm ? 1 : 0, endpoints: [] },
            {
              number: 1,
              alt: 1,
              cls: 0x0a,
              proto: ncm ? 1 : 0,
              endpoints: bulkEps,
            },
          ],
        },
      });
      this.strings[4] = o.mac ?? "02AABBCCDDEE";
    }
    async classRequest(s, data) {
      this.classRequests.push({ request: s.request, value: s.value, data });
      if (s.request === 0x43) {
        this.filter = s.value;
        return new Uint8Array(0);
      }
      if (!this.o.ncm) throw stall();
      // NTB-16 and NTB-32; 32 KiB in; 8 KiB out, payloads at 0 modulo 8, tables at 4.
      if (s.request === 0x80)
        return bytes(
          le16(28),
          le16(3),
          le32(32768),
          le16(4),
          le16(0),
          le16(4),
          le16(0),
          le32(8192),
          le16(8),
          le16(0),
          le16(4),
          le16(0),
        ).slice(0, s.length);
      if (s.request === 0x84 || s.request === 0x86) return new Uint8Array(0);
      if (s.request === 0x87) return bytes(le16(1514));
      throw stall();
    }
  }

  // ECM.
  const ecm = new CdcModel({
    product: "ECM Adapter",
    vid: 0x0525,
    pid: 0xa4a1,
  });
  hc.plug(3, ecm);
  await settled();
  const ctl = node("1-3:1.0");
  check(
    "an ECM adapter's control interface is bound",
    ctl?.driver?.name === "cdc-net",
    ctl?.problem ?? T.log.slice(-4).join(" | "),
  );
  check(
    "and its data interface taken",
    node("1-3:1.1")?.driver?.name === "cdc-net",
  );
  check(
    "the data interface put in its setting with the bulk endpoints",
    ecm.alts.get(1) === 1,
  );
  check(
    "its packet filter: frames to it, broadcasts and multicasts",
    ecm.filter === 0x0e,
  );
  const nic = k.allNics().find((n) => n.device === ctl);
  check(
    "a NIC, with iMACAddress's address",
    nic !== undefined && k.formatMac(nic.mac) === "02:aa:bb:cc:dd:ee",
  );
  check(
    "transfers queued in, several at once",
    await until(() => ecm.reads === 8),
    `${ecm.reads}`,
  );
  ecm.notifications.push(bytes(0xa1, 0, le16(1), le16(0), le16(0)));
  ecm.notifications.push(bytes(0xa1, 0x2a, le16(0), le16(0), le16(8)));
  ecm.notifications.push(bytes(le32(100e6), le32(100e6)));
  check(
    "NETWORK_CONNECTION brings the link up; CONNECTION_SPEED_CHANGE, in two transfers, says its speed",
    await until(() => nic?.link && nic.speed === "100 Mb/s"),
    `${nic?.link} ${nic?.speed}`,
  );
  const got = [];
  if (nic) nic.onFrame = (f) => got.push(f);
  ecm.incoming.push(frame(60, 1));
  ecm.incoming.push(frame(1514, 2));
  ecm.incoming.push(new Uint8Array(10));
  ecm.incoming.push(new Uint8Array(0));
  // (One of 1600 bytes, in two transfers: the rest of it isn't a frame.)
  ecm.incoming.push(frame(1536, 3));
  ecm.incoming.push(frame(64, 3));
  ecm.incoming.push(frame(1518, 4));
  await until(() => got.length >= 3 && nic.stats.rxDropped >= 2);
  check(
    "frames come in whole, one with a VLAN tag too; a runt and one past wMaxSegmentSize are dropped, all of it",
    got.length === 3 &&
      got[0].length === 60 &&
      got[1].length === 1514 &&
      got[1][100] === 2 &&
      got[2].length === 1518 &&
      nic.stats.rxDropped === 2,
    `${got.map((f) => f.length)} dropped ${nic?.stats.rxDropped}`,
  );
  nic?.send(frame(100, 3));
  nic?.send(frame(512, 4));
  await until(() => ecm.sent.length >= 2);
  check(
    "frames go out a transfer each, ended by a short or zero-length packet",
    ecm.sent.length === 2 &&
      ecm.sent[0].data.length === 100 &&
      ecm.sent[1].data.length === 512 &&
      ecm.sent[1].data[200] === 4 &&
      ecm.sent.every((x) => x.opts.zeroPacket === true),
  );
  ecm.notifications.push(bytes(0xa1, 0, le16(0), le16(0), le16(0)));
  check(
    "NETWORK_CONNECTION takes the link down",
    await until(() => nic?.link === false),
  );
  check(
    "its status",
    /^eth\d+, CDC ECM, link down$/.test(ctl?.instance?.status() ?? ""),
    ctl?.instance?.status(),
  );
  hc.unplug(3);
  await settled();
  check(
    "unplugged, its NIC goes",
    nic !== undefined && !k.allNics().includes(nic),
  );

  // NCM.
  const ncm = new CdcModel({
    ncm: true,
    product: "NCM Adapter",
    mac: "021122334455",
  });
  hc.plug(3, ncm);
  await settled();
  const nctl = node("1-3:1.0");
  const req = (r) => ncm.classRequests.find((x) => x.request === r);
  check(
    "an NCM adapter is bound",
    nctl?.driver?.name === "cdc-net" && ncm.alts.get(1) === 1,
    nctl?.problem ?? T.log.slice(-4).join(" | "),
  );
  const at = (r, cls) =>
    ncm.requests.findIndex(
      (x) => x.request === r && ((x.requestType & 0x60) !== 0) === cls,
    );
  check(
    "told NTB-16, NTBs of 16 KiB in, asked its biggest datagram, all before its data setting",
    req(0x84)?.value === 0 &&
      req(0x86) !== undefined &&
      u32(req(0x86).data, 0) === 16384 &&
      req(0x87) !== undefined &&
      at(0x87, true) < at(11, false),
  );
  check("its packet filter (it has one)", ncm.filter === 0x0e);
  const nnic = k.allNics().find((n) => n.device === nctl);
  check(
    "it says nothing of its link: up after a second",
    await until(() => nnic?.link === true, 3000),
  );
  const ngot = [];
  if (nnic) nnic.onFrame = (f) => ngot.push(f);
  // An NTB-16 of three frames, and an entry past its end.
  {
    const fr = [frame(60, 5), frame(1000, 6), frame(1514, 7)];
    let at = 12;
    const pos = [];
    for (const f of fr) {
      pos.push(at);
      at += f.length + 2;
    }
    const ndp = Math.ceil(at / 4) * 4;
    const entries = [
      ...pos.map((p, i) => [p, fr[i].length]),
      [ndp - 2, 100],
      [0, 0],
    ];
    const len = ndp + 8 + entries.length * 4;
    const b = new Uint8Array(len);
    b.set([
      ...le32(0x484d434e),
      ...le16(12),
      ...le16(0),
      ...le16(len),
      ...le16(ndp),
    ]);
    fr.forEach((f, i) => b.set(f, pos[i]));
    b.set(
      [...le32(0x304d434e), ...le16(8 + entries.length * 4), ...le16(0)],
      ndp,
    );
    entries.forEach(([p, l], i) =>
      b.set([...le16(p), ...le16(l)], ndp + 8 + i * 4),
    );
    ncm.incoming.push(b);
  }
  // An NTB-32 of two.
  {
    const b = new Uint8Array(400);
    b.set([
      ...le32(0x686d636e),
      ...le16(16),
      ...le16(1),
      ...le32(400),
      ...le32(300),
    ]);
    b.set(frame(80, 8), 16);
    b.set(frame(64, 9), 100);
    b.set(
      [...le32(0x306d636e), ...le16(48), ...le16(0), ...le32(0), ...le32(0)],
      300,
    );
    b.set([...le32(16), ...le32(80), ...le32(100), ...le32(64)], 316);
    ncm.incoming.push(b);
  }
  // Garbage.
  ncm.incoming.push(bytes(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14));
  await until(() => ngot.length >= 5);
  check(
    "an NTB-16's three frames come in, the entry past its end left out; an NTB-32's two",
    ngot.length === 5 &&
      ngot.map((f) => f.length).join() === "60,1000,1514,80,64" &&
      ngot[2][1000] === 7 &&
      ngot[4][63] === 9,
    ngot.map((f) => f.length).join(),
  );
  // Out: transfers take a while, so the frames queued meanwhile go together.
  ncm.outDelay = 50;
  const out = [];
  for (let i = 0; i < 10; i++) {
    const f = frame(100 + i * 50, 0x10 + i);
    out.push(f);
    nnic?.send(f);
  }
  await until(() => {
    let n = 0;
    for (const x of ncm.sent) n += u16(x.data, u16(x.data, 10) + 4) / 4 - 3;
    return n >= 10;
  });
  let ok = true;
  let why = "";
  let most = 0;
  const back = [];
  const seqs = [];
  for (const { data: b, opts } of ncm.sent) {
    if (
      u32(b, 0) !== 0x484d434e ||
      u16(b, 8) !== b.length ||
      !opts.zeroPacket
    ) {
      ok = false;
      why = "not an NTB-16";
      break;
    }
    seqs.push(u16(b, 6));
    const ndp = u16(b, 10);
    if (ndp % 4 !== 0 || u32(b, ndp) !== 0x304d434e) {
      ok = false;
      why = "its table";
      break;
    }
    let n = 0;
    for (let e = ndp + 8; ; e += 4) {
      const idx = u16(b, e);
      const len = u16(b, e + 2);
      if (idx === 0) break;
      if ((idx + 14) % 8 !== 0) {
        ok = false;
        why = `a payload at ${idx + 14}`;
      }
      back.push(b.slice(idx, idx + len));
      n++;
    }
    most = Math.max(most, n);
  }
  check(
    "frames go out in NTB-16s, payloads aligned as it asked, those that waited together",
    ok &&
      back.length === 10 &&
      back.every(
        (f, i) => f.length === out[i].length && f[60] === out[i][60],
      ) &&
      most > 1 &&
      seqs.every((q, i) => q === i),
    why || `${back.length} frames, at most ${most} an NTB, sequence ${seqs}`,
  );
  check(
    "its status",
    /^eth\d+, CDC NCM, link up, NTB-16$/.test(nctl?.instance?.status() ?? ""),
    nctl?.instance?.status(),
  );
  hc.unplug(3);
  await settled();

  // An NTB's datagrams can't add up to more than it holds; its tables can't loop.
  {
    const b = new Uint8Array(1200);
    b.set([
      ...le32(0x484d434e),
      ...le16(12),
      ...le16(0),
      ...le16(1200),
      ...le16(1000),
    ]);
    b.set([...le32(0x304d434e), ...le16(200), ...le16(1000)], 1000);
    for (let e = 1008; e + 4 <= 1200; e += 4)
      b.set([...le16(12), ...le16(900)], e);
    const frames = k.parseNtb(b, 1514);
    check(
      "an NTB whose entries all point at the same datagram, its table chained to itself: one frame",
      frames.length === 1 && frames[0].length === 900,
      `${frames.length}`,
    );
  }
  check(
    "iMACAddress: 12 hex digits of a station's address",
    k.parseMac("0123456789ab") === null &&
      k.formatMac(k.parseMac("0223456789AB") ?? new Uint8Array(6)) ===
        "02:23:45:67:89:ab" &&
      k.parseMac("000000000000") === null &&
      k.parseMac("02234567") === null,
  );

  // A Prolific PL2501: one vendor-specific interface, no union, no address.
  const pl = new NetModel({
    product: "PL2501",
    vid: 0x067b,
    pid: 0x2501,
    config: {
      interfaces: [{ number: 0, cls: 0xff, endpoints: [notifyEp, ...bulkEps] }],
    },
  });
  pl.classRequest = async (s) => {
    if (s.request !== 0x43) throw stall();
    pl.filter = s.value;
    return new Uint8Array(0);
  };
  hc.plug(3, pl);
  await settled();
  const pctl = node("1-3:1.0");
  check(
    "an adapter its quirks say has its control and data in one interface is ECM",
    pctl?.driver?.name === "cdc-net",
    pctl?.problem ?? T.log.slice(-4).join(" | "),
  );
  const pnic = k.allNics().find((n) => n.device === pctl);
  check(
    "with an address made up (locally administered), and a promiscuous filter",
    pl.filter === 0x0f &&
      pnic !== undefined &&
      (pnic.mac[0] & 3) === 2 &&
      /promiscuous/.test(pctl?.instance?.status() ?? "") &&
      logged(/cdc-net 1-3:1\.0: no usable MAC address; .* made up/),
    pctl?.instance?.status(),
  );
  hc.unplug(3);
  await settled();

  // RNDIS.
  class RndisModel extends NetModel {
    constructor(o = {}) {
      super({
        ...o,
        cls: 2,
        config: {
          interfaces: [
            {
              number: 0,
              cls: 2,
              sub: 2,
              proto: 0xff,
              extra: [
                [5, CS, 0x00, 0x10, 0x01],
                [5, CS, 0x01, 0, 1],
                [4, CS, 0x02, 0],
                [5, CS, 0x06, 0, 1],
              ],
              endpoints: [notifyEp],
            },
            { number: 1, cls: 0x0a, endpoints: bulkEps },
          ],
        },
      });
      this.responses = [];
      this.messages = [];
      this.keepaliveStatus = 0;
      this.oids = {
        0x01010101: bytes(2, 0x11, 0x22, 0x33, 0x44, 0x55),
        0x00010106: bytes(le32(1500)),
        0x00010114: bytes(le32(0)),
        0x00010107: bytes(le32(1000000)),
      };
    }
    /** A message for the host, which a notification says is there. */
    respond(m) {
      this.responses.push(m);
      this.notifications.push(bytes(1, 0, 0, 0, 0, 0, 0, 0));
    }
    async classRequest(s, data) {
      if (s.request === 0) {
        this.command(data);
        return new Uint8Array(0);
      }
      if (s.request === 1) {
        // (One that always has something to say, though never what's asked.)
        if (this.chatty && this.responses.length === 0) {
          await sleep(5);
          return bytes(le32(7), le32(20), le32(0x4001000b), le32(0), le32(0));
        }
        return (this.responses.shift() ?? bytes(0)).slice(0, s.length);
      }
      throw stall();
    }
    command(d) {
      const type = u32(d, 0);
      const id = u32(d, 8);
      this.messages.push({ type, id, data: d.slice() });
      if (this.chatty && type === 8) return;
      if (type === 4 && this.stalls?.includes(u32(d, 12))) throw stall();
      if (type === 4 && this.ignores?.includes(u32(d, 12))) return;
      if (type === 4) this.onQuery?.(u32(d, 12));
      const reply = (len, fields = []) => {
        const b = new Uint8Array(len);
        b.set([...le32((type | 0x80000000) >>> 0), ...le32(len), ...le32(id)]);
        for (const [at, v] of fields) b.set(v, at);
        this.respond(b);
      };
      if (type === 2)
        reply(52, [
          [16, le32(1)],
          [32, le32(3)],
          [36, le32(4096)],
          [40, le32(2)],
        ]);
      else if (type === 4) {
        const a = this.oids[u32(d, 12)];
        if (a === undefined) reply(24, [[12, le32(0xc00000bb)]]);
        else
          reply(24 + a.length, [
            [16, le32(a.length)],
            [20, le32(16)],
            [24, a],
          ]);
      } else if (type === 5) {
        if (u32(d, 12) === 0x0001010e) this.filter = u32(d, 28);
        reply(16);
      } else if (type === 8) reply(16, [[12, le32(this.keepaliveStatus)]]);
      else if (type === 6) {
        const b = new Uint8Array(16);
        b.set([...le32(0x80000006), ...le32(16), ...le32(0), ...le32(1)]);
        this.respond(b);
      }
    }
  }
  const packet = (f) => {
    const b = new Uint8Array(44 + f.length);
    b.set([...le32(1), ...le32(b.length), ...le32(36), ...le32(f.length)]);
    b.set(f, 44);
    return b;
  };
  const rn = new RndisModel({
    product: "RNDIS Adapter",
    vid: 0x0525,
    pid: 0xa4a2,
  });
  hc.plug(3, rn);
  await settled();
  const rctl = node("1-3:1.0");
  check(
    "an RNDIS adapter is bound, and its data interface taken",
    rctl?.driver?.name === "rndis" && node("1-3:1.1")?.driver?.name === "rndis",
    rctl?.problem ?? T.log.slice(-4).join(" | "),
  );
  const init = rn.messages[0];
  check(
    "INITIALIZE first: version 1.0, transfers of up to 16 KiB from it",
    init?.type === 2 &&
      init.id !== 0 &&
      u32(init.data, 12) === 1 &&
      u32(init.data, 16) === 0 &&
      u32(init.data, 20) === 16384,
  );
  check(
    "its packet filter: directed, multicast and broadcast",
    rn.filter === 0x0d,
  );
  const rnic = k.allNics().find((n) => n.device === rctl);
  check(
    "a NIC with its permanent address, the link up at its speed",
    rnic !== undefined &&
      k.formatMac(rnic.mac) === "02:11:22:33:44:55" &&
      rnic.link &&
      rnic.speed === "100 Mb/s" &&
      rnic.mtu === 1500,
    `${rnic && k.formatMac(rnic.mac)} ${rnic?.link} ${rnic?.speed} ${rnic?.mtu}`,
  );
  const rgot = [];
  if (rnic) rnic.onFrame = (f) => rgot.push(f);
  {
    const a = packet(frame(60, 0x21));
    const b = packet(frame(1514, 0x22));
    const bad = packet(frame(100, 0x23));
    bad.set(le32(4000), 4);
    const t = new Uint8Array(a.length + b.length + bad.length);
    t.set(a);
    t.set(b, a.length);
    t.set(bad, a.length + b.length);
    rn.incoming.push(t);
  }
  await until(() => rgot.length >= 2);
  check(
    "PACKET messages back to back: their frames come in; a malformed one ends the transfer",
    rgot.length === 2 &&
      rgot[0].length === 60 &&
      rgot[1].length === 1514 &&
      rgot[1][1000] === 0x22 &&
      /1 malformed transfer$/.test(rctl?.instance?.status() ?? ""),
    `${rgot.map((f) => f.length)} ${rctl?.instance?.status()}`,
  );
  rn.outDelay = 50;
  const rout = [];
  for (let i = 0; i < 12; i++) {
    const f = frame(61 + i, 0x30 + i);
    rout.push(f);
    rnic?.send(f);
  }
  const unpack = () => {
    const frames = [];
    let worst = "";
    let most = 0;
    for (const { data: b } of rn.sent) {
      let n = 0;
      for (let off = 0; off < b.length;) {
        if (off % 4 !== 0) worst = `a message at ${off}`;
        if (u32(b, off) !== 1 || u32(b, off + 8) !== 36) worst = "a bad header";
        frames.push(b.slice(off + 44, off + 44 + u32(b, off + 12)));
        off += u32(b, off + 4) || b.length;
        n++;
      }
      most = Math.max(most, n);
    }
    return { frames, worst, most };
  };
  await until(() => unpack().frames.length >= 12);
  const u = unpack();
  check(
    "frames go out in PACKET messages, those that waited three to a transfer (as many as it takes), aligned",
    u.frames.length === 12 &&
      u.worst === "" &&
      u.most === 3 &&
      u.frames.every((f, i) => f.length === 61 + i && f[60] === 0x30 + i),
    u.worst || `${u.frames.length} frames, at most ${u.most} a transfer`,
  );
  const indicate = (status, to = rn) => {
    const b = new Uint8Array(20);
    b.set([...le32(7), ...le32(20), ...le32(status), ...le32(0), ...le32(0)]);
    to.respond(b);
  };
  indicate(0x4001000c);
  check(
    "INDICATE_STATUS: the medium disconnected, and the link goes down",
    await until(() => rnic?.link === false),
  );
  rn.oids[0x00010107] = bytes(le32(10000000));
  indicate(0x4001000b);
  check(
    "connected again, it comes up, at the speed it has now",
    await until(() => rnic?.link === true && rnic.speed === "1 Gb/s"),
    `${rnic?.link} ${rnic?.speed}`,
  );
  {
    const b = new Uint8Array(12);
    b.set([...le32(8), ...le32(12), ...le32(77)]);
    rn.respond(b);
  }
  check(
    "the device's KEEPALIVE is answered",
    await until(() =>
      rn.messages.some(
        (m) => m.type === 0x80000008 && m.id === 77 && u32(m.data, 12) === 0,
      ),
    ),
  );
  rn.keepaliveStatus = 0xc0000001;
  check(
    "quiet for 5 s, it's sent a KEEPALIVE",
    await until(() => rn.messages.some((m) => m.type === 8), 9000),
  );
  check(
    "which failing, it's reset, and its packet filter set again (it said it lost it)",
    await until(() => {
      const r = rn.messages.findIndex((m) => m.type === 6);
      return (
        r >= 0 &&
        rn.messages
          .slice(r)
          .some((m) => m.type === 5 && u32(m.data, 12) === 0x0001010e)
      );
    }),
    rn.messages.map((m) => m.type.toString(16)).join(),
  );
  rn.keepaliveStatus = 0;
  {
    // A message that's shorter than it says, then one that isn't, for one notification.
    const m = rn.messages.length;
    rn.responses.push(bytes(le32(7), le32(400), le32(0)));
    rn.respond(bytes(le32(8), le32(12), le32(78)));
    check(
      "a malformed message is passed over, and what's after it read",
      await until(() =>
        rn.messages.slice(m).some((x) => x.type === 0x80000008 && x.id === 78),
      ),
    );
    rn.chatty = true;
    check(
      "a KEEPALIVE it never answers, though it keeps saying things: it's reset after 8 s all the same",
      await until(() => rn.messages.slice(m).some((x) => x.type === 6), 20000),
      rn.messages
        .slice(m)
        .map((x) => x.type.toString(16))
        .join(),
    );
    rn.chatty = false;
  }
  hc.unplug(3);
  await settled();
  check(
    "unplugged, its NIC goes, and it's not sent a HALT",
    rnic !== undefined &&
      !k.allNics().includes(rnic) &&
      !rn.messages.some((m) => m.type === 3),
  );
  {
    /** Another RNDIS adapter, once it's set up: its model and its Nic. */
    const another = async (change) => {
      const m = new RndisModel({ vid: 0x0525, pid: 0xa4a2 });
      change(m);
      hc.plug(3, m);
      const find = () => k.allNics().find((n) => n.device.name === "1-3:1.0");
      await until(() => find() !== undefined, 15000);
      return { m, nic: find() };
    };
    const a = await another((m) => {
      m.oids[0x00010114] = bytes(le32(1));
    });
    const down = a.nic?.link === false;
    indicate(0x4001000b, a.m);
    check(
      "RNDIS with its medium disconnected at first: connected, the link comes up with its speed",
      down && (await until(() => a.nic.link && a.nic.speed === "100 Mb/s")),
      `${down} ${a.nic?.link} ${a.nic?.speed}`,
    );
    hc.unplug(3);
    await settled();
    const b = await another((m) => {
      m.onQuery = (oid) => {
        if (oid === 0x00010107) indicate(0x4001000c, m);
      };
    });
    await until(() => b.nic?.link, 200);
    check(
      "its medium disconnected while its speed is asked for: the link is down",
      b.nic?.link === false,
      `${b.nic?.link}`,
    );
    hc.unplug(3);
    await settled();
    const c = await another((m) => {
      m.stalls = [0x00010106, 0x00010114];
      m.ignores = [0x00010107];
    });
    check(
      "one that stalls or doesn't answer what it can do without works, its link taken to be up",
      c.nic?.link === true && c.nic.speed === "" && c.nic.mtu === 1500,
      node("1-3:1.0")?.problem ?? `${c.nic?.link} ${c.nic?.speed}`,
    );
    hc.unplug(3);
    await settled();
  }
  {
    const short = new CdcModel({ vid: 0x0525, pid: 0xa4a1 });
    short.shortages = 100;
    hc.plug(3, short);
    await settled();
    const snic = k.allNics().find((n) => n.device.name === "1-3:1.0");
    const sgot = [];
    if (snic) snic.onFrame = (f) => sgot.push(f);
    short.incoming.push(frame(80, 1));
    check(
      "no memory for its reads' buffers for a while: it receives once there is",
      await until(() => sgot.length === 1, 20000),
      T.log.slice(-2).join(" | "),
    );
    hc.unplug(3);
    await settled();
    // (As agent 0 does it while it's asked for the Nic.)
    let once = true;
    k.onNic(
      (n) => {
        if (once && n.device.name === "1-3:1.0") n.device.instance?.remove();
        once = false;
      },
      () => {},
    );
    const before = k.allNics().length;
    hc.plug(3, new CdcModel({ vid: 0x0525, pid: 0xa4a1 }));
    await settled();
    check(
      "removed while its Nic is added, it leaves none behind",
      !once && k.allNics().length === before,
      `${once} ${k.allNics().length} ${before}`,
    );
    hc.unplug(3);
    await settled();
  }
  {
    T.driverAgent = true;
    const n = k.addNic(k.root, {
      mac: new Uint8Array(6),
      transmit: () => true,
      describe: () => "a card",
    });
    n.setLink(true);
    n.setLink(true, "100 Mb/s");
    n.setLink(true, "100 Mb/s");
    n.setLink(false);
    const links = T.told.filter((t) => t[0] === "nic.link");
    k.removeNic(n);
    T.driverAgent = false;
    check(
      "in a driver's agent, a speed that comes after the link is told agent 0, once",
      JSON.stringify(links.map((t) => t.slice(2))) ===
        '[[true,""],[true,"100 Mb/s"],[false,""]]',
      JSON.stringify(links),
    );
    const rates = {
      "1000 Mb/s full duplex": 1e9,
      "1 Gb/s": 1e9,
      "2.5 Gb/s": 2.5e9,
      "500 kb/s": 5e5,
      "50 Mb/s down, 10 Mb/s up": 5e7,
      "57,600 bps": 57600,
      "": 0,
    };
    const read = Object.keys(rates).map((s) => (n.setLink(true, s), n.bitRate));
    n.setLink(false);
    check(
      "a link's speed as a number, whatever its unit",
      read.join() === Object.values(rates).join() && n.bitRate === 0,
      read.join(),
    );
  }
  check(
    "PACKET messages: one whose data runs past it is malformed",
    (() => {
      const p = packet(frame(100, 1));
      p.set(le32(200), 12);
      const r = k.parsePackets(p, 2046);
      return r.malformed && r.frames.length === 0;
    })(),
  );
}

// --- UHCI (usb/uhci.ts), against a controller simulated here: its I/O
// registers, and its schedule followed in memory a frame each (kernel)
// millisecond (UHCI 1.1 3.4), each packet handed to the models above.
// Bulk and interrupt models take whole transfers: one starts at a
// transfer's first packet, as long as what's queued up to the TD that
// interrupts on completion (the driver's last of each transfer).
{
  const U_ACTIVE = 1 << 23;
  const U_IOC = 1 << 24;
  const U_IOS = 1 << 25;
  const U_LS = 1 << 26;
  const U_SPD = 1 << 29;
  const U_STALLED = 1 << 22;
  const U_TIMEOUT = 1 << 18;
  const U_IN = 0x69;
  const U_OUT = 0xe1;
  const U_SETUP = 0x2d;
  const h2 = (v) => v.toString(16).padStart(2, "0");

  /** DMA memory at a physical address (the shim lists its buffers in order). */
  const dmaAt = (phys) => {
    const list = T.dma;
    let lo = 0;
    let hi = list.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const b = list[mid];
      if (phys < b.phys) hi = mid - 1;
      else if (phys >= b.phys + b.size) lo = mid + 1;
      else return { b, off: phys - b.phys };
    }
    throw new Error(`no memory at ${phys.toString(16)}`);
  };
  const r32 = (phys) => {
    const { b, off } = dmaAt(phys);
    return b.r32(off);
  };
  const w32 = (phys, v) => {
    const { b, off } = dmaAt(phys);
    b.w32(off, v);
  };
  const read = (phys, n) => {
    if (n === 0) return new Uint8Array(0);
    const { b, off } = dmaAt(phys);
    return b.u8.slice(off, off + n);
  };
  const write = (phys, d) => {
    if (d.length === 0) return;
    const { b, off } = dmaAt(phys);
    b.u8.set(d, off);
  };
  const concat = (parts) => {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  };

  /** What the simulated controller keeps of a model: its address, toggles, what's under way. */
  const states = new WeakMap();
  const stateOf = (m) => {
    let st = states.get(m);
    if (st) return st;
    st = { addr: 0, toggles: new Map(), ctl: null, pending: new Map() };
    states.set(m, st);
    const reset = m.reset.bind(m);
    m.reset = () => {
      reset();
      st.addr = 0;
      st.toggles.clear();
      st.ctl = null;
      st.pending.clear();
    };
    return st;
  };
  /** Runs a model's request into `p`: what it gave, or its throw, once it's done. */
  const run = (p, f) =>
    Promise.resolve()
      .then(f)
      .then(
        (d) => {
          p.data = d;
          p.done = true;
        },
        (e) => {
          p.error = e;
          p.done = true;
        },
      );

  class SimUhci {
    constructor(ports) {
      this.size = 32;
      this.cmd = 0;
      this.sts = 0;
      this.intr = 0;
      this.frnum = 0;
      this.flbase = 0;
      this.sof = 0x41; // as the firmware left it
      this.greset = false;
      this.ports = [null];
      for (let p = 1; p <= ports; p++)
        this.ports.push({ ctrl: 0x80, model: null, redetect: false });
      this.nextAt = 0;
      this.service = null;
      this.irqPending = false;
      this.faults = [];
      this.resets = [];
      this.resumes = [];
      this.lsPackets = 0;
      this.timer = setInterval(() => this.catchUp(), 1);
    }
    get running() {
      return (this.cmd & 1) !== 0;
    }
    now() {
      return performance.now() * SPEED;
    }
    fault(why) {
      if (this.faults.length < 20) this.faults.push(why);
    }
    close() {
      clearInterval(this.timer);
    }
    // Registers.
    in8(off) {
      this.catchUp();
      return off === 0x0c ? this.sof : 0xff;
    }
    in16(off) {
      this.catchUp();
      if (off === 0) return this.cmd;
      if (off === 2) return this.sts | (this.running ? 0 : 0x20);
      if (off === 4) return this.intr;
      if (off === 6) return this.frnum;
      const p = this.portAt(off);
      return p === null ? 0xff7f : p.ctrl; // (no port: bit 7 clear, as QEMU's)
    }
    in32(off) {
      this.catchUp();
      return off === 8 ? this.flbase : 0xffffffff;
    }
    out8(off, v) {
      if (off === 0x0c) this.sof = v & 0xff;
    }
    out32(off, v) {
      if (off === 8) this.flbase = (v & ~0xfff) >>> 0;
    }
    out16(off, v) {
      this.catchUp();
      if (off === 0) this.command(v);
      else if (off === 2) this.sts &= ~(v & 0x1f);
      else if (off === 4) this.intr = v & 0xf;
      else if (off === 6) {
        if (this.running) this.fault("FRNUM written while running");
        else this.frnum = v & 0x7ff;
      } else {
        const p = this.portAt(off);
        if (p !== null) this.portWrite(p, v);
      }
    }
    portAt(off) {
      const n = (off - 0x10) / 2 + 1;
      return off >= 0x10 && n < this.ports.length && Number.isInteger(n)
        ? this.ports[n]
        : null;
    }
    attach(p) {
      p.ctrl = 0x80 | 1 | 2 | (p.model.speed === "low" ? 0x100 : 0);
    }
    command(v) {
      if (v & 4) {
        // A global reset: nothing on the ports while it lasts.
        this.greset = true;
        this.cmd = v;
        this.sof = 0x40;
        for (const p of this.ports.slice(1)) p.ctrl = 0x80;
        return;
      }
      if (this.greset) {
        this.greset = false;
        for (const p of this.ports.slice(1)) if (p.model) this.attach(p);
      }
      if (v & 2) {
        // The controller's reset: its ports disabled (a disconnect, and the device seen again), its registers as they start.
        for (const p of this.ports.slice(1)) {
          const was = p.ctrl;
          p.ctrl &= ~(4 | 0x40 | 0x200 | 0x1000);
          if (p.model) p.ctrl |= 2 | (was & 4 ? 8 : 0);
        }
        this.intr = 0;
        this.sts = 0;
        this.frnum = 0;
        this.stuck = false;
        this.sof = 0x40;
        this.cmd = v & ~3;
        return;
      }
      if (v & 1 && !this.running) this.nextAt = this.now() + 1;
      this.cmd = v;
    }
    portWrite(p, v) {
      const old = p.ctrl;
      const now = this.now();
      if (v & 0xe000) this.fault("PORTSC's reserved bits written");
      p.ctrl &= ~(v & (2 | 8 | 0x800));
      if (v & 0x200) {
        if (!(old & 0x200)) {
          p.ctrl = (p.ctrl | 0x200) & ~(4 | 0x40 | 0x1000);
          p.resetAt = now;
          p.model?.reset();
        }
        return;
      }
      if (old & 0x200) {
        p.ctrl &= ~0x200;
        this.resets.push(now - p.resetAt);
        // As Intel's: the device seen again (CSC) before it can be enabled; the first enable is lost.
        if (p.model) {
          p.ctrl |= 2;
          p.redetect = true;
        }
      }
      if (v & 4) {
        if (p.model && p.ctrl & 1) {
          if (p.redetect) p.redetect = false;
          else p.ctrl |= 4;
        }
      } else p.ctrl &= ~4;
      const susp = (v & 0x1000) !== 0;
      const rd = (v & 0x40) !== 0;
      if (rd && !(old & 0x40)) {
        p.ctrl |= 0x40;
        p.rdAt = now;
      }
      if (susp && !(old & 0x1000) && p.ctrl & 4) p.ctrl |= 0x1000;
      if (!susp && old & 0x1000) {
        if (rd) this.fault("Suspend cleared without Resume Detect");
        p.ctrl &= ~(0x1000 | 0x40);
        this.resumes.push(now - (p.rdAt ?? now));
      } else if (!rd && old & 0x40) p.ctrl &= ~0x40;
    }
    plug(n, m) {
      const p = this.ports[n];
      p.model = m;
      stateOf(m);
      if (!this.greset) this.attach(p);
    }
    unplug(n) {
      const p = this.ports[n];
      p.model = null;
      p.ctrl = 0x80 | 2 | (p.ctrl & 4 ? 8 : p.ctrl & 8);
    }
    /** The device on port `n` signals a resume (remote wakeup). */
    wake(n) {
      const p = this.ports[n];
      if (p.ctrl & 0x1000) {
        p.ctrl |= 0x40;
        p.rdAt = this.now();
      }
    }
    /** The device at `addr` that packets reach: its ports enabled and not suspended, down the hubs. */
    find(addr) {
      const out = [];
      const walk = (m) => {
        if (stateOf(m).addr === addr) out.push(m);
        if (m instanceof HubModel)
          for (let p = 1; p <= m.n; p++) {
            const hp = m.ports[p];
            if (hp.child && hp.status & 2 && !(hp.status & 4)) walk(hp.child);
          }
      };
      for (const p of this.ports.slice(1))
        if (p.model && p.ctrl & 4 && !(p.ctrl & 0x1000)) walk(p.model);
      if (out.length > 1)
        this.fault(`${out.length} devices at address ${addr}`);
      return out[0] ?? null;
    }
    catchUp() {
      if (!this.running || this.stuck) return;
      const now = this.now();
      for (let n = 0; this.running && now >= this.nextAt && n < 200; n++) {
        this.frame();
        this.nextAt += 1;
      }
      if (now > this.nextAt) this.nextAt = now;
      if (this.sts & 3 && this.intr && !this.irqPending && this.service) {
        this.irqPending = true;
        setImmediate(() => {
          this.irqPending = false;
          this.service?.();
        });
      }
    }
    /** A frame: its entry's isochronous TDs, then the queue heads, depth first where the TDs say, while there's time. */
    frame() {
      let budget = 1500;
      let entry = r32(this.flbase + (this.frnum & 0x3ff) * 4);
      const seen = new Set();
      for (let guard = 0; !(entry & 1) && budget > 0 && guard < 4096; guard++) {
        const at = (entry & ~0xf) >>> 0;
        if (entry & 2) {
          if (seen.has(at)) {
            this.fault("a loop in the schedule");
            break;
          }
          seen.add(at);
          for (let n = 0; n < 4096 && budget > 0; n++) {
            const el = r32(at + 4);
            if (el & 1) break;
            if (el & 2) {
              this.fault("a queue head in a queue");
              break;
            }
            const r = this.td((el & ~0xf) >>> 0, at, budget);
            budget -= r.cost;
            if (!r.deeper) break;
          }
        } else budget -= this.td(at, null, budget).cost;
        entry = r32(at);
      }
      this.frnum = (this.frnum + 1) & 0x7ff;
    }
    /** Runs TD `td` (of queue head `qh`, or none: isochronous): the time it took, and whether to go on down the queue. */
    td(td, qh, budget) {
      const status = r32(td + 4);
      const tok = r32(td + 8);
      if (!(status & U_ACTIVE)) {
        if (status & U_IOC) this.sts |= 1;
        return { cost: 1, deeper: false };
      }
      const pid = tok & 0xff;
      const maxLen = ((tok >>> 21) + 1) & 0x7ff;
      const ls = (status & U_LS) !== 0;
      const iso = (status & U_IOS) !== 0;
      const cost = (maxLen + 20) * (ls ? 8 : 1);
      if (cost > budget) return { cost: budget, deeper: false };
      if (maxLen > 1023) this.fault(`a TD of ${maxLen} bytes`);
      if (ls) this.lsPackets++;
      const m = this.find((tok >>> 8) & 0x7f);
      let r;
      if (m === null) r = { error: U_TIMEOUT };
      else if ((m.speed === "low") !== ls) {
        this.fault(
          `a ${m.speed} speed device's TD ${ls ? "with" : "without"} LS`,
        );
        r = { error: U_TIMEOUT };
      } else
        r = this.packet(
          m,
          pid,
          (tok >>> 15) & 0xf,
          (tok >>> 19) & 1,
          maxLen,
          r32(td + 12),
          td,
          iso,
        );
      if (r.nak) return { cost, deeper: false };
      const len = r.len ?? 0;
      // (`lies`: more came than the TD was for, it says.)
      let s = (status & 0x3f000000) | ((len + (this.lies ?? 0) - 1) & 0x7ff);
      if (r.stall) s |= U_STALLED;
      if (r.error) s |= U_STALLED | r.error;
      w32(td + 4, s);
      if (status & U_IOC) this.sts |= 1;
      if (r.stall || r.error) {
        this.sts |= 2;
        return { cost, deeper: false };
      }
      if (iso || qh === null) return { cost, deeper: false };
      if (pid === U_IN && len < maxLen && status & U_SPD) {
        this.sts |= 1;
        return { cost, deeper: false };
      }
      const link = r32(td);
      w32(qh + 4, link & ~4);
      return { cost, deeper: (link & 5) === 4 };
    }
    /** The length of the transfer a TD starts: what's queued up to the TD that interrupts on completion. */
    transferLength(td) {
      let n = 0;
      for (let at = td, i = 0; i < 20000; i++) {
        n += ((r32(at + 8) >>> 21) + 1) & 0x7ff;
        const link = r32(at);
        if (r32(at + 4) & U_IOC || link & 1) break;
        at = (link & ~0xf) >>> 0;
      }
      return n;
    }
    packet(m, pid, ep, d, maxLen, buf, td, iso) {
      const st = stateOf(m);
      if (iso) {
        if (d !== 0) this.fault("an isochronous TD with DATA1");
        if (pid === U_IN && m.isoIn) {
          const data = m.isoIn(ep | 0x80, maxLen);
          write(buf, data);
          return { len: data.length };
        }
        if (pid === U_OUT && m.isoOut) {
          m.isoOut(ep, read(buf, maxLen));
          return { len: maxLen };
        }
        return { error: U_TIMEOUT };
      }
      if (ep === 0) return this.control(m, st, pid, d, maxLen, buf);
      const key = ep | (pid === U_IN ? 0x80 : 0);
      const due = st.toggles.get(key) ?? 0;
      if (pid === U_SETUP) {
        this.fault(`a SETUP to endpoint ${ep}`);
        return { error: U_TIMEOUT };
      }
      if (d !== due) {
        this.fault(
          `${pid === U_IN ? "IN" : "OUT"} on ${h2(key)} with DATA${d}, DATA${due} due`,
        );
        return { error: U_TIMEOUT };
      }
      let p = st.pending.get(key);
      if (pid === U_IN) {
        if (p === undefined) {
          p = { done: false, data: null, error: null, sent: 0 };
          st.pending.set(key, p);
          const n = this.transferLength(td);
          run(p, () => m.transfer(key, n));
        }
        if (!p.done) return { nak: true };
        if (p.error) {
          st.pending.delete(key);
          return p.error.status === "stall"
            ? { stall: true }
            : { error: U_TIMEOUT };
        }
        const chunk = p.data.slice(p.sent, p.sent + maxLen);
        p.sent += chunk.length;
        if (chunk.length < maxLen || p.sent >= p.data.length)
          st.pending.delete(key);
        st.toggles.set(key, due ^ 1);
        write(buf, chunk);
        return { len: chunk.length };
      }
      if (p === undefined)
        st.pending.set(
          key,
          (p = { out: [], started: false, done: false, error: null }),
        );
      if (!(r32(td + 4) & U_IOC)) {
        p.out.push(read(buf, maxLen));
        st.toggles.set(key, due ^ 1);
        return { len: maxLen };
      }
      // The transfer's last packet: answered once the model took it all.
      if (!p.started) {
        p.started = true;
        p.out.push(read(buf, maxLen));
        run(p, () => m.transfer(key, concat(p.out)));
      }
      if (!p.done) return { nak: true };
      st.pending.delete(key);
      if (p.error)
        return p.error.status === "stall"
          ? { stall: true }
          : { error: U_TIMEOUT };
      st.toggles.set(key, due ^ 1);
      return { len: maxLen };
    }
    /** A packet on the default pipe: a SETUP starts a request, the data stage moves it, the status stage ends it once the model answered. */
    control(m, st, pid, d, maxLen, buf) {
      if (pid === U_SETUP) {
        if (maxLen !== 8 || d !== 0)
          this.fault("a SETUP that isn't 8 bytes of DATA0");
        const b = read(buf, 8);
        const setup = {
          requestType: b[0],
          request: b[1],
          value: b[2] | (b[3] << 8),
          index: b[4] | (b[5] << 8),
          length: b[6] | (b[7] << 8),
        };
        const dirIn = (b[0] & 0x80) !== 0;
        const c = { setup, dirIn, toggle: 1, out: [], sent: 0, p: null };
        st.ctl = c;
        if (dirIn && setup.length > 0) c.p = this.request(m, st, c, undefined);
        return { len: 8 };
      }
      const c = st.ctl;
      if (c === null) {
        this.fault("a control packet without a SETUP");
        return { stall: true };
      }
      const dataIn = c.dirIn && c.setup.length > 0;
      if (dataIn ? pid === U_IN : pid === U_OUT) {
        if (d !== c.toggle) {
          this.fault(
            `a control data packet with DATA${d}, DATA${c.toggle} due`,
          );
          return { error: U_TIMEOUT };
        }
        if (!dataIn) {
          c.out.push(read(buf, maxLen));
          c.toggle ^= 1;
          return { len: maxLen };
        }
        if (!c.p.done) return { nak: true };
        if (c.p.error) {
          st.ctl = null;
          return { stall: true };
        }
        const chunk = c.p.data.slice(c.sent, c.sent + maxLen);
        c.sent += chunk.length;
        c.toggle ^= 1;
        write(buf, chunk);
        return { len: chunk.length };
      }
      if (d !== 1 || maxLen !== 0)
        this.fault("a status stage that isn't a zero-length DATA1");
      if (dataIn) {
        st.ctl = null;
        return { len: 0 };
      }
      c.p ??= this.request(
        m,
        st,
        c,
        c.setup.length > 0 ? concat(c.out) : undefined,
      );
      if (!c.p.done) return { nak: true };
      st.ctl = null;
      if (c.p.error) return { stall: true };
      c.p.after?.();
      return { len: 0 };
    }
    request(m, st, c, data) {
      const s = c.setup;
      const p = { done: false, data: null, error: null, after: null };
      if (s.requestType === 0 && s.request === 5) {
        p.done = true;
        p.after = () => (st.addr = s.value);
        return p;
      }
      // SET_CONFIGURATION, CLEAR_FEATURE(ENDPOINT_HALT): the toggles start over.
      if (s.requestType === 0 && s.request === 9)
        p.after = () => st.toggles.clear();
      if (s.requestType === 2 && s.request === 1 && s.value === 0)
        p.after = () => st.toggles.delete(s.index);
      run(p, () => m.control(s, data));
      return p;
    }
  }

  const sim = new SimUhci(2);
  const unode = k.addDevice(
    k.root,
    new k.Device("pci", "00:1d.0", "simulated UHCI"),
  );
  const u = new k.Uhci(unode, sim);
  sim.service = () => u.service();
  const faults = () => sim.faults.join("; ");
  // (Ports are looked at every 100 ms and reset for 200: longer than settled() waits for a word.)
  const appears = async (name) => {
    await until(() => device(name) !== null, 4000);
    await settled();
  };
  const kbd = new HidModel({
    speed: "low",
    product: "UHCI Keyboard",
    boot: 1,
    report: bootKeyboard(),
  });
  sim.plug(1, kbd);
  await u.bringUp();
  await settled();
  check(
    "UHCI: started, its ports counted by their always-one bit",
    sim.running && u.ports === 2,
    u.status(),
  );
  check(
    "the SOF timing the firmware set kept across its resets",
    sim.sof === 0x41,
  );
  const kd = device("2-1");
  check(
    "a low speed keyboard on root port 1 enumerated and configured",
    kd !== null && kd.speed === "low" && kd.configuration !== null,
    T.log.slice(-6).join(" | "),
  );
  check(
    "its port reset held long enough, and the port enabled though its first enable was lost",
    sim.resets.length > 0 && sim.resets.every((ms) => ms >= 50),
    sim.resets.join(", "),
  );
  check(
    "its TDs low speed",
    sim.lsPackets > 0 && sim.faults.length === 0,
    faults(),
  );
  T.input.length = 0;
  kbd.send(0, 0, 4, 0, 0, 0, 0, 0);
  kbd.send(0, 0, 0, 0, 0, 0, 0, 0);
  await until(() => keyEvents().length >= 2, 2000);
  check(
    "its keys come through its interrupt endpoint",
    keyEvents().length === 2 && keyEvents()[0].endsWith("+"),
    keyEvents().join(" "),
  );

  // A Bulk-Only stick on port 2: many packets a transfer, toggles carried on, a stall cleared.
  const stick = new StickModel({ product: "UHCI Stick" });
  sim.plug(2, stick);
  await appears("2-2");
  const disk = k
    .allDisks()
    .find((d) => d.device?.path().includes("2-2") && d.parent === null);
  check(
    "a full speed stick on port 2: its disk",
    disk !== undefined && disk.sectors === 2048,
  );
  if (disk) {
    for (let i = 0; i < 64 * 512; i++) stick.media[i] = (i * 13) & 0xff;
    const b = new Uint8Array(64 * 512);
    await disk.read(0, 64, b);
    check(
      "32 KiB read through it (512 packets)",
      b.every((v, i) => v === ((i * 13) & 0xff)) && sim.faults.length === 0,
      faults(),
    );
    const w = new Uint8Array(4 * 512).fill(0xa5);
    await disk.write(200, 4, w);
    check(
      "and written",
      stick.media[200 * 512] === 0xa5 && stick.media[204 * 512 - 1] === 0xa5,
    );
    stick.faults.push("stall-data");
    let ok = true;
    await disk.read(0, 1, b).catch(() => (ok = false));
    check(
      "a stalled data stage: the endpoint halted, cleared (DATA0 again), the read tried again",
      ok && b[0] === 0 && b[1] === 13 && sim.faults.length === 0,
      faults(),
    );
  }
  sim.unplug(2);
  await settled();
  check(
    "unplugged: gone",
    device("2-2") === null && !k.allDisks().includes(disk),
  );

  // A device of a vendor's own class, driven here: transfers queued, short, timed out, called off, stalled.
  const vend = new VendorModel({
    product: "UHCI Vendor",
    speed: "full",
    out: true,
  });
  const replies = new Queue();
  vend.transfer = async (ep, n) => {
    const r = await replies.take();
    if (r === "stall") throw stall();
    return r.slice(0, n);
  };
  sim.plug(2, vend);
  await appears("2-2");
  const vd = device("2-2");
  check(
    "a full speed device on port 2",
    vd !== null && vd.speed === "full",
    T.log.slice(-4).join(" | "),
  );
  if (vd) {
    const fill = (n, v) => new Uint8Array(n).fill(v);
    const status = (p) =>
      p.then(
        () => "ok",
        (e) => e.status,
      );
    const three = [
      vd.transfer(0x81, 64),
      vd.transfer(0x81, 64),
      vd.transfer(0x81, 64),
    ];
    replies.push(fill(64, 1));
    replies.push(fill(64, 2));
    replies.push(fill(64, 3));
    const got = await Promise.all(three);
    check(
      "three transfers queued on an endpoint complete in order",
      got.map((g) => g[0]).join() === "1,2,3" && sim.faults.length === 0,
      faults(),
    );
    // 100 bytes where 256 were asked: the queue taken up after the short packet, the next transfer's toggles put right.
    const short = vd.transfer(0x81, 256);
    const next = vd.transfer(0x81, 64);
    replies.push(fill(100, 4));
    replies.push(fill(64, 5));
    const [s1, s2] = await Promise.all([short, next]);
    check(
      "a short packet ends a transfer; what's queued after it goes on with the toggle that follows",
      s1.length === 100 &&
        s2.length === 64 &&
        s2[0] === 5 &&
        sim.faults.length === 0,
      `${s1.length} ${s2.length} ${faults()}`,
    );
    replies.push(fill(10, 6));
    const notOk = await status(vd.transfer(0x81, 64, { shortNotOk: true }));
    check("shortNotOk: a short packet fails it", notOk === "short", notOk);
    const late = await status(vd.transfer(0x81, 64, { ms: 50 }));
    check("one that takes too long times out", late === "timeout", late);
    const off = status(vd.transfer(0x81, 64));
    await sleep(20);
    await vd.cancel(0x81);
    check("one called off fails so", (await off) === "cancelled");
    // (The device had a packet ready by then: the next transfer has it.)
    replies.push(fill(64, 7));
    const after = await vd.transfer(0x81, 64);
    check(
      "and the endpoint goes on after them",
      after[0] === 7 && sim.faults.length === 0,
      faults(),
    );
    const stalled = status(vd.transfer(0x81, 64));
    const behind = status(vd.transfer(0x81, 64));
    replies.push("stall");
    check(
      "a stall halts the endpoint, and fails what was queued after it",
      (await stalled) === "stall" && (await behind) === "stall",
    );
    const refused = await status(vd.transfer(0x81, 64));
    check("nothing goes on it until it's cleared", refused === "stall");
    // The first of two timed out as it finished: the controller is in the second by the time their queue is off the schedule.
    {
      const first = vd.transfer(0x02, fill(64, 1));
      const second = vd.transfer(0x02, fill(128, 2));
      const q = vd.hc.queues.get(0x02);
      await until(() => stateOf(vend).pending.get(2)?.started === true);
      replies.push(fill(0, 0));
      for (let i = 0; i < 20; i++) await Promise.resolve();
      const off = vd.hc.hc.callOff(
        q,
        [q.list[0]],
        new k.UsbError("timeout", "the transfer timed out"),
      );
      sim.frame();
      const ends = [status(first), status(second)];
      await off;
      const at = r32(q.qh.phys + 4) & ~0xf;
      check(
        "called off as it finished: it's done, and the queue goes on where the controller is, within the next one",
        (await ends[0]) === "ok" && at === q.list[0]?.tds[1].phys,
        `${at.toString(16)} ${faults()}`,
      );
      replies.push(fill(0, 0));
      check(
        "which ends too",
        (await Promise.race([ends[1], sleep(500)])) === "ok" &&
          sim.faults.length === 0,
        faults(),
      );
    }
    await vd.clearHalt(0x81);
    replies.push(fill(64, 8));
    const cleared = await vd.transfer(0x81, 64);
    check(
      "cleared, it goes on from DATA0",
      cleared[0] === 8 && sim.faults.length === 0,
      faults(),
    );
    // Nobody drives it: suspended, then resumed when it's talked to, and woken by itself.
    await until(() => vd.suspended, 4000);
    check(
      "suspended when it's idle (its port's Suspend)",
      vd.suspended && (sim.ports[2].ctrl & 0x1000) !== 0,
    );
    await vd.controlIn(0, 0, 0, 0, 2);
    // (20 ms of resume signalling: 2 of the host's, whose timers are a millisecond off at times.)
    check(
      "resumed when it's talked to, after its resume signalling",
      !vd.suspended &&
        (sim.ports[2].ctrl & 0x1000) === 0 &&
        sim.resumes.at(-1) >= 10,
      sim.resumes.join(", "),
    );
    await until(() => vd.suspended, 4000);
    sim.wake(2);
    await until(() => !vd.suspended, 1000);
    check(
      "a remote wakeup seen, and the resume ended for it",
      !vd.suspended &&
        logged(/usb 2-2: woke up/) &&
        (sim.ports[2].ctrl & 0x1040) === 0,
    );
    await settled(); // (its remote wakeup disarmed)
  }
  sim.unplug(2);
  await settled();

  // A full speed hub on port 2, a low speed mouse behind it (its packets after a preamble: the TDs' LS).
  const hub = new HubModel({
    speed: "full",
    ports: 2,
    selfPowered: true,
    product: "UHCI Hub",
  });
  const mouse = new HidModel({
    speed: "low",
    product: "UHCI Mouse",
    boot: 2,
    report: bootMouse(),
  });
  sim.plug(2, hub);
  await appears("2-2");
  hub.plug(2, mouse);
  await appears("2-2.2");
  check(
    "a low speed mouse behind a full speed hub",
    device("2-2")?.downstream !== null &&
      device("2-2.2")?.speed === "low" &&
      sim.faults.length === 0,
    `${T.log.slice(-4).join(" | ")} ${faults()}`,
  );
  T.input.length = 0;
  mouse.send(1, 5, 0);
  await until(() => T.input.length > 0, 2000);
  check("its reports come through", T.input.length > 0);
  sim.unplug(2);
  await settled();

  // Isochronous IN: a packet a frame, back to back.
  class IsoModel extends Model {
    constructor() {
      super({
        speed: "full",
        product: "UHCI Iso",
        config: {
          interfaces: [
            { number: 0, alt: 0, cls: 0xff, endpoints: [] },
            {
              number: 0,
              alt: 1,
              cls: 0xff,
              endpoints: [{ addr: 0x81, type: 1, mps: 48, interval: 1 }],
            },
          ],
        },
      });
      this.packets = 0;
    }
    isoIn(ep, n) {
      this.packets++;
      return new Uint8Array(Math.min(n, 48)).fill(this.packets & 0xff);
    }
  }
  sim.plug(2, new IsoModel());
  await appears("2-2");
  const idv = device("2-2");
  if (idv) {
    await idv.setInterface(0, 1);
    const [a, b] = await Promise.all([
      idv.isochronous(0x81, [48, 48, 48, 48]),
      idv.isochronous(0x81, [48, 48]),
    ]);
    check(
      "isochronous IN: a packet a frame",
      a.packets.length === 4 &&
        a.packets.every((p) => p.status === "ok" && p.data.length === 48) &&
        a.packets[1].data[0] === a.packets[0].data[0] + 1,
      JSON.stringify(a.packets.map((p) => [p.status, p.data.length])),
    );
    check(
      "the next one right after it",
      b.startFrame === (a.startFrame + 4) % 4294967296 &&
        b.packets.every((p) => p.status === "ok"),
      `${a.startFrame} ${b.startFrame}`,
    );
    const past = await idv
      .isochronous(0x81, [48], { startFrame: idv.frameNumber() - 5 })
      .then(
        () => "ok",
        (e) => e.status,
      );
    check("one for frames gone by isn't queued", past === "missed", past);
  } else check("an isochronous device", false, T.log.slice(-4).join(" | "));

  // A host system error: it's started again, and what's on it enumerated anew.
  sim.cmd &= ~1;
  sim.sts |= 8;
  u.service();
  await appears("2-1");
  await appears("2-2");
  check(
    "a host system error: it's started again, its devices enumerated again",
    logged(/uhci 00:1d\.0: host system error: starting it again/) &&
      device("2-1") !== null &&
      device("2-2") !== null &&
      sim.running,
    T.log.slice(-6).join(" | "),
  );
  // One that says more came than was asked for; one that halts, or whose frames stop, without a word.
  {
    const x = device("2-1");
    sim.lies = 3;
    const got = await x.getDescriptor(1, 0, 18);
    sim.lies = 0;
    check(
      "a TD that says it moved more than it was for moved what it was for",
      got.length === 18,
      String(got.length),
    );
    sim.cmd &= ~1;
    check(
      "it halts without an error (its power was lost): it's started again",
      (await until(
        () => logged(/uhci 00:1d\.0: it halted: starting it again/),
        2000,
      )) &&
        (await appears("2-1"), true) &&
        device("2-1") !== null &&
        sim.running,
      T.log.slice(-4).join(" | "),
    );
    sim.stuck = true;
    check(
      "its frames stop, though it says it runs: it's started again",
      (await until(
        () => logged(/uhci 00:1d\.0: its frames stopped: starting it again/),
        2000,
      )) &&
        (await appears("2-1"), true) &&
        device("2-1") !== null,
      T.log.slice(-4).join(" | "),
    );
  }
  check(
    "nothing the simulated controller took amiss",
    sim.faults.length === 0,
    faults(),
  );
  u.stop();
  sim.close();

  // Let go of while it starts.
  const starts = async (over) => {
    const s = new SimUhci(2);
    const dev = new k.Device("pci", "00:1b.0", "UHCI starting");
    dev.pciEnable = () => {};
    dev.pci = {
      segment: 0,
      bus: 0,
      device: 0x1b,
      fn: 0,
      vendorId: 0x8086,
      deviceId: 0x2934,
      config: { u8: () => 0x10, w16: () => {} },
    };
    k.addDevice(k.root, dev);
    const c = new k.Uhci(dev, s);
    s.service = () => c.service();
    await over(s, c, c.bringUp());
    c.stop();
    s.close();
  };
  await starts(async (s, c, up) => {
    await sleep(20);
    c.stop();
    await up;
    check(
      "UHCI: removed while it starts, it isn't started",
      !s.running && s.intr === 0 && c.status().startsWith("stopped"),
      c.status(),
    );
  });
  // It halts while it waits for its slot's EHCI controller: started again, and on one bus only.
  const ehciFn = {
    segment: 0,
    bus: 0,
    device: 0x1b,
    fn: 7,
    classCode: 0x0c,
    subclass: 0x03,
    progIf: 0x20,
  };
  T.pciFunctions = [ehciFn];
  await starts(async (s, c) => {
    s.plug(1, new VendorModel({ product: "Companion's", speed: "full" }));
    await until(() => logged(/uhci 00:1b\.0: UHCI/));
    s.cmd &= ~1;
    await until(
      () => T.log.filter((l) => /uhci 00:1b\.0: UHCI/.test(l)).length === 2,
    );
    const slot = new k.Device("pci", "00:1b.7", "EHCI");
    slot.pci = { ...ehciFn, config: null };
    k.ehciDriver.probe(slot);
    const buses = () =>
      k.lsusb(false).filter((l) => l.includes("uhci 00:1b.0")).length;
    const ours = () =>
      k.usbDevices().filter((d) => d.product === "Companion's");
    await until(() => ours().length > 0, 4000);
    await settled();
    check(
      "UHCI: started again while it waits for its slot's EHCI controller, it's one bus",
      ours().length === 1 && buses() === 1 && s.faults.length === 0,
      `${ours().map((d) => d.name)}, ${buses()} buses ${s.faults.join("; ")}`,
    );
  });
  T.pciFunctions = null;
}

// --- OHCI (usb/ohci.ts) against a simulated controller: its registers and
// root hub, and the lists it walks each frame in the DMA memory the driver
// gave it (EDs, general TDs a packet at a time, ITDs a frame at a time, the
// done queue). The kernel's USB code is bundled again for it, with DMA
// memory the simulation can find by address and an interrupt it can call:
// a world of its own (its own bus 1). A loopback device answers packet by
// packet (and NAKs), so short packets, toggles, stalls and calls off are
// as a controller sees them; hubs and HID devices are the models above.
{
  const ohciShims = {
    name: "ohci-shims",
    setup(b) {
      b.onResolve({ filter: /(^|\/)(dma|msi)$/ }, (a) => {
        const m = /\/src\/hw\/(?:\w+\/)*(dma|msi)$/.exec(
          a.path.startsWith("@/")
            ? path.resolve("src", a.path.slice(2))
            : path.resolve(a.resolveDir, a.path),
        );
        return m ? { path: m[1], namespace: "ohci-shim" } : undefined;
      });
      const contents = {
        dma: `
          let next = 0x40000000;
          export class DmaBuffer {
            constructor(u8, phys) { this.u8 = u8; this.u32 = new Uint32Array(u8.buffer, u8.byteOffset, u8.length >>> 2); this.phys = phys; }
            get size() { return this.u8.length; }
            slice(off, n) { return new DmaBuffer(new Uint8Array(this.u8.buffer, this.u8.byteOffset + off, n), this.phys + off); }
            r32(o) { return this.u32[o >>> 2]; } w32(o, v) { this.u32[o >>> 2] = v; }
            r64(o) { return this.u32[(o >>> 2) + 1] * 4294967296 + this.u32[o >>> 2]; }
            w64(o, v) { this.u32[o >>> 2] = v % 4294967296; this.u32[(o >>> 2) + 1] = Math.floor(v / 4294967296); }
            clear() { this.u8.fill(0); }
          }
          export const dmaPages = (bytes) => {
            const n = Math.ceil(bytes / 4096) * 4096;
            const u8 = new Uint8Array(n);
            for (let o = 0; o < n; o += 4096) globalThis.__usbtest.ohciDma.set(next + o, { u8, off: o });
            const b = new DmaBuffer(u8, next);
            next += n;
            return b;
          };
          export const dmaChunk = (bytes) => dmaPages(bytes);
          export const dmaBarrier = () => {};`,
        msi: `
          export const pciVectors = (dev, name, handler) => { globalThis.__usbtest.ohciIrq = handler; return { kind: "intx", lines: [] }; };
          export const describeVectors = () => "INTx";`,
      };
      b.onLoad({ filter: /.*/, namespace: "ohci-shim" }, (a) => ({
        contents: contents[a.path],
        loader: "js",
      }));
    },
  };
  T.ohciDma = new Map();
  const out2 = path.join(os.tmpdir(), `jsos-usbtest-ohci-${process.pid}.mjs`);
  await esbuild.build({
    stdin: {
      contents: `
        export { Ohci } from "./src/usb/ohci";
        export { usbDevices } from "./src/usb/core";
        export { hubDriver } from "./src/usb/hub";
        export { hidDriver } from "./src/usb/hid";
        export { Device, root, addDevice, registerDriver, bindDrivers } from "./src/hw/device";`,
      resolveDir: process.cwd(),
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "node",
    define: { __JSOS_ARCH__: '"x86_64"', __JSOS_USER_ARCH__: '"x86_64"' },
    outfile: out2,
    plugins: [ohciShims, shims],
    logLevel: "error",
  });
  const o = await import(out2);
  fs.unlinkSync(out2);

  // Physical memory, as the controller reaches it.
  const at = (phys) => {
    const e = T.ohciDma.get(phys - (phys % 4096));
    if (e === undefined)
      throw new Error(`no DMA memory at ${phys.toString(16)}`);
    return [e.u8, e.off + (phys % 4096)];
  };
  const rd32 = (p) => {
    const [u, i] = at(p);
    return (u[i] | (u[i + 1] << 8) | (u[i + 2] << 16) | (u[i + 3] << 24)) >>> 0;
  };
  const wr32 = (p, v) => {
    const [u, i] = at(p);
    u[i] = v & 0xff;
    u[i + 1] = (v >>> 8) & 0xff;
    u[i + 2] = (v >>> 16) & 0xff;
    u[i + 3] = (v >>> 24) & 0xff;
  };
  const rd16 = (p) => (rd32(p - (p % 4)) >>> ((p % 4) * 8)) & 0xffff;
  const wr16 = (p, v) => {
    const [u, i] = at(p);
    u[i] = v & 0xff;
    u[i + 1] = (v >>> 8) & 0xff;
  };
  const rdBytes = (p, n) => {
    const [u, i] = at(p);
    return u.slice(i, i + n);
  };
  const wrBytes = (p, d) => {
    const [u, i] = at(p);
    u.set(d, i);
  };
  const ptr = (v) => (v & ~0xf) >>> 0;
  const kNow = () => performance.now() * SPEED;

  // HcControl, HcCommandStatus, interrupts, HcRhDescriptorA.
  const PLE = 1 << 2,
    IE = 1 << 3,
    CLE = 1 << 4,
    BLE = 1 << 5,
    IR = 1 << 8;
  const CLF = 2,
    BLF = 4;
  const WDH = 2,
    UE = 16,
    FNO = 32,
    RHSC = 64,
    OC = 1 << 30,
    MIE = 0x80000000;
  const PSM = 1 << 8,
    NPS = 1 << 9;

  class FakeOhci {
    constructor(n, opts = {}) {
      this.n = n;
      this.ports = [];
      for (let p = 0; p <= n; p++)
        this.ports.push({
          model: null,
          pps: false,
          pes: false,
          pss: false,
          prs: false,
          change: 0,
          suspends: 0,
        });
      this.control = (opts.smm ? IR : 0) | (1 << 9); // (a remote wakeup is wired, the firmware says)
      this.cmd = 0;
      this.status = 0;
      this.enable = 0;
      this.hcca = 0;
      this.ctrlHead = this.ctrlCur = this.bulkHead = this.bulkCur = 0;
      this.fmInterval = opts.interval ?? 11999;
      this.periodicStart = 0;
      this.stuck = null;
      this.descA = PSM | (1 << 11) | (1 << 24) | n;
      this.rhStatus = 0;
      this.frame0 = null;
      this.next = 0;
      this.doneHead = 0;
      this.ctl = new Map();
      this.async = new Map();
      this.violations = [];
      this.handedOff = false;
      this.resets = 0;
      this.hcrAt = null;
      this.irqPending = false;
      /** Interrupts are messages: one as there's something to interrupt for, no more while there is. */
      this.msi = false;
      this.told = false;
      this.late = 0;
      this.timer = setInterval(() => this.tick(), 1);
    }
    get nps() {
      return (this.descA & NPS) !== 0;
    }
    get operational() {
      return ((this.control >>> 6) & 3) === 2 && this.frame0 !== null;
    }
    frame() {
      if (this.stuck !== null) return this.stuck;
      return this.frame0 === null ? 0 : Math.floor(kNow()) - this.frame0;
    }
    u32(off) {
      switch (off) {
        case 0x00:
          return 0x10;
        case 0x04:
          return this.control >>> 0;
        case 0x08:
          return this.cmd;
        case 0x0c: {
          // (`late`: set right after it's read.)
          const was = this.status >>> 0;
          if (was & this.enable) {
            this.status |= this.late;
            this.late = 0;
          }
          return was;
        }
        case 0x10:
        case 0x14:
          return this.enable >>> 0;
        case 0x18:
          return this.hcca;
        case 0x20:
          return this.ctrlHead;
        case 0x24:
          return this.ctrlCur;
        case 0x28:
          return this.bulkHead;
        case 0x2c:
          return this.bulkCur;
        case 0x34:
          return this.fmInterval >>> 0;
        case 0x3c:
          return this.frame() & 0xffff;
        case 0x40:
          return this.periodicStart;
        case 0x48:
          return this.descA >>> 0;
        case 0x50:
          return this.rhStatus;
      }
      if (off >= 0x54 && off < 0x54 + 4 * this.n)
        return this.portRead((off - 0x54) / 4 + 1);
      return 0;
    }
    w32(off, v) {
      v >>>= 0;
      switch (off) {
        case 0x04:
          return this.setControl(v);
        case 0x08:
          if (v & 1) this.hcReset();
          this.cmd |= v & (CLF | BLF);
          if (v & 8 && this.control & IR && this.enable & OC) {
            this.handedOff = true;
            setTimeout(() => (this.control &= ~IR), 5 / SPEED);
          }
          return;
        case 0x0c:
          this.status = (this.status & ~v) >>> 0;
          this.raise();
          return;
        case 0x10:
          this.enable = (this.enable | v) >>> 0;
          this.raise();
          return;
        case 0x14:
          this.enable = (this.enable & ~v) >>> 0;
          this.raise();
          return;
        case 0x18:
          this.hcca = v;
          return;
        case 0x20:
          this.ctrlHead = v;
          return;
        case 0x24:
          if (this.operational && this.control & CLE)
            this.violations.push(
              "HcControlCurrentED written with the control list on",
            );
          this.ctrlCur = v;
          return;
        case 0x28:
          this.bulkHead = v;
          return;
        case 0x2c:
          if (this.operational && this.control & BLE)
            this.violations.push(
              "HcBulkCurrentED written with the bulk list on",
            );
          this.bulkCur = v;
          return;
        case 0x34:
          this.fmInterval = v;
          return;
        case 0x40:
          this.periodicStart = v;
          return;
        case 0x48:
          this.descA = ((this.descA & 0xff) | (v & ~0xff)) >>> 0;
          return;
        case 0x50:
          if (v & (1 << 16))
            for (let p = 1; p <= this.n; p++) this.power(p, true);
          if (v & 1) for (let p = 1; p <= this.n; p++) this.power(p, false);
          if (v & (1 << 17)) this.rhStatus &= ~(1 << 17);
          return;
      }
      if (off >= 0x54 && off < 0x54 + 4 * this.n)
        this.portWrite((off - 0x54) / 4 + 1, v);
    }
    hcReset() {
      this.resets++;
      this.control = (this.control & (IR | (1 << 9))) | (3 << 6);
      this.stuck = null;
      this.enable = this.status = this.hcca = this.cmd = 0;
      this.ctrlHead = this.ctrlCur = this.bulkHead = this.bulkCur = 0;
      this.fmInterval = 11999;
      this.frame0 = null;
      this.hcrAt = kNow();
    }
    setControl(v) {
      const was = (this.control >>> 6) & 3;
      const now = (v >>> 6) & 3;
      this.control = v;
      if (now === 2 && was !== 2) {
        if (this.hcrAt !== null && kNow() - this.hcrAt > 2)
          this.violations.push(
            `operational ${(kNow() - this.hcrAt).toFixed(1)} ms after its reset`,
          );
        this.hcrAt = null;
        this.frame0 = Math.floor(kNow());
        this.next = 0;
        this.doneHead = 0;
        this.ctl.clear();
        this.async.clear();
      } else if (now !== 2) this.frame0 = null;
      if (now === 0 && was !== 0)
        for (const port of this.ports) {
          port.pes = port.pss = false;
          if (!this.nps) port.pps = false;
        }
    }
    connected(p) {
      const port = this.ports[p];
      return port.model !== null && (port.pps || this.nps);
    }
    portRead(p) {
      const port = this.ports[p];
      const ccs = this.connected(p);
      return (
        ((ccs ? 1 : 0) |
          (port.pes ? 2 : 0) |
          (port.pss ? 4 : 0) |
          (port.prs ? 16 : 0) |
          (port.pps || this.nps ? 0x100 : 0) |
          (ccs && port.model.speed === "low" ? 0x200 : 0) |
          (port.change << 16)) >>>
        0
      );
    }
    portWrite(p, v) {
      const port = this.ports[p];
      port.change &= ~((v >>> 16) & 0x1f);
      if (v & 1) port.pes = false;
      if (v & 2) {
        if (this.connected(p)) port.pes = true;
        else this.portChange(p, 1);
      }
      if (v & 4) {
        if (!this.connected(p)) this.portChange(p, 1);
        else {
          port.pss = true;
          port.suspends++;
          port.model.suspended = true;
        }
      }
      if (v & 8 && port.pss)
        setTimeout(() => {
          port.pss = false;
          if (port.model) port.model.suspended = false;
          this.portChange(p, 4);
        }, 20 / SPEED);
      if (v & 16) {
        if (!this.connected(p)) this.portChange(p, 1);
        else {
          port.resets = (port.resets ?? 0) + 1;
          port.prs = true;
          setTimeout(() => {
            port.prs = false;
            if (!this.connected(p)) return;
            port.pes = true;
            port.pss = false;
            port.model.reset();
            port.model.suspended = false;
            this.portChange(p, 16);
          }, 10 / SPEED);
        }
      }
      if (v & 0x100 && this.descA & PSM) this.power(p, true);
      if (v & 0x200 && this.descA & PSM) this.power(p, false);
    }
    power(p, on) {
      const port = this.ports[p];
      if (port.pps === on) return;
      port.pps = on;
      if (!on) port.pes = port.pss = false;
      if (port.model) this.portChange(p, 1);
    }
    portChange(p, bits) {
      this.ports[p].change |= bits;
      this.status |= RHSC;
      this.raise();
    }
    plug(p, m) {
      this.ports[p].model = m;
      m.address = undefined;
      if (this.connected(p)) this.portChange(p, 1);
    }
    unplug(p) {
      const port = this.ports[p];
      const was = port.pes;
      port.model = null;
      port.pes = port.pss = false;
      this.portChange(p, 1 | (was ? 2 : 0));
    }
    /** The device on port p signals resume itself (remote wakeup). */
    wake(p) {
      const port = this.ports[p];
      if (!port.pss) return;
      port.pss = false;
      port.model.suspended = false;
      this.portChange(p, 4);
    }
    raise() {
      const on =
        (this.status & this.enable & 0x7fffffff) !== 0 &&
        (this.enable & MIE) !== 0;
      if (!on) this.told = false;
      if (!on || this.irqPending || (this.msi && this.told)) return;
      this.irqPending = this.told = true;
      setTimeout(() => {
        this.irqPending = false;
        T.ohciIrq?.();
        this.raise();
      }, 0);
    }
    tick() {
      if (!this.operational) return;
      const now = this.frame();
      try {
        while (this.next <= now) this.doFrame(this.next++);
      } catch (e) {
        // (Memory that isn't there, as a controller would find it: an unrecoverable error, and it stops.)
        this.violations.push(e.message);
        this.control &= ~(3 << 6);
        this.frame0 = null;
        this.status |= UE;
        this.raise();
      }
    }
    doFrame(f) {
      if (this.hcca === 0) return;
      this.f = f;
      wr32(this.hcca + 0x80, f & 0xffff);
      if (f > 0 && (f & 0x7fff) === 0) this.status |= FNO;
      if (this.control & PLE) {
        let ed = rd32(this.hcca + (f % 32) * 4);
        for (let g = 0; ed !== 0 && g < 200; g++) {
          this.serviceEd(ed, f, true);
          ed = ptr(rd32(ed + 12));
        }
      }
      for (const [enable, filled, head] of [
        [CLE, CLF, this.ctrlHead],
        [BLE, BLF, this.bulkHead],
      ]) {
        if (!(this.control & enable) || !(this.cmd & filled)) continue;
        this.cmd &= ~filled;
        let found = false;
        let ed = head;
        for (let g = 0; ed !== 0 && g < 200; g++) {
          if (this.serviceEd(ed, f, false)) found = true;
          ed = ptr(rd32(ed + 12));
        }
        if (found) this.cmd |= filled;
      }
      if (this.doneHead !== 0 && !(this.status & WDH)) {
        wr32(this.hcca + 0x84, this.doneHead);
        this.doneHead = 0;
        this.status |= WDH;
      }
      this.raise();
    }
    serviceEd(ed, f, periodic) {
      const c = rd32(ed);
      const head = rd32(ed + 8);
      if (c & (1 << 14) || head & 1) {
        this.ctl.delete(ed);
        return false;
      }
      if (ptr(head) === ptr(rd32(ed + 4))) return false;
      if (c & (1 << 15)) {
        if (this.control & IE) this.serviceItds(ed, f);
        return true;
      }
      for (let i = 0; i < (periodic ? 1 : 16); i++)
        if (!this.serviceTd(ed)) break;
      return true;
    }
    /** Every device that answers, through the hubs. */
    modelAt(fa) {
      let found = null;
      const walk = (m) => {
        if (m.suspended) return;
        if (m.address === fa) found ??= m;
        if (m instanceof HubModel)
          for (const port of m.ports)
            if (port.child && port.status & 2 && !(port.status & 4))
              walk(port.child);
      };
      for (const port of this.ports.slice(1))
        if (port.model && port.pes && !port.pss) walk(port.model);
      return found;
    }
    retire(ed, td, cc) {
      const flags = rd32(td);
      wr32(td, ((flags & 0x03ffffff) | (cc << 28)) >>> 0);
      const next = ptr(rd32(td + 8));
      wr32(td + 8, this.doneHead);
      this.doneHead = td;
      const head = rd32(ed + 8);
      const carry = flags & (2 << 24) ? (flags >>> 24) & 1 : (head >>> 1) & 1;
      wr32(ed + 8, (next | (carry << 1) | (cc !== 0 ? 1 : 0)) >>> 0);
    }
    /** One transaction of the TD at the head of a general ED: whether another may follow at once. */
    serviceTd(ed) {
      const head = rd32(ed + 8);
      const td = ptr(head);
      if (head & 1 || td === ptr(rd32(ed + 4))) return false;
      const c = rd32(ed);
      const d = (c >>> 11) & 3;
      const flags = rd32(td);
      const dp = d === 1 ? 1 : d === 2 ? 2 : (flags >>> 19) & 3;
      if (dp === 0) return this.controlTransfer(ed, td);
      if (d === 0) {
        // A control transfer's status stage, after its data stage ended short.
        wr32(td + 4, 0);
        this.retire(ed, td, 0);
        return true;
      }
      const model = this.modelAt(c & 0x7f);
      if (model === null) {
        this.retire(ed, td, 5);
        return false;
      }
      if (model.speed === "low" && !(c & (1 << 13)))
        this.violations.push("a low speed device's ED without its S bit");
      const mps = (c >>> 16) & 0x7ff;
      const cbp = rd32(td + 4);
      const left = cbp === 0 ? 0 : rd32(td + 12) - cbp + 1;
      const tog = flags & (2 << 24) ? (flags >>> 24) & 1 : (head >>> 1) & 1;
      const ep = ((c >>> 7) & 0xf) | (dp === 2 ? 0x80 : 0);
      let r;
      let n = Math.min(mps, left);
      if (dp === 2)
        r = model.packetIn
          ? model.packetIn(ep, n, tog, this.f)
          : this.asyncIn(ed, model, ep, left);
      else
        r = model.packetOut
          ? model.packetOut(
              ep,
              n === 0 ? new Uint8Array(0) : rdBytes(cbp, n),
              tog,
            )
          : "ack";
      if (r === "nak") return false;
      if (r === "stall") {
        this.retire(ed, td, 4);
        return false;
      }
      if (dp === 2) {
        if (r.length > n) {
          if (n > 0) wrBytes(cbp, r.subarray(0, n));
          this.retire(ed, td, 8);
          return false;
        }
        n = r.length;
        if (n > 0) wrBytes(cbp, r);
      }
      wr32(td, ((flags & ~(3 << 24)) | ((2 | (tog ^ 1)) << 24)) >>> 0);
      if (left - n === 0) {
        wr32(td + 4, 0);
        this.retire(ed, td, 0);
        return true;
      }
      wr32(td + 4, cbp + n);
      if (dp === 2 && n < mps) {
        this.retire(ed, td, flags & (1 << 18) ? 0 : 9);
        return false;
      }
      return true;
    }
    /** An interrupt IN endpoint of a model that answers whole transfers (hubs, HID): what comes is the next packet, whichever TD is there for it. */
    asyncIn(ed, model, ep, len) {
      let a = this.async.get(ed);
      if (a === undefined) {
        a = { data: null, error: null };
        this.async.set(ed, a);
        model.transfer(ep, len).then(
          (d) => (a.data = d),
          (e) => (a.error = e),
        );
        return "nak";
      }
      if (a.data === null && a.error === null) return "nak";
      this.async.delete(ed);
      return a.error !== null ? "stall" : a.data;
    }
    /** A control transfer: its setup, data and status TDs, handed to the device whole, then retired as they'd have gone. */
    controlTransfer(ed, first) {
      const job = this.ctl.get(ed);
      if (job === undefined || job.first !== first) {
        const sb = rdBytes(rd32(first + 4), 8);
        const setup = {
          requestType: sb[0],
          request: sb[1],
          value: sb[2] | (sb[3] << 8),
          index: sb[4] | (sb[5] << 8),
          length: sb[6] | (sb[7] << 8),
        };
        const statusDp = setup.requestType & 0x80 && setup.length > 0 ? 1 : 2;
        const tail = ptr(rd32(ed + 4));
        const tds = [first];
        for (
          let p = ptr(rd32(first + 8)), g = 0;
          p !== tail && g < 40;
          p = ptr(rd32(p + 8)), g++
        ) {
          tds.push(p);
          if (((rd32(p) >>> 19) & 3) === statusDp) break;
        }
        if (tds.length < 2)
          this.violations.push("a setup TD without a status stage");
        const data = [];
        for (const t of tds.slice(1, -1)) {
          const cbp = rd32(t + 4);
          if (cbp !== 0 && ((rd32(t) >>> 19) & 3) === 1)
            data.push(...rdBytes(cbp, rd32(t + 12) - cbp + 1));
        }
        const j = { first, tds, result: null, error: null, done: false };
        this.ctl.set(ed, j);
        const model = this.modelAt(rd32(ed) & 0x7f);
        if (model === null) {
          j.error = { status: "transaction" };
          j.done = true;
        } else if (setup.request === 5 && setup.requestType === 0) {
          model.address = setup.value;
          j.result = new Uint8Array(0);
          j.done = true;
        } else
          model.control(setup, Uint8Array.from(data)).then(
            (r) => ((j.result = r ?? new Uint8Array(0)), (j.done = true)),
            (e) => ((j.error = e), (j.done = true)),
          );
        return false;
      }
      if (!job.done) return false;
      this.ctl.delete(ed);
      const [setupTd, ...rest] = job.tds;
      const status = rest.pop();
      this.retire(ed, setupTd, 0);
      if (job.error !== null) {
        this.retire(
          ed,
          rest[0] ?? status,
          job.error.status === "stall" ? 4 : 5,
        );
        return false;
      }
      const r = job.result;
      let off = 0;
      for (const t of rest) {
        const flags = rd32(t);
        const cbp = rd32(t + 4);
        const len = cbp === 0 ? 0 : rd32(t + 12) - cbp + 1;
        if (((flags >>> 19) & 3) !== 2) {
          wr32(t + 4, 0);
          this.retire(ed, t, 0);
          continue;
        }
        const n = Math.max(0, Math.min(len, r.length - off));
        if (n > 0) wrBytes(cbp, r.subarray(off, off + n));
        off += n;
        wr32(t + 4, n === len ? 0 : cbp + n);
        const cc = n === len || flags & (1 << 18) ? 0 : 9;
        this.retire(ed, t, cc);
        if (cc !== 0) return false;
      }
      if (status !== undefined) {
        wr32(status + 4, 0);
        this.retire(ed, status, 0);
      }
      return true;
    }
    /** The ITD at the head of an isochronous ED, in frame f: its packet for the frame, or retired if its time went by. */
    serviceItds(ed, f) {
      for (let g = 0; g < 8; g++) {
        const head = rd32(ed + 8);
        const itd = ptr(head);
        if (itd === ptr(rd32(ed + 4))) return;
        const flags = rd32(itd);
        const fc = (flags >>> 24) & 7;
        const r = (((f & 0xffff) - (flags & 0xffff)) << 16) >> 16;
        if (r < 0) return;
        if (r > fc) {
          this.retireItd(ed, itd, 8);
          continue;
        }
        const bp0 = rd32(itd + 4) & ~0xfff;
        const word = (i) => rd16(itd + 16 + 2 * i);
        const o = word(r);
        if (o >>> 13 !== 7 || o & 0x1000)
          this.violations.push(`ITD offset ${o.toString(16)}`);
        const start = bp0 + (o & 0xfff);
        let end;
        if (r < fc) {
          const e = (word(r + 1) & 0x1fff) - 1;
          if (e < 0 || e & 0x1000)
            this.violations.push("an ITD packet ending before its page");
          end = bp0 + e;
        } else end = rd32(itd + 12);
        const size = end - start + 1;
        if (
          size < 0 ||
          size > 1023 ||
          (size > 0 && end >>> 12 !== start >>> 12) ||
          (size === 0 && start % 4096 === 0)
        )
          this.violations.push(
            `an ITD packet of ${size} bytes at ${start.toString(16)}`,
          );
        const c = rd32(ed);
        const model = this.modelAt(c & 0x7f);
        const ep = (c >>> 7) & 0xf;
        let psw = 5 << 12;
        if (model !== null && ((c >>> 11) & 3) === 2) {
          const d = model.isoIn(ep | 0x80, size, f);
          const n = Math.min(d.length, size);
          wrBytes(start, d.subarray(0, n));
          psw = ((d.length > size ? 8 : n < size ? 9 : 0) << 12) | n;
        } else if (model !== null) {
          model.isoOut(ep, rdBytes(start, Math.max(0, size)), f);
          psw = 0;
        }
        wr16(itd + 16 + 2 * r, psw);
        if (r === fc) this.retireItd(ed, itd, 0);
        return;
      }
    }
    retireItd(ed, itd, cc) {
      wr32(itd, ((rd32(itd) & 0x0fffffff) | (cc << 28)) >>> 0);
      const next = ptr(rd32(itd + 8));
      wr32(itd + 8, this.doneHead);
      this.doneHead = itd;
      wr32(ed + 8, (next | (rd32(ed + 8) & 2)) >>> 0);
    }
  }

  /** A full speed loopback device: bulk OUT 2 into a FIFO of packets that bulk IN 1 gives back, interrupt IN 3, isochronous IN 4 and OUT 5; it checks the toggles. */
  class LoopModel extends Model {
    constructor(o = {}) {
      super({
        speed: "full",
        product: "Loop",
        vid: 0x1234,
        pid: 0x4c50,
        ...o,
        config: {
          interfaces: [
            {
              number: 0,
              cls: 0xff,
              endpoints: [
                { addr: 0x81, type: 2, mps: 64 },
                { addr: 0x02, type: 2, mps: 64 },
                { addr: 0x83, type: 3, mps: 8, interval: 8 },
                { addr: 0x84, type: 1, mps: 1000, interval: 1 },
                { addr: 0x05, type: 1, mps: 1000, interval: 1 },
              ],
            },
          ],
        },
      });
      this.fifo = [];
      this.intr = [];
      this.intrPolls = [];
      this.toggles = new Map();
      this.mismatches = 0;
      this.stalls = new Set();
      this.isoIns = [];
      this.isoOuts = [];
      this.isoShort = 0;
      this.vendor = new Uint8Array(0);
    }
    reset() {
      super.reset();
      this.address = 0;
    }
    async control(s, data) {
      if (s.request === 1 && (s.requestType & 0x1f) === 2 && s.value === 0) {
        this.toggles.set(s.index, 0);
        this.stalls.delete(s.index);
      }
      if (s.request === 9) this.toggles.clear();
      return super.control(s, data);
    }
    async classRequest(s, data) {
      if ((s.requestType & 0x60) !== 0x40) throw stall();
      if (s.request === 1) {
        this.vendor = Uint8Array.from(data);
        return new Uint8Array(0);
      }
      if (s.request === 2) return this.vendor.slice(0, s.length);
      throw stall();
    }
    sync(ep, tog) {
      const t = this.toggles.get(ep) ?? 0;
      if (t !== tog) this.mismatches++;
      this.toggles.set(ep, t ^ 1);
    }
    /** Bytes for IN 1, as packets of up to 64. */
    push(b) {
      for (let i = 0; i < b.length; i += 64) this.fifo.push(b.slice(i, i + 64));
    }
    packetIn(ep, max, tog, frame) {
      if (this.stalls.has(ep)) return "stall";
      if (ep === 0x83) this.intrPolls.push(frame);
      const q = ep === 0x83 ? this.intr : this.fifo;
      if (q.length === 0) return "nak";
      this.sync(ep, tog);
      return q.shift();
    }
    packetOut(ep, d, tog) {
      if (this.stalls.has(ep)) return "stall";
      this.sync(ep, tog);
      this.fifo.push(d);
      return "ack";
    }
    isoIn(ep, max, frame) {
      this.isoIns.push(frame);
      return new Uint8Array(Math.min(this.isoShort || max, max)).fill(
        frame & 0xff,
      );
    }
    isoOut(ep, d, frame) {
      this.isoOuts.push({ frame, data: d });
    }
  }
  /** A model of the harness's whose port resets put it back at address 0. */
  const onBus = (m) => {
    const reset = m.reset.bind(m);
    m.reset = () => {
      reset();
      m.address = 0;
    };
    return m;
  };
  const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  const joined = (parts) => Uint8Array.from(parts.flatMap((p) => [...p]));
  const fails = (p) =>
    p.then(
      () => "ok",
      (e) => e.status ?? String(e),
    );
  /** Until device `name` is there (if one's given), then nothing's said for 600 ms. */
  async function quiet(name) {
    if (name !== undefined) await until(() => ohciDevice(name) !== null, 5000);
    for (let i = 0, still = 0; still < 3 && i < 60; i++) {
      const said = T.log.length;
      await sleep(200);
      still = T.log.length === said ? still + 1 : 0;
    }
  }
  const ohciDevice = (name) =>
    o.usbDevices().find((d) => d.name === name) ?? null;

  const from = T.log.length;
  const said = (re) => T.log.slice(from).some((l) => re.test(l));
  for (const d of [o.hubDriver, o.hidDriver]) o.registerDriver(d);
  o.bindDrivers();
  const sim = new FakeOhci(3, { smm: true, interval: 1000 });
  const node = o.addDevice(o.root, new o.Device("pci", "00:04.0", "fake OHCI"));
  node.memBar = () => sim;
  node.pciEnable = () => {};
  node.pci = { vendorId: 0x106b, deviceId: 0x003f };
  const ohci = new o.Ohci(node);
  await ohci.bringUp();
  check(
    "OHCI: SMM is asked to let go (an ownership change), and does",
    sim.handedOff && (sim.control & IR) === 0,
  );
  check(
    "OHCI: reset and made operational, with the frame interval, the periodic start and its ports powered",
    sim.resets === 1 &&
      sim.operational &&
      (sim.fmInterval & 0x3fff) === 11999 &&
      ((sim.fmInterval >>> 16) & 0x7fff) ===
        Math.floor(((11999 - 210) * 6) / 7) &&
      sim.periodicStart === 10799 &&
      sim.ports.slice(1).every((p) => p.pps),
    sim.fmInterval.toString(16),
  );
  check(
    "OHCI: what it says of itself",
    said(/^ohci 00:04\.0: OHCI 1\.0, 3 ports, powered per port, INTx$/),
  );

  // Enumeration, bulk, short packets, queues.
  const loop = new LoopModel();
  sim.plug(1, loop);
  await quiet("1-1");
  const d = ohciDevice("1-1");
  check(
    "OHCI: its port reset for 50 ms, 10 at a time",
    sim.ports[1].resets >= 5 && sim.ports[1].resets <= 8,
    String(sim.ports[1].resets),
  );
  check(
    "OHCI: a full speed device on a root port, enumerated (address 1, configured)",
    d !== null &&
      d.speed === "full" &&
      d.address === 1 &&
      loop.address === 1 &&
      loop.config === 1,
    d?.describe(),
  );
  const data = Uint8Array.from({ length: 10000 }, (_, i) => (i * 7 + 3) & 0xff);
  await d.transfer(0x02, data);
  check(
    "OHCI: bulk OUT of 10000 bytes in three TDs: 157 packets, in order, toggles kept",
    loop.fifo.length === 157 &&
      same(joined(loop.fifo), data) &&
      loop.mismatches === 0,
    `${loop.fifo.length} packets, ${loop.mismatches} toggle mismatches`,
  );
  const back = await d.transfer(0x81, 10000);
  check(
    "OHCI: bulk IN of them, the last TD's short packet rounding",
    same(back, data) && loop.fifo.length === 0 && loop.mismatches === 0,
    `${back.length} bytes`,
  );
  loop.push(Uint8Array.from({ length: 100 }, (_, i) => i));
  loop.push(Uint8Array.from({ length: 64 }, () => 0xaa));
  const [short, after] = await Promise.all([
    d.transfer(0x81, 8192),
    d.transfer(0x81, 64),
  ]);
  check(
    "OHCI: a short packet in a TD that doesn't round ends its transfer (the rest passed over), and the next one queued goes on",
    short.length === 100 &&
      short[99] === 99 &&
      after.length === 64 &&
      after[0] === 0xaa &&
      loop.mismatches === 0,
    `${short.length}, ${after.length}`,
  );
  loop.push(Uint8Array.of(1, 2, 3));
  const notOk = await fails(d.transfer(0x81, 64, { shortNotOk: true }));
  loop.push(Uint8Array.of(4, 5));
  const then = await d.transfer(0x81, 64);
  check(
    "OHCI: shortNotOk fails a short transfer, and the endpoint isn't halted by it",
    notOk === "short" && same(then, [4, 5]),
    notOk,
  );
  await Promise.all(
    [1, 2, 3, 4, 5].map((n) => d.transfer(0x02, Uint8Array.of(n, n))),
  );
  check(
    "OHCI: five transfers queued at once go in order",
    loop.fifo.map((p) => p[0]).join() === "1,2,3,4,5",
    loop.fifo.map((p) => p[0]).join(),
  );
  loop.fifo.length = 0;
  await d.transfer(0x02, new Uint8Array(128), { zeroPacket: true });
  check(
    "OHCI: a whole number of packets, then a zero-length one",
    loop.fifo.length === 3 && loop.fifo[2].length === 0,
    loop.fifo.map((p) => p.length).join(),
  );
  loop.fifo.length = 0;

  // Stalls, calling off, timeouts.
  loop.stalls.add(0x81);
  const s1 = fails(d.transfer(0x81, 64));
  const s2 = d.transfer(0x81, 64).then(
    () => "ok",
    (e) => `${e.status}: ${e.message}`,
  );
  const [r1, r2] = await Promise.all([s1, s2]);
  const r3 = await fails(d.transfer(0x81, 64));
  check(
    "OHCI: a stall halts the endpoint: it fails, what was queued after it fails too, and so does what comes until it's cleared",
    r1 === "stall" && r2 === "stall: stall, before it" && r3 === "stall",
    `${r1}; ${r2}; ${r3}`,
  );
  await d.clearHalt(0x81);
  loop.push(Uint8Array.of(9));
  const cleared = await d.transfer(0x81, 64);
  check(
    "OHCI: cleared, it goes on from DATA0",
    same(cleared, [9]) && loop.mismatches === 0,
    `${loop.mismatches} toggle mismatches`,
  );
  const pending = fails(d.transfer(0x81, 64));
  await sleep(30);
  await d.cancel(0x81);
  const cancelled = await pending;
  loop.push(Uint8Array.of(7, 7));
  const afterCancel = await d.transfer(0x81, 64);
  check(
    "OHCI: a transfer called off (its ED skipped, its TDs taken off) fails, and the endpoint goes on",
    cancelled === "cancelled" &&
      same(afterCancel, [7, 7]) &&
      loop.mismatches === 0,
    cancelled,
  );
  loop.push(new Uint8Array(192));
  const partial = fails(d.transfer(0x81, 8192));
  await until(() => loop.fifo.length === 0, 1000);
  await sleep(20);
  await d.cancel(0x81);
  const partialWhy = await partial;
  loop.push(Uint8Array.of(1));
  await d.transfer(0x81, 64);
  check(
    "OHCI: one called off part way through a TD: the toggle it had reached is kept",
    partialWhy === "cancelled" && loop.mismatches === 0,
    `${partialWhy}, ${loop.mismatches} toggle mismatches`,
  );
  const late = await fails(d.transfer(0x81, 64, { ms: 50 }));
  loop.push(Uint8Array.of(2));
  const afterLate = await d.transfer(0x81, 64);
  check(
    "OHCI: a timeout, then the endpoint goes on",
    late === "timeout" && same(afterLate, [2]),
    late,
  );

  // The interrupt tree, control transfers.
  loop.intrPolls.length = 0;
  const intr = d.transfer(0x83, 8);
  await sleep(120);
  loop.intr.push(Uint8Array.of(5, 6));
  const report = await intr;
  const gaps = loop.intrPolls.slice(1).map((f, i) => f - loop.intrPolls[i]);
  check(
    "OHCI: an interrupt endpoint (bInterval 8) is polled every 8 frames, from the HCCA's tree",
    same(report, [5, 6]) && gaps.length >= 5 && gaps.every((g) => g === 8),
    gaps.join(),
  );
  const cfg = await d.getDescriptor(2, 0, 5000);
  check(
    "OHCI: a control transfer that comes short in its first data TD goes on to its status stage",
    same(cfg, loop.configs[0]),
    `${cfg.length} bytes`,
  );
  const bad = await fails(d.getDescriptor(0x42, 0, 10));
  const good = await d.getDescriptor(1, 0, 18);
  check(
    "OHCI: a stalled control transfer fails, and the default pipe goes on",
    bad === "stall" && good.length === 18,
    bad,
  );
  await d.controlOut(0x40, 1, 0, 0, Uint8Array.of(1, 2, 3, 4, 5));
  const echo = await d.controlIn(0x40, 2, 0, 0, 64);
  check(
    "OHCI: control OUT with a data stage, and IN",
    same(echo, [1, 2, 3, 4, 5]),
  );

  // Isochronous transfers.
  const now = d.frameNumber();
  const isoIn = await d.isochronous(0x84, Array(20).fill(1000));
  check(
    "OHCI: isochronous IN, 20 packets of 1000 bytes in ITDs of up to 8 frames (none across a page): a packet a frame, in order",
    isoIn.packets.length === 20 &&
      isoIn.startFrame > now &&
      isoIn.packets.every(
        (p, k) =>
          p.status === "ok" &&
          p.data.length === 1000 &&
          p.data.every((b) => b === ((isoIn.startFrame + k) & 0xff)),
      ),
    `${isoIn.startFrame} from ${now}: ${isoIn.packets.map((p) => p.status).join()}`,
  );
  const outs = Array.from({ length: 12 }, (_, k) =>
    Uint8Array.from({ length: 999 }, (_, i) => (k * 3 + i) & 0xff),
  );
  loop.isoOuts.length = 0;
  const isoOut = await d.isochronous(0x05, outs);
  check(
    "OHCI: isochronous OUT, 12 packets, each in its frame",
    loop.isoOuts.length === 12 &&
      loop.isoOuts.every(
        (x, k) => x.frame === isoOut.startFrame + k && same(x.data, outs[k]),
      ) &&
      isoOut.packets.every((p) => p.status === "ok"),
    loop.isoOuts.map((x) => `${x.frame}:${x.data.length}`).join(),
  );
  const [a1, a2] = await Promise.all([
    d.isochronous(0x84, [100, 100, 100]),
    d.isochronous(0x84, [100, 100]),
  ]);
  check(
    "OHCI: isochronous transfers as soon as possible go back to back",
    a2.startFrame === a1.startFrame + 3,
    `${a1.startFrame}, ${a2.startFrame}`,
  );
  loop.isoShort = 40;
  const shortIso = await d.isochronous(0x84, [100, 0, 100]);
  loop.isoShort = 0;
  check(
    "OHCI: short isochronous packets, and a zero-length one",
    shortIso.packets.map((p) => `${p.status}:${p.data.length}`).join() ===
      "ok:40,ok:0,ok:40",
    shortIso.packets.map((p) => `${p.status}:${p.data.length}`).join(),
  );
  const missed = await fails(
    d.isochronous(0x84, [10], { startFrame: d.frameNumber() - 5 }),
  );
  check(
    "OHCI: an isochronous transfer for a frame gone by isn't queued",
    missed === "missed",
    missed,
  );

  // Endpoints dropped and added again.
  const dropped = fails(d.transfer(0x81, 64));
  await sleep(20);
  await d.chooseConfiguration(0);
  await d.chooseConfiguration(1);
  const droppedWhy = await dropped;
  loop.push(Uint8Array.of(3, 3, 3));
  const readded = await d.transfer(0x81, 64);
  check(
    "OHCI: a configuration's endpoints dropped (what was in flight fails) and added again",
    droppedWhy === "cancelled" &&
      same(readded, [3, 3, 3]) &&
      loop.mismatches === 0,
    droppedWhy,
  );

  // A full speed hub, a low speed keyboard behind it, the HID driver.
  const hub = onBus(
    new HubModel({
      speed: "full",
      ports: 2,
      product: "FS Hub",
      selfPowered: true,
    }),
  );
  const kbd = onBus(
    new HidModel({
      speed: "low",
      product: "LS Keyboard",
      boot: 1,
      report: bootKeyboard(),
    }),
  );
  hub.plug(1, kbd);
  sim.plug(2, hub);
  await quiet("1-2.1");
  const kd = ohciDevice("1-2.1");
  check(
    "OHCI: a full speed hub, and a low speed keyboard behind it, enumerated and bound",
    (ohciDevice("1-2")?.downstream ?? null) !== null &&
      kd?.speed === "low" &&
      kd.node?.children.some((c) => c.driver !== null) === true,
    kd?.describe(),
  );
  T.input.length = 0;
  kbd.send(0, 0, 4, 0, 0, 0, 0, 0);
  kbd.send(0, 0, 0, 0, 0, 0, 0, 0);
  await until(() => keyEvents().length >= 2, 2000);
  check(
    "OHCI: its keys come through",
    keyEvents().join(" ") === "KeyA+ KeyA-",
    keyEvents().join(" "),
  );

  // Something else to interrupt for, right after its status is read: with MSI, no message says so.
  sim.msi = true;
  sim.late = 1 << 5; // FrameNumberOverflow
  loop.push(Uint8Array.of(1));
  await d.transfer(0x81, 64);
  loop.push(Uint8Array.of(2));
  const heard = await Promise.race([d.transfer(0x81, 64), sleep(500)]);
  check(
    "OHCI: with MSI, what's set as its status is acknowledged isn't the last it interrupts for",
    sim.late === 0 && heard !== undefined && same(heard, [2]),
  );

  // Suspend, resume, remote wakeup.
  await until(() => sim.ports[1].pss, 6000);
  check(
    "OHCI: an idle device's port is suspended",
    sim.ports[1].pss && sim.ports[1].suspends > 0,
  );
  loop.push(Uint8Array.of(8));
  const woken = await d.transfer(0x81, 64);
  check(
    "OHCI: and resumed when it's used",
    same(woken, [8]) && !sim.ports[1].pss,
  );
  await until(() => sim.ports[1].pss, 6000);
  const asleep = T.log.length;
  sim.wake(1);
  const woke = () => T.log.slice(asleep).some((l) => l === "usb 1-1: woke up");
  await until(woke, 1000);
  check("OHCI: a device that wakes itself up", woke() && !d.suspended);

  // Unplugged with a transfer in flight; plugged in again.
  const inFlight = fails(d.transfer(0x81, 64));
  await sleep(20);
  sim.unplug(1);
  const goneWhy = await inFlight;
  await until(() => ohciDevice("1-1") === null, 2000);
  // (Gone, or not answering: its port went first.)
  check(
    "OHCI: unplugged, what's in flight fails",
    (goneWhy === "gone" || goneWhy === "transaction") &&
      ohciDevice("1-1") === null,
    goneWhy,
  );
  const loop2 = new LoopModel({ product: "Loop 2" });
  sim.plug(1, loop2);
  await quiet("1-1");
  const d2 = ohciDevice("1-1");
  loop2.push(Uint8Array.of(6));
  const again = d2 === null ? new Uint8Array(0) : await d2.transfer(0x81, 64);
  check(
    "OHCI: plugged in again, it gets its address back",
    d2 !== null &&
      d2.product === "Loop 2" &&
      d2.address === 1 &&
      same(again, [6]),
    d2?.describe(),
  );

  // An unrecoverable error: started again, and what's on it enumerated anew.
  sim.status |= UE;
  sim.raise();
  await until(
    () => said(/^ohci 00:04\.0: unrecoverable error: starting it again$/),
    2000,
  );
  await until(
    () => ohciDevice("1-1") !== d2 && ohciDevice("1-1") !== null,
    5000,
  );
  await quiet("1-2.1");
  const d3 = ohciDevice("1-1");
  loop2.push(Uint8Array.of(4));
  const restarted =
    d3 === null ? new Uint8Array(0) : await d3.transfer(0x81, 64);
  check(
    "OHCI: an unrecoverable error: it's reset and started again, its devices enumerated anew",
    sim.resets === 2 &&
      d3 !== null &&
      d3 !== d2 &&
      same(restarted, [4]) &&
      ohciDevice("1-2.1") !== null,
    `${sim.resets} resets`,
  );
  // Its frames stop without a word: seen as something waits for them.
  sim.stuck = sim.frame();
  void d3?.cancel(0x81);
  void d3?.transfer(0x81, 64, { ms: 50 }).catch(() => {});
  check(
    "OHCI: its frames stop: it's started again, its devices enumerated anew",
    (await until(
      () => said(/^ohci 00:04\.0: its frames stopped: starting it again$/),
      3000,
    )) &&
      (await until(
        () => ohciDevice("1-1") !== d3 && ohciDevice("1-1") !== null,
        5000,
      )),
    `${sim.resets} resets`,
  );
  await quiet("1-2.1");
  check(
    "OHCI: nothing done the controller couldn't take",
    sim.violations.length === 0,
    sim.violations.slice(0, 5).join("; "),
  );
  ohci.stop();
  check(
    "OHCI: stopped, what the firmware said of its remote wakeup is as it was",
    (sim.control & (1 << 9)) !== 0 && ((sim.control >>> 6) & 3) === 0,
    sim.control.toString(16),
  );
  clearInterval(sim.timer);

  // Let go of while it starts.
  const sim2 = new FakeOhci(1);
  const node2 = new o.Device("pci", "00:05.0", "fake OHCI");
  node2.memBar = () => sim2;
  node2.pciEnable = () => {};
  const starting = new o.Ohci(node2);
  const up = starting.bringUp();
  await sleep(20);
  starting.stop();
  await up;
  check(
    "OHCI: removed while it starts, it isn't started",
    !sim2.operational && sim2.enable === 0 && sim2.resets === 0,
    starting.status(),
  );
  clearInterval(sim2.timer);
}

// --- EHCI, against a simulated controller: it walks the schedules the
// driver builds in (the shim's) DMA memory, a transfer at a time (a QH's
// qTDs up to the one that interrupts), and its ports hand low and full
// speed devices to a companion that isn't there.
{
  const at = (a) => {
    let lo = 0;
    let hi = T.dma.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const p = T.dma[mid];
      if (a < p.phys) hi = mid - 1;
      else if (a >= p.phys + p.u8.length) lo = mid + 1;
      else return [p.u8, a - p.phys];
    }
    throw new Error(`no DMA memory at ${a.toString(16)}`);
  };
  const r8 = (a) => {
    const [u8, o] = at(a);
    return u8[o];
  };
  const w8 = (a, v) => {
    const [u8, o] = at(a);
    u8[o] = v;
  };
  const r32 = (a) =>
    (r8(a) | (r8(a + 1) << 8) | (r8(a + 2) << 16) | (r8(a + 3) << 24)) >>> 0;
  const w32 = (a, v) => {
    for (let i = 0; i < 4; i++) w8(a + i, (v >>> (8 * i)) & 0xff);
  };
  const ACTIVE = 1 << 7;
  const HALTED = 1 << 6;
  const IOC = 1 << 15;
  const EPS = { full: 0, low: 1, high: 2 };

  /** Where byte `o` of a qTD's (or an overlay's) buffer is. */
  const bufAddr = (q, o) => {
    const b0 = r32(q + 0x0c);
    const pos = (b0 & 0xfff) + o;
    const page = pos >>> 12;
    const base = page === 0 ? b0 & ~0xfff : r32(q + 0x0c + 4 * page) & ~0xfff;
    return (base >>> 0) + (pos & 0xfff);
  };

  class EhciModel {
    constructor({ ports = 4, companions = 2 } = {}) {
      this.n = ports;
      this.companions = companions;
      this.cfg = new Uint8Array(256);
      const dv = new DataView(this.cfg.buffer);
      dv.setUint16(0, 0x8086, true);
      dv.setUint16(2, 0x293a, true);
      // USB Legacy Support at 68h, the BIOS owning it.
      dv.setUint32(0x68, 0x00010001, true);
      this.ports = [];
      for (let p = 0; p <= ports; p++)
        this.ports.push({ dev: null, resets: [], resumes: [], since: 0 });
      this.reset();
      this.defaultDevice = null;
      this.pending = new Map();
      this.lastFrame = 0;
      this.chains = [];
      this.caps = new Map();
      this.iaaRung = 0;
      /** Set in USBSTS right after it's next read with something in it. */
      this.late = 0;
      this.timer = setInterval(() => this.tick(), 1);
    }
    reset() {
      this.cmd = 0;
      this.sts = 1 << 12;
      this.intr = 0;
      this.cf = 0;
      this.plb = 0;
      this.async = 0;
      this.iaa = false;
      this.stuck = null;
      this.told = false;
      for (const op of this.pending?.values() ?? []) op.abandoned = true;
      this.pending?.clear();
      for (const p of this.ports) {
        p.owner = 1;
        p.pe =
          p.csc =
          p.pec =
          p.oca =
          p.occ =
          p.fpr =
          p.suspend =
          p.pr =
          p.pp =
            0;
      }
    }
    get running() {
      return (this.sts & (1 << 12)) === 0;
    }
    now() {
      return performance.now() * SPEED;
    }
    frindex() {
      return this.stuck ?? Math.floor(this.now() * 8) & 0x3fff;
    }
    /** Its PCI configuration space. */
    config() {
      const dv = new DataView(this.cfg.buffer);
      return {
        u8: (o) => this.cfg[o],
        u16: (o) => dv.getUint16(o, true),
        u32: (o) => dv.getUint32(o, true),
        w8: (o, v) => {
          this.cfg[o] = v;
          // The OS asks for it: the BIOS lets go.
          if (o === 0x6b && v & 1) setTimeout(() => (this.cfg[0x6a] &= ~1), 2);
        },
        w16: (o, v) => dv.setUint16(o, v, true),
        w32: (o, v) => {
          dv.setUint32(o, v >>> 0, true);
          if (o === 0x6c) this.smi = v >>> 0;
        },
      };
    }
    /** Its registers: capabilities, then the operational ones from 20h. */
    regs() {
      return {
        u32: (o) => this.read(o),
        w32: (o, v) => this.write(o, v >>> 0),
      };
    }
    read(o) {
      if (o === 0) return 0x01000020;
      if (o === 4)
        return this.n | (1 << 4) | (2 << 8) | (this.companions << 12);
      if (o === 8) return 0x68 << 8;
      const r = o - 0x20;
      if (r === 0x00) return this.cmd;
      if (r === 0x04) {
        const was = this.sts;
        if (was & this.intr) {
          this.sts |= this.late;
          this.late = 0;
        }
        return was;
      }
      if (r === 0x08) return this.intr;
      if (r === 0x0c) {
        // (The frames gone by are done with, as they would have been.)
        this.periodic();
        return this.frindex();
      }
      if (r === 0x14) return this.plb;
      if (r === 0x18) return this.async;
      if (r === 0x40) return this.cf;
      if (r >= 0x44 && r < 0x44 + 4 * this.n)
        return this.portsc((r - 0x40) >> 2);
      return 0;
    }
    portsc(n) {
      const p = this.ports[n];
      if (p.owner) return (p.pp << 12) | (1 << 13);
      const ccs = p.dev !== null && p.pp ? 1 : 0;
      const line =
        ccs && !p.pe ? (p.dev.speed === "low" ? 1 << 10 : 2 << 10) : 0;
      return (
        ccs |
        (p.csc << 1) |
        (p.pe << 2) |
        (p.pec << 3) |
        (p.oca << 4) |
        (p.occ << 5) |
        (p.fpr << 6) |
        (p.suspend << 7) |
        (p.pr << 8) |
        line |
        (p.pp << 12)
      );
    }
    write(o, v) {
      const r = o - 0x20;
      if (r === 0x00) {
        if (v & 2) return this.reset();
        if (v & 1) this.sts &= ~(1 << 12);
        else this.sts |= 1 << 12;
        if (v & (1 << 6) && !this.iaa) {
          this.iaa = true;
          this.iaaRung++;
        }
        this.cmd = (v & ~(1 << 6)) | (this.iaa ? 1 << 6 : 0);
      } else if (r === 0x04) {
        this.sts &= ~(v & 0x3f);
        if (!(this.sts & this.intr & 0x3f)) this.told = false;
      } else if (r === 0x08) {
        this.intr = v;
        if (!(this.sts & this.intr & 0x3f)) this.told = false;
      } else if (r === 0x14) this.plb = v;
      else if (r === 0x18) this.async = v;
      else if (r === 0x40) {
        if (v & 1 && !this.cf)
          for (const p of this.ports) {
            p.owner = 0;
            if (p.dev !== null) p.csc = 1;
          }
        if (!(v & 1)) for (const p of this.ports) p.owner = 1;
        this.cf = v & 1;
      } else if (r >= 0x44 && r < 0x44 + 4 * this.n)
        this.writePort((r - 0x40) >> 2, v);
    }
    writePort(n, v) {
      const p = this.ports[n];
      const now = this.now();
      if (v & 2) p.csc = 0;
      if (v & 8) p.pec = 0;
      if (v & 32) p.occ = 0;
      p.pp = (v >> 12) & 1;
      if (v & (1 << 13) && !p.owner) {
        p.owner = 1;
        p.pe = 0;
        p.handedOver = true;
        if (p.dev !== null) this.change(n);
        return;
      }
      if (p.owner) return;
      // (Only an enabled port is disabled by a 0 written.)
      if (!(v & 4)) p.pe = 0;
      if (v & (1 << 8) && !p.pr) {
        p.pr = 1;
        p.pe = 0;
        p.suspend = 0;
        p.since = now;
      } else if (!(v & (1 << 8)) && p.pr) {
        p.pr = 0;
        p.resets.push(now - p.since);
        if (p.dev !== null && p.dev.speed === "high") {
          p.pe = 1;
          p.dev.reset();
        }
      }
      if (v & (1 << 7) && p.pe) {
        p.suspend = 1;
        p.dev.suspended = true;
      }
      if (v & (1 << 6) && !p.fpr && p.suspend) {
        p.fpr = 1;
        p.since = now;
      } else if (!(v & (1 << 6)) && p.fpr) {
        p.fpr = 0;
        p.resumes.push(now - p.since);
        p.suspend = 0;
        if (p.dev !== null) p.dev.suspended = false;
      }
    }
    change(n) {
      this.ports[n].csc = 1;
      this.sts |= 1 << 2;
    }
    plug(n, dev) {
      dev.ehci = this;
      this.ports[n].dev = dev;
      if (!this.ports[n].owner) this.change(n);
    }
    unplug(n) {
      const p = this.ports[n];
      p.dev = null;
      p.pe = p.suspend = 0;
      // (Its disconnect gives the port back: EHCI 4.2.2.)
      if (p.owner && this.cf) p.owner = 0;
      this.change(n);
    }
    /** A device on a suspended port signals resume. */
    wake(n) {
      const p = this.ports[n];
      p.fpr = 1;
      p.since = this.now();
      this.sts |= 1 << 2;
    }
    overCurrent(n, on) {
      const p = this.ports[n];
      p.oca = on ? 1 : 0;
      p.occ = 1;
      if (on) p.pe = p.pp = 0;
      this.sts |= 1 << 2;
    }
    hostSystemError() {
      this.sts |= (1 << 4) | (1 << 12);
    }
    /** The device answering at `addr`, and the TT a low or full speed one is behind (its high speed hub's address, and the port). */
    find(addr) {
      const walk = (m, tt) => {
        if (m === null) return null;
        if (
          (addr === 0 && m === this.defaultDevice) ||
          (addr !== 0 && m.address === addr)
        )
          return { m, tt };
        if (!m.ports) return null;
        for (let i = 1; i < m.ports.length; i++) {
          const f = walk(
            m.ports[i].child,
            m.speed === "high" ? { hub: m.address, port: i } : tt,
          );
          if (f) return f;
        }
        return null;
      };
      for (const p of this.ports.slice(1))
        if (!p.owner && p.pe && p.dev) {
          const f = walk(p.dev, null);
          if (f) return f;
        }
      return null;
    }
    tick() {
      if (!this.running) return;
      const reach = new Set();
      // The asynchronous schedule, round from where it's pointed.
      for (let q = this.async & ~0x1f, i = 0; i < 64; i++) {
        if (reach.has(q)) break;
        reach.add(q);
        this.qh(q, false);
        q = (r32(q) & ~0x1f) >>> 0;
      }
      for (const a of this.periodic()) reach.add(a);
      // A doorbell: what's off the schedules is let go of.
      if (this.iaa) {
        this.iaa = false;
        this.cmd &= ~(1 << 6);
        this.sts |= 1 << 5;
      }
      for (const [a, op] of this.pending)
        if (!reach.has(a)) {
          op.abandoned = true;
          this.pending.delete(a);
        }
      this.interrupt();
    }
    /** The periodic schedule, up to now: what's in it. */
    periodic() {
      // Each frame since the last look (that one again, for an iTD's
      // microframes still to come then); and what's in any frame.
      const reach = new Set();
      if (!this.running) return reach;
      for (let f = 0; f < 1024; f++)
        for (let link = r32((this.plb >>> 0) + 4 * f); !(link & 1);) {
          const a = (link & ~0x1f) >>> 0;
          if (reach.has(a)) break;
          reach.add(a);
          link = r32(a);
        }
      const frame = Math.floor(this.now());
      const from = Math.max(this.lastFrame, frame - 1023);
      for (let f = from; f <= frame; f++) {
        let link = r32((this.plb >>> 0) + 4 * (f & 1023));
        for (let i = 0; i < 256 && !(link & 1); i++) {
          const a = (link & ~0x1f) >>> 0;
          const type = (link >> 1) & 3;
          if (type === 0) this.itd(a, f);
          else if (type === 2) this.sitd(a, f);
          else if (r32(a + 8) & 0xff) this.qh(a, true);
          link = r32(a);
        }
      }
      this.lastFrame = frame;
      return reach;
    }
    /** A message (MSI), as there's something to interrupt for: no more while there is. */
    interrupt() {
      if (this.told || !(this.sts & this.intr & 0x3f)) return;
      this.told = true;
      for (const { dev, h } of T.irqs) if (dev === this.pciDev) h(0);
    }
    /** A QH: its overlay taken on to the next qTD if it's done with its own, and the transfer from there run. */
    qh(a, periodic) {
      if (this.pending.has(a)) return;
      const tok = r32(a + 0x18);
      if (tok & HALTED) return;
      if (!(tok & ACTIVE)) {
        const alt = r32(a + 0x14);
        const next = r32(a + 0x10);
        const ptr = (tok >>> 16) & 0x7fff && !(alt & 1) ? alt : next;
        if (ptr & 1) return;
        const t = (ptr & ~0x1f) >>> 0;
        if (!(r32(t + 8) & ACTIVE)) return;
        w32(a + 0x0c, t);
        for (let i = 0; i < 8; i++) w32(a + 0x10 + 4 * i, r32(t + 4 * i));
        // (Bulk and interrupt QHs keep their own toggle.)
        if ((r32(a + 4) & (1 << 14)) === 0)
          w32(a + 0x18, (r32(a + 0x18) & 0x7fffffff) | (tok & 0x80000000));
      }
      this.run(a, (r32(a + 0x0c) & ~0x1f) >>> 0, periodic);
    }
    run(a, first, periodic) {
      const ch = r32(a + 4);
      const caps = r32(a + 8);
      const addr = ch & 0x7f;
      const ep = (ch >> 8) & 0xf;
      const qtds = [];
      for (let q = first; ;) {
        const t = r32(q + 8);
        if (!(t & ACTIVE)) break;
        qtds.push(q);
        if (t & IOC) break;
        const n = r32(q);
        if (n & 1) break;
        q = (n & ~0x1f) >>> 0;
      }
      if (qtds.length === 0) return;
      const found = this.find(addr);
      const answers =
        found !== null &&
        ((ch >> 12) & 3) === EPS[found.m.speed] &&
        (found.m.speed === "high" ||
          (found.tt !== null &&
            ((caps >> 16) & 0x7f) === found.tt.hub &&
            ((caps >> 23) & 0x7f) === found.tt.port)) &&
        (!periodic || (caps & 0xff) !== 0);
      this.caps.set(`${addr}:${ep}`, caps >>> 0);
      const pidOf = (q) => (r32(q + 8) >> 8) & 3;
      const len = (q) => (r32(q + 8) >>> 16) & 0x7fff;
      const read = (q) => {
        const out = new Uint8Array(len(q));
        for (let i = 0; i < out.length; i++) out[i] = r8(bufAddr(q, i));
        return out;
      };
      this.chains.push({ addr, ep, qtds: qtds.length });
      const control = pidOf(qtds[0]) === 2;
      const op = { abandoned: false };
      const finish = (data, error) => {
        if (op.abandoned) return;
        this.pending.delete(a);
        if (data === null && error === null) return; // (a NAK: tried again later)
        if (error !== null) {
          // (A stall leaves the tries that are left; `retried`: one went wrong, and the next well, before it.)
          const bits =
            error.status === "babble"
              ? 1 << 4
              : error.status === "stall" && !found.m.retried
                ? 0
                : 1 << 3;
          const q = qtds[0];
          const tries = error.status === "stall" ? 0 : 3 << 10;
          const t = (r32(q + 8) & ~(ACTIVE | tries)) | HALTED | bits;
          w32(q + 8, t);
          w32(a + 0x0c, q);
          w32(a + 0x18, t);
          this.sts |= 1 << 1;
          this.interrupt();
          return;
        }
        // What came, across the data stage's qTDs: a short one ends it (the next goes by its alternate link).
        let left = data.length;
        let off = 0;
        let last = qtds[0];
        if (control) w32(last + 8, r32(last + 8) & ~(ACTIVE | (0x7fff << 16)));
        for (const q of control ? qtds.slice(1, -1) : qtds) {
          const n = len(q);
          const take = Math.min(n, left);
          if (pidOf(q) === 1)
            for (let i = 0; i < take; i++) w8(bufAddr(q, i), data[off + i]);
          off += take;
          left -= take;
          w32(
            q + 8,
            (r32(q + 8) & ~(ACTIVE | (0x7fff << 16))) | ((n - take) << 16),
          );
          last = q;
          if (take < n) break;
        }
        if (control) {
          last = qtds[qtds.length - 1];
          w32(last + 8, r32(last + 8) & ~ACTIVE);
        }
        w32(a + 0x0c, last);
        for (let i = 0; i < 8; i++) w32(a + 0x10 + 4 * i, r32(last + 4 * i));
        this.sts |= 1;
        this.interrupt();
      };
      // (Settled later, never inside the register access that got here.)
      this.pending.set(a, op);
      if (!answers) {
        const why = new k.UsbError("transaction", "nobody answers");
        void Promise.resolve().then(() => finish(null, why));
        return;
      }
      const dev = found.m;
      let p;
      if (control) {
        const s = read(qtds[0]);
        const setup = {
          requestType: s[0],
          request: s[1],
          value: s[2] | (s[3] << 8),
          index: s[4] | (s[5] << 8),
          length: s[6] | (s[7] << 8),
        };
        const out = new Uint8Array(setup.length);
        let o = 0;
        for (const q of qtds.slice(1, -1)) {
          if (pidOf(q) === 0) out.set(read(q), o);
          o += len(q);
        }
        const dirIn = (setup.requestType & 0x80) !== 0;
        if (setup.requestType === 0 && setup.request === 5) {
          dev.address = setup.value;
          p = Promise.resolve(new Uint8Array(0));
        } else
          p = dev
            .control(setup, dirIn ? undefined : out)
            .then((x) => (dirIn ? x : new Uint8Array(0)));
      } else {
        const total = qtds.reduce((n, q) => n + len(q), 0);
        if (pidOf(qtds[0]) === 1) p = dev.transfer(0x80 | ep, total, {});
        else {
          const all = new Uint8Array(total);
          qtds.reduce((o, q) => (all.set(read(q), o), o + len(q)), 0);
          p = dev.transfer(ep, all, {}).then((x) => (x === null ? null : all));
        }
      }
      Promise.resolve(p).then(
        (x) => finish(x ?? null, null),
        (x) =>
          finish(
            null,
            x instanceof k.UsbError ? x : new k.UsbError("error", String(x)),
          ),
      );
    }
    /** An iTD in frame `f`: its transactions whose microframes have come. */
    itd(a, f) {
      const p0 = r32(a + 0x24);
      const p1 = r32(a + 0x28);
      const found = this.find(p0 & 0x7f);
      const ep = (p0 >> 8) & 0xf;
      const dirIn = (p1 & (1 << 11)) !== 0;
      const uframe = Math.floor(this.now() * 8) & 7;
      for (let s = 0; s < 8; s++) {
        const tr = r32(a + 4 + 4 * s);
        if (!(tr & (1 << 31))) continue;
        if (f === Math.floor(this.now()) && s > uframe) continue;
        const n = (tr >>> 16) & 0xfff;
        const pg = (tr >> 12) & 7;
        const addr = ((r32(a + 0x24 + 4 * pg) & ~0xfff) >>> 0) + (tr & 0xfff);
        let got = n;
        if (found === null) got = 0;
        else if (dirIn) {
          const x = found.m.isoIn(0x80 | ep, n, f);
          got = x.length;
          for (let i = 0; i < got; i++) w8(addr + i, x[i]);
        } else {
          const x = new Uint8Array(n);
          for (let i = 0; i < n; i++) x[i] = r8(addr + i);
          found.m.isoOut(ep, x, f);
        }
        w32(
          a + 4 + 4 * s,
          ((tr & 0x7fff) | (got << 16) | (found === null ? 1 << 28 : 0)) >>> 0,
        );
        if (tr & IOC) this.sts |= 1;
      }
    }
    /** An siTD in frame `f`, through the TT it names. */
    sitd(a, f) {
      const st = r32(a + 0x0c);
      if (!(st & ACTIVE)) return;
      const e = r32(a + 4);
      const found = this.find(e & 0x7f);
      const dirIn = (e & (1 << 31)) !== 0;
      const n = (st >>> 16) & 0x3ff;
      const addr = r32(a + 0x10) >>> 0;
      const ok =
        found !== null &&
        found.tt !== null &&
        found.tt.hub === ((e >> 16) & 0x7f) &&
        found.tt.port === ((e >> 24) & 0x7f) &&
        (r32(a + 8) & 0xff) !== 0;
      let got = n;
      if (!ok) got = 0;
      else if (dirIn) {
        const x = found.m.isoIn(0x80 | ((e >> 8) & 0xf), n, f);
        got = x.length;
        for (let i = 0; i < got; i++) w8(addr + i, x[i]);
      } else {
        const x = new Uint8Array(n);
        for (let i = 0; i < n; i++) x[i] = r8(addr + i);
        found.m.isoOut((e >> 8) & 0xf, x, f);
      }
      w32(
        a + 0x0c,
        ((st & ~0xff & ~(0x3ff << 16)) |
          ((n - got) << 16) |
          (ok ? 0 : 1 << 6)) >>>
          0,
      );
      if (st & (1 << 31)) this.sts |= 1;
    }
    stop() {
      clearInterval(this.timer);
    }
  }

  // Devices answer at address 0 after a reset.
  const reset0 = Model.prototype.reset;
  Model.prototype.reset = function () {
    reset0.call(this);
    if (this.ehci) {
      this.address = 0;
      this.ehci.defaultDevice = this;
    }
  };

  /**
   * A vendor's device: bulk 81h and 02h, interrupt 83h, and (high speed)
   * isochronous 84h IN every microframe and 05h OUT every frame, or (full
   * speed) 86h IN, 192 bytes a frame.
   */
  class Gadget extends Model {
    constructor(o = {}) {
      const high = (o.speed ?? "high") === "high";
      super({
        ...o,
        config: {
          interfaces: [
            {
              number: 0,
              cls: 0xff,
              endpoints: [
                { addr: 0x81, type: 2, mps: high ? 512 : 64 },
                { addr: 0x02, type: 2, mps: high ? 512 : 64 },
                { addr: 0x83, type: 3, mps: 8, interval: high ? 4 : 1 },
                ...(high
                  ? [
                      { addr: 0x84, type: 1, mps: 1024, interval: 1 },
                      { addr: 0x05, type: 1, mps: 512, interval: 4 },
                    ]
                  : [{ addr: 0x86, type: 1, mps: 192, interval: 1 }]),
              ],
            },
          ],
          attributes: 0xa0,
        },
      });
      this.counter = 0;
      this.sink = [];
      this.isoSink = [];
      this.reports = [];
      this.stallNext = false;
      this.hang = false;
      this.shortTo = null;
    }
    async transfer(ep, data) {
      if (this.hang) return new Promise(() => {});
      if (this.stallNext) {
        this.stallNext = false;
        throw stall();
      }
      if (ep === 0x81) {
        const n = Math.min(this.shortTo ?? data, data);
        const c = ++this.counter;
        return Uint8Array.from({ length: n }, (_, i) => (c + i) & 0xff);
      }
      if (ep === 0x02) {
        this.sink.push(data.slice());
        return new Uint8Array(0);
      }
      if (ep === 0x83) return this.reports.length ? this.reports.shift() : null;
      throw stall();
    }
    isoIn(ep, n, f) {
      return new Uint8Array(n).fill((f + ep) & 0xff);
    }
    isoOut(ep, x) {
      this.isoSink.push(x);
    }
  }

  const em = new EhciModel({ ports: 4, companions: 2 });
  const edev = new k.Device("pci", "00:1d.7", "simulated EHCI");
  edev.pci = {
    segment: 0,
    bus: 0,
    device: 0x1d,
    fn: 7,
    vendorId: 0x8086,
    deviceId: 0x293a,
    revision: 3,
    config: em.config(),
  };
  edev.pciEnable = () => {};
  edev.memBar = () => em.regs();
  em.pciDev = edev;
  k.addDevice(k.root, edev);
  const gadget = new Gadget({ product: "Gadget", vid: 0x1209, pid: 1 });
  em.plug(1, gadget);
  const e = new k.Ehci(edev);
  await e.bringUp();
  check(
    "EHCI: taken from the BIOS (OS owned, the BIOS let go, SMIs off)",
    (em.cfg[0x6b] & 1) === 1 &&
      (em.cfg[0x6a] & 1) === 0 &&
      em.smi === 0xe0000000,
  );
  check(
    "it runs both schedules, its ports its own (CONFIGFLAG) and powered",
    em.running &&
      (em.cmd & 0x31) === 0x31 &&
      em.cf === 1 &&
      em.ports.slice(1).every((p) => p.pp && !p.owner),
    `${em.running} ${em.cmd.toString(16)} ${em.cf} ${em.ports
      .slice(1)
      .map((p) => `${p.pp}/${p.owner}`)
      .join(" ")}`,
  );
  let frames = true;
  for (let f = 0; f < 1024; f++)
    if ((r32(em.plb + 4 * f) & 7) !== 2) frames = false;
  check(
    "every frame leads to the interrupt tree; the asynchronous schedule starts at the head of the reclamation list",
    frames &&
      (r32(em.async + 4) & (1 << 15)) !== 0 &&
      (r32(em.async + 0x18) & HALTED) !== 0,
  );
  await settled();
  let d = device("2-1");
  check(
    "a high speed device on root port 1, enumerated through SET_ADDRESS and the default pipe's QH",
    d !== null &&
      d.speed === "high" &&
      d.address > 0 &&
      gadget.address === d.address,
    T.log.slice(-4).join(" | "),
  );
  // (Durations are the host's time, ten times fast, whose timers may fire a
  // little early: their bounds are loose.)
  check(
    "its port was reset for 50 ms (USB 2.0 7.1.7.5)",
    em.ports[1].resets.length >= 1 &&
      em.ports[1].resets.every((t) => t >= 35 && t < 500),
    JSON.stringify(em.ports[1].resets),
  );
  check(
    "its QH was given the address off the schedule (the async advance doorbell)",
    em.iaaRung >= 1,
  );

  if (d !== null) {
    const a = await d.transfer(0x81, 1024);
    check(
      "a bulk IN transfer",
      a.length === 1024 &&
        a[0] === (gadget.counter & 0xff) &&
        a[1023] === ((gadget.counter + 1023) & 0xff),
    );
    gadget.shortTo = 100;
    const s = await d.transfer(0x81, 4096);
    gadget.shortTo = null;
    const after = await d.transfer(0x81, 512);
    check("a short one ends at what came", s.length === 100);
    check(
      "and the next goes on from there (the alternate link, to the spare)",
      after.length === 512,
    );
    const big = Uint8Array.from({ length: 70000 }, (_, i) => (i * 7) & 0xff);
    await d.transfer(0x02, big);
    const got = gadget.sink.at(-1);
    check(
      "70000 bytes OUT, in qTDs of up to five pages",
      got !== undefined &&
        got.length === 70000 &&
        got.every((b, i) => b === big[i]) &&
        em.chains.at(-1).qtds === 4,
      `${got?.length} bytes, ${em.chains.at(-1).qtds} qTDs`,
    );
    const bigIn = await d.transfer(0x81, 70000);
    check(
      "and 70000 IN",
      bigIn.length === 70000 &&
        bigIn[69999] === ((gadget.counter + 69999) & 0xff),
    );
    await d.transfer(0x02, new Uint8Array(1024), { zeroPacket: true });
    check(
      "a zero-length packet after a whole number of them",
      em.chains.at(-1).qtds === 2,
    );
    const before = gadget.counter;
    const three = await Promise.all([
      d.transfer(0x81, 512),
      d.transfer(0x81, 512),
      d.transfer(0x81, 512),
    ]);
    check(
      "three queued at once, done in order",
      three.map((x) => x[0]).join() ===
        [1, 2, 3].map((n) => (before + n) & 0xff).join(),
    );
    gadget.stallNext = true;
    const [st, behind] = await Promise.all([
      d.transfer(0x81, 512).catch((x) => x),
      d.transfer(0x81, 512).catch((x) => x),
    ]);
    check(
      "a stall fails the transfer",
      st instanceof k.UsbError && st.status === "stall",
    );
    check(
      "and what was queued after it",
      behind instanceof k.UsbError && /before it/.test(behind.message),
      behind?.message,
    );
    const halted = await d.transfer(0x81, 512).catch((x) => x);
    check(
      "nothing goes until it's cleared",
      halted instanceof k.UsbError && halted.status === "stall",
    );
    await d.clearHalt(0x81);
    check("cleared, it goes on", (await d.transfer(0x81, 64)).length === 64);
    gadget.stallNext = gadget.retried = true;
    const retried = await d.transfer(0x81, 512).catch((x) => x);
    gadget.retried = false;
    check(
      "a stall after an error a retry got over is a stall",
      retried.status === "stall",
      retried.message,
    );
    await d.clearHalt(0x81);
    // It stalls as it's being cleared, on its way off the schedule.
    {
      const own = gadget.transfer;
      let fail;
      gadget.transfer = () => new Promise((_, no) => (fail = no));
      const x = d.transfer(0x81, 64).catch((err) => err.status);
      await until(() => fail !== undefined);
      const cleared = d.hc.resetEndpoint(0x81);
      for (let i = 0; i < 20; i++) await Promise.resolve();
      fail(stall());
      delete gadget.transfer;
      await cleared;
      const was = await x;
      const then = await d.transfer(0x81, 64).catch((err) => err);
      check(
        "an endpoint that halts while it's cleared is cleared",
        gadget.transfer === own && was === "stall" && then.length === 64,
        `${was}, ${then.message}`,
      );
    }
    // Another bit set right after the status is read: no message says so.
    em.late = 1 << 1;
    await d.transfer(0x81, 64);
    const heard = await Promise.race([d.transfer(0x81, 64), sleep(500)]);
    check(
      "with MSI, what's set as its status is acknowledged isn't the last it interrupts for",
      em.late === 0 && heard?.length === 64,
    );
    gadget.hang = true;
    const rung = em.iaaRung;
    const late = await d.transfer(0x81, 512, { ms: 100 }).catch((x) => x);
    check(
      "a transfer that doesn't end is called off, its QH off the schedule meanwhile, for two rounds of the doorbell",
      late instanceof k.UsbError &&
        late.status === "timeout" &&
        em.iaaRung >= rung + 2,
      `${late?.message}, ${em.iaaRung - rung} doorbells`,
    );
    gadget.hang = false;
    check(
      "and the endpoint goes on after",
      (await d.transfer(0x81, 32)).length === 32,
    );
    gadget.hang = true;
    const c = d.transfer(0x81, 512).catch((x) => x);
    await sleep(20);
    await d.cancel(0x81);
    const cancelled = await c;
    gadget.hang = false;
    check(
      "cancel()",
      cancelled instanceof k.UsbError && cancelled.status === "cancelled",
    );
    gadget.reports.push(Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8));
    const r = await d.transfer(0x83, 8, { ms: 1000 }).catch((x) => x);
    const icaps = em.caps.get(`${d.address}:3`) ?? 0;
    check(
      "an interrupt transfer, from a QH in the periodic schedule (its S-mask a microframe a frame)",
      r instanceof Uint8Array &&
        r[7] === 8 &&
        [1, 2, 4, 8, 16, 32, 64, 128].includes(icaps & 0xff),
      `${r}, caps ${icaps.toString(16)}`,
    );
    const iso = await d.isochronous(0x84, Array(16).fill(1024)).catch((x) => x);
    check(
      "16 high speed isochronous packets IN, 8 an iTD (every microframe)",
      iso.packets?.length === 16 &&
        iso.packets.every((p) => p.status === "ok" && p.data.length === 1024) &&
        iso.packets[0].data[0] === ((iso.startFrame + 0x84) & 0xff) &&
        iso.packets[15].data[0] === ((iso.startFrame + 1 + 0x84) & 0xff),
      iso.message ?? JSON.stringify(iso.packets?.map((p) => p.status)),
    );
    const out = await d
      .isochronous(
        0x05,
        [1, 2, 3].map((n) => new Uint8Array(512).fill(n)),
      )
      .catch((x) => x);
    check(
      "3 OUT, a frame each",
      out.packets?.every((p) => p.status === "ok") &&
        gadget.isoSink.map((x) => x[0]).join() === "1,2,3",
      out.message,
    );
    const now = d.frameNumber();
    const far = d
      .isochronous(0x84, [1024], { startFrame: now + 500 })
      .catch((x) => x);
    await sleep(5);
    await d.cancel(0x84);
    const off = await far;
    check(
      "one called off before its frame comes, and taken out of the frame list",
      off instanceof k.UsbError &&
        off.status === "cancelled" &&
        (r32(em.plb + 4 * ((now + 500) % 1024)) & 7) === 2,
      off?.message,
    );
  }

  // Low and full speed devices on root ports are the companion's.
  em.plug(2, new Gadget({ speed: "low", product: "Low" }));
  em.plug(4, new Gadget({ speed: "full", product: "Full" }));
  // (Hand-overs print nothing: settled() can't tell they're done.)
  await until(() => em.ports[2].owner === 1 && em.ports[4].owner === 1);
  await settled();
  check(
    "a low speed device (K on the lines) is handed to the companion without a reset",
    em.ports[2].owner === 1 &&
      em.ports[2].handedOver &&
      em.ports[2].resets.length === 0 &&
      device("2-2") === null,
  );
  check(
    "a full speed one after its reset, which left the port disabled",
    em.ports[4].owner === 1 &&
      em.ports[4].resets.length === 1 &&
      device("2-4") === null,
    `owner ${em.ports[4].owner}, ${em.ports[4].resets.length} resets`,
  );
  em.unplug(4);
  await settled();
  check("its disconnect gives the port back", em.ports[4].owner === 0);

  // A high speed hub, and a full speed device behind it: split transactions through its TT.
  const hub = new HubModel({
    speed: "high",
    ports: 4,
    multiTT: true,
    selfPowered: true,
    product: "EHCI Hub",
  });
  const fs = new Gadget({
    speed: "full",
    product: "FS Gadget",
    vid: 0x1209,
    pid: 2,
  });
  fs.ehci = em;
  em.plug(3, hub);
  await settled();
  hub.plug(2, fs);
  await until(() => device("2-3.2") !== null, 5000);
  await settled();
  const fd = device("2-3.2");
  check(
    "a full speed device behind a high speed hub, enumerated by split transactions (its QHs name the hub and port)",
    fd !== null && fd.speed === "full" && fs.address === fd.address,
    T.log.slice(-4).join(" | "),
  );
  if (fd !== null) {
    const b = await fd.transfer(0x81, 64).catch((x) => x);
    check(
      "a bulk transfer through the TT",
      b instanceof Uint8Array && b.length === 64,
    );
    fs.reports.push(Uint8Array.of(9, 9));
    const i = await fd.transfer(0x83, 8, { ms: 1000 }).catch((x) => x);
    const caps = em.caps.get(`${fd.address}:3`) ?? 0;
    const smask = caps & 0xff;
    const cmask = (caps >> 8) & 0xff;
    check(
      "an interrupt one: a start-split in the first four microframes, all its complete-splits from two later in the frame",
      i instanceof Uint8Array &&
        i.length === 2 &&
        smask === 0x08 &&
        cmask === 0xe0,
      `${i}, S-mask ${smask.toString(16)}, C-mask ${cmask.toString(16)}`,
    );
    const iso = await fd
      .isochronous(0x86, [192, 192, 192, 192])
      .catch((x) => x);
    check(
      "full speed isochronous packets, as siTDs through the TT",
      iso.packets?.length === 4 &&
        iso.packets.every((p) => p.status === "ok" && p.data.length === 192),
      iso.message ?? JSON.stringify(iso.packets?.map((p) => p.status)),
    );

    // What's taken off the schedule within a split transaction, which the TT has: CLEAR_TT_BUFFER, once.
    const clears = () =>
      hub.requests
        .filter((r) => r.request === 8 || r.request === 9)
        .map((r) => `${r.request} ${r.index} ${r.value.toString(16)}`)
        .join();
    const bulk = `8 2 ${(1 | (fd.address << 4) | (2 << 11) | (1 << 15)).toString(16)}`;
    fs.hang = true;
    hub.requests.length = 0;
    const off = fd.transfer(0x81, 64).catch((x) => x.status);
    await sleep(20);
    await fd.cancel(0x81);
    check(
      "a bulk transfer called off within a split transaction: its TT's buffer is cleared",
      (await off) === "cancelled" && clears() === bulk,
      clears(),
    );
    hub.requests.length = 0;
    const slow = fd.transfer(0x81, 64, { ms: 50 }).catch((x) => x.status);
    check(
      "and once for one that timed out",
      (await slow) === "timeout" && (await sleep(100), clears() === bulk),
      clears(),
    );
    hub.requests.length = 0;
    const irq = fd.transfer(0x83, 8).catch((x) => x.status);
    await sleep(20);
    await fd.cancel(0x83);
    check(
      "not for an interrupt endpoint",
      (await irq) === "cancelled" && clears() === "",
      clears(),
    );
    fs.hang = false;
    const goes = await fd.transfer(0x81, 64).catch((x) => x);
    check("the endpoint goes on after", goes.length === 64, goes.message);
  }

  // Its endpoints configured anew as it's released.
  {
    const x = device("2-1").hc;
    const [bulkIn] = [...x.endpoints.values()].map((q) => q.info);
    const anew = x
      .configure([{ ...bulkIn, maxPacket: 256 }])
      .catch((err) => err.status);
    const gone = x.release();
    check(
      "a device released as its endpoints are configured gets none",
      (await anew) === "gone" &&
        (await gone, !e.asyncQueues.some((q) => q.device === x)),
      String(await anew),
    );
    em.unplug(1);
    await settled();
    em.plug(1, gadget);
    await until(() => device("2-1") !== null, 4000);
    await settled();
  }
  d = device("2-1");

  // Suspend, resume, a remote wakeup; an over-current.
  await until(() => em.ports[1].suspend === 1, 4000);
  check(
    "a device no driver has is suspended (its port's Suspend)",
    em.ports[1].suspend === 1 && d?.suspended === true,
  );
  const x = await d?.transfer(0x81, 16).catch((err) => err);
  check(
    "talking to it resumes it: 20 ms of resume signalling",
    x instanceof Uint8Array &&
      em.ports[1].suspend === 0 &&
      em.ports[1].resumes.at(-1) >= 10,
    JSON.stringify(em.ports[1].resumes),
  );
  await until(() => em.ports[1].suspend === 1, 4000);
  em.wake(1);
  await until(() => logged(/usb 2-1: woke up/), 1000);
  check(
    "its remote wakeup is ended after 20 ms, and seen",
    em.ports[1].suspend === 0 &&
      em.ports[1].resumes.at(-1) >= 10 &&
      logged(/usb 2-1: woke up/),
    JSON.stringify(em.ports[1].resumes),
  );
  em.overCurrent(4, true);
  await until(() => logged(/ehci 00:1d\.7: port 4: over-current$/), 500);
  em.overCurrent(4, false);
  await until(() => em.ports[4].pp === 1, 1000);
  check(
    "an over-current is said, and the port gets its power back after",
    logged(/port 4: over-current$/) && em.ports[4].pp === 1,
  );

  // Between two qTDs of a transfer as another of its queue is called off: it goes on with the second.
  {
    const x = device("2-1");
    gadget.hang = true;
    const long = x.transfer(0x81, 30000).catch((err) => err.status);
    const other = x.transfer(0x81, 64).catch((err) => err.status);
    await sleep(20);
    const q = x.hc.endpoints.get(0x81);
    const [t0, t1] = q.list;
    const [first, second] = t0.qtds.map((y) => y.mem);
    first.w32(8, first.r32(8) & 0x8000ff7f); // retired, all of it moved
    q.qh.w32(0x0c, first.phys);
    q.qh.w32(0x18, 0x80000000); // the overlay as it was left: the next is DATA1
    await q.callOff([t1], new k.UsbError("cancelled", "called off"));
    check(
      "a queue taken up between two qTDs of a transfer goes on with the second",
      (await other) === "cancelled" &&
        second !== undefined &&
        q.qh.r32(0x10) === second.phys &&
        q.qh.r32(0x18) === 0x80000000,
      `${q.qh.r32(0x10).toString(16)}, not ${second?.phys.toString(16)}`,
    );
    await x.cancel(0x81);
    await long;
    gadget.hang = false;
  }

  // Its frames stop without a word, as an isochronous transfer waits for them.
  {
    const x = device("2-1");
    em.stuck = em.frindex();
    const iso = x.isochronous(0x84, [100, 100]).catch((err) => err.status);
    check(
      "its frames stop: it's started again, and what waited for them fails",
      (await until(
        () => logged(/ehci 00:1d\.7: its frames stopped: starting it again/),
        3000,
      )) && (await iso) === "gone",
      T.log.slice(-4).join(" | "),
    );
    await until(() => device("2-3.2") !== null, 8000);
    await settled();
  }

  // A host system error: reset, started again, enumerated again.
  em.hostSystemError();
  em.interrupt();
  await until(() => device("2-3.2") !== null, 8000);
  await settled();
  check(
    "a host system error starts it again, and its devices come back",
    logged(/ehci 00:1d\.7: host system error: starting it again/) &&
      device("2-1") !== null &&
      device("2-3.2") !== null,
    T.log.slice(-4).join(" | "),
  );
  // One while a port is being reset: what the reset came to isn't in the port's register any more.
  em.unplug(1);
  await settled();
  em.ports[1].handedOver = false;
  em.plug(1, gadget);
  await until(() => em.ports[1].pr === 1, 2000);
  em.hostSystemError();
  em.interrupt();
  await until(() => device("2-1") !== null, 8000);
  await settled();
  check(
    "started again while a port is reset, it keeps the high speed device on it",
    !em.ports[1].handedOver && device("2-1")?.speed === "high",
    T.log.slice(-4).join(" | "),
  );
  e.stop();
  check(
    "stopped, its ports go back to the companions",
    em.cf === 0 &&
      em.ports.slice(1).every((p) => p.owner) &&
      device("2-1") === null,
  );
  em.stop();

  // Let go of while it starts.
  {
    const em2 = new EhciModel();
    const dev = new k.Device("pci", "00:1c.7", "EHCI starting");
    dev.pci = { ...edev.pci, device: 0x1c, config: em2.config() };
    dev.pciEnable = () => {};
    dev.memBar = () => em2.regs();
    const c = new k.Ehci(dev);
    const up = c.bringUp();
    c.stop();
    await up;
    check(
      "removed while it starts, it isn't started",
      !em2.running && em2.intr === 0 && em2.cf === 0,
      c.status(),
    );
    em2.stop();
  }

  // A companion controller waits for its slot's EHCI controller, when agent 0 says there's one.
  const fn = (device, f, progIf) => ({
    segment: 0,
    bus: 0,
    device,
    fn: f,
    vendorId: 0x8086,
    deviceId: 0x2934,
    revision: 3,
    classCode: 0x0c,
    subclass: 0x03,
    progIf,
  });
  T.pciFunctions = [fn(0x1a, 0, 0), fn(0x1a, 7, 0x20), fn(0x1b, 0, 0)];
  const companion = (dev, f) => {
    const c = new k.Device("pci", `00:${dev.toString(16)}.${f}`, "companion");
    c.pci = { segment: 0, bus: 0, device: dev, fn: f };
    return c;
  };
  let waited = false;
  const w = k.ehciFirst(companion(0x1a, 0)).then(() => (waited = true));
  let alone = false;
  await k.ehciFirst(companion(0x1b, 0)).then(() => (alone = true));
  await sleep(50);
  check("a companion whose slot has no EHCI controller goes on at once", alone);
  check("one whose slot has one waits for it", !waited);
  const ehci2 = new k.Device("pci", "00:1a.7", "EHCI");
  ehci2.pci = { ...fn(0x1a, 7, 0x20), config: null };
  const declined = k.ehciDriver.probe(ehci2);
  await w;
  check(
    "until it's started or (here: no interrupts) declined",
    declined === null && waited,
  );
  T.pciFunctions = null;
}

// --- xHCI (usb/xhci.ts), against a simulated controller: its registers,
// the command ring, device contexts, transfer rings and event ring in (the
// shim's) DMA memory, and root ports, a USB 2.0 and a USB 3 one a pair. It
// can hang on commands, lose isochronous packets with and without a word,
// and notes what the driver may not do (`wrong`).
{
  const at = (a) => {
    let lo = 0;
    let hi = T.dma.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const p = T.dma[mid];
      if (a < p.phys) hi = mid - 1;
      else if (a >= p.phys + p.u8.length) lo = mid + 1;
      else return [p.u8, a - p.phys];
    }
    throw new Error(`no DMA memory at ${a.toString(16)}`);
  };
  const r32 = (a) => {
    const [u8, o] = at(a);
    return new DataView(u8.buffer, u8.byteOffset + o, 4).getUint32(0, true);
  };
  const w32 = (a, v) => {
    const [u8, o] = at(a);
    new DataView(u8.buffer, u8.byteOffset + o, 4).setUint32(0, v >>> 0, true);
  };
  const r64 = (a) => r32(a + 4) * 2 ** 32 + r32(a);
  const w64 = (a, v) => {
    w32(a, v % 2 ** 32);
    w32(a + 4, Math.floor(v / 2 ** 32));
  };
  const get = (a, n) => {
    const out = new Uint8Array(n);
    for (let i = 0; i < n;) {
      const [u8, o] = at(a + i);
      const m = Math.min(n - i, u8.length - o);
      out.set(u8.subarray(o, o + m), i);
      i += m;
    }
    return out;
  };
  const put = (a, x) => {
    for (let i = 0; i < x.length;) {
      const [u8, o] = at(a + i);
      const m = Math.min(x.length - i, u8.length - o);
      u8.set(x.subarray(i, i + m), o);
      i += m;
    }
  };

  // TRB types, endpoint states, link states.
  const NORMAL = 1;
  const SETUP = 2;
  const DATA = 3;
  const STATUS = 4;
  const ISOCH = 5;
  const LINK = 6;
  const RESET_EP = 14;
  const STOP_EP = 15;
  const RUNNING = 1;
  const HALTED = 2;
  const STOPPED = 3;
  const CCS = 1;
  const PED = 2;
  const PP = 1 << 9;
  const CSC = 1 << 17;
  const PRC = 1 << 21;
  const PLC = 1 << 22;
  const WRC = 1 << 19;
  const OP = 0x20;
  const RT = 0x600;
  const DB = 0x800;

  class XhciModel {
    /** `pairs` pairs of root ports: 1..pairs USB 2.0, the rest USB 3. */
    constructor({ base, pairs = 2, version = 0x110, slots = 16, ...o }) {
      this.base = base;
      this.length = o.length ?? 0x1000;
      this.pairs = pairs;
      this.version = version;
      this.maxSlots = slots;
      this.wrong = [];
      this.commandsSeen = [];
      this.tdSizes = [];
      this.legacy = 0x401; // next at + 4 dwords; nobody owns it
      this.absent = false;
      this.resets = 0;
      /** (command type) => whether it never ends. */
      this.hangs = () => false;
      /** (command type) => the completion code it fails with, or 0. */
      this.refuses = () => 0;
      /** An endpoint's doorbell takes effect after so many more commands, or in 2 ms (null: at once). */
      this.lag = null;
      this.late = [];
      /** Until when nothing may touch its registers, as it's being reset. */
      this.quiet = 0;
      /** What becomes of isochronous TDs, in turn: "ok", "missed" (an event with no TRB), "named" (missed, with its TRB), "silent". */
      this.fates = [];
      this.ports = [];
      for (let p = 0; p <= 2 * pairs; p++)
        this.ports.push({ dev: null, sc: PP | (5 << 5) });
      this.handler = null;
      this.reset();
    }
    reset() {
      this.cmd = 0;
      this.sts = 1; // halted
      this.crcr = { low: 0, at: 0, cycle: 1 };
      this.crr = false;
      this.stuck = null;
      this.dcbaap = 0;
      this.erst = { size: 0, at: 0 };
      this.erdp = 0;
      this.enq = 0;
      this.evCycle = 1;
      this.iman = 0;
      for (const s of this.slots?.values() ?? [])
        for (const e of s.eps) this.drop(e);
      this.slots = new Map();
    }
    // Registers.
    read(o) {
      if (this.absent) return 0xffffffff;
      this.touched();
      if (o < OP)
        return [
          (this.version << 16) | OP,
          this.maxSlots | (1 << 8) | ((2 * this.pairs) << 24),
          2 << 27, // two scratchpads, one event ring segment
          0,
          (0x140 << 16) | (3 << 12) | (1 << 3) | 1, // 64-bit addresses, power control, 16 streams
          DB,
          RT,
          0,
        ][o >> 2];
      if (o >= 0x500 && o < RT)
        return (
          {
            0x500: this.legacy,
            0x504: 0,
            0x510: (2 << 24) | (4 << 8) | 2,
            0x518: (this.pairs << 8) | 1,
            0x520: (3 << 24) | 2,
            0x528: (this.pairs << 8) | (this.pairs + 1),
          }[o] ?? 0
        );
      if (o === RT) return Math.floor(performance.now() * SPEED * 8) & 0x3fff;
      if (o === RT + 0x20) return this.iman;
      if (o > RT) return 0;
      const r = o - OP;
      if (r >= 0x400) return this.ports[((r - 0x400) >> 4) + 1].sc >>> 0;
      return { 0: this.cmd, 4: this.sts, 8: 1, 0x18: this.crr ? 8 : 0 }[r] ?? 0;
    }
    touched() {
      if (performance.now() * SPEED < this.quiet)
        this.wrong.push("a register touched within 1 ms of a reset");
    }
    write(o, v) {
      if (this.absent) return;
      this.touched();
      if (o >= DB) return this.doorbell((o - DB) >> 2, v & 0xff);
      if (o === RT + 0x20) return void (this.iman = v & 2);
      if (o === RT + 0x28) return void (this.erst.size = v & 0xffff);
      if (o === RT + 0x30) return void (this.erst.low = v);
      if (o === RT + 0x34)
        return void (this.erst.at = v * 2 ** 32 + this.erst.low);
      if (o === RT + 0x38) return void (this.erdp = v);
      if (o === 0x500) return void (this.legacy = v);
      if (o >= 0x500) return;
      const r = o - OP;
      if (r >= 0x400) return this.portWrite(((r - 0x400) >> 4) + 1, v);
      if (r === 0) {
        if (v & 2) {
          if (!(this.sts & 1)) this.wrong.push("reset while it ran");
          this.resets++;
          this.reset();
          this.quiet = performance.now() * SPEED + 1;
          for (let p = 1; p < this.ports.length; p++) {
            const { dev } = this.ports[p];
            this.ports[p] = { dev: null, sc: PP | (5 << 5) };
            if (dev) this.plug(p, dev);
          }
          return;
        }
        this.cmd = v;
        this.sts = v & 1 ? this.sts & ~1 : this.sts | 1;
        if (!(v & 1))
          for (const s of this.slots.values())
            for (const e of s.eps) this.drop(e);
      } else if (r === 4) this.sts &= ~(v & 0x1c);
      else if (r === 0x18) this.crcr.low = v;
      else if (r === 0x1c) {
        // (It only takes it once both halves are written.)
        if (this.crr && this.crcr.low & 4) this.abort();
        else if (!this.crr)
          this.crcr = {
            at: v * 2 ** 32 + (this.crcr.low & ~0x3f),
            cycle: this.crcr.low & 1,
          };
      } else if (r === 0x30) this.dcLow = v;
      else if (r === 0x34) this.dcbaap = v * 2 ** 32 + this.dcLow;
    }
    // Events.
    post(p, status, control) {
      const seg = r64(this.erst.at);
      const n = r32(this.erst.at + 8);
      if (this.erst.size !== 1) this.wrong.push("more segments than it takes");
      if (Math.floor(seg / 65536) !== Math.floor((seg + n * 16 - 1) / 65536))
        this.wrong.push("an event ring segment across 64 KiB");
      const a = seg + this.enq * 16;
      w64(a, p);
      w32(a + 8, status);
      w32(a + 12, control | this.evCycle);
      if (++this.enq === n) {
        this.enq = 0;
        this.evCycle ^= 1;
      }
      this.sts |= 8;
      if (this.cmd & 4 && this.iman & 2 && !this.irq)
        this.irq = setTimeout(() => {
          this.irq = null;
          this.handler?.();
        }, 0);
    }
    transferEvent(s, i, a, code, residual) {
      this.post(
        a,
        (code << 24) | residual,
        (s.number << 24) | (i << 16) | (32 << 10),
      );
    }
    // Commands.
    /** The TRB at a ring's place (links followed), or null if it isn't the controller's yet. */
    fetch(ring) {
      for (;;) {
        const c = r32(ring.at + 12);
        if ((c & 1) !== ring.cycle) return null;
        if (((c >> 10) & 0x3f) !== LINK)
          return { at: ring.at, p: r64(ring.at), s: r32(ring.at + 8), c };
        if (c & 2) ring.cycle ^= 1;
        ring.at = r64(ring.at);
      }
    }
    doorbell(n, target, late = false) {
      if (this.sts & 1) return;
      if (n > 0 && this.lag !== null && !late) {
        const bell = { after: this.lag, ring: () => {} };
        bell.ring = () => {
          bell.ring = () => {};
          this.late = this.late.filter((b) => b !== bell);
          this.doorbell(n, target, true);
        };
        this.late.push(bell);
        setTimeout(() => bell.ring(), 2);
        return;
      }
      if (n > 0) {
        const s = this.slots.get(n);
        const e = s?.eps[target];
        if (!e || e.state === 0 || e.state === HALTED) return;
        e.state = RUNNING;
        this.context(s, target);
        void this.pump(s, target);
        return;
      }
      this.crr = true;
      this.commands();
    }
    commands() {
      while (this.crr && this.stuck === null) {
        const t = this.fetch(this.crcr);
        if (t === null) return void (this.crr = false);
        const type = (t.c >> 10) & 0x3f;
        this.commandsSeen.push({ type, c: t.c });
        if (this.hangs(type)) return void (this.stuck = t);
        const slot = { n: t.c >>> 24 };
        for (const b of this.late) if (b.after-- === 0) b.ring();
        const code = this.refuses(type) || this.execute(type, t, slot);
        this.commandsSeen.at(-1).code = code;
        this.crcr.at += 16;
        this.post(t.at, code << 24, (slot.n << 24) | (33 << 10));
      }
    }
    /** Command Abort: the one it's stuck on is aborted, and the ring stops, which the event says with where it'd go on. */
    abort() {
      setTimeout(() => {
        if (this.stuck !== null) {
          this.post(this.stuck.at, 25 << 24, 33 << 10);
          this.stuck = null;
          this.crcr.at += 16;
        }
        this.fetch(this.crcr);
        this.crr = false;
        this.post(this.crcr.at, 24 << 24, 33 << 10);
      }, 1);
    }
    execute(type, t, slot) {
      if (type === 23) return 1;
      if (type === 9) {
        for (let n = 1; n <= this.maxSlots; n++)
          if (!this.slots.has(n)) {
            slot.n = n;
            this.slots.set(n, { number: n, eps: Array(32).fill(null) });
            return 1;
          }
        return 9;
      }
      const s = this.slots.get(slot.n);
      if (s === undefined) return 11;
      const i = (t.c >> 16) & 0x1f;
      const e = s.eps[i];
      switch (type) {
        case 10:
          for (const x of s.eps) this.drop(x);
          this.slots.delete(slot.n);
          return 1;
        case 11: {
          s.port = (r32(t.p + 32 + 4) >>> 16) & 0xff;
          s.dev = this.ports[s.port].dev;
          if (!s.dev || !(this.ports[s.port].sc & PED)) return 4;
          this.open(s, 1, t.p);
          const out = r64(this.dcbaap + 8 * slot.n);
          for (let k = 0; k < 4; k++)
            w32(out + 4 * k, r32(t.p + 32 + 4 * k) >>> 0);
          w32(out + 12, slot.n | (2 << 27));
          return 1;
        }
        case 12: {
          const drop = r32(t.p);
          const add = r32(t.p + 4);
          for (let k = 2; k < 32; k++) {
            if (drop & (1 << k)) {
              this.drop(s.eps[k]);
              s.eps[k] = null;
              w32(r64(this.dcbaap + 8 * slot.n) + 32 * k, 0);
            }
            if (add & (1 << k)) this.open(s, k, t.p);
          }
          return 1;
        }
        case 13:
          e1(s).mps = r32(t.p + 64 + 4) >>> 16;
          return 1;
        case RESET_EP:
          if (e?.state !== HALTED) return 19;
          if (!(t.c & (1 << 9))) e.kept = false;
          e.state = STOPPED;
          this.context(s, i);
          return 1;
        case STOP_EP:
          if (e?.state !== RUNNING) return 19;
          this.drop(e);
          e.state = STOPPED;
          this.context(s, i);
          return 1;
        case 16:
          if (e?.state !== STOPPED) return 19;
          e.ring = { at: t.p - (t.p % 16), cycle: t.p % 2 };
          this.context(s, i);
          return 1;
        case 17:
          for (let k = 2; k < 32; k++) {
            if (s.eps[k]) this.wrong.push("a device reset with endpoints");
            this.drop(s.eps[k]);
            s.eps[k] = null;
          }
          return 1;
      }
      throw new Error(`command ${type}`);
    }
    /** Endpoint `i`, as the input context at `input` says it. */
    open(s, i, input) {
      const c = input + 32 * (1 + i);
      const p = r64(c + 8);
      s.eps[i] = {
        state: RUNNING,
        type: (r32(c + 4) >> 3) & 7,
        mps: r32(c + 4) >>> 16,
        ring: { at: p - (p % 16), cycle: p % 2 },
        op: null,
        pumping: false,
      };
      this.context(s, i);
    }
    /** Its output context: its state, and where on its ring it is. */
    context(s, i) {
      const e = s.eps[i];
      const c = r64(this.dcbaap + 8 * s.number) + 32 * i;
      w32(c, e.state);
      w64(c + 8, e.ring.at + e.ring.cycle);
    }
    /** What it's doing there is let go of. */
    drop(e) {
      if (e?.op) e.op.off = true;
      if (e) e.op = null;
    }
    // Transfers.
    /** The TD an endpoint's at: its TRBs, or null. It mustn't meet a link inside a packet. */
    gather(e) {
      const ring = { ...e.ring };
      const td = [];
      let sum = 0;
      for (;;) {
        const before = ring.at;
        const t = this.fetch(ring);
        if (t === null) {
          if (td.length > 0) this.wrong.push("half a TD handed over");
          return null;
        }
        if (td.length > 0 && t.at !== before && sum % e.mps !== 0)
          this.wrong.push(`a link after ${sum} bytes of a TD`);
        t.len = t.s & 0x1ffff;
        t.type = (t.c >> 10) & 0x3f;
        if (t.type !== SETUP) this.tdSizes.push((t.s >> 17) & 0x1f);
        sum += t.type === SETUP ? 0 : t.len;
        td.push(t);
        ring.at += 16;
        if (!(t.c & 16)) return { td, sum, next: ring };
      }
    }
    async pump(s, i) {
      const e = s.eps[i];
      if (e.pumping) return;
      e.pumping = true;
      const runs = () =>
        s.eps[i] === e &&
        e.state === RUNNING &&
        this.slots.get(s.number) === s &&
        !(this.sts & 1);
      for (let ran = false; runs(); ran = true) {
        await new Promise((r) => setImmediate(r));
        if (!runs()) break;
        const g = this.gather(e);
        if (g === null) {
          // An isochronous ring that ran dry says so.
          if (ran && (e.type === 5 || e.type === 1))
            this.transferEvent(s, i, 0, e.type === 5 ? 15 : 14, 0);
          break;
        }
        const op = { off: false };
        e.op = op;
        if (e.type === 5 || e.type === 1) await this.isoch(s, i, e, g, op);
        else await this.run(s, i, e, g, op);
        if (op.off) continue;
        e.op = null;
        if (e.state === RUNNING) {
          e.ring = g.next;
          this.context(s, i);
        }
      }
      e.pumping = false;
      // (Its doorbell may have been rung as it stopped.)
      if (runs() && this.gather(e) !== null) void this.pump(s, i);
    }
    async isoch(s, i, e, g, op) {
      const last = g.td[g.td.length - 1];
      if (g.td[0].type !== ISOCH) return; // a No-Op
      if (op.off) return;
      const fate = this.fates.shift() ?? "ok";
      if (fate === "silent") return;
      if (fate === "missed") return this.transferEvent(s, i, 0, 23, 0);
      if (fate === "named") return this.transferEvent(s, i, last.at, 23, 0);
      const x = new Uint8Array(g.sum).fill(++e.count || (e.count = 1));
      let o = 0;
      for (const t of g.td) {
        if (e.type === 5) put(t.p, x.subarray(o, o + t.len));
        o += t.len;
      }
      this.transferEvent(s, i, last.at, 1, 0);
    }
    async run(s, i, e, g, op) {
      const { td, sum } = g;
      const fail = (err, t) => {
        if (op.off) return;
        const code = { stall: 6, transaction: 4, babble: 3 }[err.status] ?? 5;
        e.state = HALTED;
        this.context(s, i);
        this.transferEvent(s, i, t.at, code, t.len);
      };
      const first = td[0];
      let x;
      try {
        if (s.dev.suspended) throw new k.UsbError("transaction", "suspended");
        if (first.type === SETUP) {
          const u = get(first.at, 8);
          e.setup = {
            requestType: u[0],
            request: u[1],
            value: u[2] | (u[3] << 8),
            index: u[4] | (u[5] << 8),
            length: u[6] | (u[7] << 8),
          };
          return;
        }
        if (i === 1) {
          const dirIn = (e.setup.requestType & 0x80) !== 0;
          if (first.type === STATUS && e.setup.length > 0) x = new Uint8Array();
          else {
            const data = dirIn ? undefined : get(first.p, first.len);
            x = await s.dev.control(e.setup, data);
          }
        } else if (first.type === NORMAL) {
          const data =
            i & 1
              ? sum
              : Uint8Array.from(td.flatMap((t) => [...get(t.p, t.len)]));
          do {
            x = await s.dev.transfer((i >> 1) | (i & 1 ? 0x80 : 0), data);
            if (x === null) await sleep(1);
          } while (x === null && !op.off);
        } else return;
      } catch (err) {
        if (!(err instanceof k.UsbError)) throw err;
        return fail(err, first);
      }
      if (op.off) return;
      const reads =
        i === 1 ? first.type === DATA && e.setup.requestType & 0x80 : i & 1;
      let o = 0;
      for (const t of td) {
        const n = reads ? Math.min(t.len, x.length - o) : t.len;
        if (reads) put(t.p, x.subarray(o, o + n));
        o += n;
        const short = n < t.len;
        if (t.c & 32 || (short && t.c & 4))
          this.transferEvent(s, i, t.at, short ? 13 : 1, t.len - n);
        if (short) return;
      }
    }
    // Ports.
    pair(p) {
      return p > this.pairs ? p - this.pairs : p + this.pairs;
    }
    /** (An event only for the first change bit that's set, xHCI 4.19.2.) */
    changed(p, bits) {
      const had = this.ports[p].sc & 0x00fe0000;
      this.ports[p].sc |= bits;
      if (!(this.sts & 1) && !had) this.post(p * 2 ** 24, 1 << 24, 34 << 10);
    }
    /** `dev` on port `p`; `stuck`: its link can't be trained, but by a warm reset. */
    plug(p, dev, stuck = null) {
      const port = this.ports[p];
      port.dev = dev;
      port.stuck = stuck;
      if (p <= this.pairs)
        port.sc =
          PP | CCS | ({ low: 2, full: 1, high: 3 }[dev.speed] << 10) | (7 << 5);
      // (SS.Disabled: it isn't seen there, and connects to the pair.)
      else if (((port.sc >> 5) & 15) === 4) return this.fallBack(p);
      else if (stuck !== null)
        port.sc = PP | (stuck === "cas" ? (1 << 24) | (7 << 5) : 10 << 5);
      else {
        port.sc = PP | CCS | PED | (4 << 10);
        dev.reset();
      }
      this.changed(p, CSC);
    }
    fallBack(p) {
      const slow = this.ports[p].dev?.slow;
      if (slow) setTimeout(() => this.plug(this.pair(p), slow), 2);
    }
    unplug(p) {
      const port = this.ports[p];
      const connected = port.sc & CCS;
      const off = ((port.sc >> 5) & 15) === 4;
      port.dev = null;
      port.sc = (port.sc & 0x00fe0000) | PP | ((off ? 4 : 5) << 5);
      if (connected) this.changed(p, CSC);
    }
    portWrite(p, v) {
      const port = this.ports[p];
      const usb3 = p > this.pairs;
      port.sc &= ~(v & 0x00fe0000); // changes: written 1 to clear
      if (v & PED) {
        port.sc = (port.sc & ~(PED | CCS | (15 << 5))) | (usb3 ? 4 << 5 : CCS);
        if (usb3) {
          this.changed(p, CSC);
          this.fallBack(p);
        }
        return;
      }
      if (v & (1 << 16)) {
        const to = (v >> 5) & 15;
        const was = (port.sc >> 5) & 15;
        if (to === 5) {
          if (was !== 4) return;
          port.sc = PP | (5 << 5);
          if (port.dev) this.plug(p, port.dev, port.stuck);
          return;
        }
        if (to === 3) {
          const s = [...this.slots.values()].find((x) => x.port === p);
          if (s?.eps.some((e) => e?.state === RUNNING))
            this.wrong.push("a port suspended with endpoints running");
        }
        port.sc = (port.sc & ~(15 << 5)) | (to << 5);
        if (port.dev) port.dev.suspended = to === 3;
        this.changed(p, PLC);
        return;
      }
      if (v & ((1 << 4) | (1 << 31)) && port.dev) {
        const warm = (v & (1 << 31)) !== 0;
        port.sc |= 1 << 4;
        setTimeout(() => {
          if (!port.dev) return;
          port.sc &= ~(1 << 4);
          if (port.stuck !== null && port.stuck !== undefined && !warm) return;
          port.stuck = null;
          port.dev.reset();
          port.dev.suspended = false;
          port.sc =
            (port.sc & ~((15 << 5) | (1 << 24) | (15 << 10))) |
            CCS |
            PED |
            ({ low: 2, full: 1, high: 3, super: 4 }[port.dev.speed] << 10);
          this.changed(p, warm ? WRC | PRC : PRC);
        }, 1);
      }
    }
  }
  const e1 = (s) => s.eps[1];

  /** Bulk 81h (numbered data) and 02h, interrupt 83h, isochronous 84h IN. */
  class Gadget extends Model {
    constructor(o = {}) {
      const ss = o.speed === "super";
      const mps = ss ? 1024 : 512;
      const companion = ss;
      super({
        mps0: ss ? 9 : 64,
        ...o,
        config: {
          interfaces: [
            {
              number: 0,
              cls: 0xff,
              endpoints: [
                { addr: 0x81, type: 2, mps, companion },
                { addr: 0x02, type: 2, mps, companion },
                { addr: 0x83, type: 3, mps: 8, interval: 4, companion },
                ...(ss
                  ? []
                  : [{ addr: 0x84, type: 1, mps: 1024, interval: 1 }]),
              ],
            },
          ],
          attributes: 0xa0,
        },
      });
      this.counter = 0;
      this.sink = [];
      this.failures = 0;
      this.hang = false;
      this.reports = [];
    }
    async transfer(ep, data) {
      if (this.hang) return null;
      if (this.failures > 0) {
        this.failures--;
        throw new k.UsbError("transaction", "lost");
      }
      if (ep === 0x83) return this.reports.shift() ?? null;
      if (ep === 0x02) {
        this.sink.push(data.slice());
        return new Uint8Array(0);
      }
      const c = ++this.counter;
      return Uint8Array.from({ length: data }, (_, i) => (c + i) & 0xff);
    }
  }

  let bases = 0x7000_0000;
  /** A simulated controller, its driver not started. */
  const make = (o = {}) => {
    const sim = new XhciModel({ base: (bases += 0x10000), ...o });
    T.mmio.push(sim);
    const node = new k.Device("pci", `01:${T.mmio.length}.0`, "simulated xHCI");
    const pci = { vendorId: 0x1234, deviceId: 0x1111 };
    node.pci = pci;
    node.pciEnable = () => {};
    node.memBar = () => new k.Phys(sim.base, sim.length);
    k.addDevice(k.root, node);
    return { sim, node };
  };
  const start = async (o) => {
    const { sim, node } = make(o);
    const x = new k.Xhci(node);
    const before = T.irqs.length;
    sim.handler = () => T.irqs[before]?.h();
    await x.bringUp();
    return { sim, x };
  };
  const find = (x, product) =>
    k.usbDevices().find((d) => d.host.hc === x && d.product === product) ??
    null;
  const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  const numbered = (c, n) =>
    Uint8Array.from({ length: n }, (_, i) => (c + i) & 0xff);
  const seen = (sim, type) =>
    sim.commandsSeen.filter((c) => c.type === type).length;

  const { sim, x } = await start();
  check(
    "xHCI: it's said to be the OS's though the BIOS never had it; halted, then reset",
    (sim.legacy & (1 << 24)) !== 0 && sim.resets === 1,
    sim.legacy.toString(16),
  );
  const g = new Gadget({ product: "Gadget" });
  sim.plug(1, g);
  await until(() => find(x, "Gadget") !== null);
  await settled();
  const d = find(x, "Gadget");
  check("a device is enumerated", d !== null && d.configuration !== null);
  let ok = true;
  for (let i = 0; i < 120; i++) {
    const n = [100, 512, 70000, 200000, 4096][i % 5];
    const data = await d.transfer(0x81, n);
    if (!same(data, numbered(g.counter, n))) ok = false;
    await d.transfer(0x02, numbered(i, n));
    if (!same(g.sink.pop(), numbered(i, n))) ok = false;
  }
  check(
    "240 transfers of up to 200000 bytes, several times round their rings, come as they were",
    ok && sim.wrong.length === 0,
    sim.wrong.join("; "),
  );

  // Transfers called off, one at every place of the ring, the one before a link among them.
  ok = true;
  for (let i = 0; i < 300 && ok; i++) {
    g.hang = true;
    const late = d.transfer(0x81, 64).catch((e) => e.status);
    await sleep(3);
    await d.cancel(0x81);
    g.hang = false;
    const was = g.counter;
    const next = await d.transfer(0x81, 64, { ms: 2000 }).catch(() => null);
    ok =
      (await late) === "cancelled" &&
      next !== null &&
      g.counter === was + 1 &&
      same(next, numbered(g.counter, 64));
  }
  check(
    "300 transfers called off, wherever on the ring: none runs after that, and the next goes on",
    ok,
  );

  // One called off right after another: the endpoint's doorbell, rung in between, takes a moment.
  const slot = [...x.slots.values()][0];
  const TR_DEQUEUE = 16;
  for (const [lag, how] of [
    [0, "its context still says it's stopped"],
    [1, "it refuses to be stopped, as it isn't running yet"],
  ]) {
    sim.lag = lag;
    g.hang = true;
    const from = sim.commandsSeen.length;
    const three = [1, 2, 3].map(() =>
      d.transfer(0x81, 64, { ms: 5000 }).catch((e) => e.status),
    );
    await sleep(50);
    const why = new k.UsbError("cancelled", "called off");
    await slot.callOff(slot.liveOf(3).slice(0, 1), why);
    await slot.callOff(slot.liveOf(3).slice(0, 1), why);
    g.hang = false;
    const was = g.counter;
    const [a, b, c] = await Promise.all(three);
    const cs = sim.commandsSeen.slice(from);
    check(
      `two called off, one right after the other, where ${how}: both are off the ring, and the third is next`,
      a === "cancelled" &&
        b === "cancelled" &&
        c instanceof Uint8Array &&
        same(c, numbered(was + 1, 64)) &&
        cs.every((q) => q.type !== TR_DEQUEUE || q.code === 1),
      `${a} ${b} ${c}; ${cs.map((q) => `${q.type}:${q.code}`).join(" ")}`,
    );
  }
  sim.lag = null;

  // More queued at once than the ring holds (254 TRBs), a large one among small ones.
  g.sink = [];
  const queued = await Promise.all(
    Array.from({ length: 400 }, (_, i) =>
      d
        .transfer(0x02, numbered(i, i === 253 ? 200000 : 1 + (i & 7)), {
          ms: 5000,
        })
        .then(
          () => "ok",
          (e) => e.message,
        ),
    ),
  );
  const odd = queued.find((q) => q !== "ok");
  check(
    "400 transfers queued at once wait for room on their ring, and go out in order",
    odd === undefined &&
      g.sink.length === 400 &&
      g.sink.every((q, i) => q[0] === (i & 0xff)) &&
      g.sink[253].length === 200000 &&
      sim.wrong.length === 0,
    odd ?? g.sink.map((q) => q[0]).join(),
  );
  g.sink = [];

  // Transaction errors: tried again in place.
  const resets = seen(sim, RESET_EP);
  g.failures = 2;
  const twice = await d.transfer(0x81, 64).catch((e) => e.status);
  const soft = sim.commandsSeen.filter((c) => c.type === RESET_EP);
  check(
    "a transfer that's lost twice comes the third time (soft retries: Reset Endpoint keeps its state)",
    twice instanceof Uint8Array &&
      soft.length === resets + 2 &&
      soft.slice(-2).every((c) => c.c & (1 << 9)),
    String(twice),
  );
  g.failures = 4;
  check(
    "one that's lost four times fails",
    (await d.transfer(0x81, 64).catch((e) => e.status)) === "transaction" &&
      g.failures === 0,
  );
  await d.clearHalt(0x81);
  check(
    "and once it's cleared, the endpoint goes on",
    (await d.transfer(0x81, 64, { ms: 2000 }).catch(() => null)) !== null,
  );

  x.quirks.add("nosoftretry");
  g.failures = 1;
  const once = await d.transfer(0x81, 64).catch((e) => e.status);
  await d.clearHalt(0x81);
  check(
    "where soft retries break endpoints, it fails at once, and is cleared as after a stall",
    once === "transaction" &&
      !(sim.commandsSeen.findLast((c) => c.type === RESET_EP).c & (1 << 9)) &&
      (await d.transfer(0x81, 64, { ms: 2000 }).catch(() => null)) !== null,
    String(once),
  );
  x.quirks.delete("nosoftretry");

  // Isochronous: a packet across 64 KiB, where the first of its two TRBs would be the last before the link; and packets that are missed.
  const iso = (n, ms = 3000) =>
    d.isochronous(0x84, Array(n).fill(1000), { ms }).catch((e) => e.status);
  await iso(70);
  const ring = [...x.slots.values()][0].rings[9];
  const { phys } = x.freeBuffers.get(131072).at(-1);
  const cut = Math.floor((65536 - (phys % 65536)) / 1000);
  while (ring.enqueue + cut !== 254) await iso(1);
  const across = await iso(70);
  check(
    "a packet that crosses 64 KiB never meets a link there: it goes after it",
    sim.wrong.length === 0 &&
      across.packets?.length === 70 &&
      across.packets.every((p) => p.status === "ok" && p.data.length === 1000),
    sim.wrong.join("; "),
  );
  sim.fates = ["ok", "missed", "ok", "silent", "ok"];
  const some = await d.isochronous(0x84, Array(5).fill(100), { ms: 3000 });
  check(
    "a missed interval that names no TRB is the oldest packet's; one the controller says nothing of was missed, too",
    some.packets.map((p) => p.status).join() === "ok,missed,ok,missed,ok",
    some.packets.map((p) => p.status).join(),
  );
  sim.fates = ["ok", "named", "ok"];
  const named = await d.isochronous(0x84, Array(3).fill(100), { ms: 3000 });
  check(
    "nothing came of a missed packet, though its event says no byte was left",
    named.packets.map((p) => `${p.status} ${p.data.length}`).join() ===
      "ok 100,missed 0,ok 100",
    named.packets.map((p) => `${p.status} ${p.data.length}`).join(),
  );
  sim.fates = ["ok", "silent", "silent"];
  const dry = await d
    .isochronous(0x84, Array(3).fill(100), { ms: 3000 })
    .catch((e) => e.status);
  check(
    "a transfer whose last packets went by without a word ends when the ring runs dry",
    dry.packets?.map((p) => p.status).join() === "ok,missed,missed",
    String(dry.packets?.map((p) => p.status).join() ?? dry),
  );

  // Commands that never end.
  let hang = 23;
  sim.hangs = (type) => type === hang && ((hang = 0), true);
  const noop = () => x.command(0, 0, 0, 23 << 10).then((e) => e.status >>> 24);
  const [first, second] = await Promise.all([noop(), noop()]);
  check(
    "a command that hangs is aborted; the one after it on the ring runs, and isn't taken for done as the ring stops",
    first === 25 && second === 1 && sim.resets === 1,
    `${first} ${second} ${sim.resets}`,
  );
  hang = STOP_EP;
  g.hang = true;
  const gone = d.transfer(0x81, 64, { ms: 100 }).catch((e) => e.status);
  check(
    "one that hangs as a transfer's called off: the controller is started again",
    (await until(() => sim.resets > 1, 12000)) &&
      ["gone", "timeout"].includes(await gone),
    String(sim.resets),
  );
  g.hang = false;
  await until(() => find(x, "Gadget") !== null);
  check("and what's on it found again", find(x, "Gadget") !== null);

  // One that fails: what was called off may be the controller's yet, and doesn't end until that's halted.
  const before = sim.resets;
  sim.refuses = (type) => (type === STOP_EP ? 5 : 0);
  g.hang = true;
  let halted = null;
  const refused = await find(x, "Gadget")
    .transfer(0x81, 64, { ms: 100 })
    .catch((e) => ((halted = sim.resets > before), e.status));
  sim.refuses = () => 0;
  g.hang = false;
  await until(() => find(x, "Gadget") !== null);
  check(
    "one that can't be called off ends once the controller was halted, and it's started again",
    refused === "gone" && halted === true && find(x, "Gadget") !== null,
    `${refused} ${halted}`,
  );

  // Suspending.
  const v = find(x, "Gadget");
  check(
    "a device nobody uses is suspended, its endpoints stopped for it first",
    (await until(() => v.suspended, 5000)) &&
      sim.wrong.length === 0 &&
      sim.commandsSeen.some((c) => c.type === STOP_EP && c.c & (1 << 23)),
    sim.wrong.join("; "),
  );
  check(
    "and wakes up as it's used",
    (await v.transfer(0x81, 64, { ms: 3000 }).catch((e) => e.status)).length ===
      64 && !v.suspended,
  );

  // A reset of the device.
  await v.transfer(0x02, numbered(0, 600));
  await v.reset(0);
  check(
    "a device's reset: its endpoints dropped before its port is reset, and there again after",
    (await v.transfer(0x81, 64, { ms: 2000 }).catch(() => null)) !== null &&
      sim.wrong.length === 0,
    sim.wrong.join("; "),
  );

  // A slot that can't be disabled.
  g.hang = true;
  const kept = v.transfer(0x81, 64).catch((e) => e.status);
  await sleep(50);
  const free = x.freeBuffers.get(4096).length;
  sim.refuses = (type) => (type === 10 ? 5 : 0);
  sim.unplug(1);
  check(
    "a slot that can't be disabled: its transfer fails, and its buffer isn't given to another",
    (await kept) === "gone" && x.freeBuffers.get(4096).length === free,
    `${await kept} ${free} ${x.freeBuffers.get(4096).length}`,
  );
  sim.refuses = () => 0;
  // (It's over there after all.)
  for (const s of sim.slots.values()) for (const e of s.eps) sim.drop(e);
  sim.slots.clear();
  g.hang = false;
  await settled();

  // A port that changes again as its change is seen to.
  const read = sim.read;
  sim.read = (o) => {
    const now = read.call(sim, o);
    if (o === OP + 0x410 && now & CSC) {
      sim.read = read;
      sim.changed(2, PLC);
    }
    return now;
  };
  sim.plug(2, new Gadget({ product: "Twice" }));
  await until(() => find(x, "Twice") !== null);
  await settled();
  const bits = sim.ports[2].sc & 0x00fe0000;
  sim.unplug(2);
  check(
    "a change that comes as another is seen to is cleared too: the port goes on telling of what's next",
    bits === 0 && (await until(() => find(x, "Twice") === null)),
    bits.toString(16),
  );
  await settled();

  // USB 3 ports.
  for (const [how, what] of [
    ["compliance", "a link in compliance mode"],
    ["cas", "a device attached before it could train (CAS)"],
  ]) {
    const s = new Gadget({ product: how, speed: "super" });
    sim.plug(3, s, how);
    check(
      `${what} is there though it says nothing's connected, and gets its warm reset`,
      await until(() => find(x, how) !== null, 4000),
    );
    sim.unplug(3);
    await settled();
  }
  const bad = new Gadget({
    product: "Bad",
    speed: "super",
    failEnumerations: 99,
  });
  bad.slow = new Gadget({ product: "Slow" });
  sim.plug(3, bad);
  await until(() => find(x, "Slow") !== null, 8000);
  check(
    "a SuperSpeed device that fails to enumerate is given up on there, and works on the port's USB 2.0 pair",
    find(x, "Slow")?.speed === "high" && ((sim.ports[3].sc >> 5) & 15) === 4,
  );
  sim.unplug(3);
  sim.unplug(1);
  await settled();
  sim.plug(3, new Gadget({ product: "Fast", speed: "super" }));
  check(
    "once it's unplugged, the SuperSpeed port looks for devices again",
    (await until(() => find(x, "Fast") !== null, 4000)) &&
      find(x, "Fast").speed === "super",
    (sim.ports[3].sc >>> 0).toString(16),
  );
  x.stop();
  check(
    "stopped: halted before it's reset",
    sim.wrong.length === 0 && (sim.sts & 1) === 1,
    sim.wrong.join("; "),
  );

  // Removed while it starts.
  {
    const { sim, node } = make();
    const x = new k.Xhci(node);
    const irqs = T.irqs.length;
    const up = x.bringUp().then(
      () => "up",
      (e) => e.message,
    );
    await until(() => sim.resets === 1);
    x.stop();
    const how = await up;
    check(
      "removed while it's being reset: its start ends there, with no interrupt taken and the controller not running",
      how === "it was removed" && (sim.cmd & 1) === 0 && T.irqs.length === irqs,
      `${how}, USBCMD ${sim.cmd}, ${T.irqs.length - irqs} interrupts`,
    );
  }

  // xHCI 0.96's TD Size.
  const old = await start({ version: 0x96 });
  const og = new Gadget({ product: "Old" });
  old.sim.plug(1, og);
  await until(() => find(old.x, "Old") !== null);
  old.sim.tdSizes = [];
  await find(old.x, "Old").transfer(0x81, 5000);
  check(
    "before xHCI 1.0, TD Size is KiB, the TRB's own among them",
    old.sim.tdSizes.join() === "4",
    old.sim.tdSizes.join(),
  );

  // One that's pulled out.
  old.sim.absent = true;
  const t0 = performance.now();
  old.sim.handler();
  check(
    "one whose registers read all ones is gone: its devices go, and it isn't waited for",
    find(old.x, "Old") === null &&
      /answer/.test(old.x.status()) &&
      performance.now() - t0 < 50,
    old.x.status(),
  );

  // Registers that aren't in its BAR.
  const small = make({ length: 0x700 });
  let why = "";
  try {
    new k.Xhci(small.node);
  } catch (e) {
    why = e.message;
  }
  check("doorbells outside its BAR: refused", /outside its BAR/.test(why), why);
}

// ---------------------------------------------------------------- serial ports

/** A serial converter or modem: what it's asked (its vendor and class requests answered as `answer` says, refused where `refuse` does, each after `delay` ms), what's written to it (each write in `requests` too, once `hold`, if it's there, has settled), and what it says (rx: on its bulk IN endpoint, status: on its interrupt one). */
class SerialModel extends Model {
  constructor(o) {
    super(o);
    this.rx = new Queue();
    this.status = new Queue();
    this.written = [];
    this.reads = [];
  }
  async classRequest(s) {
    if (this.o.delay) await sleep(this.o.delay);
    if (this.o.refuse?.(s)) throw stall();
    if (s.requestType & 0x80)
      return (this.o.answer?.(s) ?? new Uint8Array(s.length)).slice(
        0,
        s.length,
      );
    return new Uint8Array(0);
  }
  async write(data) {
    if (this.hold) await this.hold;
    this.requests.push({ written: String.fromCharCode(...data) });
    this.written.push(...data);
    return data;
  }
  /** (A read's promise is its queue's, which takes the wait back when it's called off.) */
  transfer(ep, data) {
    if ((ep & 0x80) === 0) return this.write(data);
    if (ep === this.o.intr) return this.status.take();
    this.reads.push(data);
    if (this.fail) {
      const why = this.fail;
      this.fail = null;
      return Promise.reject(new k.UsbError(why, why));
    }
    return this.rx.take();
  }
  /** Its vendor and class requests from the `from`th request on, as [bmRequestType, bRequest, wValue, wIndex] (and the data, if there was any). */
  asked(from = 0) {
    return this.requests
      .slice(from)
      .filter((r) => r.written !== undefined || (r.requestType & 0x60) !== 0)
      .map((r) =>
        r.written !== undefined
          ? r.written
          : r.data?.length
            ? [r.requestType, r.request, r.value, r.index, [...r.data]]
            : [r.requestType, r.request, r.value, r.index],
      );
  }
}
const json = (x) => JSON.stringify(x);
const ascii = (s) => [...s].map((c) => c.charCodeAt(0));
const bulkPair = (i, o, mps) => [
  { addr: i, type: 2, mps },
  { addr: o, type: 2, mps },
];
/** Who has a port open: what came, the lines as last said, what happened. */
function opener() {
  const got = { bytes: [], status: null, events: [] };
  got.consumer = {
    data: (b) => void got.bytes.push(...b),
    status: (s, e) => {
      got.status = s;
      got.events.push(...e);
    },
  };
  return got;
}
const LINE_8N1 = (rate) => ({
  rate,
  dataBits: 8,
  parity: "none",
  stopBits: 1,
  rtscts: false,
});

for (const d of [
  k.ftdiDriver,
  k.pl2303Driver,
  k.ch34xDriver,
  k.cp210xDriver,
  k.acmDriver,
])
  k.registerDriver(d);

// --- FTDI's divisors, against AN_120's (3, 4.3, 4.4).
{
  const an120 = [
    [300, 0x2710],
    [600, 0x1388],
    [1200, 0x09c4],
    [2400, 0x04e2],
    [4800, 0x0271],
    [9600, 0x4138],
    [19200, 0x809c],
    [38400, 0xc04e],
    [57600, 0xc034], // 52.125, closer than the INF table's 52
    [115200, 0x001a],
    [230400, 0x000d],
    [460800, 0x4006],
    [921600, 0x8003],
    [490000, 0xc006], // 6.125
    [197000, 0x800f], // 15.25
    [3000000, 0],
    [2000000, 1],
  ];
  const wrong = an120.filter(([r, v]) => k.ftdiDivisor("FT232R", r) !== v);
  check(
    "FTDI's divisors are the closest (AN_120 3): its table's and examples' (490000, 197000), 3 and 2 MBaud as 0 and 1",
    wrong.length === 0,
    json(wrong.map(([r]) => [r, k.ftdiDivisor("FT232R", r)?.toString(16)])),
  );
  check(
    "a hi-speed chip's fast rates divide 12 MHz (bit 17): 1200, 3 MBaud, 12 and 8 MBaud",
    k.ftdiDivisor("FT2232H", 1200) === (0x2710 | 0x20000) &&
      k.ftdiDivisor("FT2232H", 3000000) === (4 | 0x20000) &&
      k.ftdiDivisor("FT2232H", 12000000) === 0x20000 &&
      k.ftdiDivisor("FT2232H", 8000000) === (1 | 0x20000),
  );
  check(
    "a rate no divisor comes within 3% of is refused (2.5 MBaud, 4 MBaud on an FT232R)",
    k.ftdiDivisor("FT232R", 2500000) === null &&
      k.ftdiDivisor("FT232R", 4000000) === null,
  );
  check(
    "an FT232A has only 0, 1/8, 1/4 and 1/2: 3 MHz / 6.375 is 6.25 or 6.5 on it",
    [0x8006, 0x4006].includes(k.ftdiDivisor("FT232A", 470588)),
    k.ftdiDivisor("FT232A", 470588)?.toString(16),
  );
  check(
    "a rate at the ends, within 3% of the largest divisor or of 1; the HP chips are what they work as",
    k.ftdiDivisor("FT232R", 180) === 0x3fff + (6 << 14) + (1 << 14) &&
      k.ftdiDivisor("FT232R", 3050000) === 0 &&
      k.ftdiDivisor("FT232R", 150) === null &&
      [0x2800, 0x3600, 0x3300, 0x0700, 0x1000]
        .map((x) => k.ftdiVariant(x, true))
        .join() === "FT2232H,FT4232H,FT232H,FT2232H,FT230X",
    k.ftdiDivisor("FT232R", 180)?.toString(16),
  );
}

// --- An FT232R: its requests, its packets' status, its data both ways, and what it may keep.
{
  const ftdi = new SerialModel({
    vid: 0x0403,
    pid: 0x6001,
    release: 0x0600,
    speed: "full",
    product: "FT232R USB UART",
    config: {
      interfaces: [
        {
          number: 0,
          cls: 0xff,
          sub: 0xff,
          proto: 0xff,
          endpoints: bulkPair(0x81, 0x02, 64),
        },
      ],
    },
  });
  hc.plug(3, ftdi);
  await settled();
  const port = k.findSerial("ttyUSB0");
  check(
    "an FT232R is a serial port, ttyUSB0",
    port !== null &&
      port.kind === "ttyUSB" &&
      /FTDI FT232R/.test(port.describe()),
    port?.describe() ?? T.log.slice(-4).join(" | "),
  );
  check(
    "its latency timer set (16 ms) as it starts",
    json(ftdi.asked()) === json([[0x40, 9, 16, 0]]),
    json(ftdi.asked()),
  );
  const got = opener();
  let at = ftdi.requests.length;
  await port.open(LINE_8N1(115200), true, true, got.consumer);
  check(
    "opened: a reset, 115200 baud (26), 8N1, no flow control, DTR and RTS up",
    json(ftdi.asked(at)) ===
      json([
        [0x40, 0, 0, 0],
        [0x40, 3, 0x1a, 0],
        [0x40, 4, 0x0008, 0],
        [0x40, 2, 0, 0],
        [0x40, 1, 0x0303, 0],
      ]),
    json(ftdi.asked(at)),
  );
  await until(() => ftdi.reads.length > 0);
  check(
    "reads ask for what 16 ms at the rate fills: 3 packets at 115200",
    ftdi.reads[0] === 192,
    json(ftdi.reads),
  );
  ftdi.rx.push(bytes(0x31, 0x60, ascii("hello")));
  ftdi.rx.push(bytes(0x31, 0x10));
  await until(() => got.events.includes("break"));
  check(
    "what comes loses its status bytes",
    String.fromCharCode(...got.bytes) === "hello",
    json(got.bytes),
  );
  check(
    "which say the lines (CTS and DSR) and a break",
    got.status?.cts === true &&
      got.status?.dsr === true &&
      got.status?.dcd === false &&
      got.events.includes("break"),
    json(got),
  );
  at = ftdi.requests.length;
  const set = await port.setLine({
    rate: 9600,
    dataBits: 7,
    parity: "even",
    stopBits: 2,
    rtscts: true,
  });
  await port.setModem(false, true);
  await port.setBreak(true);
  check(
    "9600 baud 7E2 with RTS/CTS, DTR down, a break: their requests",
    json(ftdi.asked(at)) ===
      json([
        [0x40, 3, 0x4138, 0],
        [0x40, 4, 0x1207, 0],
        [0x40, 2, 0, 0x0100],
        [0x40, 1, 0x0302, 0],
        [0x40, 4, 0x5207, 0],
      ]) && set.rtscts === true,
    json(ftdi.asked(at)),
  );
  const refused = await port.setLine({ ...LINE_8N1(9600), dataBits: 5 }).then(
    () => null,
    (e) => e,
  );
  check(
    "5 data bits, which it hasn't, are refused, and the line stays as it was",
    refused instanceof RangeError && port.line.dataBits === 7,
    String(refused),
  );
  await port.setBreak(false);
  await port.write(bytes(ascii("AT\r")));
  check(
    "what's written goes out",
    String.fromCharCode(...ftdi.written) === "AT\r",
  );
  // What nobody takes stays in the chip, once the window is full: then it's read again as it's taken.
  got.bytes.length = 0;
  port.taken(5);
  const packet = bytes(0x31, 0x60, new Array(62).fill(0x55));
  for (let i = 0; i < 300; i++) ftdi.rx.push(packet);
  await settled();
  check(
    "what isn't taken is at most the window; the rest isn't read",
    got.bytes.length <= k.SERIAL_WINDOW &&
      got.bytes.length > k.SERIAL_WINDOW - 200 &&
      ftdi.rx.items.length > 0,
    `${got.bytes.length} given, ${ftdi.rx.items.length} packets left`,
  );
  port.taken(got.bytes.length);
  port.taken(k.SERIAL_WINDOW);
  await until(() => ftdi.rx.items.length === 0);
  check("as it's taken, the rest is read", ftdi.rx.items.length === 0);
  await port.close();
  const reads = ftdi.reads.length;
  const given = got.bytes.length;
  ftdi.rx.push(packet);
  await settled();
  check(
    "closed, it reads no more",
    ftdi.reads.length === reads && got.bytes.length === given,
  );
  hc.unplug(3);
  await settled();
  check("unplugged, its port is gone", k.allSerialPorts().length === 0);
}

// --- A two-port hi-speed chip whose first port is JTAG (a TI XDS100v2's): its second port's requests name it.
{
  const dual = new SerialModel({
    vid: 0x0403,
    pid: 0x6010,
    release: 0x0700,
    product: "XDS100V2 debug probe",
    config: {
      interfaces: [
        { number: 0, cls: 0xff, endpoints: bulkPair(0x81, 0x02, 512) },
        { number: 1, cls: 0xff, endpoints: bulkPair(0x83, 0x04, 512) },
      ],
    },
  });
  hc.plug(3, dual);
  await settled();
  const ports = k.allSerialPorts();
  check(
    "an XDS100's JTAG port is left alone, its second is a serial port",
    ports.length === 1 &&
      node("1-3:1.0")?.driver === null &&
      node("1-3:1.1")?.driver?.name === "ftdi",
    json(ports.map((p) => p.name)),
  );
  const at = dual.requests.length;
  await ports[0]?.open(LINE_8N1(3000000), true, false, opener().consumer);
  check(
    "port B (wIndex 2): 3 MBaud of the 12 MHz clock, its top bits in wIndex's high byte",
    json(dual.asked(at)) ===
      json([
        [0x40, 0, 0, 2],
        [0x40, 3, 0x0004, 0x0202],
        [0x40, 4, 0x0008, 2],
        [0x40, 2, 0, 2],
        [0x40, 1, 0x0301, 2],
      ]),
    json(dual.asked(at)),
  );
  hc.unplug(3);
  await settled();
}

// --- PL2303s: an HX, and a G that looks like one.
{
  const pl = new SerialModel({
    vid: 0x067b,
    pid: 0x2303,
    usb: 0x0110,
    release: 0x0300,
    speed: "full",
    intr: 0x81,
    config: {
      interfaces: [
        {
          number: 0,
          cls: 0xff,
          endpoints: [
            { addr: 0x81, type: 3, mps: 10, interval: 1 },
            ...bulkPair(0x83, 0x02, 64),
          ],
        },
      ],
    },
  });
  hc.plug(3, pl);
  await settled();
  const port = k.findSerial("ttyUSB0");
  check(
    "a PL2303HX (USB 1.1's): set up",
    /PL2303HX/.test(port?.describe() ?? "") &&
      json(pl.asked()[0]) === json([0xc0, 1, 0x8484, 0]) &&
      json(pl.asked().at(-1)) === json([0x40, 1, 2, 0x44]) &&
      pl.asked().length === 11,
    json(pl.asked()),
  );
  const got = opener();
  let at = pl.requests.length;
  await port.open(LINE_8N1(115200), true, true, got.consumer);
  check(
    "opened: its pipes reset, 115200 8N1 as CDC's line coding, no flow control, DTR and RTS",
    json(pl.asked(at)) ===
      json([
        [0x40, 1, 8, 0],
        [0x40, 1, 9, 0],
        [0x21, 0x20, 0, 0, [0x00, 0xc2, 0x01, 0x00, 0, 0, 8]],
        [0x40, 1, 0, 0],
        [0x21, 0x22, 3, 0],
      ]),
    json(pl.asked(at)),
  );
  at = pl.requests.length;
  await port.setLine({ ...LINE_8N1(12345), parity: "odd", rtscts: true });
  await port.setBreak(true);
  check(
    "12345 baud, which has no name, as a mantissa (486) and an exponent (3); RTS/CTS; a break",
    json(pl.asked(at)) ===
      json([
        [0x21, 0x20, 0, 0, [0xe6, 0x07, 0x00, 0x80, 0, 1, 8]],
        [0x40, 1, 0, 0x61],
        [0x21, 0x23, 0xffff, 0],
      ]) && k.pl2303Rate("PL2303", 12345) === null,
    json(pl.asked(at)),
  );
  pl.status.push(bytes(0xa1, 0x20, 0, 0, 0, 0, 2, 0, 0x83, 0));
  await until(() => got.status !== null);
  pl.status.push(bytes(0xa1, 0x20, 0, 0, 0, 0, 2, 0, 0x87, 0));
  await until(() => got.events.length > 0);
  check(
    "its interrupt endpoint says the lines (DCD, DSR, CTS) and a break",
    got.status?.dcd &&
      got.status?.dsr &&
      got.status?.cts &&
      !got.status?.ri &&
      json(got.events) === json(["break"]),
    json(got),
  );
  hc.unplug(3);
  await settled();

  const g = new SerialModel({
    vid: 0x067b,
    pid: 0x23a3,
    release: 0x0800,
    speed: "full",
    intr: 0x81,
    refuse: (s) => s.request === 1 && s.value === 0x8080,
    config: pl.o.config,
  });
  hc.plug(3, g);
  await settled();
  const gport = k.findSerial("ttyUSB0");
  at = g.requests.length;
  await gport?.open(
    { ...LINE_8N1(9600), rtscts: true },
    false,
    false,
    opener().consumer,
  );
  check(
    "a G of a release not known, which refuses the HX's register: no setup; its pipes reset and its flow control with its own requests",
    /PL2303G/.test(gport?.describe() ?? "") &&
      g.asked().length - g.asked(at).length === 1 &&
      json(g.asked(at)) ===
        json([
          [0x40, 0x80, 7, 3],
          [0x21, 0x20, 0, 0, [0x80, 0x25, 0, 0, 0, 0, 8]],
          [0x40, 0x80, 0x0a, 0xfa],
          [0x21, 0x22, 0, 0],
        ]),
    json(g.asked()),
  );
  hc.unplug(3);
  await settled();

  check(
    "a TA's divisor has 11 bits, and 4 of exponent, the lowest apart; a G takes any rate as it is",
    k.pl2303Rate("PL2303TA", 12345) === (0x80000000 | (2 << 13) | 1944) >>> 0 &&
      k.pl2303Rate("PL2303TB", 31250) ===
        (0x80010000 | (1 << 13) | 1536) >>> 0 &&
      k.pl2303Rate("PL2303TA", 9600) === 9600 &&
      k.pl2303Rate("PL2303G", 12345) === 12345,
    [
      k.pl2303Rate("PL2303TA", 12345)?.toString(16),
      k.pl2303Rate("PL2303TB", 31250)?.toString(16),
    ].join(),
  );
  check(
    "which is which, by bcdUSB, bcdDevice, the class and the default pipe's packets",
    [
      [0x110, 0x0300, 0, 64],
      [0x110, 0x0400, 0, 64],
      [0x200, 0x0300, 0, 64],
      [0x200, 0x0500, 0, 64],
      [0x200, 0x0405, 0, 64],
      [0x110, 0x0202, 0, 8],
      [0x110, 0x0202, 2, 64],
    ]
      .map((x) => k.pl2303Variant(...x).slice(6))
      .join() === "HX,HXD,TA,TB,G,,",
  );
}

// --- A CH340: its version, its setup, the rate's prescaler and divisor, its lines active low.
{
  const ch = new SerialModel({
    vid: 0x1a86,
    pid: 0x7523,
    release: 0x0254,
    speed: "full",
    intr: 0x81,
    answer: (s) =>
      s.request === 0x5f
        ? bytes(0x31, 0)
        : s.request === 0x95
          ? s.value === 0x0706
            ? bytes(0xf7, 0)
            : bytes(0x51, 0xc3)
          : null,
    config: {
      interfaces: [
        {
          number: 0,
          cls: 0xff,
          sub: 1,
          proto: 2,
          endpoints: [
            ...bulkPair(0x82, 0x02, 32),
            { addr: 0x81, type: 3, mps: 8, interval: 1 },
          ],
        },
      ],
    },
  });
  hc.plug(3, ch);
  await settled();
  const port = k.findSerial("ttyUSB0");
  check(
    "a CH340: its version asked, a reset, its prescaler and padding registers",
    /WCH CH341/.test(port?.describe() ?? "") &&
      json(ch.asked()) ===
        json([
          [0xc0, 0x5f, 0, 0],
          [0x40, 0xa1, 0, 0],
          [0x40, 0x9a, 0x1312, 0xd982],
          [0x40, 0x9a, 0x0f2c, 0x0007],
        ]),
    json(ch.asked()),
  );
  const got = opener();
  let at = ch.requests.length;
  await port.open(LINE_8N1(115200), true, true, got.consumer);
  check(
    "its lines are read as it's opened (DCD), as it only says when they change",
    json(port.status) ===
      json({ cts: false, dsr: false, dcd: true, ri: false }),
    json(port.status),
  );
  const set = await port.setLine({ ...LINE_8N1(921600), rtscts: true });
  check(
    "115200 8N1 in its registers (6 MHz / 52), 921600 as 12 MHz / 13; DTR and RTS active low; no RTS/CTS",
    json(ch.asked(at)) ===
      json([
        [0x40, 0x9a, 0x1312, 0xcc83],
        [0x40, 0x9a, 0x2518, 0x00c3],
        [0x40, 0xa4, 0x9f, 0],
        [0xc0, 0x95, 0x0706, 0],
        [0x40, 0x9a, 0x1312, 0xf387],
        [0x40, 0x9a, 0x2518, 0x00c3],
      ]) &&
      set.rtscts === false &&
      port.line.rtscts === false &&
      k.ch34xRate("CH341", 45) === null,
    json(ch.asked(at)),
  );
  at = ch.requests.length;
  await port.setLine({ ...LINE_8N1(2400), parity: "mark", stopBits: 2 });
  const half = await port
    .setLine({ ...LINE_8N1(2400), stopBits: 1.5 })
    .catch((e) => e);
  check(
    "2400 baud is 93.75 kHz / 39 (2404), 8M2; 1.5 stop bits it hasn't",
    json(ch.asked(at)) ===
      json([
        [0x40, 0x9a, 0x1312, 0xd981],
        [0x40, 0x9a, 0x2518, 0x00ef],
      ]) &&
      half instanceof RangeError &&
      // (57600: 104.17, 104; 76800: 78.1; 256000: 23.4, but 262144: 22.9, 23.)
      k.ch34xRate("CH341", 262144) >> 8 === 256 - 23 &&
      k.ch34xRate("CH341", 9600, 0x27) === (((256 - 78) << 8) | 2),
    json(ch.asked(at)),
  );
  at = ch.requests.length;
  await port.setBreak(true);
  check(
    "a break: its break and line control registers read, their bits cleared",
    json(ch.asked(at)) ===
      json([
        [0xc0, 0x95, 0x1805, 0],
        [0x40, 0x9a, 0x1805, 0x8350],
      ]),
    json(ch.asked(at)),
  );
  check(
    "CH340: a rate 12 MHz divides better has that (576000: 21, 256000: 47); one nothing's within 3% of is refused, a CH343's too",
    k.ch34xRate("CH341", 576000) === (((256 - 21) << 8) | 0x87) &&
      k.ch34xRate("CH341", 256000) === (((256 - 47) << 8) | 0x87) &&
      k.ch34xRate("CH341", 1843200) === null &&
      k.ch34xRate("CH343", 5000000) === null &&
      k.ch34xRate("CH343", 6000000) === ((254 << 8) | 7),
  );
  ch.status.push(bytes(0, 0, 0xfc, 0));
  await until(() => got.status?.cts === true);
  check(
    "its status, active low: CTS and DSR",
    got.status?.cts && got.status?.dsr && !got.status?.dcd && !got.status?.ri,
    json(got.status),
  );
  hc.unplug(3);
  await settled();
}

{
  // A CH340 of before the line control register, and a CH343, with flow control.
  const old = new SerialModel({
    vid: 0x1a86,
    pid: 0x7523,
    speed: "full",
    intr: 0x81,
    answer: (s) => (s.request === 0x5f ? bytes(0x27, 0) : null),
    config: {
      interfaces: [
        {
          number: 0,
          cls: 0xff,
          endpoints: [
            ...bulkPair(0x82, 0x02, 32),
            { addr: 0x81, type: 3, mps: 8, interval: 1 },
          ],
        },
      ],
    },
  });
  hc.plug(3, old);
  await settled();
  let port = k.findSerial("ttyUSB0");
  let at = old.requests.length;
  await port.open(LINE_8N1(9600), false, false, opener().consumer);
  const seven = await port
    .setLine({ ...LINE_8N1(9600), dataBits: 7 })
    .catch((e) => e);
  check(
    "an old CH340 has its rate set, and does 8N1 alone",
    json(old.asked(at)) ===
      json([
        [0x40, 0x9a, 0x1312, 0xb202],
        [0x40, 0xa4, 0xff, 0],
        [0xc0, 0x95, 0x0706, 0],
      ]) && seven instanceof RangeError,
    json(old.asked(at)),
  );
  hc.unplug(3);
  await settled();
  const ch = new SerialModel({
    vid: 0x1a86,
    pid: 0x55d3,
    speed: "full",
    intr: 0x83,
    answer: (s) => (s.request === 0x5f ? bytes(0x08, 0) : null),
    config: {
      interfaces: [
        {
          number: 0,
          cls: 2,
          sub: 2,
          proto: 1,
          endpoints: [{ addr: 0x83, type: 3, mps: 16, interval: 1 }],
        },
        { number: 1, cls: 0x0a, endpoints: bulkPair(0x82, 0x02, 32) },
      ],
    },
  });
  hc.plug(3, ch);
  await settled();
  port = k.findSerial("ttyUSB0");
  at = ch.requests.length;
  await port?.open(
    { ...LINE_8N1(1000000), rtscts: true },
    true,
    false,
    opener().consumer,
  );
  check(
    "a CH343: its line by the reset, and RTS/CTS flow control with its modem lines",
    port?.line.rtscts === true &&
      json(ch.asked(at)[0]) === json([0x40, 0xa1, 0xc38c, 0xf407]) &&
      json(ch.asked(at).at(-1)) === json([0x40, 0xa4, 0xff1f, 0]),
    json(ch.asked(at)),
  );
  hc.unplug(3);
  await settled();
}

// --- A CP2102: enabled as it's opened, its line and flow control, its lines asked for.
{
  const cp = new SerialModel({
    vid: 0x10c4,
    pid: 0xea60,
    release: 0x0100,
    speed: "full",
    answer: (s) => (s.request === 0x08 ? bytes(0xb0) : null),
    refuse: (s) => s.request === 0x03 && s.value >> 8 === 5,
    config: {
      interfaces: [
        { number: 0, cls: 0xff, endpoints: bulkPair(0x81, 0x01, 64) },
      ],
    },
  });
  hc.plug(3, cp);
  await settled();
  const port = k.findSerial("ttyUSB0");
  const got = opener();
  let at = cp.requests.length;
  await port.open(LINE_8N1(115200), true, true, got.consumer);
  const flow = (h, r) => [
    ...[h, 0, 0, 0],
    ...[r, 0, 0, 0],
    // (The XON limit too: what an A01 CP2102N goes by.)
    ...[r, 0, 0, 0],
    ...new Array(4).fill(0),
  ];
  const polled = (r) => r[1] === 0x08;
  check(
    "opened: enabled, 115200, 8N1, its flow control, DTR and RTS",
    json(cp.asked(at).filter((r) => !polled(r))) ===
      json([
        [0x41, 0, 1, 0],
        [0x41, 3, 0x0800, 0],
        [0x41, 0x1e, 0, 0, [0x00, 0xc2, 0x01, 0x00]],
        [0x41, 0x13, 0, 0, flow(0, 0)],
        [0x41, 7, 0x0303, 0],
      ]),
    json(cp.asked(at)),
  );
  await until(() => got.status !== null);
  check(
    "its lines, asked for (GET_MDMSTS): DCD, DSR and CTS",
    got.status?.dcd && got.status?.dsr && got.status?.cts && !got.status?.ri,
    json(got.status),
  );
  at = cp.requests.length;
  await port.setLine({
    ...LINE_8N1(9600),
    parity: "mark",
    stopBits: 2,
    rtscts: true,
  });
  await port.setModem(true, false);
  const refused = await port.setLine({ ...LINE_8N1(19200), dataBits: 5 }).then(
    () => null,
    (e) => e,
  );
  const asked = cp.asked(at).filter((r) => !polled(r));
  check(
    "9600 8M2 with RTS/CTS: CTS's handshake and RTS flow control; then only DTR is the host's; 5 data bits stalled, and refused, with the rate as it was",
    json(asked) ===
      json([
        [0x41, 3, 0x0832, 0],
        [0x41, 0x1e, 0, 0, [0x80, 0x25, 0, 0]],
        [0x41, 0x13, 0, 0, flow(0x09, 0x80)],
        [0x41, 7, 0x0101, 0],
        [0x41, 3, 0x0500, 0],
      ]) && refused instanceof RangeError,
    json(asked),
  );
  // (19 bytes: 5 to be sent at first, and 3 that came, which don't count.)
  let queued = 5;
  cp.o.answer = (s) => {
    if (s.request !== 0x10) return null;
    const status = new Uint8Array(19);
    status[8] = 3;
    status[12] = queued;
    queued = Math.max(0, queued - 4);
    return status;
  };
  at = cp.requests.length;
  await port.drain();
  await port.flush();
  check(
    "a CP2102 is asked until its transmit queue is empty; what it holds is purged",
    json(cp.asked(at).filter((r) => !polled(r))) ===
      json([
        [0xc1, 0x10, 0, 0],
        [0xc1, 0x10, 0, 0],
        [0xc1, 0x10, 0, 0],
        [0x41, 0x12, 5, 0],
      ]),
    json(cp.asked(at)),
  );
  at = cp.requests.length;
  await port.close();
  check(
    "closed: disabled",
    cp.asked(at).some((r) => json(r) === json([0x41, 0, 0, 0])),
    json(cp.asked(at)),
  );
  hc.unplug(3);
  await settled();
}

// --- CDC ACM: two interfaces, the data one's endpoints in its alternate setting 1.
{
  const acm = new SerialModel({
    vid: 0x2341,
    pid: 0x0043,
    cls: 2,
    speed: "full",
    intr: 0x83,
    config: {
      interfaces: [
        {
          number: 0,
          cls: 2,
          sub: 2,
          proto: 1,
          extra: [
            [5, 0x24, 0x00, 0x10, 0x01], // header
            [5, 0x24, 0x01, 0x03, 1], // call management: over the data interface, 1
            [4, 0x24, 0x02, 0x06], // ACM: line coding, breaks
            [5, 0x24, 0x06, 0, 1], // union
          ],
          endpoints: [{ addr: 0x83, type: 3, mps: 8, interval: 255 }],
        },
        { number: 1, alt: 0, cls: 0x0a, endpoints: [] },
        { number: 1, alt: 1, cls: 0x0a, endpoints: bulkPair(0x81, 0x02, 64) },
      ],
    },
  });
  hc.plug(3, acm);
  await settled();
  const port = k.findSerial("ttyACM0");
  check(
    "a CDC ACM device is ttyACM0, its data interface taken with it, in its setting 1",
    port !== null &&
      node("1-3:1.0")?.driver?.name === "cdc-acm" &&
      node("1-3:1.1")?.driver?.name === "cdc-acm" &&
      acm.alts.get(1) === 1,
    T.log.slice(-4).join(" | "),
  );
  check(
    "no SET_COMM_FEATURE, as its ACM descriptor has none",
    acm.asked().every((r) => r[1] !== 0x02),
    json(acm.asked()),
  );
  const got = opener();
  let at = acm.requests.length;
  await port.open(LINE_8N1(9600), true, false, got.consumer);
  check("CTS is on from the start", port.status.cts, json(port.status));
  await port.setBreak(true);
  check(
    "opened: SET_LINE_CODING (9600 8N1), SET_CONTROL_LINE_STATE (DTR); SEND_BREAK",
    json(acm.asked(at)) ===
      json([
        [0x21, 0x20, 0, 0, [0x80, 0x25, 0, 0, 0, 0, 8]],
        [0x21, 0x22, 1, 0],
        [0x21, 0x23, 0xffff, 0],
      ]),
    json(acm.asked(at)),
  );
  acm.status.push(bytes(0xa1, 0x20, 0, 0, 0, 0, 2, 0, 0x03, 0));
  acm.rx.push(bytes(ascii("OK\r\n")));
  await until(() => got.status?.dcd && got.bytes.length === 4);
  check(
    "SerialState says DCD and DSR (CTS is always on); its data as it is",
    got.status?.dcd &&
      got.status?.dsr &&
      got.status?.cts &&
      String.fromCharCode(...got.bytes) === "OK\r\n",
    json(got),
  );
  // Its endpoint's packets are 8 bytes: a SerialState comes as its header, then its data.
  acm.status.push(bytes(0xa1, 0x20, 0, 0, 0, 0, 2, 0));
  await sleep(50);
  const between = got.status?.dcd;
  acm.status.push(bytes(0x00, 0));
  await until(() => got.status?.dcd === false);
  check(
    "a SerialState in two transfers (its header, then its data) is put together",
    between === true && got.status?.dcd === false && got.status?.dsr === false,
    json(got.status),
  );
  // Several in one transfer; one too long to be anything, over many; a refused line, which it says it has.
  got.events.length = 0;
  const state = (bits) => [0xa1, 0x20, 0, 0, 0, 0, 2, 0, bits, 0];
  acm.status.push(bytes(state(0x05), state(0x11), [0xa1, 0x00, 0, 0]));
  acm.status.push(bytes(0, 0, 200, 0, 1, 2, 3, 4));
  for (let i = 0; i < 24; i++) acm.status.push(new Uint8Array(8).fill(0x20));
  acm.status.push(bytes([5, 6, 7, 8], state(0x0a)));
  await until(() => got.status?.ri === true);
  check(
    "notifications one after another in a transfer, and one that's passed over",
    json(got.events) === json(["break", "framing"]) &&
      got.status?.ri &&
      got.status?.dsr &&
      !got.status?.dcd,
    json(got),
  );
  acm.o.refuse = (s) => s.request === 0x20;
  const refused = await port.setLine(LINE_8N1(19200)).catch((e) => e.status);
  check(
    "a line it can set, but refuses: that's no line set",
    refused === "stall",
    String(refused),
  );
  acm.o.refuse = null;
  await device("1-3").chooseConfiguration(1);
  await settled();
  check(
    "configured anew, its interfaces come together: it's a port again",
    k.findSerial("ttyACM0") !== null &&
      node("1-3:1.1")?.driver?.name === "cdc-acm",
    T.log.slice(-4).join(" | "),
  );
  hc.unplug(3);
  await settled();
  check(
    "unplugged, both interfaces' nodes and the port are gone",
    k.allSerialPorts().length === 0 && node("1-3:1.1") === null,
  );

  // Two functions, whose Call Management descriptors both name interface 1, as their Unions don't.
  const control = (number, addr) => ({
    number,
    cls: 2,
    sub: 2,
    proto: 1,
    extra: [
      [5, 0x24, 0x01, 0x00, 1],
      [4, 0x24, 0x02, 0x02],
      [5, 0x24, 0x06, number, number + 1],
    ],
    endpoints: [{ addr, type: 3, mps: 16, interval: 16 }],
  });
  const two = new SerialModel({
    vid: 0x2341,
    pid: 0x0044,
    speed: "full",
    config: {
      interfaces: [
        control(0, 0x81),
        { number: 1, cls: 0x0a, endpoints: bulkPair(0x82, 0x02, 64) },
        control(2, 0x83),
        { number: 3, cls: 0x0a, endpoints: bulkPair(0x84, 0x04, 64) },
      ],
    },
  });
  hc.plug(3, two);
  await settled();
  check(
    "a Union goes before a Call Management descriptor: two functions, each with its own data interface",
    k.allSerialPorts().length === 2 &&
      node("1-3:1.1")?.instance?.status() === "1-3:1.0's data" &&
      node("1-3:1.3")?.instance?.status() === "1-3:1.2's data",
    json(["1-3:1.1", "1-3:1.3"].map((n) => node(n)?.instance?.status())),
  );
  hc.unplug(3);
  await settled();
}

// --- A port as a terminal has it (posix/serialservice.ts), of an FT232R whose requests take a while.
{
  let left = 0;
  const ftdi = new SerialModel({
    vid: 0x0403,
    pid: 0x6001,
    release: 0x0600,
    speed: "full",
    delay: 10,
    // (Its latency timer refused; its transmitter is empty the `left`th time it's asked.)
    refuse: (s) => s.request === 9,
    answer: (s) =>
      s.request === 5 ? bytes(0x31, left-- > 0 ? 0x20 : 0x60) : null,
    config: {
      interfaces: [
        { number: 0, cls: 0xff, endpoints: bulkPair(0x81, 0x02, 64) },
      ],
    },
  });
  hc.plug(3, ftdi);
  await settled();
  check(
    "one that refuses the latency timer's request is a port all the same",
    k.findSerial("ttyUSB0") !== null,
    T.log.slice(-3).join(" | "),
  );
  const told = [];
  const service = new k.SerialService((m) => told.push(m));
  const tell = (type, id, o = {}) => service.receive({ type, id, ...o });
  const open = (id, rate = 9600) =>
    tell("serial-open", id, {
      name: "ttyUSB0",
      line: LINE_8N1(rate),
      n: 1,
      dtr: true,
      rts: true,
    });
  const write = (id, s) => tell("serial-write", id, { data: bytes(ascii(s)) });
  const close = (id) => tell("serial-close", id, { hangUp: true });
  const idle = async () => {
    for (let n = -1; n !== ftdi.requests.length; await sleep(300))
      n = ftdi.requests.length;
  };
  const RESET = [0x40, 0, 0, 0];
  const RATE = [0x40, 3, 0x4138, 0];
  const opening = [
    RESET,
    RATE,
    [0x40, 4, 0x0008, 0],
    [0x40, 2, 0, 0],
    [0x40, 1, 0x0303, 0],
  ];
  const SENT = [0xc0, 5, 0, 0];
  const DOWN = [0x40, 1, 0x0300, 0];

  let at = ftdi.requests.length;
  left = 2;
  open(1);
  write(1, "first");
  close(1);
  open(2);
  write(2, "second");
  close(2);
  await idle();
  check(
    "opened, written and closed at once, twice: each is opened, its text goes, it's sent, then the lines go down",
    json(ftdi.asked(at)) ===
      json([
        ...opening,
        "first",
        SENT,
        SENT,
        SENT,
        DOWN,
        ...opening,
        "second",
        SENT,
        DOWN,
      ]),
    json(ftdi.asked(at)),
  );

  open(3);
  await idle();
  at = ftdi.requests.length;
  tell("serial-line", 3, { line: LINE_8N1(115200), n: 2 });
  write(3, "fast");
  tell("serial-break", 3, { on: true });
  tell("serial-break", 3, { on: false });
  write(3, "after");
  left = 1;
  tell("serial-drain", 3);
  await idle();
  check(
    "what's written after a line is set, or a break, goes out once that's done; then it's told that it's sent",
    json(ftdi.asked(at)) ===
      json([
        [0x40, 3, 0x001a, 0],
        [0x40, 4, 0x0008, 0],
        [0x40, 2, 0, 0],
        "fast",
        [0x40, 4, 0x4008, 0],
        [0x40, 4, 0x0008, 0],
        "after",
        SENT,
        SENT,
      ]) && told.at(-1).type === "serial-drained",
    json([ftdi.asked(at), told.slice(-3)]),
  );
  tell("serial-line", 3, { line: { ...LINE_8N1(9600), dataBits: 5 }, n: 3 });
  tell("serial-line", 3, { line: LINE_8N1(9600), n: 4 });
  await idle();
  const answers = told.filter((m) => m.type === "serial-line");
  check(
    "a line it can't do is answered with what it is, and which was asked",
    json(answers) ===
      json([{ type: "serial-line", id: 3, line: LINE_8N1(115200), n: 3 }]),
    json(answers),
  );

  // What the bus still has (the other end holds it, say) is thrown away.
  at = ftdi.requests.length;
  ftdi.hold = new Promise(() => {});
  const lines = T.log.length;
  write(3, "never");
  await sleep(50);
  tell("serial-flush", 3);
  await sleep(50);
  ftdi.hold = null;
  write(3, "next");
  await idle();
  check(
    "a flush calls off what's still to be written, without a word; what's written then goes",
    json(ftdi.asked(at)) === json(["next"]) &&
      T.log.length === lines &&
      told.filter((m) => m.type === "serial-written").at(-2)?.bytes === 5,
    json([ftdi.asked(at), T.log.slice(lines), told.slice(-2)]),
  );

  // What comes: a break's 00h isn't data, and it's told after what came before it, once.
  told.length = 0;
  ftdi.rx.push(
    bytes(0x01, 0x60, new Array(62).fill(0x55), 0x01, 0x70, ascii("abc"), 0),
  );
  for (let i = 0; i < 3; i++) ftdi.rx.push(bytes(0x01, 0x70));
  ftdi.rx.push(bytes(0x01, 0x60, ascii("d"), 0));
  ftdi.rx.push(bytes(0x01, 0x70));
  await idle();
  check(
    "FTDI: a break comes after the data before it, without its 00h; status alone that says it again isn't another, one that's new is",
    json(
      told.map((m) =>
        m.type === "serial-data"
          ? String.fromCharCode(...m.data)
          : m.events.join(),
      ),
    ) === json(["U".repeat(62) + "abc", "break", "d\0", "break"]),
    json(told),
  );

  at = ftdi.requests.length;
  tell("serial-break", 3, { on: true });
  close(3);
  open(4);
  await idle();
  check(
    "a break that's on as it's closed is ended, and the next opening has none",
    json(ftdi.asked(at)) ===
      json([
        [0x40, 4, 0x4008, 0],
        [0x40, 4, 0x0008, 0],
        SENT,
        DOWN,
        ...opening,
      ]),
    json(ftdi.asked(at)),
  );

  // A read fails, and in the pause after it the port is closed and opened again.
  ftdi.o.delay = 0;
  ftdi.fail = "transaction";
  ftdi.rx.push(bytes(0x01, 0x60));
  await until(() => ftdi.fail === null);
  close(4);
  open(5);
  await idle();
  told.length = 0;
  ftdi.rx.push(bytes(0x01, 0x60, ascii("x")));
  await idle();
  check(
    "a read loop of before a close leaves the next opening's alone",
    told.some((m) => m.type === "serial-data"),
    json(told),
  );
  // One called off by something else (its endpoint cleared) is read again.
  await device("1-3").cancel(0x81);
  await idle();
  told.length = 0;
  ftdi.rx.push(bytes(0x01, 0x60, ascii("y")));
  await idle();
  check(
    "and a read that's called off while the port is open isn't the last",
    told.some((m) => m.type === "serial-data"),
    json(told),
  );
  service.stop();
  await idle();
  hc.unplug(3);
  await settled();

  const old = new SerialModel({
    ...ftdi.o,
    release: 0x0200,
    refuse: undefined,
  });
  hc.plug(3, old);
  await settled();
  check(
    "an FT232A isn't asked for a latency timer",
    /FT232A/.test(k.findSerial("ttyUSB0")?.describe() ?? "") &&
      old.asked().length === 0,
    json(old.asked()),
  );
  hc.unplug(3);
  await settled();

  // A Siemens cable's status is the UART state alone.
  const siemens = new SerialModel({
    vid: 0x11f5,
    pid: 0x0003,
    usb: 0x0110,
    release: 0x0300,
    speed: "full",
    intr: 0x81,
    config: {
      interfaces: [
        {
          number: 0,
          cls: 0xff,
          endpoints: [
            { addr: 0x81, type: 3, mps: 10, interval: 1 },
            ...bulkPair(0x83, 0x02, 64),
          ],
        },
      ],
    },
  });
  hc.plug(3, siemens);
  await settled();
  const port = k.findSerial("ttyUSB0");
  const got = opener();
  await port?.open(LINE_8N1(300), true, true, got.consumer);
  siemens.status.push(bytes(0x81));
  await until(() => got.status !== null);
  check(
    "a Siemens cable's lines are its status's first byte",
    got.status?.dcd && got.status?.cts && !got.status?.dsr,
    json(got.status),
  );
  // (30 characters at 300 baud: a second.)
  const from = performance.now();
  await port?.write(new Uint8Array(30));
  await port?.drain();
  const took = (performance.now() - from) * SPEED;
  check(
    "a PL2303, which can't say when all is sent, is given the time that takes",
    took >= 990,
    `${took} ms`,
  );
  hc.unplug(3);
  await settled();
}

// --- Bugs found when the stack was compared with another: fixed.
{
  // A self-powered configuration still draws its bMaxPower from the bus (USB 2.0 9.6.3).
  const bus = new HubModel({
    speed: "full",
    ports: 2,
    selfPowered: false,
    product: "Bus Hub",
  });
  hc.plug(7, bus);
  await settled();
  const greedy = new VendorModel({
    product: "Greedy",
    speed: "full",
    configs: [
      {
        attributes: 0xc0,
        maxPower: 400,
        interfaces: [
          {
            number: 0,
            cls: 0xff,
            endpoints: [{ addr: 0x81, type: 2, mps: 64 }],
          },
        ],
      },
    ],
  });
  bus.plug(1, greedy);
  await settled();
  const gd = device("1-7.1");
  check(
    "a self-powered configuration that needs 400 mA of the bus isn't set on a bus-powered hub's port",
    gd !== null && gd.configuration === null && /400 mA/.test(gd.unconfigured),
    gd?.unconfigured,
  );
  hc.unplug(7);
  await settled();

  // A SET_INTERFACE that stalls: the old setting's endpoints back, and their toggles with the device's.
  class Stubborn extends VendorModel {
    async control(s, data) {
      if (s.request === 11 && s.value === 1) {
        this.requests.push({ ...s });
        throw stall();
      }
      return super.control(s, data);
    }
  }
  const stub = new Stubborn({
    product: "Stubborn",
    configs: [
      {
        interfaces: [
          {
            number: 0,
            alt: 0,
            cls: 0xff,
            endpoints: [{ addr: 0x82, type: 2, mps: 512 }],
          },
          {
            number: 0,
            alt: 1,
            cls: 0xff,
            endpoints: [{ addr: 0x81, type: 2, mps: 512 }],
          },
        ],
      },
    ],
  });
  hc.plug(7, stub);
  await settled();
  const sd = device("1-7");
  const before = stub.requests.length;
  const refused = await sd.setInterface(0, 1).catch((e) => e);
  check(
    "SET_INTERFACE refused (a stall): it fails, the old setting's endpoints are the controller's again",
    refused instanceof k.UsbError &&
      refused.status === "stall" &&
      stub.slot.endpoints.includes(0x82) &&
      !stub.slot.endpoints.includes(0x81),
    json(stub.slot.endpoints),
  );
  check(
    "and CLEAR_FEATURE(ENDPOINT_HALT) starts their toggles at DATA0 on the device too",
    stub.requests
      .slice(before)
      .some(
        (r) =>
          r.request === 1 &&
          r.requestType === 2 &&
          r.value === 0 &&
          r.index === 0x82,
      ),
    json(stub.requests.slice(before)),
  );
  hc.unplug(7);
  await settled();

  // A device reset calls the interrupt endpoint's transfer off: it's read again after.
  const rk = new HidModel({
    speed: "full",
    product: "Reset Keyboard",
    boot: 1,
    report: bootKeyboard(),
  });
  hc.plug(7, rk);
  await settled();
  await device("1-7").reset(0);
  await settled();
  // (The transfer the reset called off still waits on the model's queue, and takes its next report.)
  rk.send(0, 0, 0, 0, 0, 0, 0, 0);
  T.input.length = 0;
  rk.send(0, 0, 5, 0, 0, 0, 0, 0);
  rk.send(0, 0, 0, 0, 0, 0, 0, 0);
  await until(() => keyEvents().length >= 2, 2000);
  check(
    "a keyboard's reports read again after its device was reset",
    keyEvents().join(" ") === "KeyB+ KeyB-",
    keyEvents().join(" "),
  );
  hc.unplug(7);
  await settled();

  // A SuperSpeed hub's port whose device is given up on is put in eSS.Disabled, for the device to come up at the USB 2.0 hub beside it, and out of that once that's gone.
  const ssh = new HubModel({
    speed: "super",
    ports: 2,
    selfPowered: true,
    product: "SS Hub",
  });
  const pair = new HubModel({
    speed: "high",
    ports: 2,
    selfPowered: true,
    product: "Its Other Half",
  });
  hc.plug(3, pair);
  hc.plug(7, ssh);
  await settled();
  const bad = new VendorModel({
    product: "Bad",
    speed: "super",
    failEnumerations: 99,
  });
  ssh.plug(1, bad);
  await settled();
  await settled();
  const link = (state) =>
    ssh.requests.some(
      (r) => r.request === 3 && r.value === 5 && r.index === ((state << 8) | 1),
    );
  check(
    "a SuperSpeed hub's port whose device is given up on: its link in eSS.Disabled, the device gone from there",
    logged(/1-7\.1: enumeration failed: .*port disabled/) &&
      link(4) &&
      !link(5) &&
      node("1-7.1") === null,
    json(ssh.requests.filter((r) => r.request === 3)),
  );
  pair.plug(1, new VendorModel({ product: "Bad, Slowly" }));
  await settled();
  check("it's found on the USB 2.0 hub's port", device("1-3.1") !== null);
  ssh.ports[1].child = new VendorModel({ product: "Good", speed: "super" });
  pair.unplug(1);
  await settled();
  check(
    "once it's unplugged there, the SuperSpeed port looks for devices again (Rx.Detect)",
    link(5) && device("1-7.1")?.product === "Good",
  );
  hc.unplug(7);
  await settled();

  // Too much current from all a hub's ports together.
  pair.plug(2, new VendorModel({ product: "Hungry" }));
  await settled();
  const hungry = device("1-3.2") !== null;
  pair.hubOverCurrent(true);
  await settled();
  const without = device("1-3.2") === null;
  pair.hubOverCurrent(false);
  await settled();
  check(
    "a hub's over-current: what's on its ports goes, and is back as they get their power back",
    hungry && without && device("1-3.2") !== null,
    `${hungry} ${without}`,
  );
  hc.unplug(3);
  await settled();

  // Over-currents that keep coming: the port's power back at once three times, then after a while.
  const och = new HubModel({
    speed: "high",
    ports: 2,
    selfPowered: true,
    product: "OC Hub",
  });
  hc.plug(7, och);
  await settled();
  const powered = () => (och.ports[1].status & (1 << 8)) !== 0;
  for (let i = 0; i < 4; i++) {
    och.overCurrent(1, true);
    await sleep(50);
    och.overCurrent(1, false);
    await sleep(i < 3 ? 200 : 300);
  }
  check(
    "a fourth over-current within a minute: its power isn't back at once",
    logged(/hub 1-7: port 1: over-current again: power back in 2 s/) &&
      !powered(),
    och.ports[1].status.toString(16),
  );
  check("but after the pause", await until(powered, 4000));
  hc.unplug(7);
  await settled();

  // PL2303: the divisor whose rate is nearest; what's slower than the slowest isn't had.
  check(
    "PL2303 HX: 31250 baud (MIDI) is 192 x 4^3; 40 baud can't be had",
    k.pl2303Rate("PL2303HX", 31250) === (0x80000000 | (6 << 8) | 0xc0) >>> 0 &&
      k.pl2303Rate("PL2303HX", 40) === null,
    String(k.pl2303Rate("PL2303HX", 31250)?.toString(16)),
  );
}

// --- Bugs an audit of the drivers found: fixed.
{
  const diskOn = (port) =>
    k
      .allDisks()
      .find(
        (d) => d.device?.path().includes(`1-${port}:`) && d.parent === null,
      );
  const outcome = (p) =>
    p.then(
      () => "ok",
      (e) => e.fault ?? e.message,
    );
  const sent = (s, op) => s.commands.filter((c) => c === op).length;
  const sector = () => new Uint8Array(512).fill(0x77);

  // A card swapped between two polls: the poll's TEST UNIT READY hears of it, once.
  let s = new StickModel({ product: "Reader" });
  hc.plug(8, s);
  await settled();
  let disk = diskOn(8);
  s.faults.push({ check: [6, 0x29, 0] });
  await until(() => s.faults.length === 0, 5000);
  await sleep(300);
  check(
    "a poll that hears of a reset (29h) keeps the disk",
    disk !== undefined && !disk.gone,
  );
  s.faults.push({ check: [6, 0x28, 0] });
  check(
    "a poll that hears of another medium (28h) takes the disk away, and makes another",
    (await until(() => disk.gone && diskOn(8) !== undefined, 8000)) &&
      diskOn(8) !== disk,
  );
  disk = diskOn(8);
  s.faults.push({ check: [6, 0x28, 0] });
  const flushed = await outcome(disk.flush());
  check(
    "and so does a flush that does, which fails as gone",
    flushed === "gone" && disk.gone,
    flushed,
  );
  await until(() => diskOn(8) !== undefined, 8000);

  // Commands that fail with empty sense data.
  disk = diskOn(8);
  const empty = { check: [0, 0, 0] };
  s.faults.push(empty);
  let was = sent(s, 0x2a);
  let how = await outcome(disk.write(5, 1, sector()));
  check(
    "a failed write with empty sense data is sent again",
    how === "ok" && sent(s, 0x2a) === was + 2 && s.media[5 * 512] === 0x77,
    how,
  );
  s.faults.push(empty, empty, empty, empty);
  how = await outcome(disk.write(6, 1, sector()));
  check("one that keeps failing so isn't done", how === "io", how);
  s.faults.push(empty, empty, empty, empty);
  how = await outcome(disk.flush());
  check("nor is such a flush", how === "io", how);

  // Deferred errors.
  s.faults.push({ check: [1, 0x0c, 0], deferred: true });
  was = sent(s, 0x2a);
  how = await outcome(disk.write(7, 1, sector()));
  check(
    "a write that hears of an earlier one's recovered error is sent again",
    how === "ok" && sent(s, 0x2a) === was + 2 && s.media[7 * 512] === 0x77,
    how,
  );
  s.faults.push({ check: [3, 0x0c, 0], deferred: true });
  how = await outcome(disk.write(8, 1, sector()));
  const flushes = [await outcome(disk.flush()), await outcome(disk.flush())];
  check(
    "one that hears of an earlier write that was lost too, and the next flush fails",
    how === "ok" && s.media[8 * 512] === 0x77 && flushes.join() === "media,ok",
    `${how} ${flushes.join()}`,
  );
  hc.unplug(8);
  await settled();

  // TEST UNIT READY that always fails, without a reason.
  class Mute extends StickModel {
    cbw(b) {
      if (b[15] === 0x00) this.faults.unshift(empty);
      super.cbw(b);
    }
  }
  hc.plug(8, new Mute({ product: "Mute" }));
  await settled();
  await until(() => diskOn(8) !== undefined, 3000);
  check(
    "a stick whose TEST UNIT READY always fails without a reason: READ CAPACITY says",
    diskOn(8) !== undefined,
  );
  hc.unplug(8);
  await settled();

  // A disk that isn't removable.
  s = new StickModel({ product: "Fixed", fixed: true });
  hc.plug(8, s);
  await settled();
  disk = diskOn(8);
  s.faults.push({ check: [6, 0x28, 0] });
  how = await outcome(disk.write(9, 1, sector()));
  check(
    "a unit attention 28h from a disk that isn't removable: the write is sent again",
    how === "ok" && !disk.gone && s.media[9 * 512] === 0x77,
    how,
  );
  hc.unplug(8);
  await settled();

  // A bad medium in it as it's plugged in, then a good one.
  class Unreadable extends StickModel {
    bad = true;
    cbw(b) {
      if (b[15] === 0x25 && this.bad)
        this.faults.unshift({ check: [3, 0x30, 0] });
      super.cbw(b);
    }
  }
  s = new Unreadable({ product: "Bad Card" });
  hc.plug(8, s);
  await settled();
  how = node("1-8:1.0")?.instance?.status();
  s.bad = false;
  check(
    "a reader plugged in with a medium that can't be read is asked again",
    /MEDIUM ERROR/.test(how) &&
      (await until(() => diskOn(8) !== undefined, 8000)),
    how,
  );
  hc.unplug(8);
  await settled();

  // UAS with streams: a Response IU, and a data pipe that halts under several commands.
  const u = new UasModel({ product: "UAS", speed: "super" });
  hc.plug(6, u);
  await settled();
  disk = diskOn(6);
  const b = new Uint8Array(512);
  u.faults.push("response");
  how = await outcome(disk.read(3, 1, b));
  check(
    "a Response IU to a command: its data transfer is called off, and it's sent again",
    how === "ok" &&
      b[0] === ((3 * 512 * 3) & 0xff) &&
      [...u.slot.inFlight.keys()].every((key) => key % 256 !== 0x83),
    `${how} ${[...u.slot.inFlight.keys()].join()}`,
  );
  const { resets } = u;
  u.clears = 0;
  u.faults.push(null, "hang", "data-error");
  const t0 = performance.now();
  const all = await Promise.all(
    [20, 21, 22].map(async (lba) => {
      const into = new Uint8Array(512);
      const r = await outcome(disk.read(lba, 1, into));
      return r === "ok" && into[0] === ((lba * 512 * 3) & 0xff);
    }),
  );
  const ms = (performance.now() - t0) * SPEED;
  check(
    "a data pipe that halts under three commands: cleared once, and they go again at once",
    all.every((x) => x) && u.clears === 1 && u.resets === resets && ms < 10000,
    `${all.join()}, ${u.clears} clears, ${u.resets - resets} resets, ${Math.round(ms)} ms`,
  );
  hc.unplug(6);
  await settled();

  // A SuperSpeed port enables itself: a replug it only says as a change.
  const ss = new HubModel({
    speed: "super",
    ports: 2,
    selfPowered: true,
    product: "SS Hub",
  });
  hc.plug(7, ss);
  await settled();
  let from = T.log.length;
  ss.plug(1, new VendorModel({ product: "First", speed: "super" }), {
    stuck: true,
  });
  await until(() => device("1-7.1") !== null);
  await settled();
  check(
    "a SuperSpeed device that took a warm reset, and so connected again, is enumerated once",
    device("1-7.1")?.product === "First" &&
      !T.log.slice(from).some((l) => /1-7\.1: disconnected/.test(l)),
    T.log.slice(from).join(" | "),
  );
  ss.ports[1].child = new VendorModel({ product: "Second", speed: "super" });
  ss.ports[1].change |= 1;
  ss.notify(1);
  await until(() => device("1-7.1")?.product === "Second");
  await settled();
  check(
    "one replaced before its port was looked at is enumerated anew",
    device("1-7.1")?.product === "Second",
    device("1-7.1")?.product,
  );

  // A hub whose requests fail now and then goes on.
  const { classRequest } = ss;
  let failing = 1;
  ss.classRequest = async (r, data) => {
    if (r.request === 0 && (r.requestType & 0x1f) === 3 && failing-- > 0)
      throw new k.UsbError("transaction", "lost");
    return classRequest.call(ss, r, data);
  };
  ss.plug(2, new VendorModel({ product: "Third", speed: "super" }));
  await until(() => device("1-7.2") !== null);
  await settled();
  check(
    "a port's status that can't be read once: what's on it is found",
    device("1-7.2")?.product === "Third",
  );
  ss.classRequest = classRequest;
  ss.unplug(2);
  await settled();
  check("and the hub's ports are still watched", device("1-7.2") === null);
  ss.slot.resetEndpoint = async () => {
    delete ss.slot.resetEndpoint;
    throw new Error("Configure Endpoint: no");
  };
  ss.slot.failAll(new k.UsbError("transaction", "lost"), 0x81);
  // (The model still waits for that one, which would take the next change.)
  ss.changes.push(0);
  await sleep(500);
  ss.plug(2, new VendorModel({ product: "Fourth", speed: "super" }));
  await until(() => device("1-7.2") !== null);
  await settled();
  check(
    "so they are after the controller failed to clear its status change endpoint",
    device("1-7.2")?.product === "Fourth",
  );

  // One device the controller fails to release as its hub goes.
  ss.ports[1].child.slot.release = async () => {
    throw new Error("Disable Slot: no");
  };
  hc.unplug(7);
  await settled();
  check(
    "a hub unplugged, one of whose devices the controller fails to release: they all go",
    ["1-7", "1-7.1", "1-7.2"].every((n) => node(n) === null) &&
      logged(/1-7\.1: releasing it: Disable Slot: no/),
  );

  // Endpoints two configurations, or settings, have.
  const pair = (alt, addr) => ({
    number: 0,
    alt,
    cls: 0xff,
    endpoints: [{ addr, type: 2, mps: 512 }],
  });
  const two = new VendorModel({
    product: "Two",
    configs: [
      { interfaces: [pair(0, 0x02)] },
      { interfaces: [pair(0, 0x02), pair(1, 0x02)] },
    ],
  });
  hc.plug(7, two);
  await settled();
  two.slot.configured = [];
  await device("1-7").chooseConfiguration(2);
  await device("1-7").setInterface(0, 1);
  check(
    "an endpoint both configurations have is dropped and added, its toggle starting over; so is one both settings have",
    json(two.slot.configured) === "[[],[2],[],[2]]",
    json(two.slot.configured),
  );
  hc.unplug(7);
  await settled();

  // Interfaces listed twice, and an endpoint two have.
  const twice = k
    .parseConfiguration(
      configuration(
        {
          interfaces: [
            { number: 0, cls: 3, endpoints: [{ addr: 0x81, type: 3 }] },
            {
              number: 0,
              cls: 8,
              extra: [[3, 0x24, 1]],
              endpoints: [{ addr: 0x82, type: 2 }],
            },
            {
              number: 1,
              cls: 3,
              endpoints: [
                { addr: 0x81, type: 3 },
                { addr: 0x83, type: 3 },
              ],
            },
            { number: 1, alt: 1, cls: 3, endpoints: [{ addr: 0x83, type: 3 }] },
          ],
        },
        1,
      ),
      "high",
    )
    .interfaces.map(
      (i) =>
        `${i.number}.${i.alternate}:${i.endpoints.map((e) => e.address).join("+")}/${i.extra.length}`,
    );
  check(
    "an interface's setting listed twice is the first; an endpoint is the first interface's that has it",
    twice.join() === "0.0:129/0,1.0:131/0,1.1:131/0",
    twice.join(),
  );

  // Report descriptors that would take all the memory there is.
  const parse = (...parts) => {
    try {
      return k.parseReportDescriptor(bytes(...parts));
    } catch (e) {
      return e.message;
    }
  };
  const bit = [0x75, 1, 0x95, 1];
  const many = (n, x) => Array.from({ length: n }, () => x);
  const deep = parse(bit, many(2000, 0xa0), many(2000, 0x80));
  const wide = parse(bit, many(2000, 0x80));
  const used = parse(
    bit,
    many(60, [0x85, 1]).flatMap((x, i) => [
      x[0],
      i + 1,
      0x19,
      0,
      0x2a,
      0xff,
      0xff,
      0x81,
      2,
    ]),
  );
  const fine = parse(bit, 0xa1, 1, many(200, 0x80), 0xc0);
  check(
    "report descriptors nested too deep, with too many fields or usages are refused",
    /collections deep/.test(deep) &&
      /more than 256 fields/.test(wide) &&
      /more than 65536 usages/.test(used),
    [deep, wide, used].map((x) => json(x).slice(0, 80)).join(" | "),
  );
  check(
    "fields in the same collections share the list of them",
    fine.reports?.[0].fields.length === 200 &&
      fine.reports[0].fields[0].within.length === 1 &&
      fine.reports[0].fields.every(
        (f) => f.within === fine.reports[0].fields[0].within,
      ),
  );

  // A keyboard whose interrupt OUT endpoint stalls once, and whose reports fail for a while with a key held.
  class Flaky extends HidModel {
    stalls = 0;
    halted = false;
    failing = 0;
    async control(r, data) {
      if (r.requestType === 2 && r.request === 1 && r.index === 2)
        this.halted = false;
      return super.control(r, data);
    }
    async transfer(ep, data) {
      if (ep === 0x02 && (this.halted || this.stalls-- > 0)) {
        this.halted = true;
        throw stall();
      }
      if (ep === 0x81 && this.failing > 0) {
        this.failing--;
        throw new k.UsbError("transaction", "lost");
      }
      return super.transfer(ep, data);
    }
    reset() {
      super.reset();
      this.resets = (this.resets ?? 0) + 1;
    }
  }
  const kbd = new Flaky({
    speed: "full",
    product: "Flaky Keyboard",
    boot: 1,
    report: bootKeyboard(),
    out: true,
  });
  hc.plug(7, kbd);
  await settled();
  const lights = (capsLock) =>
    T.leds({ numLock: false, capsLock, scrollLock: false });
  kbd.stalls = 1;
  kbd.outs.length = 0;
  lights(true);
  await sleep(200);
  const control = kbd.sets.filter((x) => x.request === 0x09);
  lights(false);
  await sleep(200);
  check(
    "a keyboard's lights that its OUT endpoint stalls go by SET_REPORT, the next by the endpoint again",
    control.length === 1 &&
      control[0].data?.[0] === 2 &&
      kbd.outs.length === 1 &&
      kbd.outs[0][0] === 0,
    `${json(control)} ${json(kbd.outs)}`,
  );
  T.input.length = 0;
  const had = kbd.resets;
  kbd.failing = 12;
  kbd.send(0, 0, 4, 0, 0, 0, 0, 0);
  await until(() => kbd.resets > had, 5000);
  const held = keyEvents().join(" ");
  await settled();
  kbd.send(0, 0, 5, 0, 0, 0, 0, 0);
  await sleep(100);
  check(
    "a keyboard whose reports keep failing lets go of its keys, is reset, and goes on",
    held === "KeyA+ KeyA-" && keyEvents().join(" ") === `${held} KeyB+`,
    `${held} | ${keyEvents().join(" ")}`,
  );
  hc.unplug(7);
  await settled();

  // A controller started again while a device on it fails its last attempt.
  const other = new FakeHc(2);
  const at = k.addDevice(k.root, new k.Device("pci", "00:04.0", "another"));
  let tries = 0;
  let disabled = 0;
  other.disablePort = async () => void disabled++;
  class Hopeless extends VendorModel {
    async control(r, data) {
      if (r.request === 6 && r.length === 18 && ++tries === 3)
        k.usbDropHost(other);
      return super.control(r, data);
    }
  }
  other.plug(1, new Hopeless({ product: "Hopeless", failEnumerations: 9 }));
  await k.usbAddHost(other, at);
  check(
    "a device given up on as its controller is started again: the port is left to the new one",
    tries === 3 && disabled === 0 && at.children.length === 0,
    `${tries} tries, disabled ${disabled} times, ${at.children.length} nodes`,
  );
}

// --- NVIDIA's EHCI controllers want their QHs, iTDs and siTDs below 2 GiB. (Last: memory's above that from here on.)
{
  const nvidia = () => {
    const dev = new k.Device("pci", "00:02.2", "nForce4 EHCI");
    dev.pci = { vendorId: 0x10de, deviceId: 0x005b };
    dev.pciEnable = () => {};
    dev.memBar = () => ({ u32: (o) => [0x01000020, 2, 0][o / 4] });
    return new k.Ehci(dev);
  };
  const early = nvidia();
  T.dmaFrom = 2 ** 31;
  const taken = [];
  let why = null;
  try {
    for (let i = 0; i < 1000; i++) taken.push(early.takeQh(), early.takeItd());
  } catch (e) {
    why = e;
  }
  check(
    "nForce EHCI: its QHs and iTDs are below 2 GiB, or not to be had",
    taken.length >= 128 &&
      taken.every((m) => m.phys < 2 ** 31) &&
      why?.status === "error",
    `${taken.length}: ${why?.message}`,
  );
  let refused = "";
  try {
    nvidia();
  } catch (e) {
    refused = e.message;
  }
  check(
    "one with no memory there isn't started",
    /below 2 GiB/.test(refused),
    refused,
  );
}

console.log(`${checks - failures} of ${checks} checks passed`);
process.exit(failures ? 1 : 0);
