// Address spaces: page tables of five levels (the root is level 4, though
// addresses have 48 bits: xe/xe_pci.c `vm_max_level = 4`), all in video
// memory, written by the CPU. 4 KiB and 2 MiB pages; no 64 KiB ones.
//
// What's in an entry is xe/regs/xe_gtt_defs.h's: PAT's bit 2 is bit 7 in a
// 4 KiB page's, but bit 12 in a bigger one's; bits 3 and 4 of it are in the
// upper half (62 and 61). A table is built whole before the entry that leads
// to it is written, after a post().
//
// Each change is planned first: tables that aren't there yet are made and
// filled, which the card can't see, and what's to be written in those it can
// see is a list. Only then is anything written, so that no memory for a
// table means nothing happened.
import { physWrite64 } from "jsos:intrinsics";
import { patAllowed, patCoherent } from "./cache";
import { ArcError } from "./types";
import type { Block, Card, Halves, Piece } from "./types";

export type BindOptions = {
  /** An index of cache.ts's table. The machine's memory only takes one that's coherent (patCoherent). */
  pat: number;
  write: boolean;
  atomics: boolean;
};

export interface Space {
  /** Its root table's address (tableEntry() of it is what a context has), and its number in the TLB. */
  readonly root: number;
  readonly asid: number;
  /**
   * The TLB may have something of it that the tables don't say any more:
   * what was bound there before, or `scratch`. Whoever tells the TLB (all of
   * it, or in the ring before the next batch) sets it to false, before.
   */
  stale: boolean;
  /**
   * [va, va + size) leads to those pieces, or to nothing that's read as 0
   * ("null"). What was there goes. A RangeError, with nothing changed, if
   * there's no memory for tables; an ArcError, likewise, for what can't be
   * bound at all.
   *
   * What's returned, here and below, are tables that aren't used any more.
   * They, and the pages that were mapped, may be given back only once the
   * TLB has answered that it forgot them (guc/ invalidate). If it doesn't,
   * they're kept for ever, and the GPU is lost: the card may still write
   * them. (Linux says "done" then, and they're used again: that isn't to be
   * copied.)
   */
  bind(
    va: number,
    pieces: readonly Piece[] | "null",
    size: number,
    o: BindOptions,
  ): Block[];
  /** A RangeError, too, with nothing changed: part of a big page needs a table for the rest of it. */
  unbind(va: number, size: number): Block[];
  /** All of it goes, the root too. No context may have it any more. */
  end(): Block[];
  /** What the tables themselves say is at an address (for the log of a fault): the page there. */
  find(va: number): Piece | null;
}

const PAGE = 4096;
const TWO_32 = 2 ** 32;
const VA_END = 2 ** 48;
const ENTRIES = 512;
/** What an entry of a table of each level is for: xe/xe_pt.c:46. */
const SPAN = [2 ** 12, 2 ** 21, 2 ** 30, 2 ** 39, 2 ** 48] as const;
const ROOT = 4;

const PRESENT = 1 << 0;
const WRITE = 1 << 1;
const PAT0 = 1 << 3;
const PAT1 = 1 << 4;
/** PAT's bit 2 of a 4 KiB page; of a bigger one that's what says that it is one. */
const PAT2 = 1 << 7;
const BIG = 1 << 7;
const NULL = 1 << 9;
const ATOMICS = 1 << 10;
const VRAM = 1 << 11;
const BIG_PAT2 = 1 << 12;
/** In the upper half. */
const PAT3 = 1 << 30;
const PAT4 = 1 << 29;

/** The entry that leads to a table (xe/xe_vm.c:1477): writable, and uncached (PAT 3). It has no bit for video memory, where they all have to be. A context's root is this, too. */
export const tableEntry = (at: number): Halves => ({
  lo: ((at % TWO_32) + (PRESENT | WRITE | PAT0 | PAT1)) >>> 0,
  hi: Math.floor(at / TWO_32),
});

/** What a page's entry has besides its address (xe/xe_vm.c:1488). */
function pageBits(level: number, o: BindOptions): Halves {
  const p = o.pat;
  return {
    lo:
      PRESENT |
      (o.write ? WRITE : 0) |
      (p & 1 ? PAT0 : 0) |
      (p & 2 ? PAT1 : 0) |
      (p & 4 ? (level > 0 ? BIG_PAT2 : PAT2) : 0) |
      (level > 0 ? BIG : 0),
    hi: (p & 8 ? PAT3 : 0) | (p & 16 ? PAT4 : 0),
  };
}

const EMPTY = 0;
const LEAF = 1;
const TABLE = 2;

/** A table, and what the driver knows of it without reading it back, which is slow. */
class Table {
  /** What's in it, as it is in video memory once it isn't `fresh`. */
  readonly words = new Uint32Array(2 * ENTRIES);
  readonly kinds = new Uint8Array(ENTRIES);
  readonly below = new Map<number, Table>();
  /** Entries that aren't EMPTY. */
  used = 0;
  /** Nothing leads to it yet. */
  fresh = true;
  constructor(
    readonly level: number,
    readonly block: Block,
  ) {}

  set(
    i: number,
    lo: number,
    hi: number,
    kind: number,
    below: Table | null,
  ): void {
    this.words[2 * i] = lo;
    this.words[2 * i + 1] = hi;
    this.used += (kind === EMPTY ? 0 : 1) - (this.kinds[i] === EMPTY ? 0 : 1);
    this.kinds[i] = kind;
    if (below !== null) this.below.set(i, below);
    else this.below.delete(i);
  }
}

/** What a stretch of addresses is to lead to, asked from its beginning to its end. */
interface Source {
  readonly kind: typeof LEAF | typeof EMPTY;
  /** One entry of that level for all that it's for, if that can be: it's in lo and hi then. */
  entry(va: number, level: number): boolean;
  lo: number;
  hi: number;
}

class Pages implements Source {
  readonly kind = LEAF;
  lo = 0;
  hi = 0;
  private readonly bits: readonly [Halves, Halves];
  private readonly pieces: Piece[] = [];
  /** The piece asked for last, and the address it begins at. */
  private k = 0;
  private start: number;
  constructor(va: number, pieces: readonly Piece[], o: BindOptions) {
    this.start = va;
    this.bits = [pageBits(0, o), pageBits(1, o)];
    this.atomics = o.atomics ? ATOMICS : 0;
    // Pieces that go on where the one before ends are one: a big page may be there.
    for (const p of pieces) {
      const last = this.pieces[this.pieces.length - 1];
      if (
        last !== undefined &&
        last.system === p.system &&
        last.at + last.size === p.at
      )
        this.pieces[this.pieces.length - 1] = {
          ...last,
          size: last.size + p.size,
        };
      else this.pieces.push(p);
    }
  }
  private readonly atomics: number;
  entry(va: number, level: number): boolean {
    if (level > 1) return false;
    while (va >= this.start + this.pieces[this.k]!.size)
      this.start += this.pieces[this.k++]!.size;
    const p = this.pieces[this.k]!;
    const at = p.at + (va - this.start);
    if (level === 1 && (at % SPAN[1] !== 0 || p.at + p.size - at < SPAN[1]))
      return false;
    const b = this.bits[level]!;
    this.lo =
      ((at % TWO_32) + (b.lo | this.atomics | (p.system ? 0 : VRAM))) >>> 0;
    this.hi = (Math.floor(at / TWO_32) | b.hi) >>> 0;
    return true;
  }
}

/** Reads as 0, and what's written is nowhere: of any size up to 1 GiB. */
class Nulls implements Source {
  readonly kind = LEAF;
  lo = 0;
  hi = 0;
  constructor(private readonly o: BindOptions) {}
  entry(_va: number, level: number): boolean {
    if (level > 2) return false;
    const b = pageBits(level, this.o);
    this.lo = b.lo | NULL;
    this.hi = b.hi;
    return true;
  }
}

/** Nothing: what an entry that isn't used has. */
class Nothing implements Source {
  readonly kind = EMPTY;
  lo = 0;
  hi = 0;
  constructor(private readonly empties: readonly Halves[]) {}
  entry(_va: number, level: number): boolean {
    this.lo = this.empties[level]!.lo;
    this.hi = this.empties[level]!.hi;
    return true;
  }
}

/** Numbers of spaces whose tables have said something else since the TLB was last told: forget() asks it to forget those, whole (queue.ts). */
const changed = new WeakMap<Card, Set<number>>();
export function changedSpaces(card: Card): Set<number> {
  let all = changed.get(card);
  if (all === undefined) changed.set(card, (all = new Set()));
  return all;
}

/** With `scratch`, what isn't bound reads as 0 (programs', if they ask for it); without, touching it is a fault. */
export function openSpace(
  card: Card,
  o: { asid: number; scratch: boolean },
): Space {
  const { regs, vram } = card;
  if (!(Number.isInteger(o.asid) && o.asid >= 0 && o.asid < 2 ** 20))
    throw new ArcError(`no address space can be number ${o.asid}`);
  const what = `page tables of ${o.asid}`;

  /** What an entry of each level has that isn't used. With `scratch`, xe/xe_vm.c:1576: a null page as big as they come, or a table full of what's below. */
  const empties: Halves[] = SPAN.map(() => ({ lo: 0, hi: 0 }));
  const nothing = new Nothing(empties);
  /** Tables made for the change that's being planned. */
  let fresh: Table[] = [];

  const table = (level: number): Table => {
    const t = new Table(level, vram.take(PAGE, PAGE, what));
    fresh.push(t);
    vram.words(t.block); // (mapped now, if it can't be)
    const e = empties[level]!;
    if (e.lo !== 0 || e.hi !== 0)
      for (let i = 0; i < ENTRIES; i++) {
        t.words[2 * i] = e.lo;
        t.words[2 * i + 1] = e.hi;
      }
    return t;
  };
  /** One of the level below, that leads where the page of `t`'s entry `i` does. */
  const split = (t: Table, i: number): Table => {
    const level = t.level - 1;
    const n = table(level);
    let lo = t.words[2 * i]!;
    const hi = t.words[2 * i + 1]!;
    const step = lo & NULL ? 0 : SPAN[level]!;
    if (level === 0)
      lo = ((lo & ~(BIG | BIG_PAT2)) | (lo & BIG_PAT2 ? PAT2 : 0)) >>> 0;
    for (let k = 0; k < ENTRIES; k++)
      // (It's aligned to its size, so nothing's carried.)
      n.set(k, lo + k * step, hi, LEAF, null);
    return n;
  };
  /** What was made is given back: nothing ever led there. */
  const undo = (): void => {
    for (const t of fresh) vram.give(t.block);
    fresh = [];
  };
  /** What was made is in video memory, for the card to see. */
  const settle = (): void => {
    if (fresh.length === 0) return;
    for (const t of fresh) {
      vram.words(t.block).set(t.words);
      t.fresh = false;
    }
    fresh = [];
    regs.quietly(() => regs.post());
  };

  let root: Table;
  const own: Table[] = [];
  try {
    if (o.scratch) {
      const page: BindOptions = { pat: 2, write: true, atomics: false };
      for (let level = 0; level <= 2; level++) {
        const b = pageBits(level, page);
        empties[level] = { lo: b.lo | NULL | VRAM, hi: b.hi };
      }
      for (let level = 2; level < ROOT; level++) {
        const t = table(level);
        own.push(t);
        empties[level + 1] = tableEntry(t.block.at);
      }
    }
    root = table(ROOT);
  } catch (e) {
    undo();
    throw e;
  }
  own.push(root);
  settle();

  let ended = false;

  const change = (va: number, size: number, source: Source): Block[] => {
    if (ended) throw new Error(`arc: ${what}: it has ended`);
    if (
      !(va >= 0 && size > 0 && va % PAGE === 0 && size % PAGE === 0) ||
      va + size > VA_END
    )
      throw new ArcError(
        `no address space has 0x${size.toString(16)} bytes at 0x${va.toString(16)}`,
      );
    const writes: {
      t: Table;
      i: number;
      lo: number;
      hi: number;
      kind: number;
      below: Table | null;
    }[] = [];
    const gone = new Set<Table>();
    /** What `used` will be, of tables that are written to. */
    const used = new Map<Table, number>();
    const usedOf = (t: Table): number => used.get(t) ?? t.used;

    const put = (
      t: Table,
      i: number,
      lo: number,
      hi: number,
      kind: number,
      below: Table | null,
    ): void => {
      if (t.fresh) return t.set(i, lo, hi, kind, below);
      used.set(
        t,
        usedOf(t) + (kind === EMPTY ? 0 : 1) - (t.kinds[i] === EMPTY ? 0 : 1),
      );
      writes.push({ t, i, lo, hi, kind, below });
    };
    const retire = (t: Table): void => {
      gone.add(t);
      for (const b of t.below.values()) retire(b);
    };
    const walk = (t: Table, from: number, to: number): void => {
      const span = SPAN[t.level]!;
      for (let at = from, next = 0; at < to; at = next) {
        const n = Math.floor(at / span);
        const i = n % ENTRIES;
        next = Math.min((n + 1) * span, to);
        const whole = next - at === span;
        const old = t.below.get(i);
        const kind = t.kinds[i];
        if (whole && source.entry(at, t.level)) {
          if (kind === EMPTY && source.kind === EMPTY) continue;
          put(t, i, source.lo, source.hi, source.kind, null);
          if (old !== undefined) retire(old);
        } else if (source.kind === EMPTY && kind === EMPTY) {
          continue;
        } else if (old !== undefined && !whole) {
          walk(old, at, next);
          if (usedOf(old) > 0) continue;
          const e = empties[t.level]!;
          put(t, i, e.lo, e.hi, EMPTY, null);
          retire(old);
        } else {
          const b = kind === LEAF && !whole ? split(t, i) : table(t.level - 1);
          walk(b, at, next);
          const e = tableEntry(b.block.at);
          put(t, i, e.lo, e.hi, TABLE, b);
          if (old !== undefined) retire(old);
        }
      }
    };

    try {
      walk(root, va, va + size);
    } catch (e) {
      undo();
      throw e;
    }
    settle();
    const base = card.facts.bar2.address;
    for (const w of writes) {
      if (gone.has(w.t)) continue;
      // The card may be reading it: all 64 bits at once.
      physWrite64(base + w.t.block.at + w.i * 8, w.lo, w.hi);
      if (o.scratch || w.t.kinds[w.i] !== EMPTY) {
        space.stale = true;
        changedSpaces(card).add(o.asid);
      }
      w.t.set(w.i, w.lo, w.hi, w.kind, w.below);
    }
    if (writes.length > 0) regs.quietly(() => regs.post());
    return [...gone].map((t) => t.block);
  };

  const space: Space = {
    root: root.block.at,
    asid: o.asid,
    stale: false,
    bind(va, pieces, size, how) {
      if (!patAllowed(how.pat))
        throw new ArcError(`PAT ${how.pat} isn't for anybody`);
      if (pieces === "null") return change(va, size, new Nulls(how));
      let all = 0;
      for (const p of pieces) {
        if (
          !(p.at >= 0 && p.size > 0 && p.at % PAGE === 0) ||
          p.size % PAGE !== 0 ||
          p.at + p.size > (p.system ? 2 ** 46 : vram.limit)
        )
          throw new ArcError(
            `0x${p.size.toString(16)} bytes at 0x${p.at.toString(16)} of ${p.system ? "the machine's" : "video"} memory can't be bound`,
          );
        if (p.system && !patCoherent(how.pat))
          throw new ArcError(
            `the machine's memory can't be bound with PAT ${how.pat}, which isn't coherent`,
          );
        all += p.size;
      }
      if (all !== size)
        throw new ArcError(`${size} bytes to bind, and ${all} of memory`);
      return change(va, size, new Pages(va, pieces, how));
    },
    unbind: (va, size) => change(va, size, nothing),
    end() {
      if (ended) return [];
      ended = true;
      changedSpaces(card).add(o.asid);
      const all: Block[] = [];
      const add = (t: Table): void => {
        all.push(t.block);
        for (const b of t.below.values()) add(b);
      };
      own.forEach(add);
      return all;
    },
    find(va) {
      if (ended || !(va >= 0 && va < VA_END)) return null;
      for (let t = root; ;) {
        const i = Math.floor(va / SPAN[t.level]!) % ENTRIES;
        const words = vram.words(t.block);
        const lo = words[2 * i]!;
        const hi = words[2 * i + 1]!;
        if ((lo & PRESENT) === 0) return null;
        if (t.level === 0 || (t.level <= 2 && lo & BIG)) {
          if (lo & NULL) return null;
          const size = SPAN[t.level]!;
          const at = (hi & 0xfffff) * TWO_32 + lo;
          return {
            at: Math.floor(at / size) * size,
            size,
            system: (lo & VRAM) === 0,
          };
        }
        // Only to a table that it's known to lead to: what's read may be anything.
        const b = t.below.get(i);
        const e = b && tableEntry(b.block.at);
        if (b === undefined || e!.lo !== lo || e!.hi !== hi) return null;
        t = b;
      }
    },
  };
  return space;
}
