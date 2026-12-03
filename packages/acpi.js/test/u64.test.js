// U64 against BigInt: random operands, weighted toward the edges (0, 1,
// 2^31, 2^32 - 1, the 2^53 bound of the fast paths), with a fixed seed.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as U from "../dist/u64.js";

const M = (1n << 64n) - 1n;
const big = (a) => (BigInt(a.hi) << 32n) | BigInt(a.lo);

// xorshift32: the same operands every run.
let seed = 0x9e3779b9;
function rand() {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return seed >>> 0;
}
const EDGES = [0, 1, 0x7fffffff, 0x80000000, 0xffffffff, 0x1fffff, 0x200000];
const half = () => (rand() % 3 === 0 ? EDGES[rand() % EDGES.length] : rand());
const pairs = Array.from({ length: 20000 }, () => [
  new U.U64(half(), half()),
  new U.U64(half(), half()),
]);

function each(name, check) {
  for (const [a, b] of pairs) {
    const [got, want] = check(a, b, big(a), big(b));
    if (got !== want) {
      assert.fail(`${name}(${big(a)}, ${big(b)}): ${got}, not ${want}`);
    }
  }
}

test("add, sub, mul wrap modulo 2^64", () => {
  each("add", (a, b, A, B) => [big(U.add(a, b)), (A + B) & M]);
  each("sub", (a, b, A, B) => [big(U.sub(a, b)), (A - B) & M]);
  each("mul", (a, b, A, B) => [big(U.mul(a, b)), (A * B) & M]);
});

test("divmod", () => {
  each("div", (a, b, A, B) => [
    B === 0n ? 0n : big(U.divmod(a, b)[0]),
    B === 0n ? 0n : A / B,
  ]);
  each("mod", (a, b, A, B) => [
    B === 0n ? 0n : big(U.divmod(a, b)[1]),
    B === 0n ? 0n : A % B,
  ]);
});

test("shifts, bitwise operations, comparisons", () => {
  each("shl", (a, b, A) => {
    const n = b.lo % 70;
    return [big(U.shl(a, n)), n >= 64 ? 0n : (A << BigInt(n)) & M];
  });
  each("shr", (a, b, A) => {
    const n = b.lo % 70;
    return [big(U.shr(a, n)), n >= 64 ? 0n : A >> BigInt(n)];
  });
  each("and", (a, b, A, B) => [big(U.and(a, b)), A & B]);
  each("or", (a, b, A, B) => [big(U.or(a, b)), A | B]);
  each("xor", (a, b, A, B) => [big(U.xor(a, b)), A ^ B]);
  each("not", (a, b, A) => [big(U.not(a)), ~A & M]);
  each("cmp", (a, b, A, B) => [U.cmp(a, b), A < B ? -1 : A > B ? 1 : 0]);
});

test("conversions", () => {
  each("decimal", (a, b, A) => [U.decimal(a), A.toString()]);
  each("hexDigits", (a, b, A) => [
    U.hexDigits(a),
    A.toString(16).toUpperCase(),
  ]);
  each("bytes", (a, b, A) => [big(U.fromBytes(U.toBytes(a, 8), 0, 8)), A]);
  assert.equal(big(U.u64(-1)), M);
  assert.equal(big(U.u64(2 ** 53 - 1)), 2n ** 53n - 1n);
  assert.equal(U.num(U.u64(2 ** 40 + 5)), 2 ** 40 + 5);
});
