// The ACPI namespace, through acpi.js (packages/acpi.js): the DSDT and
// SSDTs loaded, then initialised (_REG, the _INIs), then \_PIC(1)
// (interrupts go through the IOAPIC). Its host is the kernel's: timeNow,
// the log, physical memory, port I/O on x86-64, and PCI's configuration
// space through ECAM where the MCFG has it (else, on x86-64, ports 0xCF8
// and 0xCFC); the embedded controller (the ECDT's, else the first
// PNP0C09's) for EmbeddedControl regions, and the PCCT's subspaces for PCC
// ones. Evaluating names afterwards: evaluate("\\_S5"), evaluateNode().
import {
  mapPhys,
  physCompareExchange,
  physRead,
  physWrite,
  print,
  timeNow,
} from "jsos:intrinsics";
import {
  DEVICE,
  EmbeddedController,
  Interpreter,
  METHOD,
  describe,
  deviceStatus as amlDeviceStatus,
  evaluate as amlEvaluate,
  evaluateNode as amlEvaluateNode,
  hardwareId,
  initialize,
  installRegionHandler,
  integer,
  PccHandler,
  parseEcdt,
  parsePcct,
  SPACE_EC,
  SPACE_PCC,
  sleepType as amlSleepType,
  walk,
} from "acpi.js";
import type { AccessWidth, Host, Node, Obj, PciAddress, Table } from "acpi.js";
import { acpi, tableBytes } from "./acpi";
import type { Gas, TableHeader } from "./acpi";
import { Phys, inb, inl, inw, outb, outl, outw } from "@/hw/io";

export { hardwareId } from "acpi.js";
export type { Node, Obj } from "acpi.js";

let interp: Interpreter | null = null;
let ec: EmbeddedController | null = null;
let ecGpe: number | null = null;

export type AmlSummary = {
  tables: string[];
  bytes: number;
  names: number;
  methods: number;
  devices: number;
  initialised: number;
  loadErrors: number;
  initErrors: number;
  ms: number;
};
let summary: AmlSummary | null = null;

function tableOf(h: TableHeader): Table {
  return {
    signature: h.signature,
    oemId: h.oem,
    oemTableId: h.oemTable,
    address: h.address,
    bytes: tableBytes(h),
  };
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function portIn(port: number, width: AccessWidth): number {
  return width === 8 ? inb(port) : width === 16 ? inw(port) : inl(port);
}

function portOut(port: number, width: AccessWidth, value: number): void {
  if (width === 8) outb(port, value);
  else if (width === 16) outw(port, value);
  else outl(port, value);
}

const PCI_ADDRESS = 0xcf8;
const PCI_DATA = 0xcfc;

// A PCI function's configuration space at `off`: through ECAM if the MCFG
// covers it, else configuration mechanism #1 (the first 256 bytes only;
// x86's ports).
function pciConfig(
  p: PciAddress,
  off: number,
  width: AccessWidth,
  value: number,
  write: boolean,
): number {
  const a = acpi();
  const range = a
    ? a.ecam.find(
        (e) =>
          e.segment === p.segment && p.bus >= e.startBus && p.bus <= e.endBus,
      )
    : undefined;
  if (range !== undefined) {
    const addr =
      range.base +
      (p.bus - range.startBus) * 1048576 +
      p.device * 32768 +
      p.fn * 4096 +
      off;
    mapPhys(addr - (addr % 4096), 4096, true);
    if (write) physWrite(addr, width, value);
    return write ? 0 : physRead(addr, width);
  }
  if (__JSOS_ARCH__ !== "x86_64" || p.segment !== 0 || off >= 256) {
    throw new Error(
      `PCI config ${p.segment}:${p.bus}:${p.device}.${p.fn}+${off}: no ECAM for it`,
    );
  }
  outl(
    PCI_ADDRESS,
    (0x80000000 |
      (p.bus << 16) |
      (p.device << 11) |
      (p.fn << 8) |
      (off & 0xfc)) >>>
      0,
  );
  const port = PCI_DATA + (off & 3);
  if (write) {
    portOut(port, width, value);
    return 0;
  }
  return portIn(port, width);
}

// The firmware's global lock (ACPI 6.5, 5.2.10.1): the FACS's dword at 16,
// whose bit 1 says it's owned and bit 0 that the other side waits for it.
// Taken by setting "owned" (and "pending", if it already was); given back
// by clearing both, and if the firmware was waiting, telling it with
// PM1's GBL_RLS. Its letting go is waited for by trying again (the SCI's
// GBL_STS isn't enabled), for as long as Acquire says, and a second at
// most.
const GL_PENDING = 1;
const GL_OWNED = 2;
const GBL_RLS = 1 << 2;
const GLOBAL_LOCK_MS = 1000;
const FACS_SIGNATURE = 0x53434146; // "FACS"

/** The global lock's physical address, or 0 (no FACS, or a hardware-reduced machine, which has none). */
function globalLockAddress(): number {
  const a = acpi();
  const f = a === null ? null : a.fadt;
  if (f === null || f.facs === 0 || f.hardwareReduced || f.facs % 8 !== 0)
    return 0;
  mapPhys(f.facs, 64, false);
  if (physRead(f.facs, 32) !== FACS_SIGNATURE || physRead(f.facs + 4, 32) < 24)
    return 0;
  return f.facs + 16;
}

/** Sets "owned" (and "pending" if it was owned): whether it's ours now. */
function tryGlobalLock(at: number): boolean {
  for (;;) {
    const old = physRead(at, 32);
    const owned = (old & GL_OWNED) !== 0;
    const v = ((old & ~3) | GL_OWNED | (owned ? GL_PENDING : 0)) >>> 0;
    if (physCompareExchange(at, old, v) === old) return !owned;
  }
}

/** Waits for the lock `ms` at most (a second, if that's longer): whether it's ours. */
function acquireGlobalLock(at: number, ms: number): boolean {
  const end = timeNow() + Math.min(ms, GLOBAL_LOCK_MS);
  while (!tryGlobalLock(at)) {
    if (timeNow() > end) return false;
  }
  return true;
}

function releaseGlobalLock(at: number): void {
  for (;;) {
    const old = physRead(at, 32);
    if (physCompareExchange(at, old, (old & ~3) >>> 0) !== old) continue;
    if ((old & GL_PENDING) === 0) return;
    const f = acpi()?.fadt;
    if (f)
      for (const g of [f.pm1aControl, f.pm1bControl]) setControlBit(g, GBL_RLS);
    return;
  }
}

/** Writes `bit` into a PM1 control register, the rest as it reads. */
function setControlBit(g: Gas | null, bit: number): void {
  if (g === null) return;
  if (g.space === "io") outw(g.address, inw(g.address) | bit);
  else if (g.space === "memory")
    physWrite(g.address, 16, physRead(g.address, 16) | bit);
}

function kernelHost(findTable: Host["findTable"]): Host {
  const host: Host = {
    now: () => timeNow(),
    log: (message) => print(`aml: ${message}`),
    mapMemory: (address, length, uncached) =>
      mapPhys(address, length, uncached),
    readMemory: (address, width) => physRead(address, width),
    writeMemory: (address, width, value) => physWrite(address, width, value),
    readPciConfig: (p, offset, width) => pciConfig(p, offset, width, 0, false),
    writePciConfig: (p, offset, width, value) => {
      pciConfig(p, offset, width, value, true);
    },
    findTable,
  };
  const lock = globalLockAddress();
  if (lock !== 0) {
    host.acquireGlobalLock = (ms) => acquireGlobalLock(lock, ms);
    host.releaseGlobalLock = () => releaseGlobalLock(lock);
  }
  if (__JSOS_ARCH__ === "x86_64") {
    host.readIo = portIn;
    host.writeIo = portOut;
  }
  return host;
}

/** The interpreter with the namespace loaded, or null (no ACPI, or not started yet). */
export function aml(): Interpreter | null {
  return interp;
}

export function amlSummary(): AmlSummary | null {
  return summary;
}

/**
 * Loads the DSDT and SSDTs and initialises the namespace. Lines for the
 * boot log; nothing happens without a DSDT.
 */
export function startAml(): string[] {
  if (interp !== null) return [];
  const a = acpi();
  if (a === null || a.fadt === null || a.fadt.dsdt === 0)
    return ["aml: no DSDT"];
  const headers = a.tables.filter(
    (t) => (t.signature === "DSDT" || t.signature === "SSDT") && t.checksumOk,
  );
  const dsdt = headers.find((t) => t.signature === "DSDT");
  if (dsdt === undefined) return ["aml: the DSDT's checksum is wrong"];
  // The DSDT first, then the SSDTs in the order the XSDT lists them.
  const tables = [dsdt, ...headers.filter((t) => t.signature === "SSDT")].map(
    tableOf,
  );
  return loadNamespace(tables, (sig, oem, oemTable) => {
    const h = a.tables.find(
      (t) =>
        t.signature === sig &&
        (oem === "" || t.oem === oem) &&
        (oemTable === "" || t.oemTable === oemTable),
    );
    return h === undefined ? null : tableOf(h);
  });
}

/** Loads definition blocks (the DSDT first) into a new namespace and initialises it. */
export function loadNamespace(
  tables: Table[],
  findTable: Host["findTable"],
): string[] {
  const t0 = timeNow();
  const it = new Interpreter(kernelHost(findTable));
  it.timing = true;
  interp = it;
  // What _OSI says yes to besides Windows (acpi.js says no to these until told).
  for (const f of [
    "Module Device",
    "Processor Device",
    "3.0 Thermal Model",
    "Processor Aggregator Device",
  ])
    it.installInterface(f);
  const s: AmlSummary = {
    tables: [],
    bytes: 0,
    names: 0,
    methods: 0,
    devices: 0,
    initialised: 0,
    loadErrors: 0,
    initErrors: 0,
    ms: 0,
  };
  for (const t of tables) {
    try {
      it.load(t);
    } catch (e) {
      it.log(`loading ${t.signature} failed: ${errorText(e)}`);
      s.loadErrors++;
    }
    s.tables.push(t.signature);
    s.bytes += t.bytes.length;
  }
  s.loadErrors += it.loadErrors;
  // The ECDT's EC is there before the namespace is initialised, so that
  // _INIs (and _REG) can use its regions; else the PNP0C09 device's, after.
  ec = null;
  ecGpe = null;
  const ecdt =
    it.host.readIo !== undefined && findTable !== undefined
      ? findTable("ECDT", "", "")
      : null;
  if (ecdt !== null) {
    const e = parseEcdt(ecdt.bytes);
    ec = EmbeddedController.fromEcdt(it, e);
    if (ec !== null) {
      installRegionHandler(it, SPACE_EC, ec);
      ecGpe = e.gpe;
    }
  }
  // PCC regions, through the PCCT's subspaces.
  const pcct = findTable !== undefined ? findTable("PCCT", "", "") : null;
  if (pcct !== null) {
    installRegionHandler(
      it,
      SPACE_PCC,
      new PccHandler(it, parsePcct(pcct.bytes)),
    );
  }
  const init = initialize(it);
  if (it.host.readIo !== undefined && (ec === null || ec.device === null)) {
    const found = findEc(it);
    if (found === null) {
      // (The ECDT's, if there is one, without a device: no _Qxx.)
    } else if (ec === null) {
      ec = found;
      installRegionHandler(it, SPACE_EC, found);
    } else if (
      found.commandPort === ec.commandPort &&
      found.dataPort === ec.dataPort
    ) {
      // The ECDT named no device of the namespace's: the one with its ports is it.
      ec.device = found.device;
      ec.useGlobalLock = found.useGlobalLock;
    }
  }
  s.initialised = init.initialized;
  s.initErrors = init.errors;
  const pic = it.find("\\_PIC");
  if (pic !== null && amlEvaluateNode(it, pic, [integer(1)]) === null)
    s.initErrors++;
  walk(it.root, (n) => {
    s.names++;
    if (n.obj.type === METHOD) s.methods++;
    if (n.obj.type === DEVICE) s.devices++;
    return true;
  });
  s.ms = timeNow() - t0;
  summary = s;
  return describeAml(s);
}

/** The first PNP0C09 that's present and has its ports in its _CRS. */
function findEc(it: Interpreter): EmbeddedController | null {
  let found: EmbeddedController | null = null;
  walk(it.root, (n) => {
    if (found !== null) return false;
    if (n.obj.type !== DEVICE) return true;
    const hid = n.child("_HID");
    const v = hid === undefined ? null : amlEvaluateNode(it, hid);
    if (v === null || hardwareId(v) !== "PNP0C09") return true;
    if ((amlDeviceStatus(it, n) & 1) === 0) return true;
    found = EmbeddedController.fromDevice(it, n);
    return found === null;
  });
  return found;
}

/**
 * The embedded controller, if there is one, and the GPE (of the FADT's
 * blocks) its events come on: its _GPE, else the ECDT's; null if neither
 * names one (its events are left alone).
 */
export function embeddedController(): {
  ec: EmbeddedController;
  gpe: number | null;
} | null {
  if (ec === null) return null;
  const g = ec.gpe();
  if (g !== null) return { ec, gpe: g.block === null ? g.gpe : null };
  return { ec, gpe: ecGpe };
}

/** For the boot log (timed: for the terminal, where it may vary). */
export function describeAml(s: AmlSummary, timed = false): string[] {
  const errors = s.loadErrors + s.initErrors;
  const s5 = sleepType(5);
  const states: string[] = [];
  for (let i = 0; i <= 5; i++) {
    const t = sleepType(i);
    if (t !== null) states.push(`S${i} (${t[0]}/${t[1]})`);
  }
  return [
    `aml: ${s.tables.join(" + ")} (${s.bytes} bytes of AML)${timed ? ` in ${Math.round(s.ms * 10) / 10} ms` : ""}: ${s.names} names, ${s.methods} methods, ${s.devices} devices, ${s.initialised} _INI run${s5 ? `, S5 sleep type ${s5[0]}/${s5[1]}` : ", no S5"}${errors ? `, ${errors} errors` : ""}`,
    `aml: sleep states ${states.length ? states.join(", ") : "none"}`,
  ];
}

/** A device's _STA: present (bit 0), enabled (1), shown (2), functioning (3); 0xF without one. */
export function deviceStatus(n: Node): number {
  return interp === null ? 0x0f : amlDeviceStatus(interp, n);
}

/** Evaluates `path` (a method is called with `args`): its value, or null if it isn't there or failed. */
export function evaluate(
  path: string,
  args: Obj[] = [],
  scope: Node | null = null,
): Obj | null {
  const it = interp;
  return it === null ? null : amlEvaluate(it, path, args, scope ?? it.root);
}

export function evaluateNode(n: Node, args: Obj[] = []): Obj | null {
  return interp === null ? null : amlEvaluateNode(interp, n, args);
}

/** An integer argument for evaluate(). */
export function amlInt(n: number): Obj {
  return integer(n);
}

/** \_Sx's SLP_TYPa and SLP_TYPb, or null if the state isn't supported. */
export function sleepType(state: number): [number, number] | null {
  return interp === null ? null : amlSleepType(interp, state);
}

/** How fast the interpreter has run so far: opcodes, over the time spent in AML. */
export function opsLine(): string {
  const it = interp;
  if (it === null) return "aml: no namespace";
  const ms = it.busyMs;
  const rate = ms > 0 ? Math.round((it.ops * 1000) / ms) : 0;
  return `aml: ${it.ops} ops in ${Math.round(ms * 10) / 10} ms, ${rate} ops/s`;
}

/** The namespace as indented lines, `path`'s subtree only, `depth` levels at most. */
export function namespaceLines(path: string, depth: number): string[] {
  const it = interp;
  if (it === null) return ["aml: no namespace"];
  const top = it.find(path);
  if (top === null) return [`aml: ${path}: no such name`];
  const out: string[] = [];
  walk(top, (n, d) => {
    let pad = "";
    for (let i = 0; i < d; i++) pad += "  ";
    out.push(`${pad}${d === 0 ? n.path() : n.name} ${describe(n.obj)}`);
    return d < depth;
  });
  return out;
}

export function describeValue(o: Obj): string {
  return describe(o);
}
