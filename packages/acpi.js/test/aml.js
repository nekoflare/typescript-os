// AML assembled by hand, for the tests (there's no iasl here): what each
// helper returns is the bytes of the term or declaration it's named after,
// as arrays to spread into others.
import { Interpreter } from "../dist/index.js";

export const ascii = (s) => [...s].map((c) => c.charCodeAt(0));

// A package: its PkgLength (one or two bytes) counts itself.
export function pkg(body) {
  const n = body.length + 1;
  if (n < 0x40) return [n, ...body];
  const m = body.length + 2;
  if (m >= 0x1000) throw new Error("pkg: too long for two bytes");
  return [0x40 | (m & 0x0f), m >> 4, ...body];
}

/** A PkgLength of `n` that doesn't count itself (a field's bits). */
export function pkgLength(n) {
  if (n < 0x40) return [n];
  if (n >= 0x1000) throw new Error("pkgLength: too long for two bytes");
  return [0x40 | (n & 0x0f), n >> 4];
}

/** `n` in `bytes` bytes, little-endian. */
export function le(n, bytes) {
  const out = [];
  let v = BigInt(n);
  for (let i = 0; i < bytes; i++) {
    out.push(Number(v & 0xffn));
    v >>= 8n;
  }
  return out;
}

// Data.

/** An integer constant, in the shortest encoding (Zero, One, Ones, a prefix). */
export function int(n) {
  const v = BigInt(n);
  if (v === 0n) return [0x00];
  if (v === 1n) return [0x01];
  if (v === 0xffffffffffffffffn) return [0xff];
  if (v <= 0xffn) return [0x0a, Number(v)];
  if (v <= 0xffffn) return [0x0b, ...le(v, 2)];
  if (v <= 0xffffffffn) return [0x0c, ...le(v, 4)];
  return [0x0e, ...le(v, 8)];
}
export const str = (s) => [0x0d, ...ascii(s), 0x00];
export const buf = (bytes) => [0x11, ...pkg([...int(bytes.length), ...bytes])];
export const pkgOf = (...items) => [
  0x12,
  ...pkg([items.length, ...items.flat()]),
];
export const local = (i) => [0x60 + i];
export const arg = (i) => [0x68 + i];
export const DEBUG = [0x5b, 0x31];
/** No target. */
export const NONE = [0x00];

// Names: a path ("\\_SB.DEV0", "FOO", "^BAR") as a NameString.
export function path(p) {
  const out = [];
  let i = 0;
  if (p[0] === "\\") {
    out.push(0x5c);
    i = 1;
  }
  while (p[i] === "^") {
    out.push(0x5e);
    i++;
  }
  const segs = p.slice(i) === "" ? [] : p.slice(i).split(".");
  const padded = segs.map((s) => ascii(s.padEnd(4, "_")));
  if (segs.length === 0) out.push(0x00);
  else if (segs.length === 1) out.push(...padded[0]);
  else if (segs.length === 2) out.push(0x2e, ...padded.flat());
  else {
    out.push(0x2f, segs.length, ...padded.flat());
  }
  return out;
}

// Statements and operators. Operands and targets are byte arrays.

export const ret = (v) => [0xa4, ...v];
export const store = (v, to) => [0x70, ...v, ...to];
export const iff = (pred, body) => [0xa0, ...pkg([...pred, ...body])];
export const elsee = (body) => [0xa1, ...pkg(body)];
/** An operator of `op` on its operands, then its target(s). */
export const op = (code, ...operands) => [
  ...(Array.isArray(code) ? code : [code]),
  ...operands.flat(),
];

// Declarations.

export const name = (n, value) => [0x08, ...path(n), ...value];
export const method = (n, args, body) => [
  0x14,
  ...pkg([...path(n), args, ...body]),
];
// OperationRegion (name, space, offset, length).
export const opRegion = (n, space, offset, length) => [
  ...[0x5b, 0x80],
  ...path(n),
  space,
  ...offset,
  ...length,
];
// Field (region, flags) { elements }: a [name, bits] pair is a named field,
// anything else the bytes of an element as they are.
export const field = (region, flags, elements) => [
  ...[0x5b, 0x81],
  ...pkg([
    ...path(region),
    flags,
    ...elements.flatMap((e) =>
      typeof e[0] === "string" ? [...ascii(e[0]), ...pkgLength(e[1])] : e,
    ),
  ]),
];
export const device = (n, body) => [0x5b, 0x82, ...pkg([...path(n), ...body])];
export const scope = (n, body) => [0x10, ...pkg([...path(n), ...body])];

export const SYSTEM_MEMORY = 0x00;
export const SYSTEM_IO = 0x01;
export const CMOS = 0x05;
export const ANY_ACC = 0x00;
export const BYTE_ACC = 0x01;
export const DWORD_ACC = 0x03;
export const BUFFER_ACC = 0x05;

// Tables.

/** A definition block (DSDT, SSDT) of `body`, as bytes, its checksum right. */
export function tableBytes(signature, revision, body) {
  const b = new Uint8Array(36 + body.length);
  b.set(ascii(signature), 0);
  new DataView(b.buffer).setUint32(4, b.length, true);
  b[8] = revision;
  b.set(ascii("JSOS  "), 10);
  b.set(ascii("TEST    "), 16);
  b.set(body, 36);
  let sum = 0;
  for (const x of b) sum += x;
  b[9] = (256 - (sum & 0xff)) & 0xff;
  return b;
}

/** A definition block as the host hands it over. */
export function table(signature, revision, body) {
  return {
    signature,
    oemId: "JSOS  ",
    oemTableId: "TEST    ",
    address: 0,
    bytes: tableBytes(signature, revision, body),
  };
}

// Hosts.

/** A host with memory (and I/O ports, if `withIo`) that records each access. */
export function mockHost(withIo) {
  const memory = new Map();
  const log = [];
  const accesses = [];
  const host = {
    now: () => 0,
    log: (m) => log.push(m),
    readMemory: (a, w) => {
      accesses.push(["read", a, w]);
      return memory.get(a) ?? 0;
    },
    writeMemory: (a, w, v) => {
      accesses.push(["write", a, w, v]);
      memory.set(a, v);
    },
  };
  if (withIo) {
    host.readIo = (p, w) => {
      accesses.push(["in", p, w]);
      return memory.get(`io${p}`) ?? 0;
    };
    host.writeIo = (p, w, v) => accesses.push(["out", p, w, v]);
  }
  return { host, memory, log, accesses };
}

/** An interpreter with a DSDT of `body` (revision 2: 64-bit integers) loaded. */
export function loadedWith(body, { revision = 2, withIo = true } = {}) {
  const m = mockHost(withIo);
  const aml = new Interpreter(m.host);
  aml.load(table("DSDT", revision, body));
  return { aml, ...m };
}
