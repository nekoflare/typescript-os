// Programs: ELF executables and the dynamic linker they ask for, scripts
// (#!), and the stack a program starts with.
import { PAGE } from "./pool";
import {
  AddressSpace,
  MMAP_TOP,
  PROT_EXEC,
  PROT_READ,
  PROT_WRITE,
} from "./space";
import type { Mapping } from "./space";
import { OPEN_EXEC, OPEN_READ, OPEN_WRITE } from "@/fs/protocol";
import { ROOT } from "@/fs/vnode";
import { E2BIG, EACCES, ELOOP, ENOEXEC, ENOMEM, SysError, fail } from "./errno";
import { releaseRobust } from "./atomics";
import { onPath } from "./calls";
import { dropLdt } from "./segments";
import { FileNode } from "./nodes";
import { signalStackBytes } from "./signals";
import type { Node } from "./nodes";
import type { Kernel, Process, Thread } from "./process";
import { O_RDWR, S_IFREG, S_ISGID, S_ISUID, bytesOf, stringOf } from "./vfs";
import type { OpenFile } from "./vfs";

const PT_LOAD = 1;
const PT_INTERP = 3;
const PT_PHDR = 6;
const ET_EXEC = 2;
const ET_DYN = 3;
/** This architecture's. */
const MACHINE = __JSOS_USER_ARCH__ === "x86_64" ? 62 : 183;

/** Where position-independent programs go, where stacks begin, at the most, and how much elsewhere each of them, and mappings, may be (in pages): where, is another place each time. */
const PIE_BASE = __JSOS_ARCH__ === "web" ? 0x10000000 : 0x550000000000;
const STACK_TOP = __JSOS_ARCH__ === "web" ? 0xfff00000 : 0x7ffe00000000;
const SLIDE = __JSOS_ARCH__ === "web" ? 1 << 13 : 1 << 28;
const STACK_PAGES = 33;
/** The most bytes arguments and environment may have. */
const ARG_MAX = 1 << 20;

type Segment = {
  type: number;
  flags: number;
  offset: number;
  vaddr: number;
  filesz: number;
  memsz: number;
};
type Image = {
  type: number;
  entry: number;
  phoff: number;
  phnum: number;
  segments: Segment[];
  interp: string | null;
};

function u64(d: DataView, at: number): number {
  return d.getUint32(at, true) + d.getUint32(at + 4, true) * 4294967296;
}

function parse(file: Executable): Image {
  const h = new Uint8Array(64);
  if (
    file.read(h, 0) < 64 ||
    h[0] !== 0x7f ||
    h[1] !== 69 ||
    h[2] !== 76 ||
    h[3] !== 70
  )
    fail(ENOEXEC);
  const d = new DataView(h.buffer);
  const type = d.getUint16(16, true);
  if (
    h[4] !== 2 ||
    h[5] !== 1 ||
    (type !== ET_EXEC && type !== ET_DYN) ||
    d.getUint16(18, true) !== MACHINE
  )
    fail(ENOEXEC);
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
    if (s.type === PT_LOAD && s.filesz > s.memsz) fail(ENOEXEC);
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
function load(
  space: AddressSpace,
  file: FileNode,
  image: Image,
  base: number,
  name: string,
): { bias: number; end: number } {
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
    const prot =
      (s.flags & 4 ? PROT_READ : 0) |
      (s.flags & 2 ? PROT_WRITE : 0) |
      (s.flags & 1 ? PROT_EXEC : 0);
    const start = pageDown(s.vaddr + bias);
    const fileEnd = s.vaddr + bias + s.filesz;
    const end = pageUp(s.vaddr + bias + s.memsz);
    const mapEnd = s.filesz === 0 ? start : pageUp(fileEnd);
    if ((s.vaddr - s.offset) % PAGE !== 0) fail(ENOEXEC);
    const mapping = (
      from: number,
      to: number,
      source: FileNode | null,
    ): Mapping => ({
      start: from,
      end: to,
      prot,
      shared: false,
      source,
      offset: source === null ? 0 : pageDown(s.offset),
      stack: false,
      name,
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
    if (
      s.memsz > s.filesz &&
      fileEnd % PAGE !== 0 &&
      prot & PROT_WRITE &&
      !space.zero(
        fileEnd,
        Math.min(pageUp(fileEnd), s.vaddr + bias + s.memsz) - fileEnd,
      )
    ) {
      file.nodes.orWait();
      fail(ENOMEM);
    }
  }
  return { bias, end: high + bias };
}

/** A regular file that may be executed: kept until it's done with. */
export class Executable {
  constructor(
    readonly node: FileNode,
    private readonly size: number,
    readonly mode: number,
    readonly uid: number,
    readonly gid: number,
    /** Its set-ID bits mean nothing. */
    readonly noSuid: boolean,
    readonly path: string,
  ) {
    node.users++;
  }
  read(out: Uint8Array, pos: number): number {
    return this.node.peek(out, pos, this.size);
  }
  done(): void {
    this.node.users--;
    this.node.released();
  }
}

/** The file (at, path) names, as a program of p's (path may be empty: at's own). */
function executable(
  k: Kernel,
  p: Process,
  root: number,
  at: number,
  path: string,
): Executable {
  const o = k.nodes.call("open", root, at, path, p.who, OPEN_EXEC, 0);
  const node = k.nodes.take(o);
  const [, , , mode, , uid, gid, , size] = o.stat;
  if (node instanceof FileNode && node.type === S_IFREG)
    return new Executable(node, size, mode, uid, gid, o.noSuid, o.path);
  node.released();
  return fail(EACCES);
}
/** The program a path names, for a thread. */
export function findProgram(t: Thread, from: Node, path: string): Executable {
  return onPath(
    t,
    from,
    path,
    (root, at, p) => executable(t.kernel, t.proc, root, at, p),
    () => fail(EACCES),
  );
}
/** The program a file that's open is. */
export function programOf(t: Thread, node: FileNode): Executable {
  return executable(t.kernel, t.proc, t.proc.root.id, node.id, "");
}

/** What exec replaces a process with, and who it is then. */
export type Program = {
  space: AddressSpace;
  entry: number;
  sp: number;
  path: string;
  args: string[];
  euid: number;
  egid: number;
  secure: boolean;
};

/** Builds the program a file is: throws (leaving the caller as it was) if it can't be. */
export function prepare(
  t: Thread,
  found: Executable,
  path: string,
  args: string[],
  env: Uint8Array[],
): Program {
  // (Those it's made of are kept meanwhile.)
  const files = [found];
  try {
    return build(t, found, path, args, env, files);
  } finally {
    for (const f of files) f.done();
  }
}
function build(
  t: Thread,
  found: Executable,
  path: string,
  args: string[],
  env: Uint8Array[],
  files: Executable[],
): Program {
  const k = t.kernel;
  const p = t.proc;
  const find = (path: string): Executable => {
    const f = findProgram(t, p.cwd, path);
    files.push(f);
    return f;
  };
  let file = found;
  // Scripts: the interpreter runs, with the script's path as an argument.
  for (let depth = 0; ; depth++) {
    const head = new Uint8Array(256);
    const n = file.read(head, 0);
    if (n < 2 || head[0] !== 35 || head[1] !== 33) break;
    if (depth === 4) fail(ELOOP);
    let line = stringOf(head.subarray(2, n));
    const nl = line.indexOf("\n");
    if (nl < 0 && n === 256) fail(ENOEXEC);
    if (nl >= 0) line = line.slice(0, nl);
    const m = /^[ \t]*([^ \t]+)[ \t]*(.*?)[ \t]*$/.exec(line);
    if (m === null) fail(ENOEXEC);
    args = [m[1], ...(m[2] === "" ? [] : [m[2]]), path, ...args.slice(1)];
    path = m[1];
    file = find(path);
  }
  const image = parse(file);
  let interpreter: { file: Executable; image: Image } | null = null;
  if (image.interp !== null) {
    const f = find(image.interp);
    interpreter = { file: f, image: parse(f) };
  }

  // (Scripts' set-ID bits mean nothing.)
  const ids = file === found && !file.noSuid ? file.mode : 0;
  const euid = ids & S_ISUID ? file.uid : p.euid;
  const egid = ids & S_ISGID ? file.gid : p.egid;
  // It acts for somebody else: its libc is to mind what it's told by the environment.
  const secure = euid !== p.ruid || egid !== p.rgid ? 1 : 0;

  const slides = new Uint32Array(3);
  k.host.random(new Uint8Array(slides.buffer));
  const slide = (i: number, pages = SLIDE): number =>
    (slides[i] % pages) * PAGE;
  const stackTop = STACK_TOP - slide(0, SLIDE / 64);
  const space = new AddressSpace(k.pool);
  space.top = MMAP_TOP - slide(1);
  try {
    const main = load(space, file.node, image, PIE_BASE + slide(2), path);
    let entry = image.entry + main.bias;
    let interpBase = 0;
    if (interpreter !== null) {
      const i = load(
        space,
        interpreter.file.node,
        interpreter.image,
        0,
        image.interp!,
      );
      interpBase =
        i.bias +
        pageDown(
          Math.min(
            ...interpreter.image.segments
              .filter((s) => s.type === PT_LOAD)
              .map((s) => s.vaddr),
          ),
        );
      entry = interpreter.image.entry + i.bias;
    }
    space.add({
      start: stackTop - STACK_PAGES * PAGE,
      end: stackTop,
      prot: PROT_READ | PROT_WRITE,
      shared: false,
      source: null,
      offset: 0,
      stack: true,
      name: "[stack]",
    });

    // Strings from the top down, then the vectors.
    let sp = stackTop - 16;
    const put = (b: Uint8Array): number => {
      sp -= b.length;
      if (sp < stackTop - ARG_MAX - 65536) fail(E2BIG);
      if (!space.write(sp, b)) fail(ENOMEM);
      return sp;
    };
    const putString = (b: Uint8Array): number => {
      // (The 0 at its end is there.)
      sp--;
      return put(b);
    };
    let total = 0;
    for (const s of [...args, ...env]) total += s.length + 9;
    if (total > ARG_MAX) fail(E2BIG);
    const execfn = putString(bytesOf(path));
    const envAt = env.map(putString);
    const argAt = args.map((s) => putString(bytesOf(s)));
    const random = new Uint8Array(16);
    k.host.random(random);
    const randomAt = put(random);
    const phdr = image.segments.find((s) => s.type === PT_PHDR);
    const first = image.segments.find(
      (s) =>
        s.type === PT_LOAD &&
        s.offset <= image.phoff &&
        image.phoff < s.offset + s.filesz,
    );
    const phAt =
      phdr !== undefined
        ? phdr.vaddr + main.bias
        : first !== undefined
          ? first.vaddr + main.bias + image.phoff - first.offset
          : 0;
    // The auxiliary vector, as System V's ABI has it: AT_PHDR, AT_PHENT, AT_PHNUM, AT_PAGESZ, AT_BASE, AT_ENTRY, AT_SECURE, AT_RANDOM, AT_EXECFN, AT_MINSIGSTKSZ.
    const aux: [number, number][] = [
      [3, phAt],
      [4, 56],
      [5, image.phnum],
      [6, PAGE],
      [7, interpBase],
      [9, image.entry + main.bias],
      [23, secure],
      [25, randomAt],
      [31, execfn],
      [51, signalStackBytes(t.cpu.fp.length)],
      [0, 0],
    ];
    const words = [args.length, ...argAt, 0, ...envAt, 0, ...aux.flat()];
    sp = Math.floor((sp - 8 * words.length) / 16) * 16;
    const b = new Uint8Array(8 * words.length);
    const d = new DataView(b.buffer);
    words.forEach((v, i) => {
      d.setUint32(8 * i, v % 4294967296, true);
      d.setUint32(8 * i + 4, Math.floor(v / 4294967296), true);
    });
    if (!space.write(sp, b)) fail(ENOMEM);
    return { space, entry, sp, path, args, euid, egid, secure: secure === 1 };
  } catch (e) {
    space.destroy();
    throw e;
  }
}

/** /dev/null, open for reading and writing. */
export function openNull(k: Kernel): OpenFile {
  const node = k.nodes.take(
    k.nodes.port.call(
      "open",
      0,
      0,
      "/dev/null",
      ROOT,
      OPEN_READ | OPEN_WRITE,
      0,
    ),
  );
  node.users++;
  try {
    const f = node.open(null, O_RDWR);
    f.path = "/dev/null";
    return f;
  } finally {
    node.users--;
    node.released();
  }
}

/** Puts a program in a thread's process, of which it's then the only thread. */
export function replace(t: Thread, program: Program): void {
  const p = t.proc;
  const k = t.kernel;
  // (There's no going back, and so no waiting.)
  k.nodes.mayWait = false;
  for (const other of [...p.threads]) if (other !== t) k.endThread(other, 0);
  releaseRobust(t);
  if (--p.space.users === 0) p.space.destroy();
  p.space = program.space;
  p.euid = p.suid = program.euid;
  p.egid = p.sgid = program.egid;
  const cpu = t.cpu;
  cpu.reset();
  dropLdt(p);
  cpu.space = program.space;
  cpu.pc = program.entry;
  cpu.sp = program.sp;
  p.fds.closeOnExec();
  // What acts for somebody else doesn't take a file it opens for its standard streams.
  if (program.secure)
    for (let fd = 0; fd < 3; fd++)
      if (p.fds.get(fd) === null) {
        try {
          p.fds.put(fd, openNull(k), 0);
        } catch (e) {
          if (!(e instanceof SysError)) throw e;
          return k.exitProcess(p, 9); // SIGKILL's: there's no going back
        }
      }
  // Handlers are gone; what's ignored stays ignored.
  for (const a of p.actions)
    if (a.handler > 1) {
      a.handler = 0;
      a.flags = 0;
      a.mask = 0n;
    }
  t.altStack = null;
  p.signalEntry = 0;
  p.args = program.args;
  p.exe = program.path;
  const base = program.path.slice(program.path.lastIndexOf("/") + 1);
  p.name = base;
  p.hasExeced = true;
  for (const x of p.posixTimers.values()) {
    const timer = (x as { timer?: { dead: boolean } | null }).timer;
    if (timer) k.cancel(timer as never);
  }
  p.posixTimers.clear();
}
