// SHA-crypt, as Unix keeps passwords (/etc/shadow): "$6$salt$hash" by SHA-512, "$5$..."
// by SHA-256, thousands of rounds of it. Done in pieces, so that nothing else has to
// wait for it. (Ulrich Drepper's "Unix crypt using SHA-256 and SHA-512".)
import { sha256, sha512 } from "@noble/hashes/sha2.js";

const ROUNDS = 5000;
const ROUNDS_MIN = 1000;
/** (More would take all day, whoever asked for them.) */
const ROUNDS_MAX = 1_000_000;
const SALT_MAX = 16;
/** The longest a password may be, in bytes. */
export const PASSWORD_MAX = 256;
/** How long one piece of it may take (ms). */
const PIECE = 8;

const DIGITS =
  "./0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** The digest's bytes in the order they're written, three at a time (the last of fewer). */
const ORDER_256 = [
  [0, 10, 20],
  [21, 1, 11],
  [12, 22, 2],
  [3, 13, 23],
  [24, 4, 14],
  [15, 25, 5],
  [6, 16, 26],
  [27, 7, 17],
  [18, 28, 8],
  [9, 19, 29],
  [31, 30],
];
const ORDER_512 = [
  [0, 21, 42],
  [22, 43, 1],
  [44, 2, 23],
  [3, 24, 45],
  [25, 46, 4],
  [47, 5, 26],
  [6, 27, 48],
  [28, 49, 7],
  [50, 8, 29],
  [9, 30, 51],
  [31, 52, 10],
  [53, 11, 32],
  [12, 33, 54],
  [34, 55, 13],
  [56, 14, 35],
  [15, 36, 57],
  [37, 58, 16],
  [59, 17, 38],
  [18, 39, 60],
  [40, 61, 19],
  [62, 20, 41],
  [63],
];

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
/** `n` bytes of it, over and over. */
function repeated(b: Uint8Array, n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = b[i % b.length];
  return out;
}
const times = (b: Uint8Array, n: number): Uint8Array =>
  repeated(b, b.length * n);

export type Crypt = {
  wide: boolean;
  rounds: number;
  salt: string;
  hash: string;
};

/** What a hashed password says of itself; null where it's none of these. */
export function parse(s: string): Crypt | null {
  const m =
    /^\$([56])\$(?:rounds=(\d{1,9})\$)?([^$:\n]{0,16})\$([./0-9A-Za-z]+)$/.exec(
      s,
    );
  if (m === null) return null;
  const rounds =
    m[2] === undefined ? ROUNDS : Math.max(ROUNDS_MIN, Number(m[2]));
  return rounds > ROUNDS_MAX
    ? null
    : { wide: m[1] === "6", rounds, salt: m[3], hash: m[4] };
}

/** The hash of a password. */
export async function digest(
  password: string,
  c: Omit<Crypt, "hash">,
): Promise<string> {
  const hash = c.wide ? sha512 : sha256;
  const size = c.wide ? 64 : 32;
  const key = new TextEncoder().encode(password);
  const salt = Uint8Array.from(c.salt, (x) => x.charCodeAt(0) & 255);
  if (key.length > PASSWORD_MAX || salt.length > SALT_MAX)
    throw new RangeError("the password is too long");

  const b = hash(concat([key, salt, key]));
  const parts = [key, salt, repeated(b, key.length)];
  for (let n = key.length; n > 0; n >>= 1) parts.push(n & 1 ? b : key);
  let a: Uint8Array = hash(concat(parts));
  const p = repeated(hash(times(key, key.length)), key.length);
  const s = repeated(hash(times(salt, 16 + a[0])), salt.length);

  // One buffer for all of the rounds' messages.
  const message = new Uint8Array(2 * size + salt.length + 3 * key.length);
  let until = performance.now() + PIECE;
  for (let r = 0; r < c.rounds; r++) {
    let n = 0;
    const add = (x: Uint8Array): void => {
      message.set(x, n);
      n += x.length;
    };
    add(r & 1 ? p : a);
    if (r % 3 !== 0) add(s);
    if (r % 7 !== 0) add(p);
    add(r & 1 ? a : p);
    a = hash(message.subarray(0, n));
    if ((r & 63) === 63 && performance.now() >= until) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      until = performance.now() + PIECE;
    }
  }
  let out = "";
  for (const bytes of c.wide ? ORDER_512 : ORDER_256) {
    let v = 0;
    for (const i of bytes) v = v * 256 + a[i];
    for (let k = 0; k <= bytes.length; k++) {
      out += DIGITS[v & 63];
      v >>>= 6;
    }
  }
  return out;
}

/** A password as it's kept, with a salt of its own. */
export async function encrypt(password: string): Promise<string> {
  const random = crypto.getRandomValues(new Uint8Array(SALT_MAX));
  const salt = [...random].map((x) => DIGITS[x & 63]).join("");
  return `$6$${salt}$${await digest(password, { wide: true, rounds: ROUNDS, salt })}`;
}
/** Whether a password is the one that's kept so. */
export async function verify(password: string, kept: string): Promise<boolean> {
  const c = parse(kept);
  if (c === null || new TextEncoder().encode(password).length > PASSWORD_MAX)
    return false;
  const is = await digest(password, c);
  let differ = is.length ^ c.hash.length;
  for (let i = 0; i < is.length; i++)
    differ |= is.charCodeAt(i) ^ c.hash.charCodeAt(i);
  return differ === 0;
}
