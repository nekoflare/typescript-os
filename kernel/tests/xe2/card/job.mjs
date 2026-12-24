// A job: what card.c is given for one batch, all of the memory it can reach
// and what's wanted of that afterwards. A file of its own, so that the very
// bytes that were tried on the simulated card are what's sent.
//
//   "XEJ2", the limit in ms, how many pieces, 0; the batch's address
//   for each piece, by address: address, size, bytes given, bytes wanted
//     (64 bits each); the machine's memory or not, PAT, written or not, 0
//   the bytes given of each, one after the other; the rest of it is zeros
//
// What card.c gives back is the bytes that were wanted, piece by piece.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { KERNEL } from "../load.mjs";

const MAGIC = 0x324a4558;
const HEAD = 24;
const PIECE = 48;

/** Without the zeros at its end. */
function used(bytes) {
  let n = bytes.length;
  while (n > 0 && bytes[n - 1] === 0) n--;
  return bytes.subarray(0, n);
}

/** `pieces`: { address, size, bytes, back, system, pat, write }. */
export function writeJob(file, { batch, limit, pieces }) {
  const all = [...pieces].sort((a, b) => a.address - b.address);
  const head = Buffer.alloc(HEAD + all.length * PIECE);
  head.writeUInt32LE(MAGIC, 0);
  head.writeUInt32LE(limit, 4);
  head.writeUInt32LE(all.length, 8);
  head.writeBigUInt64LE(BigInt(batch), 16);
  const data = all.map((p) => used(p.bytes));
  all.forEach((p, i) => {
    const at = HEAD + i * PIECE;
    [p.address, p.size, data[i].length, p.back].forEach((x, k) =>
      head.writeBigUInt64LE(BigInt(x), at + k * 8),
    );
    head.writeUInt32LE(p.system ? 1 : 0, at + 32);
    head.writeUInt32LE(p.pat, at + 36);
    head.writeUInt32LE(p.write ? 1 : 0, at + 40);
  });
  fs.writeFileSync(file, Buffer.concat([head, ...data]));
}

export function readJob(file) {
  const all = fs.readFileSync(file);
  if (all.length < HEAD || all.readUInt32LE(0) !== MAGIC)
    throw new Error(`${file} is no job`);
  const n = all.readUInt32LE(8);
  const word = (at) => Number(all.readBigUInt64LE(at));
  let from = HEAD + n * PIECE;
  const pieces = Array.from({ length: n }, (_, i) => {
    const at = HEAD + i * PIECE;
    const [address, size, given, back] = [0, 8, 16, 24].map((k) =>
      word(at + k),
    );
    const bytes = Buffer.alloc(size);
    all.copy(bytes, 0, from, from + given);
    from += given;
    const flag = (k) => all.readUInt32LE(at + k);
    return {
      ...{ address, size, bytes, back },
      ...{ system: flag(32) === 1, pat: flag(36), write: flag(40) === 1 },
      /** Where its bytes are in the file. */
      from: from - given,
    };
  });
  return { limit: all.readUInt32LE(4), batch: word(16), pieces };
}

/** Pieces as memory: bytes from an address on, to its piece's end; null if there are none. */
export const memoryOf = (pieces) => ({
  at(address) {
    for (const p of pieces)
      if (address >= p.address && address < p.address + p.size)
        return p.bytes.subarray(address - p.address);
    return null;
  },
});

/** Where a wanted address is in what card.c gives back. */
export function placeOf(pieces, address) {
  let before = 0;
  for (const p of [...pieces].sort((a, b) => a.address - b.address)) {
    if (address >= p.address && address < p.address + p.back)
      return before + address - p.address;
    before += p.back;
  }
  throw new Error(`0x${address.toString(16)} isn't wanted back`);
}

/** What only has to do with running them, or is a test. */
const APART = /\.test\.mjs$|card\/(run|result|picture)\.mjs$/;
/** What jobs are made of: they aren't run when it's changed since. */
export function sources() {
  const hash = crypto.createHash("sha256");
  for (const folder of ["src/gfx", "src/compositor", "tests/xe2"])
    for (const f of fs
      .readdirSync(path.join(KERNEL, folder), { recursive: true })
      .filter((f) => /\.(ts|mjs)$/.test(f) && !APART.test(f))
      .sort())
      hash.update(f).update(fs.readFileSync(path.join(KERNEL, folder, f)));
  return hash.digest("hex");
}
