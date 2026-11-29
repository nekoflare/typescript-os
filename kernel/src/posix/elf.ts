// Programs: ELF executables and the dynamic linker they ask for, scripts
// (#!), and the stack a program starts with.
import { PAGE } from "../riscv/pool";
import { AddressSpace, MMAP_TOP, PROT_EXEC, PROT_READ, PROT_WRITE } from "../riscv/space";
import type { Mapping } from "../riscv/space";
import { E2BIG, EACCES, ENOENT, ENOEXEC, ENOMEM, ETXTBSY, fail } from "./errno";
import type { Kernel, Process, Thread } from "./process";
import { TRAMPOLINE, TRAMPOLINE_CODE } from "./signals";
import { Directory, RegularFile, X_OK, bytesOf, resolve, stringOf } from "./vfs";
import type { Inode, Walker } from "./vfs";

const PT_LOAD = 1;
const PT_INTERP = 3;
const PT_PHDR = 6;
const ET_EXEC = 2;
const ET_DYN = 3;
const EM_RISCV = 243;

/** Where position-independent programs go, and the linker. */
const PIE_BASE = 0x10000;
const STACK_TOP = 0xf0000000;
const STACK_PAGES = 33;
/** The most bytes arguments and environment may have. */
const ARG_MAX = 1 << 20;

type Segment = { type: number; flags: number; offset: number; vaddr: number; filesz: number; memsz: number };
type Image = { type: number; entry: number; phoff: number; phnum: number; segments: Segment[]; interp: string | null };

function u64(d: DataView, at: number): number {
  return d.getUint32(at, true) + d.getUint32(at + 4, true) * 4294967296;
}

function parse(file: RegularFile): Image {
  const h = new Uint8Array(64);
  if (file.read(h, 0) < 64 || h[0] !== 0x7f || h[1] !== 69 || h[2] !== 76 || h[3] !== 70) fail(ENOEXEC);
  const d = new DataView(h.buffer);
  const type = d.getUint16(16, true);
  if (h[4] !== 2 || h[5] !== 1 || (type !== ET_EXEC && type !== ET_DYN) || d.getUint16(18, true) !== EM_RISCV) fail(ENOEXEC);
  const phoff = u64(d, 32);
  const phnum = d.getUint16(56, true);
  if (d.getUint16(54, true) !== 56 || phnum === 0 || phnum > 512) fail(ENOEXEC);
  const table = new Uint8Array(56 * phnum);
  if (file.read(table, phoff) < table.length) fail(ENOEXEC);
  const t = new DataView(table.buffer);
  const segments: Segment[] = [];
  let interp: string | null = null;
  for (let i = 0; i < phnum; i++) {
    const o = 56 * i;
    const s = {
      type: t.getUint32(o, true),
      flags: t.getUint32(o + 4, true),
      offset: u64(t, o + 8),
      vaddr: u64(t, o + 16),
      filesz: u64(t, o + 32),
      memsz: u64(t, o + 40),
    };
    segments.push(s);
    if (s.type === PT_INTERP) {
      if (s.filesz > 4096) fail(ENOEXEC);
      const name = new Uint8Array(s.filesz);
      file.read(name, s.offset);
      interp = stringOf(name).replace(/\0+$/, "");
    }
  }
  return { type, entry: u64(d, 24), phoff, phnum, segments, interp };
}

const pageDown = (v: number): number => Math.floor(v / PAGE) * PAGE;
const pageUp = (v: number): number => Math.ceil(v / PAGE) * PAGE;

/** Maps an image's segments; what its addresses are off by. */
function load(space: AddressSpace, file: RegularFile, image: Image, base: number, name: string): { bias: number; end: number } {
  const loads = image.segments.filter((s) => s.type === PT_LOAD && s.memsz > 0);
  if (loads.length === 0) fail(ENOEXEC);
  let low = Infinity;
  let high = 0;
  for (const s of loads) {
    low = Math.min(low, pageDown(s.vaddr));
    high = Math.max(high, pageUp(s.vaddr + s.memsz));
  }
  let bias = 0;
  if (image.type === ET_DYN) {
    if (base === 0) {
      base = space.findFree(high - low, 0);
      if (base === 0) fail(ENOMEM);
    }
    bias = base - low;
  }
  if (low + bias < 0 || high + bias > MMAP_TOP) fail(ENOEXEC);
  for (const s of loads) {
    const prot = (s.flags & 4 ? PROT_READ : 0) | (s.flags & 2 ? PROT_WRITE : 0) | (s.flags & 1 ? PROT_EXEC : 0);
    const start = pageDown(s.vaddr + bias);
    const fileEnd = s.vaddr + bias + s.filesz;
    const end = pageUp(s.vaddr + bias + s.memsz);
    const mapEnd = s.filesz === 0 ? start : pageUp(fileEnd);
    if ((s.vaddr - s.offset) % PAGE !== 0) fail(ENOEXEC);
    const mapping = (from: number, to: number, source: RegularFile | null): Mapping => ({
      start: from,
      end: to,
      prot,
      shared: false,
      source,
      offset: source === null ? 0 : pageDown(s.offset),
      stack: false,
      name,
      code: null,
    });
    if (mapEnd > start) {
      space.unmap(start, mapEnd);
      space.add(mapping(start, mapEnd, file));
    }
    if (end > mapEnd) {
      space.unmap(Math.max(start, mapEnd), end);
      space.add(mapping(Math.max(start, mapEnd), end, null));
    }
    // The rest of the last page of the file part is bss, not the file's next bytes.
    if (s.memsz > s.filesz && fileEnd % PAGE !== 0 && prot & PROT_WRITE) space.zero(fileEnd, Math.min(pageUp(fileEnd), s.vaddr + bias + s.memsz) - fileEnd);
  }
  return { bias, end: high + bias };
}

/** The regular file a path names, that may be executed. */
function executable(w: Walker, at: Directory, path: string): { file: RegularFile; inode: Inode } {
  const inode = resolve(w, at, path);
  if (!(inode instanceof RegularFile)) fail(EACCES);
  inode.check(w.creds, X_OK);
  return { file: inode, inode };
}

/** What exec replaces a process with. */
export type Program = { space: AddressSpace; entry: number; sp: number; file: RegularFile; path: string; args: string[] };

/** Builds the program a file is: throws (leaving the caller as it was) if it can't be. */
export function prepare(k: Kernel, w: Walker, found: RegularFile, path: string, args: string[], env: string[], p: Process): Program {
  let file = found;
  // Scripts: the interpreter runs, with the script's path as an argument.
  for (let depth = 0; ; depth++) {
    const head = new Uint8Array(256);
    const n = file.read(head, 0);
    if (n < 2 || head[0] !== 35 || head[1] !== 33) break;
    if (depth === 4) fail(40); // ELOOP
    let line = stringOf(head.subarray(2, n));
    const nl = line.indexOf("\n");
    if (nl < 0 && n === 256) fail(ENOEXEC);
    if (nl >= 0) line = line.slice(0, nl);
    const m = /^[ \t]*([^ \t]+)[ \t]*(.*?)[ \t]*$/.exec(line);
    if (m === null) fail(ENOEXEC);
    args = [m[1], ...(m[2] === "" ? [] : [m[2]]), path, ...args.slice(1)];
    path = m[1];
    file = executable(w, w.cwd, path).file;
  }
  const image = parse(file);
  let interpreter: { file: RegularFile; image: Image } | null = null;
  if (image.interp !== null) {
    const f = executable(w, w.cwd, image.interp).file;
    interpreter = { file: f, image: parse(f) };
  }
  if (file.executing < 0) fail(ETXTBSY);

  const space = new AddressSpace(k.pool);
  try {
    const main = load(space, file, image, PIE_BASE, path);
    space.brkStart = space.brk = pageUp(main.end);
    let entry = image.entry + main.bias;
    let interpBase = 0;
    if (interpreter !== null) {
      const i = load(space, interpreter.file, interpreter.image, 0, image.interp!);
      interpBase = i.bias + pageDown(Math.min(...interpreter.image.segments.filter((s) => s.type === PT_LOAD).map((s) => s.vaddr)));
      entry = interpreter.image.entry + i.bias;
    }
    // The code signal handlers return to, and the stack.
    space.add({ start: TRAMPOLINE, end: TRAMPOLINE + PAGE, prot: PROT_READ | PROT_WRITE, shared: false, source: null, offset: 0, stack: false, name: "[vdso]", code: null });
    space.write(TRAMPOLINE, TRAMPOLINE_CODE);
    space.protect(TRAMPOLINE, TRAMPOLINE + PAGE, PROT_READ | PROT_EXEC);
    space.add({
      start: STACK_TOP - STACK_PAGES * PAGE,
      end: STACK_TOP,
      prot: PROT_READ | PROT_WRITE,
      shared: false,
      source: null,
      offset: 0,
      stack: true,
      name: "[stack]",
      code: null,
    });

    // Strings from the top down, then the vectors.
    let sp = STACK_TOP - 16;
    const put = (b: Uint8Array): number => {
      sp -= b.length;
      if (sp < STACK_TOP - ARG_MAX - 65536) fail(E2BIG);
      if (!space.write(sp, b)) fail(ENOMEM);
      return sp;
    };
    const putString = (s: string): number => {
      const b = new Uint8Array(s.length + 1);
      b.set(bytesOf(s));
      return put(b);
    };
    let total = 0;
    for (const s of [...args, ...env]) total += s.length + 9;
    if (total > ARG_MAX) fail(E2BIG);
    const execfn = putString(path);
    const envAt = env.map(putString);
    const argAt = args.map(putString);
    const platform = putString("riscv64");
    const random = new Uint8Array(16);
    k.host.random(random);
    const randomAt = put(random);
    const phdr = image.segments.find((s) => s.type === PT_PHDR);
    const first = image.segments.find((s) => s.type === PT_LOAD && s.offset <= image.phoff && image.phoff < s.offset + s.filesz);
    const phAt = phdr !== undefined ? phdr.vaddr + main.bias : first !== undefined ? first.vaddr + main.bias + image.phoff - first.offset : 0;
    const aux: [number, number][] = [
      [33, 0], // (no vdso)
      [3, phAt],
      [4, 56],
      [5, image.phnum],
      [6, PAGE],
      [7, interpBase],
      [8, 0],
      [9, image.entry + main.bias],
      [11, p.ruid],
      [12, p.euid],
      [13, p.rgid],
      [14, p.egid],
      [15, platform],
      [16, 0x20112d], // AT_HWCAP: the letters a, c, d, f, i, m, v
      [17, 100],
      [23, 0],
      [25, randomAt],
      [31, execfn],
      [0, 0],
    ];
    const words = [args.length, ...argAt, 0, ...envAt, 0, ...aux.slice(1).flat()];
    sp = Math.floor((sp - 8 * words.length) / 16) * 16;
    const b = new Uint8Array(8 * words.length);
    const d = new DataView(b.buffer);
    words.forEach((v, i) => {
      d.setUint32(8 * i, v % 4294967296, true);
      d.setUint32(8 * i + 4, Math.floor(v / 4294967296), true);
    });
    if (!space.write(sp, b)) fail(ENOMEM);
    return { space, entry, sp, file, path, args };
  } catch (e) {
    space.destroy();
    throw e;
  }
}

/** The file execve runs. */
export function findProgram(w: Walker, at: Directory, path: string): RegularFile {
  if (path === "") fail(ENOENT);
  return executable(w, at, path).file;
}

/** Puts a program in a thread's process, of which it's then the only thread. */
export function replace(t: Thread, program: Program, env: string[]): void {
  const p = t.proc;
  const k = t.kernel;
  for (const other of [...p.threads]) if (other !== t) k.endThread(other, 0);
  if (--p.space.users === 0) p.space.destroy();
  p.space = program.space;
  const cpu = t.cpu;
  cpu.ctx.fill(0, 0, 0x800 >> 2);
  cpu.ctx[0x434 >> 2] = 0x80000000 | 0; // vtype: vill
  cpu.space = program.space;
  cpu.version = 0;
  cpu.codeVersion = 0;
  cpu.pc = program.entry;
  cpu.setReg(2, program.sp);
  p.fds.closeOnExec();
  // Handlers are gone; what's ignored stays ignored.
  for (const a of p.actions)
    if (a.handler > 1) {
      a.handler = 0;
      a.flags = 0;
      a.mask = 0n;
    }
  t.altStack = { sp: 0, size: 0, flags: 2 };
  t.clearTid = 0;
  p.args = program.args;
  p.env = env;
  p.exe = program.path;
  const base = program.path.slice(program.path.lastIndexOf("/") + 1);
  p.name = t.name = base.slice(0, 15);
  p.hasExeced = true;
  p.vforkDone = true;
  p.released.wake();
  for (const x of p.posixTimers.values()) {
    const timer = (x as { timer?: { dead: boolean } | null }).timer;
    if (timer) k.cancel(timer as never);
  }
  p.posixTimers.clear();
}
