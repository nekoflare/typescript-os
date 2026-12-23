// The libraries' linker (src/loader/elf.ts) on the host: objects made here,
// a byte at a time, are linked, and what came of each relocation is checked
// against what it should be; then every kind of damage it has to notice, by
// name; then random damage, which must give a LibraryError or a link that
// keeps to its bounds, and nothing else (another exception, a write
// elsewhere, no end).
//
//   node tests/loadertest.mjs [SEED] [ROUNDS] [FILE.drv]     (from kernel/)
//
// With a FILE, that's damaged at random too.
//
// And the same of drivers made with the driver SDK (linkDriver).
import esbuild from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";
import { execFileSync } from "child_process";

const seed = Number(process.argv[2] ?? 1);
const ROUNDS = Number(process.argv[3] ?? 3000);
const real = process.argv[4];

const out = path.join(os.tmpdir(), `jsos-loadertest-${process.pid}.mjs`);
await esbuild.build({
  stdin: {
    contents: `export * from "./elf"; export * from "./seal";`,
    resolveDir: "src/loader",
  },
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: out,
  logLevel: "error",
});
const { link, linkDriver, LibraryError, unsealed } = await import(out);
fs.unlinkSync(out);

let failures = 0;
let checks = 0;
function fail(msg) {
  failures++;
  if (failures <= 50) console.log(`FAIL: ${msg}`);
}
function same(what, got, want) {
  checks++;
  if (got !== want) fail(`${what}: ${got}, not ${want}`);
}

// ---------------------------------------------------------------- objects

const PROGBITS = 1,
  SYMTAB = 2,
  STRTAB = 3,
  RELA = 4,
  NOBITS = 8,
  REL = 9;
const W = 1,
  A = 2,
  X = 4,
  T = 0x400;
const LOCAL = 0,
  GLOBAL = 1,
  WEAK = 2;
const NOTYPE = 0,
  OBJECT = 1,
  FUNC = 2,
  TLS = 6;
const R64 = 1,
  PC32 = 2,
  PLT32 = 4,
  R32 = 10,
  R32S = 11,
  TPOFF64 = 18,
  GOTTPOFF = 22,
  TPOFF32 = 23,
  PC64 = 24;

const text = (s) => [...Buffer.from(s, "latin1"), 0];
const u64 = (n) => {
  const b = Buffer.alloc(8);
  b.writeBigInt64LE(BigInt(n));
  return [...b];
};
/** A string literal's cell, as jsosc writes it. */
const cell = (s, wide = false) => {
  const b = Buffer.alloc(8);
  b.writeUInt16LE(wide ? 4 : 3, 0);
  b.writeUInt16LE(1, 2);
  b.writeUInt32LE(s.length, 4);
  return [...b, ...Buffer.from(s, wide ? "utf16le" : "latin1")];
};

/**
 * An object of `sections` ({name, type, flags, align, bytes or size, relocs:
 * [{at, type, symbol, addend}]}) and `symbols` ({name, bind, type, section
 * (a name, or a number), value, size}); `patch` may change it before it's
 * written out. Gives its bytes, and where its parts are in them.
 */
function object({ sections, symbols }) {
  const names = [0];
  const nameAt = (s) => {
    const at = names.length;
    names.push(...text(s));
    return at;
  };
  const strings = [0];
  const all = [{ name: "", type: 0, bytes: [] }, ...sections];
  const indexOf = (s) =>
    typeof s === "number" ? s : all.findIndex((x) => x.name === s);
  const sorted = [
    ...symbols.filter((s) => (s.bind ?? GLOBAL) === LOCAL),
    ...symbols.filter((s) => (s.bind ?? GLOBAL) !== LOCAL),
  ];
  const symbolIndex = new Map(sorted.map((s, i) => [s.name, i + 1]));
  const symtab = Buffer.alloc(24 * (sorted.length + 1));
  sorted.forEach((s, i) => {
    const at = 24 * (i + 1);
    symtab.writeUInt32LE(strings.length, at);
    strings.push(...text(s.name));
    symtab[at + 4] = ((s.bind ?? GLOBAL) << 4) | (s.type ?? NOTYPE);
    symtab.writeUInt16LE(
      s.section === undefined ? 0 : indexOf(s.section),
      at + 6,
    );
    symtab.writeBigInt64LE(BigInt(s.value ?? 0), at + 8);
    symtab.writeBigInt64LE(BigInt(s.size ?? 0), at + 16);
  });
  const symtabIndex = all.length + sections.filter((s) => s.relocs).length;
  for (const s of sections) {
    if (!s.relocs) continue;
    const b = Buffer.alloc(24 * s.relocs.length);
    s.relocs.forEach((r, i) => {
      b.writeBigInt64LE(BigInt(r.at), 24 * i);
      b.writeUInt32LE(r.type, 24 * i + 8);
      b.writeUInt32LE(symbolIndex.get(r.symbol) ?? r.symbol, 24 * i + 12);
      b.writeBigInt64LE(BigInt(r.addend ?? 0), 24 * i + 16);
    });
    all.push({
      name: ".rela" + s.name,
      type: s.rel ?? RELA,
      bytes: b,
      entsize: 24,
      align: 8,
      link: symtabIndex,
      info: indexOf(s.name),
    });
  }
  all.push({
    name: ".symtab",
    type: SYMTAB,
    bytes: symtab,
    entsize: 24,
    align: 8,
    link: symtabIndex + 1,
    info: 1,
  });
  all.push({ name: ".strtab", type: STRTAB, bytes: strings });
  const shstrtab = { name: ".shstrtab", type: STRTAB, bytes: names };
  all.push(shstrtab);
  for (const s of all) s.nameAt = s.name === "" ? 0 : nameAt(s.name);
  let at = 64;
  const parts = [];
  for (const s of all) {
    if (s.type === 0) continue;
    const align = s.align ?? 1;
    at = Math.ceil(at / align) * align;
    s.offset = at;
    if (s.type === NOBITS) continue;
    s.size = s.bytes.length;
    parts.push([at, s.bytes]);
    at += s.size;
  }
  at = Math.ceil(at / 8) * 8;
  const file = Buffer.alloc(at + 64 * all.length);
  for (const [to, bytes] of parts) file.set(bytes, to);
  file.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  file.writeUInt16LE(1, 16); // ET_REL
  file.writeUInt16LE(62, 18); // x86-64
  file.writeUInt32LE(1, 20);
  file.writeUInt32LE(at, 40);
  file.writeUInt16LE(64, 52);
  file.writeUInt16LE(64, 58);
  file.writeUInt16LE(all.length, 60);
  file.writeUInt16LE(all.length - 1, 62);
  const headers = {};
  all.forEach((s, i) => {
    const h = at + 64 * i;
    headers[s.name] = h;
    file.writeUInt32LE(s.nameAt, h);
    file.writeUInt32LE(s.type, h + 4);
    file.writeUInt32LE(s.flags ?? 0, h + 8);
    file.writeUInt32LE(s.offset ?? 0, h + 24);
    file.writeUInt32LE(s.size ?? 0, h + 32);
    file.writeUInt32LE(s.link ?? 0, h + 40);
    file.writeUInt32LE(s.info ?? 0, h + 44);
    file.writeUInt32LE(s.align ?? 1, h + 48);
    file.writeUInt32LE(s.entsize ?? 0, h + 56);
  });
  return {
    file: new Uint8Array(file),
    headers,
    all,
    symtab: all.find((s) => s.name === ".symtab").offset,
    symbolIndex,
  };
}

const ABI = "x86_64-0123456789abcdef";
const AT = -0x40000000; // 0xffffffffc0000000
const kernelHas = new Map([
  ["jsos_get", { value: -0x7ff00000, tls: false }],
  ["jsos_far", { value: 0x1000, tls: false }],
  ["jsos_global_object", { value: -0x1234, tls: true }],
  ["shared_weak", { value: -0x7fe00000, tls: false }],
]);
const NEXT = -0x7e000000; // the kernel's cell of "next"
const kernel = () => ({
  abi: ABI,
  at: AT,
  room: 1 << 20,
  tlsEnd: -0x20000,
  tlsRoom: 0x10000,
  tlsAlign: 64,
  find: (name) => kernelHas.get(name) ?? null,
  literal: (_symbol, s) => (s === "next" ? NEXT : null),
});

/** One with everything in it that a library has. */
const good = () => ({
  sections: [
    {
      name: ".text",
      type: PROGBITS,
      flags: A | X,
      align: 16,
      bytes: new Array(64).fill(0x90),
      relocs: [
        { at: 1, type: PLT32, symbol: "jsos_get", addend: -4 },
        { at: 6, type: PC32, symbol: "counter", addend: -4 },
        { at: 12, type: R32S, symbol: "table", addend: 8 },
        { at: 16, type: TPOFF32, symbol: "jsos_global_object" },
        { at: 20, type: TPOFF32, symbol: "own_tls", addend: 4 },
        { at: 24, type: TPOFF32, symbol: "own_tbss" },
        { at: 28, type: R32, symbol: "jsos_far" },
        { at: 32, type: PLT32, symbol: "shared_weak", addend: -4 },
        { at: 40, type: PC64, symbol: "counter" },
        { at: 48, type: PLT32, symbol: "own_weak", addend: -4 },
        { at: 52, type: 0, symbol: 0 },
      ],
    },
    {
      name: ".rodata",
      type: PROGBITS,
      flags: A,
      align: 32,
      // table (24 bytes: 2, next, own), ns names (16), the ID.
      bytes: [
        ...u64(2),
        ...u64(0),
        ...u64(0),
        ...u64(1),
        ...u64(0),
        ...text("drivers/x"),
      ],
      relocs: [
        { at: 8, type: R64, symbol: "jsstr_4_aa" },
        { at: 16, type: R64, symbol: "jsstr_5_bb" },
        { at: 32, type: R64, symbol: "jsstr_5_bb" },
      ],
    },
    {
      name: ".data",
      type: PROGBITS,
      flags: A | W,
      align: 16,
      bytes: [
        ...cell("next"),
        0,
        0,
        0,
        0,
        ...cell("e1000"),
        0,
        0,
        0,
        ...u64(7),
      ],
    },
    { name: ".bss", type: NOBITS, flags: A | W, align: 64, size: 5000 },
    {
      name: ".tdata",
      type: PROGBITS,
      flags: A | W | T,
      align: 16,
      bytes: [...u64(0), ...u64(42)],
      relocs: [{ at: 0, type: R64, symbol: "counter" }],
    },
    { name: ".tbss", type: NOBITS, flags: A | W | T, align: 32, size: 40 },
    {
      name: "jsos_modules",
      type: PROGBITS,
      flags: A,
      align: 8,
      bytes: new Array(32).fill(0),
      relocs: [
        { at: 0, type: R64, symbol: "table" },
        { at: 8, type: R64, symbol: "own_weak" },
        { at: 16, type: R64, symbol: ".text", addend: 0 },
        { at: 24, type: R64, symbol: "table", addend: 40 },
      ],
    },
    {
      name: "jsos_namespaces",
      type: PROGBITS,
      flags: A,
      align: 8,
      bytes: new Array(24).fill(0),
      relocs: [
        { at: 0, type: R64, symbol: ".text", addend: 0 },
        { at: 8, type: R64, symbol: "table", addend: 24 },
        { at: 16, type: R64, symbol: ".text", addend: 8 },
      ],
    },
    { name: ".jsos_abi", type: PROGBITS, flags: 0, bytes: text(ABI) },
    { name: ".comment", type: PROGBITS, flags: 0, bytes: text("clang") },
  ],
  symbols: [
    { name: ".text", bind: LOCAL, type: 3, section: ".text" },
    { name: "table", bind: LOCAL, type: OBJECT, section: ".rodata", size: 24 },
    { name: "counter", type: OBJECT, section: ".bss", value: 4096, size: 8 },
    { name: "jsos_get" },
    { name: "jsos_far" },
    { name: "jsos_global_object", type: TLS },
    { name: "own_tls", type: TLS, section: ".tdata", value: 8, size: 8 },
    { name: "own_tbss", type: TLS, section: ".tbss", value: 32, size: 8 },
    {
      name: "shared_weak",
      bind: WEAK,
      type: FUNC,
      section: ".text",
      value: 16,
      size: 8,
    },
    {
      name: "own_weak",
      bind: WEAK,
      type: FUNC,
      section: ".text",
      value: 32,
      size: 8,
    },
    {
      name: "jsstr_4_aa",
      bind: WEAK,
      type: OBJECT,
      section: ".data",
      value: 0,
      size: 12,
    },
    {
      name: "jsstr_5_bb",
      bind: WEAK,
      type: OBJECT,
      section: ".data",
      value: 16,
      size: 13,
    },
  ],
});

// ---------------------------------------------------------------- a good one

/** What's at an address of what was linked. */
function reader(l) {
  const at = (p) => {
    for (const s of l.segments)
      if (p >= s.address && p < s.address + s.bytes.length)
        return [Buffer.from(s.bytes.buffer), p - s.address];
    throw new Error(`nothing is at ${p}`);
  };
  return {
    i32: (p) => {
      const [b, o] = at(p);
      return b.readInt32LE(o);
    },
    u32: (p) => {
      const [b, o] = at(p);
      return b.readUInt32LE(o);
    },
    i64: (p) => {
      const [b, o] = at(p);
      return Number(b.readBigInt64LE(o));
    },
  };
}
/** Whether a link is as it should be, whatever was linked. */
function sane(l, k) {
  let at = k.at;
  for (const s of l.segments) {
    if (s.address !== at || s.bytes.length % 4096 || s.bytes.length === 0)
      return `segment ${s.kind} at ${s.address}`;
    at += s.bytes.length;
  }
  if (at - k.at !== l.size || l.size > k.room) return "its size";
  if (new Set(l.segments.map((s) => s.kind)).size !== l.segments.length)
    return "its segments";
  if (
    l.tls.offset + l.tls.size > k.tlsEnd ||
    l.tls.offset < k.tlsEnd - k.tlsRoom ||
    l.tls.dataSize > l.tls.size ||
    l.tls.offset % 8
  )
    return "its thread-local variables";
  if (
    l.tls.dataSize &&
    !(l.tls.data >= k.at && l.tls.data + l.tls.dataSize <= at)
  )
    return "their image";
  for (const [from, to] of [l.modules, l.namespaces])
    if (!(from === 0 && to === 0) && !(from >= k.at && to <= at && from <= to))
      return "its records";
  return null;
}

{
  const l = link(object(good()).file, kernel());
  same("sane", sane(l, kernel()), null);
  same("segments", l.segments.map((s) => s.kind).join(), "text,rodata,data");
  const [code, ro, data] = l.segments.map((s) => s.address);
  const r = reader(l);
  const TAB = ro + 32; // (after the image of 16 bytes, aligned to 32)
  const counter = data + 64 + 4096;
  same("where text is", code, AT);
  same("PLT32", r.i32(code + 1), -0x7ff00000 - 4 - (code + 1));
  same("PC32", r.i32(code + 6), counter - 4 - (code + 6));
  same("32S", r.i32(code + 12), TAB + 8);
  same("the kernel's TPOFF32", r.i32(code + 16), -0x1234);
  same("its size with zeros", l.tls.size, 72);
  same("its place", l.tls.offset, -0x20000 - 96);
  same("own TPOFF32", r.i32(code + 20), l.tls.offset + 8 + 4);
  same("own TPOFF32 in .tbss", r.i32(code + 24), l.tls.offset + 32 + 32);
  same("32", r.u32(code + 28), 0x1000);
  same(
    "a weak one the kernel has",
    r.i32(code + 32),
    -0x7fe00000 - 4 - (code + 32),
  );
  same("PC64", r.i64(code + 40), counter - (code + 40));
  same("a weak one it hasn't", r.i32(code + 48), code + 32 - 4 - (code + 48));
  same("a literal the kernel has", r.i64(TAB + 8), NEXT);
  same("a literal it hasn't", r.i64(TAB + 16), data + 16);
  same("literals", [...l.literals].join(), `jsstr_5_bb,${data + 16}`);
  same("the image", r.i64(l.tls.data), counter);
  same("the image's rest", r.i64(l.tls.data + 8), 42);
  same("the image's size", l.tls.dataSize, 16);
  same("modules", l.modules[1] - l.modules[0], 32);
  same("a module's record", r.i64(l.modules[0] + 24), TAB + 40);
  same("namespaces", l.namespaces[1] - l.namespaces[0], 24);
  same("IDs", l.ids.join(), "drivers/x");
  same("those for import()", l.dynamic.join(), "drivers/x");
}

// A DLL's inline caches, first of its thread-local variables; and a literal
// that's too long to be a name, whose text isn't asked for.
{
  const o = good();
  o.sections.splice(
    o.sections.findIndex((x) => x.name === ".tdata"),
    0,
    {
      name: ".jsos_ics",
      type: PROGBITS,
      flags: A | W | T,
      align: 64,
      bytes: new Array(128).fill(7),
    },
  );
  const long = cell("x".repeat(65));
  const data = o.sections.find((s) => s.name === ".data").bytes;
  while (data.length % 16) data.push(0);
  const at = data.length;
  data.push(...long);
  o.symbols.push({
    name: "jsstr_65_cc",
    bind: WEAK,
    type: OBJECT,
    section: ".data",
    value: at,
    size: long.length,
  });
  o.sections
    .find((s) => s.name === ".rodata")
    .relocs.push({ at: 24, type: R64, symbol: "jsstr_65_cc" });
  o.sections.find((s) => s.name === "jsos_namespaces").relocs[1] = {
    at: 8,
    type: R64,
    symbol: "table",
    addend: 0,
  };
  const asked = [];
  const l = link(object(o).file, {
    ...kernel(),
    literal: (symbol, s) => (asked.push(`${symbol} ${s}`), null),
  });
  same("caches", l.tls.caches, 128);
  same("the variables after them", l.tls.dataSize, 144);
  same("alignment", l.tls.offset % 64, 0);
  same(
    "literals asked for",
    asked.sort().join(),
    "jsstr_4_aa next,jsstr_5_bb e1000,jsstr_65_cc null",
  );
}

// The sum at a DLL's end (tools/libraries.mjs seal).
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jsos-loadertest-"));
  const file = path.join(dir, "x.dll");
  for (const n of [0, 1, 4, 4099]) {
    const b = Buffer.from(Array.from({ length: n }, (_, i) => (i * 31) & 255));
    fs.writeFileSync(file, b);
    execFileSync("node", ["tools/libraries.mjs", "seal", file]);
    const sealed = new Uint8Array(fs.readFileSync(file));
    same(
      `sealed ${n}`,
      Buffer.from(unsealed(sealed)).subarray(0, n).equals(b),
      true,
    );
    // (Wherever it is in memory.)
    const moved = new Uint8Array(sealed.length + 1);
    moved.set(sealed, 1);
    same("moved", unsealed(moved.subarray(1)).length, sealed.length - 12);
    for (const bad of [
      sealed.subarray(0, sealed.length - 4),
      sealed.subarray(4),
      sealed.map((x, i) => (i === n >> 1 ? x ^ 4 : x)),
    ]) {
      let why = "taken";
      try {
        unsealed(bad);
      } catch (e) {
        why = e instanceof LibraryError ? e.message.slice(0, 7) : String(e);
      }
      same(`damaged ${n}`, why, "damaged");
    }
  }
  fs.rmSync(dir, { recursive: true });
}

// ---------------------------------------------------------------- damage, by name

/** Links what `change` made of a good one: it has to be refused, saying `why`. */
function refused(what, why, change, after = () => {}, k = {}) {
  checks++;
  const o = good();
  change(
    o,
    (name) => o.sections.find((s) => s.name === name),
    (name) => o.symbols.find((s) => s.name === name),
  );
  const made = object(o);
  const file = after(made) ?? made.file;
  try {
    link(file, { ...kernel(), ...k });
    fail(`${what}: linked`);
  } catch (e) {
    if (!(e instanceof LibraryError) || !why.test(e.message))
      fail(`${what}: ${e.stack ?? e}`);
  }
}
const none = () => {};
const put32 = (o, at, v) =>
  void new DataView(o.file.buffer, o.file.byteOffset).setUint32(at, v, true);

refused("nothing", /not an ELF/, none, () => new Uint8Array(0));
refused("a text", /not an ELF/, none, () =>
  new TextEncoder().encode("x".repeat(500)),
);
refused("a program", /relocatable/, none, (o) => void (o.file[16] = 2));
refused("aarch64's", /x86-64/, none, (o) => void (o.file[18] = 183));
refused("half of it", /outside the file/, none, (o) =>
  o.file.slice(0, o.file.length >> 1),
);
refused("headers elsewhere", /too big|outside/, none, (o) =>
  put32(o, 40, 0x7fffffff),
);
refused("headers past 4 GiB", /too big/, none, (o) => put32(o, 44, 1));
refused(
  "another ABI",
  /another kernel \(old; this one is x86_64/,
  (_o, s) => (s(".jsos_abi").bytes = text("old")),
);
refused("no ABI", /which kernel/, (o) =>
  o.sections.splice(
    o.sections.findIndex((s) => s.name === ".jsos_abi"),
    1,
  ),
);
refused("an unknown symbol", /needs jsos_gone, which/, (o, s) => {
  o.symbols.push({ name: "jsos_gone" });
  s(".text").relocs.push({ at: 56, type: PLT32, symbol: "jsos_gone" });
});
refused("an unknown relocation", /type 22, in \.text/, (_o, s) =>
  s(".text").relocs.push({ at: 56, type: GOTTPOFF, symbol: "own_tls" }),
);
refused("a relocation past the end", /outside \.text/, (_o, s) =>
  s(".text").relocs.push({ at: 61, type: PC32, symbol: "counter" }),
);
refused("a relocation far away", /too big/, (_o, s) =>
  s(".text").relocs.push({ at: 2 ** 40, type: PC32, symbol: "counter" }),
);
refused("one that doesn't reach", /doesn't reach/, (_o, s) =>
  s(".text").relocs.push({
    at: 56,
    type: PC32,
    symbol: "jsos_far",
    addend: 0x7fffffff,
  }),
);
refused("a kernel's address, unsigned", /doesn't reach/, (_o, s) =>
  s(".text").relocs.push({ at: 56, type: R32, symbol: "counter" }),
);
refused("an addend that's too big", /too big/, (_o, s) =>
  s(".text").relocs.push({
    at: 56,
    type: R64,
    symbol: "counter",
    addend: 2n ** 60n,
  }),
);
refused(
  "a thread-local's address",
  /thread-local variable for an address/,
  (_o, s) => s(".text").relocs.push({ at: 56, type: R64, symbol: "own_tls" }),
);
refused("an address as a thread-local", /address for a thread-local/, (_o, s) =>
  s(".text").relocs.push({ at: 56, type: TPOFF32, symbol: "counter" }),
);
refused("no such symbol", /no symbol 4000/, (_o, s) =>
  s(".text").relocs.push({ at: 56, type: PC32, symbol: 4000 }),
);
refused(
  "a symbol in no section",
  /in no section/,
  (_o, _s, y) => (y("counter").section = 99),
);
refused(
  "a common symbol",
  /isn't supported/,
  (_o, _s, y) => (y("counter").section = 0xfff2),
);
refused(
  "a symbol outside its section",
  /counter is outside/,
  (_o, _s, y) => (y("counter").value = 5001),
);
refused(
  "a symbol in what isn't loaded",
  /isn't loaded/,
  (_o, _s, y) => (
    (y("counter").section = ".comment"),
    (y("counter").value = 0),
    (y("counter").size = 0)
  ),
);
refused("sections that overlap", /overlap/, none, (o) =>
  put32(
    o,
    o.headers[".rodata"] + 24,
    o.all.find((s) => s.name === ".text").offset + 8,
  ),
);
refused("a section past the end", /outside the file/, none, (o) =>
  put32(o, o.headers[".rodata"] + 32, o.file.length),
);
refused(
  "writable code",
  /writable and executable/,
  (_o, s) => (s(".text").flags |= W),
);
refused(
  "a compressed section",
  /compressed/,
  (_o, s) => (s(".rodata").flags |= 0x800),
);
refused("an odd alignment", /alignment/, none, (o) =>
  put32(o, o.headers[".data"] + 48, 24),
);
refused("a huge alignment", /alignment/, none, (o) =>
  put32(o, o.headers[".data"] + 48, 1 << 20),
);
refused(
  "a huge .bss",
  /too big|no room/,
  (_o, s) => (s(".bss").size = 0xffffffff),
);
refused("a big .bss", /no room/, (_o, s) => (s(".bss").size = 2 << 20));
refused(
  "too many thread-locals",
  /thread-local variables .* don't fit/,
  (_o, s) => (s(".tbss").size = 0x10000),
);
refused(
  "thread-locals' alignment",
  /alignment/,
  (_o, s) => (s(".tbss").align = 128),
);
refused("REL", /isn't supported/, (_o, s) => (s(".text").rel = REL));
refused(
  "two symbol tables",
  /one symbol table/,
  none,
  (o) =>
    put32(o, o.headers[".comment"] + 4, 2) ??
    (put32(o, o.headers[".comment"] + 56, 24),
    put32(o, o.headers[".comment"] + 32, 0)),
);
refused(
  "a string that isn't one",
  /isn't a string/,
  (_o, s) => (s(".data").bytes[16] = 9),
);
refused(
  "a string that's longer",
  /isn't a string/,
  (_o, s) => (s(".data").bytes[20] = 200),
);
refused(
  "a string that's flagged",
  /isn't a string/,
  (_o, s) => (s(".data").bytes[18] = 3),
);
refused("no modules", /no modules/, (o) =>
  o.sections.splice(
    o.sections.findIndex((s) => s.name === "jsos_modules"),
    2,
  ),
);
refused(
  "a module without code",
  /isn't code/,
  (_o, s) => (s("jsos_modules").relocs[2].symbol = "table"),
);
refused(
  "a module's record without relocations",
  /outside it/,
  (_o, s) => (s("jsos_modules").relocs = undefined),
);
refused("half a record", /jsos_modules/, (_o, s) =>
  s("jsos_modules").bytes.push(0),
);
refused(
  "too many literals",
  /literals/,
  (_o, s) => (s(".rodata").bytes[1] = 1),
);
refused(
  "another's namespace",
  /no module's/,
  (_o, s) => (s("jsos_namespaces").relocs[0].addend = 4),
);
refused("no room", /no room/, none, none, { room: 8192 });

// ---------------------------------------------------------------- drivers made with the SDK

const sdkHas = new Map([
  ["tsos_get", { value: -0x7ff00000, tls: false }],
  ["tsos_stack_limit", { value: -0x1234, tls: true }],
]);
const NAMES = [[], ["log", "defineDriver"], ["log", "defineDriver", "later"]];
const driverKernel = () => {
  const { abi: _, literal: __, ...k } = kernel();
  return { ...k, find: (name) => sdkHas.get(name) ?? null, names: NAMES };
};
const u32 = (n) => u64(n).slice(0, 4);
/** One with everything that such a file has. */
const goodDriver = () => ({
  sections: [
    {
      name: ".text",
      type: PROGBITS,
      flags: A | X,
      align: 16,
      bytes: new Array(64).fill(0x90),
      relocs: [
        { at: 1, type: PLT32, symbol: "tsos_get", addend: -4 },
        { at: 6, type: PC32, symbol: "names", addend: -4 },
        { at: 12, type: TPOFF32, symbol: "tsos_stack_limit" },
        { at: 16, type: TPOFF32, symbol: "own_tbss" },
      ],
    },
    {
      name: ".rodata",
      type: PROGBITS,
      flags: A,
      align: 8,
      bytes: [...text("log"), ...text("defineDriver")],
    },
    {
      name: ".data.rel.ro",
      type: PROGBITS,
      flags: A | W,
      align: 8,
      bytes: new Array(16).fill(0),
      relocs: [
        { at: 0, type: R64, symbol: "strings" },
        { at: 8, type: R64, symbol: "strings", addend: 4 },
      ],
    },
    { name: ".tbss", type: NOBITS, flags: A | W | T, align: 64, size: 128 },
    {
      name: ".tsos_driver",
      type: PROGBITS,
      flags: A | W,
      align: 8,
      bytes: [
        ...text("TSOSDRV"),
        ...u32(40),
        ...u32(1),
        ...u32(1),
        ...u32(2),
        ...u64(0),
        ...u64(0),
      ],
      relocs: [
        { at: 24, type: R64, symbol: "names" },
        { at: 32, type: R64, symbol: ".text", addend: 32 },
      ],
    },
  ],
  symbols: [
    { name: ".text", bind: LOCAL, type: 3, section: ".text" },
    { name: "strings", bind: LOCAL, type: OBJECT, section: ".rodata" },
    { name: "names", bind: LOCAL, type: OBJECT, section: ".data.rel.ro" },
    { name: "tsos_get" },
    { name: "tsos_stack_limit", type: TLS },
    { name: "own_tbss", type: TLS, section: ".tbss", value: 64, size: 8 },
  ],
});
/** What's sane of any link, for one without modules. */
const saneDriver = (l, k) =>
  sane({ ...l, modules: [0, 0], namespaces: [0, 0] }, k) ??
  (l.record >= k.at && l.record + 40 <= k.at + l.size ? null : "its record");
{
  const k = driverKernel();
  const l = linkDriver(object(goodDriver()).file, k);
  same("a driver", saneDriver(l, k), null);
  same("its interface", l.interface, 1);
  const r = reader(l);
  const code = l.segments[0].address;
  same("what runs it", r.i64(l.record + 32), code + 32);
  same("its imports", r.i32(l.record + 20), 2);
  same("tsos_get", r.i32(code + 1), -0x7ff00000 - 4 - (code + 1));
  same("tsos_stack_limit", r.i32(code + 12), -0x1234);
  same("its own variable", r.i32(code + 16), l.tls.offset + 64);
}
/** As `refused`, of a driver's file. */
function refusedDriver(what, why, change, after = () => {}) {
  checks++;
  const o = goodDriver();
  change(
    (name) => o.sections.find((s) => s.name === name),
    (name) => o.symbols.find((s) => s.name === name),
    o,
  );
  const made = object(o);
  const file = after(made) ?? made.file;
  try {
    linkDriver(file, driverKernel());
    fail(`a driver, ${what}: linked`);
  } catch (e) {
    if (!(e instanceof LibraryError) || !why.test(e.message))
      fail(`a driver, ${what}: ${e.stack ?? e}`);
  }
}
const record = (s) => s(".tsos_driver").bytes;
const without = (o, name) =>
  void o.sections.splice(
    o.sections.findIndex((s) => s.name === name),
    1,
  );
const reloc = (s, r) => void s(".text").relocs.push({ at: 56, ...r });
refusedDriver("half of it", /outside the file/, none, (o) =>
  o.file.slice(0, o.file.length >> 1),
);
refusedDriver("without a record", /not a driver made with/, (_s, _y, o) =>
  without(o, ".tsos_driver"),
);
refusedDriver(
  "of a later interface",
  /^needs driver interface 3; this kernel has 2$/,
  (s) => (record(s)[16] = 3),
);
refusedDriver("of interface 0", /damaged/, (s) => (record(s)[16] = 0));
refusedDriver("of another machine", /x86-64/, (s) => (record(s)[12] = 2));
refusedDriver("another magic", /damaged/, (s) => (record(s)[0] = 0x55));
refusedDriver("a short record", /damaged/, (s) => (record(s)[8] = 39));
refusedDriver("a long record", /damaged/, (s) => (record(s)[8] = 48));
refusedDriver(
  "what another interface exports",
  /^imports later, which driver interface 1 hasn't$/,
  (s) => (s(".rodata").bytes = [...text("later"), ...text("defineDriver")]),
  (o) => o.file,
);
refusedDriver("too many imports", /damaged/, (s) => (record(s)[21] = 200));
refusedDriver(
  "run outside its code",
  /isn't code/,
  (s) => (s(".tsos_driver").relocs[1].symbol = "names"),
);
refusedDriver(
  "imports nowhere",
  /outside it/,
  (s) => void s(".tsos_driver").relocs.shift(),
);
refusedDriver(
  "what the interface hasn't",
  /^needs jsos_get, which this kernel hasn't$/,
  (s, y) => {
    y("tsos_get").name = "jsos_get";
    s(".text").relocs[0].symbol = "jsos_get";
  },
);
refusedDriver("a function as a variable", /address for a thread-local/, (s) =>
  reloc(s, { type: TPOFF32, symbol: "tsos_get" }),
);
refusedDriver(
  "a variable as a function",
  /thread-local variable for an address/,
  (s) => reloc(s, { type: PC32, symbol: "tsos_stack_limit" }),
);
for (const [name, type] of Object.entries({ R32, R32S, PC64, TPOFF64 }))
  refusedDriver(`relocation ${name}`, /isn't supported/, (s) =>
    reloc(s, { at: 40, type, symbol: "names" }),
  );
refusedDriver("a weak symbol", /of a kind no driver has/, (s, _y, o) => {
  o.symbols.push({ name: "w", bind: WEAK, section: ".text" });
  reloc(s, { type: PC32, symbol: "w" });
});
refusedDriver("an IFUNC", /of a kind no driver has/, (s, _y, o) => {
  o.symbols.push({ name: "f", type: 10, section: ".text" });
  reloc(s, { type: PC32, symbol: "f" });
});
refusedDriver("one kernel's, too", /for one kernel and for any/, (_s, _y, o) =>
  o.sections.push({ name: ".jsos_abi", type: PROGBITS, bytes: text(ABI) }),
);
refusedDriver("with modules", /no jsos_modules/, (_s, _y, o) =>
  o.sections.push({
    name: "jsos_modules",
    type: PROGBITS,
    flags: A,
    bytes: new Array(32).fill(0),
  }),
);
refused("a driver of the SDK's", /which its \.inf doesn't say/, (o) =>
  o.sections.push({ name: ".tsos_driver", type: PROGBITS, bytes: [0] }),
);

// ---------------------------------------------------------------- damage at random

let state = seed >>> 0 || 1;
const random = (n) => {
  state ^= state << 13;
  state >>>= 0;
  state ^= state >>> 17;
  state ^= state << 5;
  state >>>= 0;
  return state % n;
};
const INTERESTING = [0, 1, 2, 7, 8, 0x7f, 0x80, 0xff];
function damaged(file) {
  const f = file.slice();
  for (let n = 1 + random(4); n > 0; n--) {
    // (Mostly where it's read from: headers, symbols, relocations.)
    const at = random(f.length);
    if (random(3) === 0)
      for (let i = at & ~7, e = Math.min(f.length, i + 8); i < e; i++)
        f[i] = random(2) ? 0xff : 0;
    else
      f[at] = random(2)
        ? INTERESTING[random(INTERESTING.length)]
        : f[at] ^ (1 << random(8));
  }
  return random(20) === 0 ? f.slice(0, random(f.length)) : f;
}
function fuzz(what, file, k, rounds, how = link, check = sane) {
  let linked = 0;
  for (let i = 0; i < rounds; i++) {
    checks++;
    const f = damaged(file);
    try {
      const wrong = check(how(f, k), k);
      if (wrong !== null) fail(`${what}, round ${i}: ${wrong}`);
      linked++;
    } catch (e) {
      if (!(e instanceof LibraryError))
        fail(`${what}, round ${i}: ${e.stack ?? e}`);
    }
  }
  console.log(`${what}: ${rounds} damaged ones, ${rounds - linked} refused`);
}
fuzz("the object", object(good()).file, kernel(), ROUNDS);
fuzz(
  "the driver",
  object(goodDriver()).file,
  driverKernel(),
  ROUNDS,
  linkDriver,
  saneDriver,
);
if (real !== undefined) {
  const file = new Uint8Array(fs.readFileSync(real));
  const abi =
    Buffer.from(file)
      .toString("latin1")
      .match(/x86_64-[0-9a-f]+/)?.[0] ?? "";
  const k = {
    ...kernel(),
    abi,
    room: 256 << 20,
    tlsEnd: -0x100000,
    tlsRoom: 1 << 20,
    // (Which of them are thread-local is only in the kernel.)
    find: (name) => ({ value: -0x7ff00000, tls: tls.has(name) }),
  };
  const tls = new Set();
  for (;;) {
    let name;
    try {
      const l = link(file, { ...k, find: (n) => k.find((name = n)) });
      console.log(
        `${real}: ${l.size} bytes, thread-local ${l.tls.size}, ${l.literals.size} literals of its own, modules ${l.ids.join(" ")}`,
      );
      break;
    } catch (e) {
      if (/address for a thread-local/.test(e.message) && !tls.has(name))
        tls.add(name);
      else {
        fail(`${real}: ${e.message}`);
        break;
      }
    }
  }
  fuzz(real, file, k, Math.min(ROUNDS, 300));
}

console.log(`${checks} checks, ${failures} failures`);
process.exit(failures ? 1 : 0);
