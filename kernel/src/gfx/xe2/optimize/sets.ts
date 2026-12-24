// Sets of cells, for the passes that go by what's in cells: they need a few at
// every `if` and loop of a program, again and again. A Set of its own for each
// was most of what compiling took.
import type { Cell, Program } from "../ir";

// (These are functions of numbers, as our compiler makes good loops of them.)
function clear(bits: Int32Array, set: number, words: number): void {
  for (let i = 0; i < words; i++) bits[set + i] = 0;
}
function copy(bits: Int32Array, to: number, from: number, words: number): void {
  for (let i = 0; i < words; i++) bits[to + i] = bits[from + i];
}
/** Which bits were new, in any word. */
function join(
  bits: Int32Array,
  to: number,
  from: number,
  words: number,
): number {
  let more = 0;
  for (let i = 0; i < words; i++) {
    more |= bits[from + i] & ~bits[to + i];
    bits[to + i] |= bits[from + i];
  }
  return more;
}
function meet(bits: Int32Array, a: number, b: number, words: number): number {
  let both = 0;
  for (let i = 0; i < words; i++) both |= bits[a + i] & bits[b + i];
  return both;
}

/**
 * A set is where it begins in one array: a bit for each of the program's
 * cells. make() and copyOf() give new ones; those made since mark() said where
 * it was go with release(), so whoever walks a tree needs no more than it's deep.
 */
export class Sets {
  private bits: Int32Array;
  private top = 0;
  /** How many words a set has. */
  private readonly words: number;
  /** Which bit is a cell's, by its id. */
  private readonly numbers: Int32Array;

  constructor(p: Program) {
    this.numbers = new Int32Array(p.next);
    for (let i = 0; i < p.cells.length; i++) this.numbers[p.cells[i].id] = i;
    this.words = (p.cells.length + 31) >> 5;
    this.bits = new Int32Array(this.words * 64);
  }

  mark(): number {
    return this.top;
  }
  release(mark: number): void {
    this.top = mark;
  }
  private room(): number {
    const at = this.top;
    this.top += this.words;
    if (this.top > this.bits.length) {
      const more = new Int32Array(this.top * 2);
      more.set(this.bits);
      this.bits = more;
    }
    return at;
  }
  make(): number {
    const at = this.room();
    this.clear(at);
    return at;
  }
  copyOf(set: number): number {
    const at = this.room();
    this.copy(at, set);
    return at;
  }

  has(set: number, cell: Cell): boolean {
    const n = this.numbers[cell.id];
    return (this.bits[set + (n >> 5)] & (1 << (n & 31))) !== 0;
  }
  add(set: number, cell: Cell): void {
    const n = this.numbers[cell.id];
    this.bits[set + (n >> 5)] |= 1 << (n & 31);
  }
  delete(set: number, cell: Cell): void {
    const n = this.numbers[cell.id];
    this.bits[set + (n >> 5)] &= ~(1 << (n & 31));
  }
  clear(set: number): void {
    clear(this.bits, set, this.words);
  }
  copy(to: number, from: number): void {
    copy(this.bits, to, from, this.words);
  }
  /** Puts all of `from` into `to`, too; true if any of it was new there. */
  join(to: number, from: number): boolean {
    return join(this.bits, to, from, this.words) !== 0;
  }
  /** Whether any is in both. */
  meet(a: number, b: number): boolean {
    return meet(this.bits, a, b, this.words) !== 0;
  }
}
