// Runs a static program made for Linux: as much of its system calls as the
// tests' programs make. `node test/linux.js PROGRAM [ARGUMENTS]`.
import fs from "node:fs";
import { Exit, createX86 } from "../dist/index.js";

const PAGE = 4096;
const STACK = 0x7ff00000;
const MMAP = 0x40000000;

export function run(path, args = [], { size = 512 << 20, ...options } = {}) {
  const memory = new ArrayBuffer(size);
  const u8 = new Uint8Array(memory);
  /** Pages by number: where they are, and what may be done with them (1, 2, 4: read, write, run). */
  const pages = new Map();
  let used = PAGE;
  const map = (at, bytes, prot) => {
    for (
      let p = Math.floor(at / PAGE);
      p < Math.ceil((at + bytes) / PAGE);
      p++
    ) {
      const have = pages.get(p);
      if (have) have.prot |= prot;
      else {
        if (used >= size) throw new Error("out of memory");
        pages.set(p, { at: used, prot });
        used += PAGE;
      }
    }
  };
  const cpu = createX86({
    memory,
    translate: (page, access) => {
      const p = pages.get(page);
      return p && p.prot & access ? p.at : -1;
    },
    ...options,
  });
  const where = (at) => {
    const p = pages.get(Math.floor(at / PAGE));
    if (!p) throw new Error(`nothing at ${at.toString(16)}`);
    return p.at + (at % PAGE);
  };
  const put = (at, bytes) => bytes.forEach((b, i) => (u8[where(at + i)] = b));
  const get = (at, n) =>
    Uint8Array.from({ length: n }, (_, i) => u8[where(at + i)]);
  const quad = (v) => {
    const b = new Uint8Array(8);
    new DataView(b.buffer).setBigUint64(0, BigInt(v), true);
    return b;
  };

  const file = new Uint8Array(fs.readFileSync(path));
  const elf = new DataView(file.buffer);
  const headers = Number(elf.getBigUint64(32, true));
  const count = elf.getUint16(56, true);
  let end = 0;
  let phdr = 0;
  for (let i = 0; i < count; i++) {
    const h = headers + 56 * i;
    if (elf.getUint32(h, true) !== 1) continue;
    const flags = elf.getUint32(h + 4, true);
    const [offset, at, , fileSize, memorySize] = [8, 16, 24, 32, 40].map((n) =>
      Number(elf.getBigUint64(h + n, true)),
    );
    map(
      at,
      memorySize,
      (flags & 4 ? 1 : 0) | (flags & 2 ? 3 : 0) | (flags & 1 ? 4 : 0),
    );
    put(at, file.subarray(offset, offset + fileSize));
    if (offset === 0) phdr = at + headers;
    end = Math.max(end, at + memorySize);
  }
  let brk = Math.ceil(end / PAGE) * PAGE;
  let next = MMAP;
  map(STACK - (8 << 20), 8 << 20, 3);

  let sp = STACK - 4096;
  const text = (s) => {
    const b = new TextEncoder().encode(`${s}\0`);
    sp -= b.length;
    put(sp, b);
    return sp;
  };
  const argv = [path, ...args].map(text);
  sp = (sp & -16) - 16;
  const random = sp;
  put(
    random,
    Uint8Array.from({ length: 16 }, (_, i) => i + 1),
  );
  const vector = [
    argv.length,
    ...argv,
    0,
    0,
    3,
    phdr,
    4,
    56,
    5,
    count,
    6,
    PAGE,
    9,
    Number(elf.getBigUint64(24, true)),
    11,
    0,
    12,
    0,
    13,
    0,
    14,
    0,
    23,
    0,
    25,
    random,
    0,
    0,
  ];
  sp = (sp - 8 * vector.length) & -16;
  vector.forEach((v, i) => put(sp + 8 * i, quad(v)));

  const R = cpu.registers;
  const reg = (n) => (R[2 * n] >>> 0) + R[2 * n + 1] * 4294967296;
  const give = (v) => {
    R[0] = v % 4294967296;
    R[1] = Math.floor(v / 4294967296);
  };
  R[8] = sp;
  cpu.pc = Number(elf.getBigUint64(24, true));
  const out = [];
  for (;;) {
    const why = cpu.run(() => false);
    if (why !== Exit.Call)
      return {
        out: Buffer.concat(out),
        status: -1,
        why: `${why === Exit.Fault ? `fault at ${cpu.address.toString(16)}` : `exception ${cpu.code}`}, pc ${cpu.pc.toString(16)}`,
      };
    const [a, b, c] = [reg(7), reg(6), reg(2)];
    cpu.pc += 2;
    const call = reg(0);
    switch (call) {
      case 1:
        out.push(Buffer.from(get(b, c)));
        give(c);
        break;
      case 20: {
        let n = 0;
        for (let i = 0; i < c; i++) {
          const v = new DataView(get(b + 16 * i, 16).buffer);
          const [at, length] = [
            Number(v.getBigUint64(0, true)),
            Number(v.getBigUint64(8, true)),
          ];
          out.push(Buffer.from(get(at, length)));
          n += length;
        }
        give(n);
        break;
      }
      case 9: {
        next += PAGE;
        map(next, b, 3);
        give(next);
        next = Math.ceil((next + b) / PAGE) * PAGE;
        break;
      }
      case 12:
        if (a > brk) {
          map(brk, a - brk, 3);
          brk = a;
        }
        give(brk);
        break;
      case 158:
        if (a === 0x1002) cpu.fsBase = b;
        give(a === 0x1002 ? 0 : -22);
        break;
      case 60:
      case 231:
        return { out: Buffer.concat(out), status: a & 255, why: "exit" };
      case 10: // mprotect
      case 11: // munmap
      case 13:
      case 14: // signals
      case 218: // set_tid_address
      case 273: // set_robust_list
        give(0);
        break;
      default: // (Not here.)
        give(-38);
    }
  }
}

if (
  process.argv[1] &&
  import.meta.url === new URL(process.argv[1], "file:///").href
) {
  const r = run(
    process.argv[2],
    process.argv.slice(3),
    process.env.MODE === "interpreter" ? { threshold: Infinity } : {},
  );
  process.stdout.write(r.out);
  if (r.why !== "exit") console.error(r.why);
  process.exitCode = r.status;
}
