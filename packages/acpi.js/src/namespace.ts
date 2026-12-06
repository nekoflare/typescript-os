// What an OS does with the namespace once its tables are loaded, after
// uACPI's uacpi_namespace_initialize: _REG for the regions in address
// spaces the host has handlers for (but memory, I/O and tables), and for
// ECs that have no EmbeddedControl region of their own; then \_INI,
// \_SB._INI and each present device's _INI (_STA says what's present;
// children of a device that is neither present nor functioning are
// skipped). And what's asked of it afterwards: a device's _STA, a sleep
// state's SLP_TYP values, evaluating a name.
import type { RegionHandler } from "./host.js";
import { Interpreter, errorMethods, errorText } from "./interpreter.js";
import {
  DEVICE,
  INTEGER,
  Integer,
  METHOD,
  Node,
  PACKAGE,
  POWER_RESOURCE,
  PROCESSOR,
  REFERENCE,
  REGION,
  Region,
  SPACE_EC,
  THERMAL_ZONE,
  walk,
} from "./objects.js";
import type { Obj } from "./objects.js";
import * as U from "./u64.js";

/** What initialize() did. */
export type InitResult = {
  /** _INI methods that ran (and returned). */
  initialized: number;
  /** Methods that failed (each logged). */
  errors: number;
};

/**
 * Calls `node` (a method, or reads an object) with `args`: what it returns,
 * a reference's object rather than the reference. Null if it failed, which
 * is logged; only Errors (AmlErrors among them) are caught.
 */
export function evaluateNode(
  aml: Interpreter,
  node: Node,
  args: Obj[] = [],
): Obj | null {
  try {
    const v = aml.call(node, args);
    return v.type === REFERENCE && v.node !== null ? aml.value(v.node) : v;
  } catch (e) {
    if (!(e instanceof Error)) throw e;
    aml.log(`${node.path()} failed: ${errorText(e)}${where(e, node)}`);
    return null;
  }
}

/** Where an error evaluating `node` was thrown, for its log line: the methods below `node` it left, innermost first ("" if none). */
function where(e: unknown, node: Node): string {
  const trail = errorMethods(e).slice();
  if (trail.at(-1) === node) trail.pop();
  if (trail.length === 0) return "";
  const shown = trail.slice(0, 8).map((n) => n.path());
  if (trail.length > 8) shown.push("...");
  return ` (in ${shown.join(", called from ")})`;
}

/** Evaluates `path` ("\\_S5", "_STA", "^FOO", from `scope`) as evaluateNode() does; null if it isn't there either. */
export function evaluate(
  aml: Interpreter,
  path: string,
  args: Obj[] = [],
  scope: Node = aml.root,
): Obj | null {
  const n = aml.find(path, scope);
  return n === null ? null : evaluateNode(aml, n, args);
}

/** An Integer, as a method's argument. */
export function integer(n: number): Integer {
  return U.u64(n);
}

/** Runs _REG and the _INI methods, as an OS does once the DSDT and SSDTs are loaded. */
export function initialize(aml: Interpreter): InitResult {
  const r: InitResult = { initialized: 0, errors: 0 };
  aml.ready = true;
  aml.settleRegions();
  const run = (n: Node, args: Obj[]): boolean => {
    const v = evaluateNode(aml, n, args);
    if (v === null) r.errors++;
    return v !== null;
  };
  runRegs(aml);
  for (const path of ["\\_INI", "\\_SB_._INI"]) {
    const n = aml.find(path);
    if (n !== null && n.obj.type === METHOD && run(n, [])) r.initialized++;
  }
  const visit = (n: Node) => {
    // Copied first: _INI may add names.
    const children: Node[] = [];
    for (let c = n.first; c !== null; c = c.next) children.push(c);
    for (const c of children) {
      if (!isScope(c)) {
        if (c.first !== null && c.obj.type !== METHOD) visit(c);
        continue;
      }
      const sta = deviceStatus(aml, c);
      if ((sta & STA_PRESENT) === 0) {
        // Not present: its children may still be, if it's functioning.
        if ((sta & STA_FUNCTIONING) !== 0) visit(c);
        continue;
      }
      const ini = c.child("_INI");
      if (ini !== undefined && ini.obj.type === METHOD && run(ini, [])) {
        r.initialized++;
      }
      visit(c);
    }
  };
  for (const path of ["\\_SB_", "\\_TZ_"]) {
    const n = aml.find(path);
    if (n !== null) visit(n);
  }
  return r;
}

/**
 * _REG (space, 1) of each region's scope, region by region, a space at a
 * time: the region can be used now. (_REG may change the namespace: the
 * regions are found first.)
 */
function runRegs(aml: Interpreter): void {
  const regions: Region[] = [];
  walk(aml.root, (n) => {
    if (n.obj.type === REGION && aml.needsReg(n.obj.space)) regions.push(n.obj);
    return true;
  });
  const spaces = Array.from(new Set(regions.map((r) => r.space))).sort(
    (a, b) => a - b,
  );
  if (aml.needsReg(SPACE_EC) && spaces.indexOf(SPACE_EC) < 0) {
    spaces.push(SPACE_EC);
  }
  for (const space of spaces) {
    for (const r of regions) {
      if (r.space === space && r.node.obj === r) aml.connect(r);
    }
    if (space === SPACE_EC) runOrphanEcRegs(aml);
  }
}

/**
 * Gives the host `handler` for the address space `space` (EmbeddedControl
 * once the EC is found, say): as if it had been there from the start, and
 * if initialize() has run, the space's regions are connected now (_REG
 * (space, 1)), as uACPI's uacpi_install_address_space_handler does them;
 * for EmbeddedControl, ECs without a region of their own too.
 */
export function installRegionHandler(
  aml: Interpreter,
  space: number,
  handler: RegionHandler,
): void {
  const host = aml.host;
  host.regionHandlers ??= {};
  // ECs without a region are connected only the first time.
  const had = host.regionHandlers[space] !== undefined;
  host.regionHandlers[space] = handler;
  if (!aml.ready || !aml.needsReg(space)) return;
  const regions: Region[] = [];
  walk(aml.root, (n) => {
    if (n.obj.type === REGION && n.obj.space === space) regions.push(n.obj);
    return true;
  });
  for (const r of regions) if (r.node.obj === r) aml.connect(r);
  if (space === SPACE_EC && !had) runOrphanEcRegs(aml);
}

/**
 * An EC (PNP0C09) without an EmbeddedControl region of its own still gets
 * _REG (EmbeddedControl, 1): firmware that reaches it only through memory
 * expects it.
 */
function runOrphanEcRegs(aml: Interpreter): void {
  const ecs: Node[] = [];
  walk(aml.root, (n) => {
    if (n.obj.type === DEVICE && aml.isDevice(n, ["PNP0C09"])) ecs.push(n);
    return true;
  });
  for (const ec of ecs) {
    let own = false;
    for (let c = ec.first; c !== null; c = c.next) {
      if (c.obj.type === REGION && c.obj.space === SPACE_EC) own = true;
    }
    const reg = ec.child("_REG");
    if (!own && reg !== undefined && reg.obj.type === METHOD) {
      aml.runReg(reg, SPACE_EC, 1);
    }
  }
}

function isScope(n: Node): boolean {
  const t = n.obj.type;
  return (
    t === DEVICE ||
    t === PROCESSOR ||
    t === THERMAL_ZONE ||
    t === POWER_RESOURCE
  );
}

// _STA's bits.
export const STA_PRESENT = 1;
export const STA_ENABLED = 2;
/** Shown in the OS's UI. */
export const STA_SHOWN = 4;
export const STA_FUNCTIONING = 8;
/** What a device without _STA is (ACPI 6.5, 6.3.7): all four. */
const STA_DEFAULT = STA_PRESENT | STA_ENABLED | STA_SHOWN | STA_FUNCTIONING;

/** A device's _STA (STA_PRESENT, ...): all four without one, or if it failed. */
export function deviceStatus(aml: Interpreter, n: Node): number {
  const sta = n.child("_STA");
  if (sta === undefined) return STA_DEFAULT;
  const v = evaluateNode(aml, sta);
  return v !== null && v.type === INTEGER ? U.num(v.v) : STA_DEFAULT;
}

// The interrupt models \_PIC is told of (ACPI 6.5, 5.8.1).
export const INTERRUPT_MODEL_PIC = 0;
export const INTERRUPT_MODEL_APIC = 1;
export const INTERRUPT_MODEL_SAPIC = 2;

/**
 * Tells the firmware which interrupt model the OS uses: \_PIC (model)
 * (INTERRUPT_MODEL_APIC on x86 with I/O APICs), which an OS calls once
 * the namespace is initialized, as Linux's acpi_bus_init_irq and uACPI's
 * uacpi_set_interrupt_model do. Firmware's _PRTs often route INTx to I/O
 * APIC inputs only after it (else through PIC link devices), so call it
 * before reading them. True if \_PIC ran, false if it failed (logged),
 * null if there's none.
 */
export function setInterruptModel(
  aml: Interpreter,
  model: number,
): boolean | null {
  const pic = aml.find("\\_PIC");
  if (pic === null) return null;
  return evaluateNode(aml, pic, [integer(model)]) !== null;
}

/** \_Sx's SLP_TYPa and SLP_TYPb (uACPI's get_slp_type_for_state), or null if the state isn't supported. */
export function sleepType(
  aml: Interpreter,
  state: number,
): [number, number] | null {
  const v = evaluate(aml, `\\_S${state}_`);
  if (v === null || v.type !== PACKAGE) return null;
  const items = v.items;
  // An element is an Integer, or a name (a reference to it) that holds one.
  const intOf = (o: Obj): number | null => {
    let x = o;
    if (o.type === REFERENCE) {
      const node = o.node;
      if (node === null) return null;
      x = aml.value(node);
    }
    return x.type === INTEGER ? U.num(x.v) & 0xffffffff : null;
  };
  if (items.length === 0) return null;
  const a = intOf(items[0]);
  if (a === null) return null;
  // Some firmware packs both into one Integer, a byte each (as uACPI reads it).
  if (items.length === 1) return [a & 0xff, (a >>> 8) & 0xff];
  const b = intOf(items[1]);
  return b === null ? null : [a & 0xff, b & 0xff];
}

/**
 * Runs `path` (from the root) with the Integer `arg`, if it's there: true
 * unless it's there and failed (which is logged).
 */
function runIfThere(aml: Interpreter, path: string, arg: number): boolean {
  const n = aml.find(path);
  return n === null || evaluateNode(aml, n, [integer(arg)]) !== null;
}

/** \_SI._SST's indicator for each sleep state: working, sleeping, sleeping with context saved, off. */
const INDICATORS = [1, 3, 3, 3, 4, 0];

/**
 * What's run before the system enters sleep state `state` (1-5), in
 * uACPI's order: `\_PTS (state)`, then `\_SI._SST` with the state's
 * indicator. What's returned is sleepType()'s values for it, which the
 * host then writes to the PM1 control registers with SLP_EN; null, with
 * nothing run, if there's no `\_Sx` (the state isn't supported), or if
 * `\_PTS` failed (nothing more is run then).
 */
export function prepareForSleep(
  aml: Interpreter,
  state: number,
): [number, number] | null {
  if (!Number.isInteger(state) || state < 1 || state > 5) {
    throw new RangeError(`sleep state ${state}: S1 to S5 only`);
  }
  const types = sleepType(aml, state);
  if (types === null) return null;
  if (!runIfThere(aml, "\\_PTS", state)) return null;
  runIfThere(aml, "\\_SI_._SST", INDICATORS[state]);
  return types;
}

/**
 * What's run once the system is back from sleep state `state`, in uACPI's
 * order: `\_SI._SST (2)` (waking), `\_WAK (state)`, `\_SI._SST (1)`
 * (working). Clearing WAK_STS and the GPEs are the host's.
 */
export function wakeFromSleep(aml: Interpreter, state: number): void {
  runIfThere(aml, "\\_SI_._SST", 2);
  runIfThere(aml, "\\_WAK", state);
  runIfThere(aml, "\\_SI_._SST", 1);
}
