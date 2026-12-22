// Compares the CPU here with the one this runs on: native.c runs the same
// code from the same state. (On an x86-64 Linux with a C compiler.)
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { Exit, PAGE, createX86 } from "../dist/index.js";

export const SIZE = 1536;
export const CODE = 0x10000000;
export const DATA = 0x20000000;
/** The 512 bytes of memory a case has: a page's end and the next one's beginning. */
export const WINDOW = DATA + 0x1000 - 256;
const PAGES = 3;
export const MIDDLE = DATA + 0x1000;

let dir = null;
/** What the cases (SIZE bytes each) become on this machine's CPU; null if they can't be run. */
export function native(cases) {
  if (process.arch !== "x64" || process.platform !== "linux") return null;
  if (dir === null) {
    dir = mkdtempSync(`${tmpdir()}/x86-64-`);
    process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
    const source = fileURLToPath(new URL("native.c", import.meta.url));
    execFileSync("cc", ["-O1", "-o", `${dir}/native`, source]);
  }
  const r = spawnSync(`${dir}/native`, {
    input: cases,
    maxBuffer: cases.length + 1024,
  });
  if (r.stdout.length !== cases.length)
    throw new Error(
      `the real CPU gave ${r.stdout.length / SIZE} cases of ${cases.length / SIZE} (${r.signal})`,
    );
  return new Uint8Array(r.stdout);
}

const SIGNALS = { 0: 8, 6: 4, 13: 11, 3: 5 };

/** What they become here. */
export function here(cases, options = {}) {
  const memory = new ArrayBuffer(8 * PAGE);
  const u8 = new Uint8Array(memory);
  const cpu = createX86({
    memory,
    translate: (page, access) => {
      const code = page - CODE / PAGE;
      if (code >= 0 && code < PAGES) return code * PAGE;
      const data = page - DATA / PAGE;
      if (data >= 0 && data < PAGES && access !== 4)
        return (PAGES + data) * PAGE;
      return -1;
    },
    ...options,
  });
  const out = cases.slice();
  const area = new Uint8Array(832);
  for (let at = 0; at < cases.length; at += SIZE) {
    const t = out.subarray(at, at + SIZE);
    const v = new DataView(t.buffer, t.byteOffset, SIZE);
    u8.fill(0xcc, 0, PAGES * PAGE);
    u8.fill(0, PAGES * PAGE, 2 * PAGES * PAGE);
    const from = v.getUint16(150, true);
    u8.set(t.subarray(152, 152 + v.getUint16(148, true)), from);
    for (let i = 0; i < PAGES; i++) cpu.wrote(i * PAGE);
    u8.set(t.subarray(1024, 1536), PAGES * PAGE + 0x1000 - 256);
    for (let i = 0; i < 32; i++) cpu.registers[i] = v.getInt32(4 * i, true);
    cpu.pc = CODE + from;
    cpu.flags = v.getUint32(136, true);
    area.set(t.subarray(784, 944));
    area.set(t.subarray(768, 772), 24);
    for (let i = 0; i < 16; i++) {
      area.set(t.subarray(256 + 32 * i, 272 + 32 * i), 160 + 16 * i);
      area.set(t.subarray(272 + 32 * i, 288 + 32 * i), 576 + 16 * i);
    }
    cpu.restoreFp(area);
    let steps = 0;
    const why = cpu.run(() => ++steps > 50);
    for (let i = 0; i < 32; i++) v.setInt32(4 * i, cpu.registers[i], true);
    v.setBigUint64(128, BigInt(cpu.pc), true);
    v.setUint32(136, cpu.flags, true);
    v.setUint32(
      144,
      why === Exit.Fault ? 11 : why === Exit.Exception ? SIGNALS[cpu.code] : 0,
      true,
    );
    cpu.saveFp(area);
    for (let i = 0; i < 16; i++) {
      t.set(area.subarray(160 + 16 * i, 176 + 16 * i), 256 + 32 * i);
      t.set(area.subarray(576 + 16 * i, 592 + 16 * i), 272 + 32 * i);
    }
    t.set(area.subarray(24, 28), 768);
    t.set(area.subarray(0, 160), 784);
    t.set(
      u8.subarray(PAGES * PAGE + 0x1000 - 256, PAGES * PAGE + 0x1000 + 256),
      1024,
    );
  }
  return out;
}

/** Numbers that come out the same every time. */
export function random(seed) {
  let a = seed | 0;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
  const r = {
    u32: next,
    below: (n) => next() % n,
    pick: (list) => list[next() % list.length],
    /** A 64-bit number that's as likely one that's something to a CPU. */
    u64: () => {
      const v = (BigInt(next()) << 32n) | BigInt(next());
      switch (next() % 6) {
        case 0:
          return BigInt.asUintN(
            64,
            r.pick([
              0n,
              1n,
              -1n,
              2n,
              0x7fn,
              0x80n,
              0xffn,
              0x7fffn,
              0x8000n,
              0xffffn,
              0x7fffffffn,
              0x80000000n,
              0xffffffffn,
              0x100000000n,
              0x7fffffffffffffffn,
              0x8000000000000000n,
            ]),
          );
        case 1:
          return v & 0xffn;
        case 2:
          return BigInt.asUintN(64, BigInt.asIntN(32, v));
        case 3:
          return v & 0xffffffffn;
      }
      return v;
    },
  };
  return r;
}

const NAMES = [
  "rax",
  "rcx",
  "rdx",
  "rbx",
  "rsp",
  "rbp",
  "rsi",
  "rdi",
  "r8",
  "r9",
  "r10",
  "r11",
  "r12",
  "r13",
  "r14",
  "r15",
  "rip",
  "rflags",
];
/** What of a case differs, in words; `flags` are EFLAGS' bits that count. */
export function difference(
  mine,
  real,
  { flags = 0x8d5, fp = false, mxcsr = false } = {},
) {
  const a = new DataView(mine.buffer, mine.byteOffset, SIZE);
  const b = new DataView(real.buffer, real.byteOffset, SIZE);
  const out = [];
  const say = (what, x, y) => out.push(`${what}: ${x} here, ${y} there`);
  if (a.getUint32(144, true) !== b.getUint32(144, true))
    say("signal", a.getUint32(144, true), b.getUint32(144, true));
  for (let i = 0; i < 17; i++) {
    const x = a.getBigUint64(8 * i, true);
    const y = b.getBigUint64(8 * i, true);
    if (x !== y) say(NAMES[i], x.toString(16), y.toString(16));
  }
  const x = a.getUint32(136, true) & (flags | 0x400);
  const y = b.getUint32(136, true) & (flags | 0x400);
  if (x !== y) say("rflags", x.toString(16), y.toString(16));
  const hex = (t, at, n) => Buffer.from(t.subarray(at, at + n)).toString("hex");
  for (let i = 0; i < 16; i++) {
    const at = 256 + 32 * i;
    if (hex(mine, at, 16) !== hex(real, at, 16))
      say(`xmm${i}`, hex(mine, at, 16), hex(real, at, 16));
    if (hex(mine, at + 16, 16) !== hex(real, at + 16, 16))
      say(
        `ymm${i}'s upper half`,
        hex(mine, at + 16, 16),
        hex(real, at + 16, 16),
      );
  }
  if (mxcsr && a.getUint32(768, true) !== b.getUint32(768, true))
    say(
      "mxcsr",
      a.getUint32(768, true).toString(16),
      b.getUint32(768, true).toString(16),
    );
  // (Of the status word not what isn't kept: that a result was inexact, an
  // underflow or of a denormal, and C1, which way it was rounded.)
  const fpu = (t) =>
    [t.getUint16(784, true), t.getUint16(786, true) & ~0x232, t.getUint8(788)]
      .map((n) => n.toString(16))
      .join(" ");
  if (fp && fpu(a) !== fpu(b)) say("fpu", fpu(a), fpu(b));
  if (fp)
    for (let i = 0; i < 8; i++)
      if (hex(mine, 816 + 16 * i, 10) !== hex(real, 816 + 16 * i, 10))
        say(`st${i}`, hex(mine, 816 + 16 * i, 10), hex(real, 816 + 16 * i, 10));
  if (hex(mine, 1024, 512) !== hex(real, 1024, 512))
    for (let i = 0; i < 512; i += 8)
      if (hex(mine, 1024 + i, 8) !== hex(real, 1024 + i, 8))
        say(
          `memory ${(WINDOW + i).toString(16)}`,
          hex(mine, 1024 + i, 8),
          hex(real, 1024 + i, 8),
        );
  return out;
}
