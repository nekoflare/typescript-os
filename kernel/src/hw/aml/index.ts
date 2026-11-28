// The ACPI namespace, from the DSDT and SSDTs through the AML interpreter
// (interpreter.ts): loading them, then the initialisation an OS does
// (uACPI's uacpi_namespace_load and uacpi_namespace_initialize): _REG for
// the address spaces there are handlers for, then \_INI, \_SB._INI and each
// present device's _INI (_STA says what's present; children of a device
// that is neither present nor functioning are skipped), then \_PIC(1)
// (interrupts go through the IOAPIC). Evaluating names afterwards:
// evaluate("\\_S5"), evaluateInt(node, "_STA").
import { print, timeNow } from "jsos:intrinsics";
import { acpi } from "../acpi";
import type { TableHeader } from "../acpi";
import { Phys } from "../io";
import { AmlError, Interpreter } from "./interpreter";
import type { Table } from "./interpreter";
import { DEVICE, INTEGER, Integer, METHOD, Node, Obj, PACKAGE, POWER_RESOURCE, PROCESSOR, Package, REFERENCE, REGION, Ref, Region, THERMAL_ZONE, walk } from "./objects";
import { spaceSupported } from "./regions";
import * as U from "./u64";

export { hardwareId } from "./interpreter";
export type { Node, Obj } from "./objects";

let interp: Interpreter | null = null;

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

function tableBytes(h: TableHeader): Table {
  const p = new Phys(h.address, h.length);
  const bytes = new Uint8Array(h.length);
  for (let i = 0; i < h.length; i++) bytes[i] = p.u8(i);
  return { signature: h.signature, oemId: h.oem, oemTableId: h.oemTable, address: h.address, bytes };
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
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
  if (a === null || a.fadt === null || a.fadt.dsdt === 0) return ["aml: no DSDT"];
  const headers = a.tables.filter((t) => (t.signature === "DSDT" || t.signature === "SSDT") && t.checksumOk);
  const dsdt = headers.find((t) => t.signature === "DSDT");
  if (dsdt === undefined) return ["aml: the DSDT's checksum is wrong"];
  // The DSDT first, then the SSDTs in the order the XSDT lists them.
  const tables = [dsdt, ...headers.filter((t) => t.signature === "SSDT")].map(tableBytes);
  return loadNamespace(tables, (sig, oem, oemTable) => {
    const h = a.tables.find((t) => t.signature === sig && (oem === "" || t.oem === oem) && (oemTable === "" || t.oemTable === oemTable));
    return h === undefined ? null : tableBytes(h);
  });
}

/** Loads definition blocks (the DSDT first) into a new namespace and initialises it. */
export function loadNamespace(tables: Table[], source: ((sig: string, oem: string, oemTable: string) => Table | null) | null): string[] {
  const t0 = timeNow();
  const it = new Interpreter();
  // Integers are 32 bits wide if the DSDT is revision 1.
  it.wide = tables[0].bytes[8] >= 2;
  it.tableSource = source;
  interp = it;
  const s: AmlSummary = { tables: [], bytes: 0, names: 0, methods: 0, devices: 0, initialised: 0, loadErrors: 0, initErrors: 0, ms: 0 };
  for (const t of tables) {
    try {
      it.load(t);
    } catch (e) {
      print(`aml: loading ${t.signature} failed: ${errorText(e)}`);
      s.loadErrors++;
    }
    s.tables.push(t.signature);
    s.bytes += t.bytes.length;
  }
  s.loadErrors += it.loadErrors;
  runRegs(it, s);
  initDevices(it, s);
  const pic = it.find("\\_PIC");
  if (pic !== null) safeCall(it, pic, [new Integer(U.ONE)], s);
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

/** For the boot log (timed: for the terminal, where it may vary). */
export function describeAml(s: AmlSummary, timed = false): string[] {
  const errors = s.loadErrors + s.initErrors;
  const s5 = sleepType(5);
  return [
    `aml: ${s.tables.join(" + ")} (${s.bytes} bytes of AML)${timed ? ` in ${Math.round(s.ms * 10) / 10} ms` : ""}: ${s.names} names, ${s.methods} methods, ${s.devices} devices, ${s.initialised} _INI run${s5 ? `, S5 sleep type ${s5[0]}/${s5[1]}` : ", no S5"}${errors ? `, ${errors} errors` : ""}`,
  ];
}

function safeCall(it: Interpreter, node: Node, args: Obj[], s: AmlSummary | null): Obj | null {
  try {
    return it.call(node, args);
  } catch (e) {
    print(`aml: ${node.path()} failed: ${errorText(e)}`);
    if (s !== null) s.initErrors++;
    return null;
  }
}

// _REG(space, 1) in every device with a region in a space there's a handler
// for, once per space: the region can be used now.
function runRegs(it: Interpreter, s: AmlSummary): void {
  const done = new Set<string>();
  walk(it.root, (n) => {
    if (n.obj.type !== REGION) return true;
    const r = n.obj as Region;
    const parent = n.parent;
    if (parent === null || !spaceSupported(r.space)) return true;
    const reg = parent.child("_REG");
    const key = parent.path() + "/" + r.space;
    if (reg === undefined || done.has(key) || r.space >= 0x100) return true;
    done.add(key);
    safeCall(it, reg, [new Integer(U.u64(r.space)), new Integer(U.ONE)], s);
    return true;
  });
}

function isScope(n: Node): boolean {
  const t = n.obj.type;
  return t === DEVICE || t === PROCESSOR || t === THERMAL_ZONE || t === POWER_RESOURCE;
}

/** A device's _STA: present (bit 0), enabled (1), shown (2), functioning (3); 0xF without one. */
export function deviceStatus(n: Node): number {
  const it = interp;
  const sta = n.child("_STA");
  if (it === null || sta === undefined) return 0x0f;
  const v = safeCall(it, sta, [], null);
  return v !== null && v.type === INTEGER ? U.num((v as Integer).v) : 0x0f;
}

function initDevices(it: Interpreter, s: AmlSummary): void {
  for (const path of ["\\_INI", "\\_SB_._INI"]) {
    const n = it.find(path);
    if (n !== null && n.obj.type === METHOD && safeCall(it, n, [], s) !== null) s.initialised++;
  }
  const visit = (n: Node) => {
    // Copied first: _INI may add names.
    for (const c of Array.from(n.children.values())) {
      if (!isScope(c)) {
        if (c.children.size && c.obj.type !== METHOD) visit(c);
        continue;
      }
      const sta = deviceStatus(c);
      if ((sta & 1) === 0) {
        // Not present: its children may still be, if it's functioning.
        if ((sta & 8) !== 0) visit(c);
        continue;
      }
      const ini = c.child("_INI");
      if (ini !== undefined && ini.obj.type === METHOD && safeCall(it, ini, [], s) !== null) s.initialised++;
      visit(c);
    }
  };
  const sb = it.find("\\_SB_");
  if (sb !== null) visit(sb);
  const tz = it.find("\\_TZ_");
  if (tz !== null) visit(tz);
}

/** Evaluates `path` (a method is called with `args`): its value, or null if it isn't there or failed. */
export function evaluate(path: string, args: Obj[] = [], scope: Node | null = null): Obj | null {
  const it = interp;
  if (it === null) return null;
  const n = it.find(path, scope ?? it.root);
  if (n === null) return null;
  return evaluateNode(n, args);
}

export function evaluateNode(n: Node, args: Obj[] = []): Obj | null {
  const it = interp;
  if (it === null) return null;
  try {
    let v = it.call(n, args);
    if (v.type === REFERENCE && (v as Ref).node !== null) v = it.value((v as Ref).node as Node);
    return v;
  } catch (e) {
    if (!(e instanceof AmlError) && !(e instanceof Error)) throw e;
    print(`aml: ${n.path()} failed: ${errorText(e)}`);
    return null;
  }
}

/** An integer argument for evaluate(). */
export function amlInt(n: number): Obj {
  return new Integer(U.u64(n));
}

/** \_Sx's SLP_TYPa and SLP_TYPb (uACPI's get_slp_type_for_state), or null if the state isn't supported. */
export function sleepType(state: number): [number, number] | null {
  const v = evaluate(`\\_S${state}_`);
  if (v === null || v.type !== PACKAGE) return null;
  const items = (v as Package).items;
  const it = interp as Interpreter;
  const intOf = (o: Obj): number | null => {
    const x = o.type === REFERENCE ? it.value((o as Ref).node as Node) : o;
    return x.type === INTEGER ? U.num((x as Integer).v) & 0xffffffff : null;
  };
  if (items.length === 0) return null;
  const a = intOf(items[0]);
  if (a === null) return null;
  if (items.length === 1) return [a & 0xff, (a >>> 8) & 0xff];
  const b = intOf(items[1]);
  return b === null ? null : [a & 0xff, b & 0xff];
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
    out.push(`${pad}${d === 0 ? n.path() : n.name} ${it.describe(n.obj)}`);
    return d < depth;
  });
  return out;
}

export function describeValue(o: Obj): string {
  const it = interp;
  return it === null ? "" : it.describe(o);
}
