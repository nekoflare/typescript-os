// Where values are that WGSL has names for, and parts of them: a variable, a
// column of a matrix in a buffer, an element that's only known as it runs.
import type { Leaf, Type } from "../../virgl/wgsl-types";
import { vector } from "../../virgl/wgsl-types";
import { CompilerError, u32 } from "../ir";
import type { Binding, Cell, IrType, Stack, Value } from "../ir";
import type { Maker } from "./maker";

export type Store =
  /** Values that stay what they are. */
  | { readonly k: "values"; readonly values: readonly Value[] }
  | { readonly k: "cells"; readonly cells: readonly Cell[] }
  | { readonly k: "stack"; readonly stack: Stack }
  | { readonly k: "buffer"; readonly binding: Binding };
/** An index that's known as it runs (its bits as u32): one of `count` (0: nobody knows), `stride` from one to the next. */
type Turn = {
  readonly index: Value;
  readonly count: number;
  readonly stride: number;
};
/** In a buffer `at` and strides are bytes, elsewhere values. */
export type Place = {
  readonly type: Type;
  readonly store: Store;
  readonly at: number;
  readonly by: readonly Turn[];
};

/** A component of a type: what it is, and where in a buffer. */
type Part = { readonly type: IrType; readonly offset: number };
const known = new Map<Type, readonly Part[]>();
/** (Numbers of no type yet are only in constants, that nobody has made anything of.) */
const typeOf = ({ scalar }: Leaf): IrType =>
  scalar === "int" ? "i32" : scalar === "float" ? "f32" : scalar;
/** A type's components, in the order they're in. */
export function partsOf(type: Type): readonly Part[] {
  let parts = known.get(type);
  if (parts === undefined) {
    parts = type.leaves.flatMap((l, i) =>
      Array.from({ length: l.n }, (_, c) => ({
        type: typeOf(l),
        offset: type.offsets[i] + 4 * c,
      })),
    );
    known.set(type, parts);
  }
  return parts;
}

export const placeOf = (type: Type, store: Store): Place => ({
  type,
  store,
  at: 0,
  by: [],
});

export function memberOf(p: Place, index: number): Place {
  const { type, offset, leaf } = p.type.members[index];
  if (p.store.k === "buffer") return { ...p, type, at: p.at + offset };
  let before = 0;
  for (let i = 0; i < leaf; i++) before += p.type.leaves[i].n;
  return { ...p, type, at: p.at + before };
}

/** An element of an array, a matrix (a column) or a vector. */
export function elementOf(m: Maker, p: Place, index: Value): Place {
  const { type } = p;
  const inBuffer = p.store.k === "buffer";
  const of = type.kind === "vector" ? vector(type.scalar, 1) : type.of!;
  const count =
    type.kind === "vector"
      ? type.n
      : type.kind === "matrix"
        ? type.columns
        : type.count;
  const stride = !inBuffer
    ? partsOf(of).length
    : type.kind === "vector"
      ? 4
      : type.stride;
  if (index.k === "const") {
    // (It may have turned out only here that it's past the end.)
    const i = count > 0 ? Math.min(index.bits, count - 1) : index.bits;
    return { ...p, type: of, at: p.at + i * stride };
  }
  const turn = { index: m.bits(index, "u32"), count, stride };
  return { ...p, type: of, by: [...p.by, turn] };
}

/** Neighbors, as many as one instruction takes: `at` in `each`'s order, which is from the first on. */
function together<T>(
  list: readonly T[],
  at: (x: T) => number,
  room: number,
  what: (of: T[]) => void,
): void {
  for (let i = 0; i < list.length;) {
    const first = at(list[i]);
    const from = i;
    while (i < list.length && at(list[i]) < first + room) i++;
    what(list.slice(from, i));
  }
}

const sum = (m: Maker, all: Value[], more: number): Value => {
  let v: Value | null = null;
  for (const x of all) v = v === null ? x : m.do("iadd", v, x);
  return v === null ? u32(more) : m.do("iadd", v, u32(more));
};
/** Where a place in a stack is, whatever the indices are, but for `at`. */
const inStack = (m: Maker, p: Place): Value[] =>
  p.by.map(({ index, count, stride }) =>
    m.times(m.do("umin", index, u32(count - 1)), stride),
  );

/** What's there: all of its components, or only `which`, in that order. */
export function load(m: Maker, p: Place, which?: readonly number[]): Value[] {
  const parts = partsOf(p.type);
  const { store } = p;
  const wanted = which ?? parts.map((_, i) => i);
  switch (store.k) {
    case "values":
    case "cells": {
      const tests = new Map<string, Value>();
      return wanted.map((i) => chosen(m, p, i, tests));
    }
    case "buffer": {
      const got = new Map<number, Value>();
      const list = [...new Set(wanted)].sort(
        (a, b) => parts[a].offset - parts[b].offset,
      );
      const by = p.by.map(({ index, stride }) => m.times(index, stride));
      together(
        list,
        (i) => parts[i].offset,
        16,
        (some) => {
          const { offset } = parts[some[0]];
          const last = parts[some[some.length - 1]].offset;
          const dst = new Array(1 + (last - offset) / 4).fill(null);
          for (const i of some) {
            const t = m.temp(parts[i].type);
            dst[(parts[i].offset - offset) / 4] = t;
            got.set(i, t);
          }
          const at = sum(m, by, p.at + offset);
          const { binding } = store;
          m.push({ k: "load", dst, binding, offset: at, line: m.line });
        },
      );
      return wanted.map((i) => got.get(i)!);
    }
    case "stack": {
      const got = new Map<number, Value>();
      const list = [...new Set(wanted)].sort((a, b) => a - b);
      const by = inStack(m, p);
      together(
        list,
        (i) => i,
        4,
        (some) => {
          const [first] = some;
          const dst = new Array(1 + some[some.length - 1] - first).fill(null);
          const at = sum(m, by, p.at + first);
          const temps = some.map((i) => {
            const { type } = parts[i];
            return (dst[i - first] = m.temp(type === "bool" ? "u32" : type));
          });
          m.push({ k: "peek", dst, stack: store.stack, at, line: m.line });
          some.forEach((i, n) =>
            got.set(i, m.convert(temps[n], parts[i].type)),
          );
        },
      );
      return wanted.map((i) => got.get(i)!);
    }
  }
}

/** One of a few, by selects: whatever the index is, it's one of them. */
function chosen(
  m: Maker,
  p: Place,
  part: number,
  tests: Map<string, Value>,
): Value {
  const { store, by } = p;
  /** Of turn n, those from `low` up to `high`. */
  const pick = (n: number, low: number, high: number, at: number): Value => {
    if (n === by.length) {
      if (store.k === "cells") return m.get(store.cells[at]);
      if (store.k === "values") return store.values[at];
      throw new CompilerError(m.line, "front", `a choice in a ${store.k}`);
    }
    const { index, stride } = by[n];
    if (high - low === 1) {
      const next = by[n + 1]?.count ?? 0;
      return pick(n + 1, 0, next, at + low * stride);
    }
    const middle = (low + high) >> 1;
    const key = `${n} ${middle}`;
    let test = tests.get(key);
    if (test === undefined)
      tests.set(key, (test = m.do("ult", index, u32(middle))));
    const a = pick(n, low, middle, at);
    return m.do("select", test, a, pick(n, middle, high, at));
  };
  return pick(0, 0, by[0]?.count ?? 0, p.at + part);
}

export function save(m: Maker, p: Place, values: readonly Value[]): void {
  const { store, by } = p;
  if (store.k === "stack") {
    const sums = inStack(m, p);
    together(
      values.map((v, i) => ({ v, i })),
      ({ i }) => i,
      4,
      (some) => {
        const at = sum(m, sums, p.at + some[0].i);
        const list = some.map(({ v }) =>
          v.type === "bool" ? m.convert(v, "u32") : v,
        );
        const { stack } = store;
        m.push({ k: "poke", stack, at, values: list, line: m.line });
      },
    );
    return;
  }
  if (store.k !== "cells")
    throw new CompilerError(m.line, "front", `a ${store.k} that's written`);
  // Each that it may be is what it was, unless it's the one.
  const each = (n: number, at: number, test: Value | null): void => {
    if (n < by.length) {
      const { index, count, stride } = by[n];
      for (let i = 0; i < count; i++) {
        const is = m.do("ieq", index, u32(i));
        each(
          n + 1,
          at + i * stride,
          test === null ? is : m.do("band", test, is),
        );
      }
      return;
    }
    values.forEach((v, i) => {
      const cell = store.cells[at + i];
      m.set(cell, test === null ? v : m.do("select", test, v, m.get(cell)));
    });
  };
  each(0, p.at, null);
}
