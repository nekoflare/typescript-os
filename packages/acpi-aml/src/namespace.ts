// What an OS does with the namespace once its tables are loaded, after
// uACPI's uacpi_namespace_initialize: _REG for the address spaces the host
// has handlers for, then \_INI, \_SB._INI and each present device's _INI
// (_STA says what's present; children of a device that is neither present
// nor functioning are skipped). And what's asked of it afterwards: a
// device's _STA, a sleep state's SLP_TYP values, evaluating a name.
import { AmlError, Interpreter } from "./interpreter.js";
import { DEVICE, INTEGER, Integer, METHOD, Node, PACKAGE, POWER_RESOURCE, PROCESSOR, Package, REFERENCE, REGION, Ref, Region, THERMAL_ZONE, walk } from "./objects.js";
import type { Obj } from "./objects.js";
import { spaceSupported } from "./regions.js";
import * as U from "./u64.js";

/** What initialize() did. */
export type InitResult = {
  /** _INI methods that ran (and returned). */
  initialized: number;
  /** Methods that failed (each logged). */
  errors: number;
};

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Calls `node` (a method, or reads an object) with `args`: what it returns,
 * a reference's object rather than the reference. Null if it failed, which
 * is logged; only AML's errors and Errors are caught.
 */
export function evaluateNode(aml: Interpreter, node: Node, args: Obj[] = []): Obj | null {
  try {
    let v = aml.call(node, args);
    if (v.type === REFERENCE && (v as Ref).node !== null) v = aml.value((v as Ref).node as Node);
    return v;
  } catch (e) {
    if (!(e instanceof AmlError) && !(e instanceof Error)) throw e;
    aml.log(`${node.path()} failed: ${errorText(e)}`);
    return null;
  }
}

/** Evaluates `path` ("\\_S5", "_STA", "^FOO", from `scope`) as evaluateNode() does; null if it isn't there either. */
export function evaluate(aml: Interpreter, path: string, args: Obj[] = [], scope: Node = aml.root): Obj | null {
  const n = aml.find(path, scope);
  return n === null ? null : evaluateNode(aml, n, args);
}

/** An Integer, as a method's argument. */
export function integer(n: number): Integer {
  return new Integer(U.u64(n));
}

/** Runs _REG and the _INI methods, as an OS does once the DSDT and SSDTs are loaded. */
export function initialize(aml: Interpreter): InitResult {
  const r: InitResult = { initialized: 0, errors: 0 };
  const run = (n: Node, args: Obj[]): boolean => {
    const v = evaluateNode(aml, n, args);
    if (v === null) r.errors++;
    return v !== null;
  };
  runRegs(aml, run);
  for (const path of ["\\_INI", "\\_SB_._INI"]) {
    const n = aml.find(path);
    if (n !== null && n.obj.type === METHOD && run(n, [])) r.initialized++;
  }
  const visit = (n: Node) => {
    // Copied first: _INI may add names.
    for (const c of Array.from(n.children.values())) {
      if (!isScope(c)) {
        if (c.children.size && c.obj.type !== METHOD) visit(c);
        continue;
      }
      const sta = deviceStatus(aml, c);
      if ((sta & 1) === 0) {
        // Not present: its children may still be, if it's functioning.
        if ((sta & 8) !== 0) visit(c);
        continue;
      }
      const ini = c.child("_INI");
      if (ini !== undefined && ini.obj.type === METHOD && run(ini, [])) r.initialized++;
      visit(c);
    }
  };
  for (const path of ["\\_SB_", "\\_TZ_"]) {
    const n = aml.find(path);
    if (n !== null) visit(n);
  }
  return r;
}

// _REG(space, 1) in every device with a region in a space there's a handler
// for, once per space: the region can be used now.
function runRegs(aml: Interpreter, run: (n: Node, args: Obj[]) => boolean): void {
  const done = new Set<string>();
  walk(aml.root, (n) => {
    if (n.obj.type !== REGION) return true;
    const r = n.obj as Region;
    const parent = n.parent;
    if (parent === null || r.space >= 0x100 || !spaceSupported(aml.host, r.space)) return true;
    const reg = parent.child("_REG");
    const key = parent.path() + "/" + r.space;
    if (reg === undefined || done.has(key)) return true;
    done.add(key);
    run(reg, [integer(r.space), integer(1)]);
    return true;
  });
}

function isScope(n: Node): boolean {
  const t = n.obj.type;
  return t === DEVICE || t === PROCESSOR || t === THERMAL_ZONE || t === POWER_RESOURCE;
}

/** A device's _STA: present (bit 0), enabled (1), shown (2), functioning (3); 0xF without one, or if it failed. */
export function deviceStatus(aml: Interpreter, n: Node): number {
  const sta = n.child("_STA");
  if (sta === undefined) return 0x0f;
  const v = evaluateNode(aml, sta);
  return v !== null && v.type === INTEGER ? U.num((v as Integer).v) : 0x0f;
}

/** \_Sx's SLP_TYPa and SLP_TYPb (uACPI's get_slp_type_for_state), or null if the state isn't supported. */
export function sleepType(aml: Interpreter, state: number): [number, number] | null {
  const v = evaluate(aml, `\\_S${state}_`);
  if (v === null || v.type !== PACKAGE) return null;
  const items = (v as Package).items;
  const intOf = (o: Obj): number | null => {
    const x = o.type === REFERENCE ? aml.value((o as Ref).node as Node) : o;
    return x.type === INTEGER ? U.num((x as Integer).v) & 0xffffffff : null;
  };
  if (items.length === 0) return null;
  const a = intOf(items[0]);
  if (a === null) return null;
  if (items.length === 1) return [a & 0xff, (a >>> 8) & 0xff];
  const b = intOf(items[1]);
  return b === null ? null : [a & 0xff, b & 0xff];
}
