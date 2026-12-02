// Flattened device trees (the devicetree specification, v0.4): the blob
// firmware hands an OS on most machines that aren't PCs (Limine passes it
// on: the fdtAddress intrinsic), parsed into a tree of nodes with their
// properties, plus what device.ts needs from them: compatible strings,
// status, register ranges translated through the parents' `ranges` to CPU
// addresses, and interrupt specifiers with the controller they belong to.
import { fdtAddress, print } from "jsos:intrinsics";
import { Phys, hex } from "./io";
import type { Irq, Resource } from "./resource";

const MAGIC = 0xd00dfeed;
const BEGIN_NODE = 1;
const END_NODE = 2;
const PROP = 3;
const NOP = 4;
const END = 9;
const TWO_32 = 4294967296;

function be32(b: Uint8Array, o: number): number {
  return ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
}

function cstring(b: Uint8Array, o: number): string {
  let s = "";
  while (o < b.length && b[o] !== 0) s += String.fromCharCode(b[o++]);
  return s;
}

export class FdtNode {
  readonly children: FdtNode[] = [];
  readonly props = new Map<string, Uint8Array>();
  constructor(
    /** "uart@9000000"; "" for the root. */
    readonly name: string,
    readonly parent: FdtNode | null,
  ) {}

  path(): string {
    if (this.parent === null) return "/";
    const up = this.parent.path();
    return (up === "/" ? "" : up) + "/" + this.name;
  }

  has(name: string): boolean {
    return this.props.has(name);
  }

  /** A property as 32-bit cells. */
  cells(name: string): number[] {
    const p = this.props.get(name);
    const out: number[] = [];
    if (p === undefined) return out;
    for (let o = 0; o + 4 <= p.length; o += 4) out.push(be32(p, o));
    return out;
  }

  u32(name: string): number | null {
    const p = this.props.get(name);
    return p === undefined || p.length < 4 ? null : be32(p, 0);
  }

  /** A string property (the first of a list). */
  str(name: string): string | null {
    const p = this.props.get(name);
    return p === undefined ? null : cstring(p, 0);
  }

  /** A string list property (compatible). */
  strings(name: string): string[] {
    const p = this.props.get(name);
    const out: string[] = [];
    if (p === undefined) return out;
    let o = 0;
    while (o < p.length) {
      const s = cstring(p, o);
      out.push(s);
      o += s.length + 1;
    }
    return out;
  }

  child(name: string): FdtNode | undefined {
    return this.children.find(
      (c) => c.name === name || c.name.split("@")[0] === name,
    );
  }

  /** status is "okay" (or missing, which means the same). */
  enabled(): boolean {
    const s = this.str("status");
    return s === null || s === "okay" || s === "ok";
  }
}

export type Fdt = {
  root: FdtNode;
  version: number;
  bytes: number;
  nodes: number;
  /** Nodes by phandle. */
  phandles: Map<number, FdtNode>;
};

/** Parses a blob; throws if it isn't one. */
export function parseFdt(b: Uint8Array): Fdt {
  if (b.length < 40 || be32(b, 0) !== MAGIC)
    throw new Error("not a flattened device tree");
  const total = be32(b, 4);
  const structOff = be32(b, 8);
  const stringsOff = be32(b, 12);
  const version = be32(b, 20);
  if (total > b.length || version < 16)
    throw new Error(`device tree: version ${version}, ${total} bytes`);
  const root = new FdtNode("", null);
  const phandles = new Map<number, FdtNode>();
  let node: FdtNode | null = null;
  let nodes = 0;
  let o = structOff;
  for (;;) {
    if (o + 4 > total) throw new Error("device tree: no FDT_END");
    const token = be32(b, o);
    o += 4;
    if (token === BEGIN_NODE) {
      const name = cstring(b, o);
      o = (o + name.length + 1 + 3) & ~3;
      if (node === null) {
        node = root;
      } else {
        const c: FdtNode = new FdtNode(name, node);
        node.children.push(c);
        node = c;
      }
      nodes++;
    } else if (token === END_NODE) {
      if (node === null)
        throw new Error("device tree: unbalanced FDT_END_NODE");
      node = node.parent;
    } else if (token === PROP) {
      if (node === null)
        throw new Error("device tree: a property outside a node");
      const len = be32(b, o);
      const name = cstring(b, stringsOff + be32(b, o + 4));
      const value = b.slice(o + 8, o + 8 + len);
      node.props.set(name, value);
      if (name === "phandle" || name === "linux,phandle")
        phandles.set(be32(value, 0), node);
      o = (o + 8 + len + 3) & ~3;
    } else if (token === NOP) {
      continue;
    } else if (token === END) {
      break;
    } else {
      throw new Error(`device tree: token ${token}`);
    }
  }
  return { root, version, bytes: total, nodes, phandles };
}

let found: Fdt | null | undefined;

/** The device tree the machine was booted with, or null if there's none (or it is malformed: printed). */
export function fdt(): Fdt | null {
  if (found !== undefined) return found;
  found = null;
  const addr = fdtAddress();
  if (addr === 0) return null;
  const header = new Phys(addr, 40);
  const head = new Uint8Array(8);
  for (let i = 0; i < 8; i++) head[i] = header.u8(i);
  if (be32(head, 0) !== MAGIC) {
    print(`fdt: no device tree at ${hex(addr)}`);
    return null;
  }
  const total = be32(head, 4);
  const p = new Phys(addr, total);
  const bytes = new Uint8Array(total);
  for (let i = 0; i < total; i++) bytes[i] = p.u8(i);
  try {
    found = parseFdt(bytes);
  } catch (e) {
    print(`fdt: ${e instanceof Error ? e.message : String(e)}`);
  }
  return found;
}

// ---------------------------------------------------------------- addresses

export function addressCells(n: FdtNode | null): number {
  const v = n === null ? null : n.u32("#address-cells");
  return v === null ? 2 : v;
}
export function sizeCells(n: FdtNode | null): number {
  const v = n === null ? null : n.u32("#size-cells");
  return v === null ? 1 : v;
}

/**
 * `count` cells from `at` as one number: the last two (exact below 2^53).
 * Cells before them are dropped: PCI addresses' first cell is flags.
 */
function join(cells: number[], at: number, count: number): number {
  if (count === 0) return 0;
  if (count === 1) return cells[at];
  return cells[at + count - 2] * TWO_32 + cells[at + count - 1];
}

// An address in `bus`'s space (the parent of the device it came from) as
// the CPU sees it: through each bus's `ranges` up to the root. Null if a bus
// on the way doesn't map it (no `ranges`: not memory-mapped, an I2C bus).
export function fdtTranslate(bus: FdtNode, addr: number): number | null {
  let node = bus;
  while (node.parent !== null) {
    if (!node.has("ranges")) return null;
    const ranges = node.cells("ranges");
    if (ranges.length === 0) {
      node = node.parent; // identity
      continue;
    }
    const child = addressCells(node);
    const parent = addressCells(node.parent);
    const size = sizeCells(node);
    const step = child + parent + size;
    let mapped: number | null = null;
    for (let i = 0; i + step <= ranges.length; i += step) {
      // PCI-style addresses carry flags in their first cell; ranges compare the rest.
      const from = join(ranges, i, child);
      const to = join(ranges, i + child, parent);
      const length = join(ranges, i + child + parent, size);
      if (addr >= from && addr < from + length) {
        mapped = to + (addr - from);
        break;
      }
    }
    if (mapped === null) return null;
    addr = mapped;
    node = node.parent;
  }
  return addr;
}

/** A node's `reg` ranges as CPU memory ranges (those that translate). */
export function fdtRegs(n: FdtNode): Resource[] {
  const out: Resource[] = [];
  const bus = n.parent;
  if (bus === null) return out;
  const reg = n.cells("reg");
  const ac = addressCells(bus);
  const sc = sizeCells(bus);
  if (ac === 0) return out;
  for (let i = 0; i + ac + sc <= reg.length; i += ac + sc) {
    const addr = fdtTranslate(bus, join(reg, i, ac));
    const size = sc === 0 ? 0 : join(reg, i + ac, sc);
    if (addr !== null && size > 0)
      out.push({
        kind: "mem",
        base: addr,
        size,
        prefetchable: false,
        window: false,
      });
  }
  return out;
}

/** The interrupt controller a node's `interrupts` belong to: interrupt-parent, inherited down the tree. */
function interruptParent(t: Fdt, n: FdtNode): FdtNode | null {
  for (let p: FdtNode | null = n; p !== null; p = p.parent) {
    const h = p.u32("interrupt-parent");
    if (h !== null) return t.phandles.get(h) ?? null;
  }
  return null;
}

/** A node's interrupts (interrupts-extended, or interrupts with its interrupt parent), unresolved. */
export function fdtInterrupts(t: Fdt, n: FdtNode): Resource[] {
  const out: Resource[] = [];
  const ext = n.cells("interrupts-extended");
  if (ext.length) {
    for (let i = 0; i < ext.length;) {
      const ctrl = t.phandles.get(ext[i]);
      const count = ctrl ? (ctrl.u32("#interrupt-cells") ?? 1) : 1;
      out.push({
        kind: "irq",
        irq: ctrl
          ? {
              type: "fdt",
              controller: ctrl.path(),
              cells: ext.slice(i + 1, i + 1 + count),
            }
          : { type: "none", why: `no controller with phandle ${ext[i]}` },
      });
      i += 1 + count;
    }
    return out;
  }
  const ints = n.cells("interrupts");
  if (!ints.length) return out;
  const ctrl = interruptParent(t, n);
  if (ctrl === null)
    return [{ kind: "irq", irq: { type: "none", why: "no interrupt-parent" } }];
  const count = Math.max(1, ctrl.u32("#interrupt-cells") ?? 1);
  for (let i = 0; i + count <= ints.length; i += count)
    out.push({
      kind: "irq",
      irq: {
        type: "fdt",
        controller: ctrl.path(),
        cells: ints.slice(i, i + count),
      },
    });
  return out;
}

/**
 * Resolves an interrupt through `nexus`'s interrupt-map (PCI hosts: a
 * child's unit address and INTx pin to the interrupt controller's
 * specifier): `unit` is the child's address in the nexus's
 * #address-cells, `spec` its interrupt in the nexus's #interrupt-cells,
 * both masked by interrupt-map-mask before matching. One level: the
 * parent the entry names must be a controller, not another nexus.
 */
export function fdtInterruptMap(
  t: Fdt,
  nexus: FdtNode,
  unit: number[],
  spec: number[],
): Irq {
  const map = nexus.cells("interrupt-map");
  if (!map.length)
    return { type: "none", why: `${nexus.path()} has no interrupt-map` };
  const ac = addressCells(nexus);
  const ic = nexus.u32("#interrupt-cells") ?? 1;
  const mask = nexus.cells("interrupt-map-mask");
  const key = unit
    .concat(spec)
    .map((v, i) => (mask.length > i ? (v & mask[i]) >>> 0 : v));
  for (let i = 0; i < map.length;) {
    const entry = map.slice(i, i + ac + ic);
    const parent = t.phandles.get(map[i + ac + ic]);
    if (parent === undefined)
      return {
        type: "none",
        why: `${nexus.path()}: interrupt-map names no node with phandle ${map[i + ac + ic]}`,
      };
    const pac = parent.u32("#address-cells") ?? 0;
    const pic = parent.u32("#interrupt-cells") ?? 1;
    const at = i + ac + ic + 1 + pac;
    if (entry.length === key.length && entry.every((v, k) => v === key[k])) {
      return {
        type: "fdt",
        controller: parent.path(),
        cells: map.slice(at, at + pic),
      };
    }
    i = at + pic;
  }
  return {
    type: "none",
    why: `${nexus.path()}: no interrupt-map entry for <${unit
      .concat(spec)
      .map((v) => hex(v))
      .join(" ")}>`,
  };
}
