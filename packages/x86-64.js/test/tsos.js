// Runs a program of TypeScriptOS' userland, as it's built, in Node: one
// process, whose files are only read. They're a directory's, or are fetched as
// they're used, from where `piecemeal serve` (../piecemeal.js) has them.
// `node test/tsos.js [--root=DIRECTORY | --from=URL [--keep=DIRECTORY]] PROGRAM
// [ARGUMENTS]`; STATS=1 says how long it took, TRACE=1 its system calls,
// MODE=interpreter doesn't compile. `--keep` is where what was fetched stays.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { Exit, createX86 } from "../dist/index.js";

const PAGE = 4096;
const STACK = 0x7ff00000;
const STACK_SIZE = 8 << 20;
const E = {
  ENOENT: 2,
  EIO: 5,
  EBADF: 9,
  ECHILD: 10,
  ENOMEM: 12,
  EACCES: 13,
  ENOTDIR: 20,
  EISDIR: 21,
  EINVAL: 22,
  ENOTTY: 25,
  ESPIPE: 29,
  EROFS: 30,
  ENOSYS: 64,
};
const NAMES = {
  1: "exit",
  2: "fork",
  3: "exec",
  4: "wait",
  5: "get_pid",
  6: "get_ppid",
  7: "get_pgid",
  9: "get_sid",
  13: "thread_self",
  16: "atomic_notify",
  17: "get_id",
  19: "get_groups",
  23: "get_rlimit",
  25: "get_rusage",
  26: "umask",
  27: "thread_pointer",
  28: "thread_robust",
  32: "mmap",
  33: "munmap",
  34: "mprotect",
  40: "clock_get",
  42: "clock_resolution",
  43: "sleep",
  55: "sigaction",
  56: "sigmask",
  61: "signal_entry",
  64: "open",
  65: "close",
  66: "read",
  67: "write",
  68: "pread",
  70: "readv",
  71: "writev",
  74: "seek",
  77: "stat",
  78: "access",
  86: "readlink",
  89: "getdents",
  92: "dup",
  93: "dup2",
  94: "fcntl",
  98: "getcwd",
  99: "ioctl",
  104: "tcgetattr",
  109: "tcgetpgrp",
  112: "tcgetwinsize",
  140: "getentropy",
  141: "uname",
  143: "system",
};
class Failed {
  constructor(errno) {
    this.errno = errno;
  }
}
const fail = (errno) => {
  throw new Failed(errno);
};
/** Thrown for what isn't there yet: what threw it is done again after that. */
class Wait {
  constructor(ready) {
    this.ready = ready;
  }
}
const decoder = new TextDecoder();
const encoder = new TextEncoder();

// -------------------------------------------- where files are
//
// By their real paths ("/usr/bin/bash"; none of the directories is a link).

/** A directory's. */
export function directory(root) {
  const real = (name) => path.join(root, name);
  // (Whole, once each: they're small, and nobody writes them.)
  const files = new Map();
  return {
    begin() {},
    stat: (name) => fs.lstatSync(real(name), { throwIfNoEntry: false }),
    readlink: (name) => fs.readlinkSync(real(name)),
    list: (name) =>
      fs.readdirSync(real(name), { withFileTypes: true }).map((x) => ({
        name: x.name,
        type: x.isDirectory() ? 4 : x.isSymbolicLink() ? 10 : 8,
      })),
    read(name, from, length) {
      let b = files.get(name);
      if (b === undefined)
        files.set(name, (b = new Uint8Array(fs.readFileSync(real(name)))));
      return b.subarray(from, from + length);
    },
  };
}
/** Those that are served somewhere, in pieces. */
export async function streamed(url, keep) {
  const { find, openTree } = await import("../../piecemeal.js/dist/index.js");
  const kept = (name) => path.join(keep, name.replace("/", "-"));
  const pieces = await openTree({
    async fetch(name) {
      const r = await fetch(new URL(name, url));
      if (!r.ok) throw new Error(`${name}: ${r.status}`);
      return new Uint8Array(await r.arrayBuffer());
    },
    inflate: (b) => zlib.inflateRawSync(b),
    ...(keep && {
      cache: {
        get: async (name) =>
          fs.existsSync(kept(name))
            ? new Uint8Array(await fs.promises.readFile(kept(name)))
            : undefined,
        async put(name, b) {
          const to = `${kept(name)}.${process.pid}`;
          await fs.promises.mkdir(keep, { recursive: true });
          await fs.promises.writeFile(to, b);
          await fs.promises.rename(to, kept(name));
        },
      },
    }),
  });
  const node = (name) => find(pieces.tree, name, false);
  const TYPES = { directory: 0o040000, link: 0o120000, file: 0o100000 };
  return {
    stats: pieces.stats,
    begin: (name) => pieces.begin(node(name)),
    stat(name) {
      const n = node(name);
      if (n === null) return undefined;
      return {
        ino: n.id,
        mode: n.mode | TYPES[n.kind],
        nlink: n.names ?? 1,
        size: n.size ?? n.target?.length ?? 0,
        mtimeMs: n.mtime * 1000,
        rdev: 0,
      };
    },
    readlink: (name) => node(name).target,
    list: (name) =>
      [...node(name).entries].map(([name, n]) => ({
        name,
        type: { directory: 4, link: 10, file: 8 }[n.kind],
      })),
    read(name, from, length) {
      const got = pieces.read(node(name), from, length);
      if (got instanceof Promise) throw new Wait(got);
      return got;
    },
  };
}

export async function run(
  program,
  args = [],
  {
    disk,
    env = { PATH: "/usr/bin", HOME: "/", TERM: "dumb", LANG: "C.UTF-8" },
    size = 1 << 30,
    write = (fd, b) => fs.writeSync(fd, b),
    trace = false,
    ...options
  } = {},
) {
  const memory = new ArrayBuffer(size);
  const u8 = new Uint8Array(memory);
  /**
   * Pages by number: where they are, what may be done with them (1, 2, 4:
   * read, write, run), and which parts of files are still to be put there, once
   * somebody uses them (null: none).
   */
  let pages = new Map();
  let free = [];
  let used = PAGE;
  const cpu = createX86({
    memory,
    translate: (page, access) => {
      const p = pages.get(page);
      return p && p.prot & access && p.parts === null ? p.at : -1;
    },
    ...options,
  });
  const map = (at, length, prot) => {
    for (
      let p = Math.floor(at / PAGE);
      p < Math.ceil((at + length) / PAGE);
      p++
    ) {
      const have = pages.get(p);
      if (have) {
        have.prot = prot;
        continue;
      }
      let frame = free.pop();
      if (frame === undefined) {
        if (used >= size) fail(E.ENOMEM);
        frame = used;
        used += PAGE;
      }
      pages.set(p, { at: frame, prot, parts: null });
    }
  };
  const unmap = (at, length) => {
    for (
      let p = Math.floor(at / PAGE);
      p < Math.ceil((at + length) / PAGE);
      p++
    ) {
      const have = pages.get(p);
      if (!have) continue;
      u8.fill(0, have.at, have.at + PAGE);
      cpu.wrote(have.at);
      free.push(have.at);
      pages.delete(p);
    }
  };
  /** Pages have a file's bytes, from now on. */
  const show = (at, name, from, length) => {
    for (let done = 0; done < length;) {
      const p = pages.get(Math.floor((at + done) / PAGE));
      const to = (at + done) % PAGE;
      const n = Math.min(length - done, PAGE - to);
      (p.parts ??= []).push({ to, name, from: from + done, n });
      done += n;
    }
  };
  /** They're put on a page. */
  const arrive = (p) => {
    // (All of them, or none, as one may have to be waited for.)
    const got = p.parts.map(({ name, from, n }) => disk.read(name, from, n));
    got.forEach((b, i) => u8.set(b, p.at + p.parts[i].to));
    p.parts = null;
    cpu.wrote(p.at);
  };
  /** Its bytes, a page's part at a time. */
  const each = (at, n, f) => {
    for (let done = 0; done < n;) {
      const p = pages.get(Math.floor((at + done) / PAGE)) ?? fail(E.EINVAL);
      if (p.parts !== null) arrive(p);
      const from = (at + done) % PAGE;
      const k = Math.min(n - done, PAGE - from);
      f(p.at + from, done, k);
      done += k;
    }
  };
  const put = (at, b) =>
    each(at, b.length, (to, from, n) => {
      u8.set(b.subarray(from, from + n), to);
      cpu.wrote(to);
    });
  const get = (at, n) => {
    const b = new Uint8Array(n);
    each(at, n, (from, to, k) => b.set(u8.subarray(from, from + k), to));
    return b;
  };
  const string = (at) => {
    const b = [];
    for (; ; at++) {
      const c = get(at, 1)[0];
      if (c === 0) return decoder.decode(Uint8Array.from(b));
      b.push(c);
    }
  };
  const words = (at, n) => {
    const v = new DataView(get(at, 8 * n).buffer);
    return Array.from({ length: n }, (_, i) =>
      Number(v.getBigUint64(8 * i, true)),
    );
  };
  const quads = (list) => {
    const b = new Uint8Array(8 * list.length);
    const v = new DataView(b.buffer);
    list.forEach((x, i) => v.setBigInt64(8 * i, BigInt(x), true));
    return b;
  };

  // -------------------------------------------- files

  let cwd = "/";
  /** Where a path of the program's is, links and all, none of which leads out of the root. */
  function resolve(name, follow = true) {
    let at = name.startsWith("/") ? [] : cwd.split("/").filter((x) => x);
    let rest = name.split("/").filter((x) => x);
    for (let links = 0; rest.length > 0;) {
      const part = rest.shift();
      if (part === ".") continue;
      if (part === "..") {
        at.pop();
        continue;
      }
      const name = `/${[...at, part].join("/")}`;
      const mode = disk.stat(name)?.mode ?? 0;
      if ((mode & 0o170000) === 0o120000 && (follow || rest.length > 0)) {
        if (++links > 40) fail(E.ENOENT);
        const to = disk.readlink(name);
        if (to.startsWith("/")) at = [];
        rest = [...to.split("/").filter((x) => x), ...rest];
      } else at.push(part);
    }
    return `/${at.join("/")}`;
  }
  const fds = new Map([0, 1, 2].map((n) => [n, { std: n }]));
  const file = (fd) => fds.get(fd) ?? fail(E.EBADF);
  const lowest = (from = 0) => {
    while (fds.has(from)) from++;
    return from;
  };
  function named(dirfd, at) {
    if (at === 0) return file(dirfd);
    const name = string(at);
    if (name === "") fail(E.ENOENT);
    const dir =
      name.startsWith("/") || dirfd === -100 ? "" : `${file(dirfd).name}/`;
    return { name: dir + name };
  }
  function stat(f, follow = true) {
    if (f.std !== undefined || f.null)
      return { ino: 1, mode: 0o020620, nlink: 1, size: 0, mtimeMs: 0, rdev: 1 };
    if (/^\/dev\/(null|tty)$/.test(f.name))
      return { ino: 2, mode: 0o020666, nlink: 1, size: 0, mtimeMs: 0, rdev: 2 };
    return disk.stat(resolve(f.name, follow)) ?? fail(E.ENOENT);
  }
  function read(f, n, offset = null) {
    if (f.std !== undefined) {
      const b = new Uint8Array(n);
      try {
        return b.subarray(0, fs.readSync(0, b, 0, n));
      } catch (e) {
        if (e.code === "EOF") return b.subarray(0, 0);
        throw e;
      }
    }
    if (f.null) return new Uint8Array(0);
    if (f.dir) fail(E.EISDIR);
    return disk.read(f.name, offset ?? f.at, n);
  }
  /** Once it's where the program wants it: it may have to be waited for until then. */
  const advance = (f, n) => {
    if (f.at !== undefined) f.at += n;
  };
  function send(f, b) {
    if (f.null) return b.length;
    if (f.std === undefined) fail(E.EBADF);
    write(f.std, b);
    return b.length;
  }

  // -------------------------------------------- programs

  let next = 0;
  function load(name, args, env) {
    const file = resolve(name);
    disk.begin(file);
    const bytes = disk.read(file, 0, PAGE);
    if (bytes[0] === 0x23 && bytes[1] === 0x21) {
      const line = decoder
        .decode(bytes.subarray(2, bytes.indexOf(10)))
        .trim()
        .split(/\s+/);
      return load(line[0], [...line, name, ...args.slice(1)], env);
    }
    /** What its headers say. */
    const look = (name, bytes) => {
      const elf = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
      const long = (at) => Number(elf.getBigUint64(at, true));
      if (bytes.length < 64 || elf.getUint32(0, true) !== 0x464c457f)
        fail(E.EINVAL);
      const segments = [];
      const count = elf.getUint16(56, true);
      for (let i = 0; i < count; i++) {
        const h = long(32) + 56 * i;
        const [offset, at, , inFile, inMemory] = [8, 16, 24, 32, 40].map((n) =>
          long(h + n),
        );
        segments.push({
          type: elf.getUint32(h, true),
          flags: elf.getUint32(h + 4, true),
          ...{ offset, at, inFile, inMemory },
        });
      }
      return {
        ...{ name, count, segments },
        entry: long(24),
        table: long(32),
        moves: bytes[16] === 3,
      };
    };
    const main = look(file, bytes);
    const wants = main.segments.find((s) => s.type === 3);
    let loader = null;
    if (wants !== undefined) {
      const at = resolve(
        decoder.decode(disk.read(file, wants.offset, wants.inFile - 1)),
      );
      loader = look(at, disk.read(at, 0, PAGE));
    }
    // (From here on nothing has to be waited for: the program that was is gone.)
    unmap(0, 0x100000000);
    cpu.flushAll();
    next = 0x20000000;
    /** Puts it there: where its headers are. */
    const image = (elf, bias) => {
      let headers = 0;
      for (const {
        type,
        flags,
        offset,
        at,
        inFile,
        inMemory,
      } of elf.segments) {
        if (type !== 1) continue;
        map(
          at + bias,
          inMemory,
          (flags & 4 ? 1 : 0) | (flags & 2 ? 3 : 0) | (flags & 1 ? 4 : 0),
        );
        show(at + bias, elf.name, offset, inFile);
        if (offset === 0) headers = at + bias + elf.table;
      }
      return headers;
    };
    const bias = main.moves ? 0x10000000 : 0;
    const headers = image(main, bias);
    let entry = main.entry + bias;
    let base = 0;
    if (loader !== null) {
      base = 0x18000000;
      image(loader, base);
      entry = loader.entry + base;
    }
    map(STACK - STACK_SIZE, STACK_SIZE, 3);
    let sp = STACK - 64;
    const text = (s) => {
      const b = encoder.encode(`${s}\0`);
      sp -= b.length;
      put(sp, b);
      return sp;
    };
    const argv = args.map(text);
    const envp = env.map(text);
    const execfn = text(name);
    sp = (sp & -16) - 16;
    const random = sp;
    put(
      random,
      Uint8Array.from({ length: 16 }, (_, i) => 17 * i + 3),
    );
    const vector = [
      argv.length,
      ...argv,
      0,
      ...envp,
      0,
      3,
      headers,
      4,
      56,
      5,
      main.count,
      6,
      PAGE,
      7,
      base,
      9,
      main.entry + bias,
      23,
      0,
      25,
      random,
      31,
      execfn,
      51,
      4096,
      0,
      0,
    ];
    sp = (sp - 8 * vector.length) & -16;
    put(sp, quads(vector));
    cpu.reset();
    cpu.registers[8] = sp;
    cpu.pc = entry;
  }

  // -------------------------------------------- system calls

  const R = cpu.registers;
  const reg = (n) => (R[2 * n] >>> 0) + R[2 * n + 1] * 4294967296;
  const setReg = (n, v) => {
    R[2 * n] = v % 4294967296;
    R[2 * n + 1] = Math.floor(v / 4294967296);
  };
  function call(n, a, b, c, d, e, f) {
    switch (n) {
      case 3: {
        const list = (at) => {
          const all = [];
          for (; at !== 0; at += 8) {
            const [p] = words(at, 1);
            if (p === 0) break;
            all.push(string(p));
          }
          return all;
        };
        const { name } = named(a | 0, b);
        const [argv, envp] = [list(c), list(d)];
        stat({ name });
        load(name, argv, envp);
        return null;
      }
      case 5:
      case 7:
      case 9:
      case 13:
      case 109:
        return 100;
      case 6:
        return 1;
      case 17:
      case 19:
      case 16:
      case 14:
      case 28:
      case 56:
      case 61:
        return 0;
      case 26:
        return 0o22;
      case 23:
        put(b, quads([STACK_SIZE, STACK_SIZE]));
        return 0;
      case 25:
        put(b, new Uint8Array(144));
        return 0;
      case 27:
        cpu.fsBase = a;
        return 0;
      case 55:
        if (c !== 0) put(c, new Uint8Array(24));
        return 0;
      case 32: {
        const fixed = (d & 0x10) !== 0;
        const at = fixed ? a : next;
        if (b === 0) fail(E.EINVAL);
        const g = (d & 0x1000) === 0 ? file(e | 0) : null;
        if (!fixed) next += Math.ceil(b / PAGE + 1) * PAGE;
        if (fixed) unmap(at, b);
        map(at, b, c & 7);
        if (g !== null)
          show(at, g.name, f, Math.max(0, Math.min(b, g.size - f)));
        if (fixed) cpu.flushAll();
        return at;
      }
      case 33:
        unmap(a, b);
        cpu.flushAll();
        return 0;
      case 34:
        for (let p = Math.floor(a / PAGE); p < Math.ceil((a + b) / PAGE); p++)
          (pages.get(p) ?? fail(E.ENOMEM)).prot = c & 7;
        cpu.flushAll();
        return 0;
      case 40:
        return Math.floor((a === 0 ? Date.now() : performance.now()) * 1e6);
      case 42:
        return 1000;
      case 64: {
        const { name } = named(a | 0, b);
        const fd = lowest();
        if (/^\/dev\/null$/.test(name)) {
          fds.set(fd, { null: true });
          return fd;
        }
        if (name === "/dev/tty") {
          fds.set(fd, { std: 0 });
          return fd;
        }
        const at = resolve(name);
        const s = disk.stat(at);
        if ((c & 3) !== 0 || (s === undefined && (c & 0x200) !== 0))
          fail(E.EROFS);
        if (s === undefined) fail(E.ENOENT);
        const isDirectory = (s.mode & 0o170000) === 0o040000;
        if (!isDirectory && (c & 0x20000) !== 0) fail(E.ENOTDIR);
        fds.set(
          fd,
          isDirectory
            ? { name: at, dir: disk.list(at), at: 0 }
            : { name: at, size: s.size, at: 0 },
        );
        return fd;
      }
      case 65:
        file(a);
        fds.delete(a);
        return 0;
      case 66: {
        const got = read(file(a), c);
        put(b, got);
        advance(file(a), got.length);
        return got.length;
      }
      case 68: {
        const got = read(file(a), c, d);
        put(b, got);
        return got.length;
      }
      case 67:
        return send(file(a), get(b, c));
      case 70:
      case 71: {
        let n2 = 0;
        const parts = Array.from({ length: c }, (_, i) => words(b + 16 * i, 2));
        if (n === 71) {
          // (All that may have to be waited for, and then what's not to be done twice.)
          for (const p of parts.map(([at, length]) => get(at, length)))
            n2 += send(file(a), p);
          return n2;
        }
        const g = file(a);
        for (const [at, length] of parts) {
          const got = read(g, length, g.std === undefined ? g.at + n2 : null);
          put(at, got);
          n2 += got.length;
          if (got.length < length) break;
        }
        advance(g, n2);
        return n2;
      }
      case 74: {
        const g = file(a);
        if (g.std !== undefined) fail(E.ESPIPE);
        g.at = b + (c === 1 ? g.at : c === 2 ? (g.size ?? 0) : 0);
        return g.at;
      }
      case 77: {
        const s = stat(named(a | 0, b), (d & 0x100) === 0);
        const t = new Uint8Array(112);
        const v = new DataView(t.buffer);
        v.setBigUint64(0, 1n, true);
        v.setBigUint64(8, BigInt(s.ino), true);
        [s.mode, s.nlink, 0, 0].forEach((x, i) =>
          v.setUint32(16 + 4 * i, x, true),
        );
        v.setBigUint64(32, BigInt(s.rdev ?? 0), true);
        v.setBigUint64(40, BigInt(s.size), true);
        for (const at of [48, 64, 80])
          v.setBigUint64(at, BigInt(Math.floor(s.mtimeMs / 1000)), true);
        v.setBigUint64(96, 4096n, true);
        v.setBigUint64(104, BigInt(Math.ceil(s.size / 512)), true);
        put(c, t);
        return 0;
      }
      case 78:
        stat(named(a | 0, b));
        return (c & 2) !== 0 ? fail(E.EROFS) : 0;
      case 86: {
        const g = named(a | 0, b);
        if (((stat(g, false).mode ?? 0) & 0o170000) !== 0o120000)
          fail(E.EINVAL);
        const to = encoder
          .encode(disk.readlink(resolve(g.name, false)))
          .subarray(0, d);
        put(c, to);
        return to.length;
      }
      case 89: {
        const g = file(a);
        if (!g.dir) fail(E.ENOTDIR);
        const all = [".", "..", ...g.dir];
        let at = 0;
        for (; g.at < all.length; g.at++) {
          const x = all[g.at];
          const name = encoder.encode(x.name ?? x);
          const length = Math.ceil((20 + name.length) / 8) * 8;
          if (at + length > c) break;
          const t = new Uint8Array(length);
          const v = new DataView(t.buffer);
          v.setBigUint64(0, BigInt(g.at + 10), true);
          v.setBigUint64(8, BigInt(g.at + 1), true);
          v.setUint16(16, length, true);
          t[18] = x.type ?? 4;
          t.set(name, 19);
          put(b + at, t);
          at += length;
        }
        return at;
      }
      case 92: {
        const fd = lowest(b);
        fds.set(fd, file(a));
        return fd;
      }
      case 93:
        fds.set(b, file(a));
        return b;
      case 94:
        if (b === 0 || b === 10 || b === 11) return call(92, a, c);
        file(a);
        return b === 3 ? (file(a).std !== undefined ? 2 : 0) : 0;
      case 98: {
        const t = encoder.encode(`${cwd}\0`);
        put(a, t);
        return a;
      }
      case 97: {
        const { name } = named(a | 0, b);
        if ((stat({ name }).mode & 0o170000) !== 0o040000) fail(E.ENOTDIR);
        cwd = resolve(name);
        return 0;
      }
      case 99:
      case 104:
      case 112:
        file(a);
        return fail(E.ENOTTY);
      case 4:
        return fail(E.ECHILD);
      case 140:
        put(a, crypto.getRandomValues(new Uint8Array(b)));
        return 0;
      case 141: {
        const t = new Uint8Array(65 * 4 + 256);
        ["TypeScriptOS", "node", "1.0", "x86-64.js", "x86_64"].reduce(
          (at, s, i) => (
            t.set(encoder.encode(s), at),
            at + (i === 1 ? 256 : 65)
          ),
          0,
        );
        put(a, t);
        return 0;
      }
    }
    return fail(E.ENOSYS);
  }

  /** Does what may have to wait for a file, again until it needn't. */
  const settle = async (f) => {
    for (;;) {
      try {
        return f();
      } catch (e) {
        if (!(e instanceof Wait)) throw e;
        await e.ready.catch((why) => {
          console.error(`x86-64.js: ${why.message}`);
          fail(E.EIO);
        });
      }
    }
  };
  await settle(() =>
    load(
      program,
      [program, ...args],
      Object.entries(env).map(([k, v]) => `${k}=${v}`),
    ),
  );
  for (;;) {
    const why = cpu.run(() => false);
    if (why === Exit.Fault) {
      const p = pages.get(Math.floor(cpu.address / PAGE));
      if (p !== undefined && p.parts !== null) {
        await settle(() => arrive(p));
        continue;
      }
    }
    if (why !== Exit.Call)
      return {
        status: 255,
        why: `${why === Exit.Fault ? `fault at ${cpu.address.toString(16)}` : `exception ${cpu.code}`}, pc ${cpu.pc.toString(16)}`,
      };
    const n = reg(0);
    const [a, b, c, d, e, f] = [7, 6, 2, 1, 8, 9].map(reg);
    if (n === 1 || n === 12) return { status: a & 255, why: "exit" };
    const [sp, pc] = [reg(10), reg(11)];
    let result = -1;
    let errno = 0;
    try {
      result = await settle(() => call(n, a, b, c, d, e, f));
    } catch (x) {
      if (!(x instanceof Failed)) throw x;
      errno = x.errno;
      if (n === 98) result = 0;
    }
    if (trace)
      console.error(
        `${NAMES[n] ?? n}(${[a, b, c, d].map((x) => x.toString(16)).join(", ")}) = ${result}${errno ? ` errno ${errno}` : ""}`,
      );
    if (result === null) continue; // (Another program.)
    setReg(0, result);
    setReg(10, errno);
    setReg(4, sp);
    cpu.pc = pc;
  }
}

if (
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  let args = process.argv.slice(2);
  const options = {};
  while (/^--(root|from|keep)=/.test(args[0] ?? "")) {
    const [, name, value] = /^--(\w+)=(.*)$/.exec(args.shift());
    options[name] = value;
  }
  const started = performance.now();
  const disk = options.from
    ? await streamed(options.from, options.keep)
    : directory(
        path.resolve(
          options.root ??
            fileURLToPath(
              new URL("../../../ports/build-x86_64/sysroot", import.meta.url),
            ),
        ),
      );
  const name = args[0].includes("/") ? args[0] : `/usr/bin/${args[0]}`;
  const r = await run(name, args.slice(1), {
    disk,
    trace: !!process.env.TRACE,
    ...(process.env.MODE === "interpreter" ? { threshold: Infinity } : {}),
  });
  if (r.why !== "exit") console.error(`x86-64.js: ${r.why}`);
  if (process.env.STATS) {
    const { stats: got } = disk;
    console.error(
      `${((performance.now() - started) / 1000).toFixed(2)} s${got ? `; fetched ${got.fetched} pieces, ${(got.bytes / 1e6).toFixed(2)} MB; ${got.cached} were kept; waited ${got.waits} times` : ""}`,
    );
  }
  process.exitCode = r.status;
}
