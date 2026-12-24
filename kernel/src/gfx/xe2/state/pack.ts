// Words of commands and states, by their layouts (packets.ts). What a field
// can't hold is an error, not cut off: a GPU that's told something else than
// was meant may hang.
import { ADDRESS, BOOL, FLOAT, INT, SFIXED, UFIXED } from "./kinds";
import type { Kind } from "./kinds";

export type Field = readonly [
  first: number,
  last: number,
  kind: Kind,
  scale?: number,
  values?: { readonly [name: string]: number } | null,
  nonzero?: boolean,
];
export type Layout = {
  readonly name: string;
  /** Its words with nothing given. */
  readonly first: readonly number[];
  readonly fields: { readonly [name: string]: Field };
  /** Of a command that's as long as what follows it: what its length is less by. */
  readonly bias?: number;
};

type NamesOf<F> = F extends { readonly 4: infer V }
  ? V extends object
    ? keyof V
    : never
  : never;
type ValueOf<F> = F extends { readonly 2: typeof BOOL }
  ? boolean
  : number | NamesOf<F>;
/** What's given of a command: numbers, or the names that values have. The rest is 0. */
export type Given<L extends Layout> = {
  readonly [K in keyof L["fields"]]?: ValueOf<L["fields"][K]>;
};

const G4 = 2 ** 32;
const cell = new DataView(new ArrayBuffer(4));

export class PackError extends Error {
  override name = "PackError";
}

/** Puts `value`, `bits` wide, in `words` from bit `first` on. */
function put(
  words: Uint32Array | number[],
  at: number,
  first: number,
  bits: number,
  value: number,
): void {
  let rest = value;
  for (let bit = first; bit < first + bits;) {
    const low = bit % 32;
    const n = Math.min(32 - low, first + bits - bit);
    const part = rest % 2 ** n;
    const i = at + (bit >>> 5);
    words[i] = (words[i] | (part * 2 ** low)) >>> 0;
    rest = (rest - part) / 2 ** n;
    bit += n;
  }
}

/** What a value is in a field's bits. */
function bitsOf(
  l: Layout,
  name: string,
  f: Field,
  given: number | string | boolean,
): number {
  const [first, last, kind, scale = 0, values] = f;
  const size = last - first + 1;
  const no = (why: string): never => {
    throw new PackError(`${l.name}: ${name} ${why}`);
  };
  let v: number;
  if (typeof given === "string") {
    const named = values?.[given];
    if (named === undefined) return no(`has no ${given}`);
    v = named;
  } else v = Number(given);
  switch (kind) {
    case FLOAT:
      if (Number.isNaN(v)) no("isn't a number");
      cell.setFloat32(0, v);
      return cell.getUint32(0);
    case UFIXED:
    case SFIXED:
      v = Math.round(v * 2 ** scale);
      break;
    case ADDRESS: {
      const below = 2 ** (first % 32);
      if (v % below !== 0) no(`isn't a multiple of ${below}: ${v}`);
      v /= below;
      break;
    }
    default:
  }
  if (!Number.isSafeInteger(v)) no(`isn't a whole number: ${v}`);
  if (kind === INT || kind === SFIXED) {
    const most = 2 ** (size - 1);
    if (v < -most || v >= most) no(`can't be ${v}`);
    return v < 0 ? v + 2 ** size : v;
  }
  if (v < 0 || v >= 2 ** size) no(`can't be ${v}`);
  return v;
}

/** Writes one at `at`, where there's nothing else yet. */
export function packInto<L extends Layout>(
  words: Uint32Array | number[],
  at: number,
  l: L,
  given: Given<L>,
): void {
  for (let i = 0; i < l.first.length; i++) words[at + i] = l.first[i];
  const all = given as { [name: string]: number | string | boolean };
  let nonzero = 0;
  for (const name in all) {
    const value = all[name];
    if (value === undefined) continue;
    const f = l.fields[name];
    if (f === undefined) throw new PackError(`${l.name} has no ${name}`);
    const bits = bitsOf(l, name, f, value);
    // (Only a length is there before.)
    if (name === "DWordLength") words[at] = (words[at] & ~0xff) >>> 0;
    if (bits === 0) continue;
    put(words, at, f[0], f[1] - f[0] + 1, bits);
    if (f[5] === true) nonzero++;
  }
  if (nonzero < neededBy(l)) throw new PackError(`${l.name}: one can't be 0`);
}
/** How many fields of one mustn't be 0. */
function neededBy(l: Layout): number {
  let n = needed.get(l);
  if (n === undefined) {
    n = Object.values(l.fields).filter((f) => f[5] === true).length;
    needed.set(l, n);
  }
  return n;
}
const needed = new Map<Layout, number>();
export function pack<L extends Layout>(l: L, given: Given<L> = {}): number[] {
  const words = new Array<number>(l.first.length).fill(0);
  packInto(words, 0, l, given);
  return words;
}

/** Words one after another, as many as there come to be. */
export class Words {
  words: Uint32Array;
  length = 0;
  constructor(room = 1024) {
    this.words = new Uint32Array(room);
  }
  /** Room for `n` more, all 0: where they begin. */
  take(n: number): number {
    const at = this.length;
    this.length += n;
    if (this.length > this.words.length) {
      const more = new Uint32Array(
        Math.max(this.length, this.words.length * 2),
      );
      more.set(this.words);
      this.words = more;
    }
    return at;
  }
  push(words: ArrayLike<number>): number {
    const at = this.take(words.length);
    this.words.set(words, at);
    return at;
  }
  /** A command. */
  emit<L extends Layout>(l: L, given: Given<L> = {} as Given<L>): void {
    // (First of all: with no room left the words are others after it.)
    const at = this.take(l.first.length);
    packInto(this.words, at, l, given);
  }
  /** One that's followed by structures, its length being theirs. */
  emitWith<L extends Layout, S extends Layout>(
    l: L,
    s: S,
    all: readonly Given<S>[],
  ): void {
    const n = l.first.length + s.first.length * all.length;
    const at = this.take(n);
    const length = { DWordLength: n - (l.bias ?? 2) };
    packInto(this.words, at, l, length as unknown as Given<L>);
    all.forEach((one, i) =>
      packInto(this.words, at + l.first.length + s.first.length * i, s, one),
    );
  }
  /** Goes on at a multiple of `bytes`. */
  align(bytes: number): void {
    const n = bytes / 4;
    this.take((n - (this.length % n)) % n);
  }
  /** A state, at a multiple of `bytes`: its offset, in bytes. */
  state(bytes: number, words: ArrayLike<number>): number {
    this.align(bytes);
    return this.push(words) * 4;
  }
  view(): Uint32Array {
    return this.words.subarray(0, this.length);
  }
  /** Empty again, and all 0. */
  clear(): void {
    this.words.fill(0, 0, this.length);
    this.length = 0;
  }
}

/** Two 32-bit halves of an address, lower first. */
export const halves = (address: number): [number, number] => [
  address % G4,
  Math.floor(address / G4),
];
