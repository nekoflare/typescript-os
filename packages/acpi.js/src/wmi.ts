// WMI (Windows Management Instrumentation) through ACPI: a PNP0C14
// device's _WDG lists its blocks (data blocks, methods and events, each
// by a GUID), and methods named after a block do what the OS asks of it,
// as Microsoft's "Windows Instrumentation: WMI and ACPI" has them and
// Linux's wmi driver calls them: WQxx queries a data block, WSxx sets
// it, WMxx calls a method, WCxx turns an expensive block's collection on
// and off, WExx enables an event, and _WED gives an event's data.
import type { Interpreter } from "./interpreter.js";
import { evaluateNode, integer } from "./namespace.js";
import { BUFFER, Buffer, Node, Str } from "./objects.js";
import type { Obj } from "./objects.js";
import { uuidText } from "./properties.js";

/** Collecting its data costs: WCxx turns collection on before a query, and off after. */
export const WMI_EXPENSIVE = 1;
/** A method block (WMxx), not a data block. */
export const WMI_METHOD = 2;
/** Its data, and a method's input, are a String, not a Buffer. */
export const WMI_STRING = 4;
/** An event block: Notify (device, notifyId), and _WED (notifyId) gives its data. */
export const WMI_EVENT = 8;

/** One of _WDG's blocks. */
export type WmiBlock = {
  /** Its GUID, as text (lower case). */
  guid: string;
  /** The two characters its methods are named by (WQ, WS, WM, WC and them); null for an event. */
  objectId: string | null;
  /** An event's notification value (Notify's, and _WED's argument; WExx's xx in hex); null if it isn't one. */
  notifyId: number | null;
  /** How many instances it has (each method's first argument picks one). */
  instances: number;
  /** WMI_EXPENSIVE, WMI_METHOD, WMI_STRING and WMI_EVENT. */
  flags: number;
};

const BLOCK_SIZE = 20;

/**
 * A WMI device's blocks (its _WDG, 20 bytes each); null if it has no
 * _WDG, it failed, or it isn't a Buffer. Bytes past the last whole block
 * are left out.
 */
export function wmiBlocks(aml: Interpreter, device: Node): WmiBlock[] | null {
  const c = device.child("_WDG");
  if (c === undefined) return null;
  const v = evaluateNode(aml, c);
  if (v === null || v.type !== BUFFER) return null;
  const b = v.data;
  const out: WmiBlock[] = [];
  for (let o = 0; o + BLOCK_SIZE <= b.length; o += BLOCK_SIZE) {
    const flags = b[o + 19];
    const event = (flags & WMI_EVENT) !== 0;
    out.push({
      guid: uuidText(b, o),
      objectId: event ? null : String.fromCharCode(b[o + 16], b[o + 17]),
      notifyId: event ? b[o + 16] : null,
      instances: b[o + 18],
      flags,
    });
  }
  return out;
}

/** `prefix` and the block's object ID: WQAA, say; null for an event. */
function methodOf(device: Node, prefix: string, block: WmiBlock): Node | null {
  if (block.objectId === null) return null;
  return device.child(prefix + block.objectId) ?? null;
}

/** A block's data or a method's input: a String if the block's are, else a Buffer. */
function dataOf(block: WmiBlock, data: Uint8Array | string): Obj {
  if ((block.flags & WMI_STRING) !== 0) {
    return new Str(
      typeof data === "string" ? data : String.fromCharCode(...data),
    );
  }
  return new Buffer(
    typeof data === "string"
      ? Uint8Array.from(data, (ch) => ch.charCodeAt(0) & 0xff)
      : data.slice(),
  );
}

/**
 * Queries instance `instance` of a data block (WQxx): what it gives, or
 * null if there's no WQxx or it failed. An expensive block's collection
 * is turned on (WCxx (1)) for it, and off after, as Linux's
 * wmi_query_block does.
 */
export function wmiQuery(
  aml: Interpreter,
  device: Node,
  block: WmiBlock,
  instance: number,
): Obj | null {
  const m = methodOf(device, "WQ", block);
  if (m === null) return null;
  const wc =
    (block.flags & WMI_EXPENSIVE) !== 0 ? methodOf(device, "WC", block) : null;
  const collecting =
    wc !== null && evaluateNode(aml, wc, [integer(1)]) !== null;
  try {
    return evaluateNode(aml, m, [integer(instance)]);
  } finally {
    if (collecting) evaluateNode(aml, wc, [integer(0)]);
  }
}

/** Sets instance `instance` of a data block (WSxx): true if it ran, false if it failed, null if there's no WSxx. */
export function wmiSet(
  aml: Interpreter,
  device: Node,
  block: WmiBlock,
  instance: number,
  data: Uint8Array | string,
): boolean | null {
  const m = methodOf(device, "WS", block);
  if (m === null) return null;
  return (
    evaluateNode(aml, m, [integer(instance), dataOf(block, data)]) !== null
  );
}

/**
 * Calls method `methodId` of a method block (WMxx (instance, methodId,
 * input), without input if there's none, as Linux calls it): what it
 * returns, or null if there's no WMxx or it failed.
 */
export function wmiMethod(
  aml: Interpreter,
  device: Node,
  block: WmiBlock,
  instance: number,
  methodId: number,
  input?: Uint8Array | string,
): Obj | null {
  const m = methodOf(device, "WM", block);
  if (m === null) return null;
  const args: Obj[] = [integer(instance), integer(methodId)];
  if (input !== undefined) args.push(dataOf(block, input));
  return evaluateNode(aml, m, args);
}

/**
 * Enables or disables an event block's notifications (WExx (1 or 0), xx
 * its notification value in hex): true if it ran, false if it failed,
 * null if there's no WExx (then they need no enabling).
 */
export function wmiEnableEvent(
  aml: Interpreter,
  device: Node,
  block: WmiBlock,
  enable: boolean,
): boolean | null {
  if (block.notifyId === null) return null;
  const hex = block.notifyId.toString(16).toUpperCase().padStart(2, "0");
  const m = device.child(`WE${hex}`);
  if (m === undefined) return null;
  return evaluateNode(aml, m, [integer(enable ? 1 : 0)]) !== null;
}

/** What an event that came as Notify (device, notifyId) carries (_WED (notifyId)): null if there's no _WED or it failed. */
export function wmiEventData(
  aml: Interpreter,
  device: Node,
  notifyId: number,
): Obj | null {
  const m = device.child("_WED");
  if (m === undefined) return null;
  return evaluateNode(aml, m, [integer(notifyId)]);
}
