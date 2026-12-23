// The kernel's libraries, and the drivers among them. The others are the parts
// of the kernel that are DLLs in /System32 (system32.ts), on the root, which
// are loaded as soon as that's there: the kernel's modules import theirs as
// any others, and are evaluated after that (main.ts).
//
// Drivers that are files: /boot/drivers has two of each, NAME.inf, which
// says what it's for (inf.ts), and NAME.sys, its code: a library, compiled
// as the kernel is but linked only when it's needed (elf.ts). Agent 0 reads
// the .inf files once /boot is there, and registers what they list
// (hw/agent.ts); when a device first matches one, it loads the .sys, and
// starts the driver's agent from the module in it. Those for USB's devices
// join the agent USB's controllers have, which is told of them, and imports
// one when a device it found matches. A driver that can't be had costs the
// devices it's for, which say why, and nothing else.
//
// Only agent 0 loads code, and only from there: another agent's
// import("/boot/drivers/NAME.sys") asks it (imports.ts), and its import() of a
// module in a DLL that's loaded only when it's used. A library is loaded once,
// for all agents, and stays; an agent has it attached, with variables of its
// own, once it evaluates a module of it (runtime/src/library.h).
import {
  bootOption,
  gc,
  libraryArea,
  libraryImport,
  libraryMap,
  libraryRegister,
  libraryString,
  print,
  rawMemory,
  timeNow,
} from "jsos:intrinsics";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { Files } from "@/fs/client";
import { ROOT } from "@/fs/vnode";
import { Worker } from "@/globals";
import { registerAgentDrivers, registerJoiningDrivers } from "@/hw/agent";
import { handle } from "@/hw/link";
import { noteProblems } from "@/shell/problems";
import { LibraryError, link } from "./elf";
import type { Kernel, Linked, SegmentKind } from "./elf";
import { DRIVERS, LOAD, LOAD_DLL, SYSTEM32 } from "./imports";
import { InfError, MAX_INF, isDriverFile, parseInf } from "./inf";
import type { InfDriver } from "./inf";
import { unsealed } from "./seal";
import { libraries as system32 } from "./system32";

const MAX_FILES = 1024;
const MAX_LIBRARY = 64 << 20;

const files = new Files(ROOT);
/** What went wrong with a file (the filesystem's errors name it already). */
const failure = (path: string, e: unknown): string => {
  const why = e instanceof Error ? e.message : String(e);
  return why.toLowerCase().startsWith(`${path.toLowerCase()}:`)
    ? why
    : `${path}${e instanceof InfError && why.startsWith("line ") ? ", " : ": "}${why}`;
};

type Library = {
  /** Its modules' IDs, and those that import() can give. */
  ids: string[];
  dynamic: string[];
};

/** What the .inf files said of each file, by its name in lower case. */
const known = new Map<string, InfDriver>();
/** Those loaded, or being loaded, by their paths (a driver's in lower case). */
const libraries = new Map<string, Promise<Library>>();
/** The one that was asked for last. */
let last: Promise<unknown> = Promise.resolve();

type Room = Omit<Kernel, "find" | "literal">;
/** What's left of the room for libraries (null: all of it). */
let left: Room | null = null;
/** The string literals that a library before brought. */
const literals = new Map<string, number>();

const KINDS: Record<SegmentKind, 0 | 1 | 2> = { text: 0, rodata: 1, data: 2 };

/** A library's file, linked for the room there's left. */
function linked(file: Uint8Array): [Linked, Room] {
  if (__JSOS_ARCH__ !== "x86_64")
    throw new LibraryError("only x86-64 has drivers that are files");
  const room = left ?? libraryArea();
  const literal = (symbol: string, text: string | null): number | null =>
    (text !== null ? libraryString(text) : null) ??
    literals.get(symbol) ??
    null;
  return [link(file, { ...room, find: libraryImport, literal }), room];
}

/** Puts a library that's linked for `room` in its place, for every agent. */
function place(name: string, lib: Linked, room: Room): void {
  if (__JSOS_ARCH__ !== "x86_64") return;
  const memory = rawMemory(lib.size);
  if (memory === undefined)
    throw new LibraryError("there isn't enough memory for it");
  for (const s of lib.segments) memory.bytes.set(s.bytes, s.address - room.at);
  for (const s of lib.segments)
    libraryMap(
      s.address,
      memory.phys + (s.address - room.at),
      s.bytes.length,
      KINDS[s.kind],
    );
  left = {
    ...room,
    at: room.at + lib.size,
    room: room.room - lib.size,
    tlsEnd: lib.tls.offset,
    tlsRoom: room.tlsRoom - (room.tlsEnd - lib.tls.offset),
  };
  const where = Float64Array.of(
    ...lib.modules,
    ...lib.namespaces,
    lib.tls.data,
    lib.tls.dataSize,
    lib.tls.size,
    lib.tls.offset,
    lib.tls.caches,
  );
  if (!libraryRegister(name, where))
    throw new LibraryError("one of its modules is there already");
  for (const [symbol, at] of lib.literals) literals.set(symbol, at);
}

/** The name a file has in the directory, whatever its case (FAT's are in either). */
async function named(name: string): Promise<string> {
  const lower = name.toLowerCase();
  const entry = (await files.list(DRIVERS)).find(
    (e) => e.name.toLowerCase() === lower,
  );
  if (entry === undefined) throw new Error("there's no such file");
  return entry.name;
}

/** Bytes read at once. */
const CHUNK = 256 * 1024;
/** Where the DLLs are read, one after another, as the system starts: not a new array for each, of megabytes. */
let buffer: Uint8Array | null = null;
/** The file that's being read, and how far that is, for who waits for it. */
let reading: { path: string; done: number; size: number } | null = null;

/** What's in a file: good until the next one is read. */
async function contents(path: string): Promise<Uint8Array> {
  reading = { path, done: 0, size: 0 };
  try {
    let bytes: Uint8Array | null = null;
    for (let done = 0; ;) {
      const { data, size } = await files.read(path, done, CHUNK);
      if (size > MAX_LIBRARY) throw new LibraryError("too big");
      if (bytes === null) {
        if (buffer !== null && buffer.length < size)
          buffer = new Uint8Array(size);
        bytes = buffer ?? new Uint8Array(size);
      }
      const n = Math.min(data.length, bytes.length - done);
      bytes.set(n < data.length ? data.subarray(0, n) : data, done);
      done += n;
      reading = { path, done, size };
      if (n === 0 || done >= size) return bytes.subarray(0, done);
    }
  } finally {
    reading = null;
  }
}
/** What's being read now, for people (null: nothing is). */
export function whatIsRead(): string | null {
  if (reading === null) return null;
  const { path, done, size } = reading;
  const mb = (n: number): string => (n / 1e6).toFixed(1);
  return size === 0 ? path : `${path}, ${mb(done)} of ${mb(size)} MB`;
}

async function readDll(name: string): Promise<Library> {
  const path = `${SYSTEM32}/${name}`;
  const start = timeNow();
  try {
    const file = await contents(path);
    const read = timeNow();
    const [lib, room] = linked(unsealed(file));
    place(name, lib, room);
    // (Not in the scripted session's log, which is compared: timings vary, and so do the DLLs there are.)
    if (bootOption("script") === undefined)
      print(
        `system: loaded ${path} at 0xffffffff${(room.at + 2 ** 32).toString(16)} (${lib.ids.length} modules, ${(file.length / 1e6).toFixed(1)} MB; read in ${(read - start).toFixed(0)} ms, linked in ${(timeNow() - read).toFixed(0)})`,
      );
    return { ids: lib.ids, dynamic: lib.dynamic };
  } catch (e) {
    throw new Error(failure(path, e));
  }
}

async function readDriver(name: string): Promise<Library> {
  const path = `${DRIVERS}/${name}`;
  try {
    const bytes = await contents(`${DRIVERS}/${await named(name)}`);
    const [lib, room] = linked(bytes);
    // (After linking, which says more of a file that's cut off or another
    // kernel's than that its sum isn't right; nothing of it has run.)
    const sum = known.get(name.toLowerCase())?.sha256 ?? null;
    if (sum !== null && bytesToHex(sha256(bytes)) !== sum)
      throw new LibraryError("damaged: it isn't what its .inf's Sha256 says");
    place(name, lib, room);
    print(`drivers: loaded ${path}`);
    return { ids: lib.ids, dynamic: lib.dynamic };
  } catch (e) {
    throw new Error(failure(path, e));
  }
}

/** Loads a file of /boot/drivers, once. */
const load = (name: string): Promise<Library> =>
  once(`${DRIVERS}/${name.toLowerCase()}`, () => readDriver(name));
/** A DLL of /System32, once. */
const loadDll = (name: string): Promise<Library> =>
  once(`${SYSTEM32}/${name}`, () => readDll(name));

/**
 * What `read` loads, once. They're loaded one after another, as
 * they're asked for: so devices get their drivers in the tree's order, and
 * have the same names each time (eth0, eth1), whichever file is bigger.
 */
function once(key: string, read: () => Promise<Library>): Promise<Library> {
  let l = libraries.get(key);
  if (l === undefined) {
    l = last.then(read);
    libraries.set(key, l);
    // (It may be another file the next time.)
    last = l.catch(() => libraries.delete(key));
  }
  return l;
}

/** The library with the driver, if its module is in it. */
async function loadDriver(d: InfDriver): Promise<void> {
  const lib = await load(d.file);
  if (!lib.ids.includes(d.module))
    throw new Error(
      `${DRIVERS}/${d.file}: there's no module ${d.module} in it`,
    );
}

/** What import() of one of them gives: the module its .inf names, or its only one that can be had. */
async function moduleOf(name: string): Promise<string> {
  const lib = await load(name);
  const id = known.get(name.toLowerCase())?.module;
  if (id !== undefined && lib.dynamic.includes(id)) return id;
  if (lib.dynamic.length === 1) return lib.dynamic[0];
  throw new Error(`${DRIVERS}/${name}: it has no module for import()`);
}

/** What was wrong with DLLs that were wanted since the start. */
const said = new Set<string>();

/**
 * Loads the DLLs that the kernel is made with, but for those that are loaded
 * when they're used; what's wrong with each that can't be had, to be shown.
 */
export async function startLibraries(): Promise<string[]> {
  handle(LOAD_DLL, async (_from, name: unknown) => {
    if (!system32.some((l) => l.file === name))
      throw new Error(`${String(name)}: not a part of this kernel`);
    try {
      await loadDll(name as string);
    } catch (e) {
      // Whoever wanted it may have no way to say so: the desktop does, once.
      const why = e instanceof Error ? e.message : String(e);
      print(`system: ${why}`);
      if (!said.has(why)) noteProblems([why]);
      said.add(why);
      throw e;
    }
  });
  const problems: string[] = [];
  buffer = new Uint8Array(0);
  for (const l of system32) {
    if (l.used) continue;
    try {
      await loadDll(l.file);
    } catch (e) {
      problems.push(e instanceof Error ? e.message : String(e));
    }
  }
  buffer = null;
  // (What linking left is megabytes, which nothing else would have collected for long.)
  gc();
  if (system32.length > 0 && problems.length === 0)
    print(`system: ${SYSTEM32} is loaded`);
  return problems;
}

/** Reads the .inf files, and registers the drivers they list: their devices look for them from then on. */
export async function startDriverFiles(): Promise<void> {
  // (Whoever asks, it's a file of that directory, by its name.)
  handle(LOAD, (_from, name: unknown) => {
    if (typeof name !== "string" || !isDriverFile(name))
      throw new Error("not a driver's file");
    return moduleOf(name);
  });
  let names: string[];
  try {
    names = (await files.list(DRIVERS)).map((e) => e.name);
  } catch (e) {
    print(`drivers: ${failure(DRIVERS, e)}`);
    return;
  }
  const infs = names
    .filter((n) => /\.inf$/i.test(n))
    .sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1));
  const drivers: InfDriver[] = [];
  for (const name of infs.slice(0, MAX_FILES)) {
    try {
      drivers.push(
        ...parseInf(await files.readFile(`${DRIVERS}/${name}`, MAX_INF + 1))
          .drivers,
      );
    } catch (e) {
      print(`drivers: ${failure(`${DRIVERS}/${name}`, e)}`);
    }
  }
  await register(drivers);
}

/** Registers them all at once, so that a device that several match gets the one that suits it best. */
async function register(drivers: InfDriver[]): Promise<void> {
  // Those of one module share an agent, their own; the others join one that's the kernel's.
  const own = new Map<string, InfDriver[]>();
  const joining = new Map<string, InfDriver[]>();
  for (const d of drivers) {
    const file = d.file.toLowerCase();
    if (!known.has(file)) known.set(file, d);
    const [to, key] =
      d.agent !== null ? [joining, d.agent] : [own, `${file} ${d.module}`];
    const l = to.get(key);
    if (l !== undefined) l.push(d);
    else to.set(key, [d]);
  }
  registerAgentDrivers(
    [...own.values()].map((l) => {
      const name = l[0].file.replace(/\.sys$/i, "");
      return {
        name,
        spawn: () => new Worker(l[0].module, { name, driver: true }),
        drivers: l,
        load: () => loadDriver(l[0]),
      };
    }),
  );
  for (const [agent, l] of joining) {
    try {
      await registerJoiningDrivers(
        agent,
        l.map((d) => ({
          name: d.name,
          matches: d.matches,
          path: `${DRIVERS}/${d.file}`,
        })),
      );
    } catch (e) {
      print(
        `drivers: ${l.map((d) => d.file).join(", ")}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
}
