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
// devices it's for, which say why, and nothing else. Those from outside this
// repository (sdk.ts) are in a folder of their own there, /boot/drivers/other:
// here such a file's name begins with that. What's installed while
// the system runs (install.ts) is registered then.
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
import { Files, isDirectory } from "@/fs/client";
import type { Entry } from "@/fs/client";
import { ROOT } from "@/fs/vnode";
import { Worker } from "@/globals";
import {
  firmwareOf,
  forgetJoiningDrivers,
  registerAgentDrivers,
  registerJoiningDrivers,
  takeOverJoined,
} from "@/hw/agent";
import { forgetDrivers, takeOver } from "@/hw/device";
import type { DriverSource, NotTaken } from "@/hw/device";
import { FIRMWARE } from "@/hw/firmware";
import { handle } from "@/hw/link";
import { noteProblems } from "@/shell/problems";
import { LibraryError, link } from "./elf";
import type { Kernel, Linked, SegmentKind } from "./elf";
import { DRIVERS, LOAD, LOAD_DLL, OTHER, SYSTEM32 } from "./imports";
import { InfError, MAX_INF, isDriverFile, parseInf } from "./inf";
import type { Inf, InfDriver } from "./inf";
import {
  linkOutside,
  outsideForUsb,
  registerOutside,
  spawnOutside,
  whereIs,
} from "./sdk";
import { unsealed } from "./seal";
import { libraries as system32 } from "./system32";

const MAX_FILES = 1024;
const MAX_LIBRARY = 64 << 20;
const MAX_FIRMWARE = 16 << 20;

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

/** Puts what's linked for `room` in its place. */
function put(lib: Pick<Linked, "segments" | "size" | "tls">, room: Room): void {
  if (__JSOS_ARCH__ !== "x86_64") return;
  const memory = rawMemory(lib.size);
  if (memory === undefined)
    throw new LibraryError("there isn't enough memory for it");
  memory.bytes.fill(0);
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
}

/** Puts a library that's linked for `room` in its place, for every agent. */
function place(name: string, lib: Linked, room: Room): void {
  if (__JSOS_ARCH__ !== "x86_64") return;
  put(lib, room);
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

/** Where a file is, by the name it has in its directory, whatever its case (FAT's are in either); null if there's none. */
async function find(file: string): Promise<string | null> {
  const path = `${DRIVERS}/${file}`;
  const slash = path.lastIndexOf("/");
  const lower = path.slice(slash + 1).toLowerCase();
  const entry = (await files.list(path.slice(0, slash))).find(
    (e) => e.name.toLowerCase() === lower,
  );
  return entry === undefined ? null : `${path.slice(0, slash)}/${entry.name}`;
}
async function whereIsFile(file: string): Promise<string> {
  const path = await find(file);
  if (path === null) throw new Error("there's no such file");
  return path;
}

/** A firmware file, for a driver of the system's whose .inf names it (hw/firmware.ts); null if there's none. */
async function firmware(name: string): Promise<Uint8Array | null> {
  const path = await find(name);
  if (path === null) return null;
  const bytes = await files.readFile(path, MAX_FIRMWARE + 1);
  if (bytes.length > MAX_FIRMWARE) throw new Error(`${path}: too big`);
  print(
    `drivers: firmware ${path}, ${bytes.length} bytes, SHA-256 ${bytesToHex(sha256(bytes))}`,
  );
  return bytes;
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

/** What the .inf says the file's bytes hash to (`sum`) has to be right. (Checked after linking, which says more of a file that's cut off or another kernel's; nothing of it has run.) */
function checkSum(sum: string | null, bytes: Uint8Array): void {
  if (sum !== null && bytesToHex(sha256(bytes)) !== sum)
    throw new LibraryError("damaged: it isn't what its .inf's Sha256 says");
}

/** Throws why, if the file of a driver from outside isn't for this kernel, or isn't what its .inf says. */
export function checkFile(d: InfDriver, bytes: Uint8Array): void {
  if (__JSOS_ARCH__ !== "x86_64")
    throw new LibraryError("only x86-64 has drivers that are files");
  if (bytes.length > MAX_LIBRARY) throw new LibraryError("too big");
  if (d.interface === null)
    throw new LibraryError("it's of one kernel's own, which comes with it");
  linkOutside(bytes, left ?? libraryArea(), d.interface);
  checkSum(d.sha256, bytes);
}

async function readDriver(name: string): Promise<Library> {
  const path = `${DRIVERS}/${name}`;
  const sum = known.get(name.toLowerCase())?.sha256 ?? null;
  try {
    const bytes = await contents(await whereIsFile(name));
    const made = known.get(name.toLowerCase())?.interface ?? null;
    if (__JSOS_ARCH__ === "x86_64" && made !== null) {
      const room = left ?? libraryArea();
      const lib = linkOutside(bytes, room, made);
      checkSum(sum, bytes);
      put(lib, room);
      registerOutside(name, lib);
      print(`drivers: loaded ${path} ${whereIs(lib)}`);
      return { ids: [], dynamic: [] };
    }
    const [lib, room] = linked(bytes);
    checkSum(sum, bytes);
    place(name, lib, room);
    print(`drivers: loaded ${path}`);
    return { ids: lib.ids, dynamic: lib.dynamic };
  } catch (e) {
    throw new Error(failure(path, e));
  }
}

/** Loads a file of /boot/drivers, or of the folder in it, once. */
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
  if (d.interface === null && !lib.ids.includes(d.module))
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

/**
 * Reads the .inf files, and registers the drivers they list: their devices look
 * for them from then on. With drivers=own on the kernel's command line, those from
 * outside aren't even read: for a system that one of them keeps from starting.
 */
export async function startDriverFiles(): Promise<void> {
  // (Whoever asks, it's a file of that directory, by its name.)
  handle(LOAD, (_from, name: unknown) => {
    if (typeof name !== "string" || !isDriverFile(name))
      throw new Error("not a driver's file");
    return moduleOf(name);
  });
  handle(FIRMWARE, (from, name: unknown) => {
    if (typeof name !== "string" || !firmwareOf(from).includes(name))
      throw new Error(`${name}: the driver's .inf doesn't name it`);
    return firmware(name);
  });
  let there: Entry[];
  try {
    there = await files.list(DRIVERS);
  } catch (e) {
    print(`drivers: ${failure(DRIVERS, e)}`);
    return;
  }
  const drivers = await driversIn(DRIVERS, there, false);
  const other = there.find(
    (e) => e.name.toLowerCase() === OTHER && isDirectory(e.stat.mode),
  );
  if (other !== undefined) {
    const folder = `${DRIVERS}/${other.name}`;
    try {
      if (bootOption("drivers") === "own")
        print(`drivers: ${folder} is left out (drivers=own)`);
      else
        drivers.push(
          ...(await driversIn(folder, await files.list(folder), true)),
        );
    } catch (e) {
      print(`drivers: ${failure(folder, e)}`);
    }
  }
  await register(drivers);
}

/** What the .inf files among a folder's list: those from outside in theirs, the system's own in the other. */
async function driversIn(
  folder: string,
  there: Entry[],
  outside: boolean,
): Promise<Provided[]> {
  const infs = there
    .map((e) => e.name)
    .filter((n) => /\.inf$/i.test(n))
    .sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1));
  const drivers: Provided[] = [];
  for (const name of infs.slice(0, MAX_FILES)) {
    const path = `${folder}/${name}`;
    try {
      const inf = parseInf(await files.readFile(path, MAX_INF + 1));
      if ((inf.interface !== null) !== outside)
        throw new InfError(
          outside
            ? `it isn't made with the driver SDK: only what is goes there`
            : `drivers from outside go into ${DRIVERS}/${OTHER}`,
        );
      drivers.push(...provided(inf));
    } catch (e) {
      print(`drivers: ${failure(path, e)}`);
    }
  }
  return drivers;
}

/**
 * Registers what an .inf from outside that was just put there lists (install.ts), whose
 * devices get their drivers now, also those that a driver less suited to them
 * has. Which it can't have, or not before a restart, or null: a restart is
 * needed for all of them, as the code of a file that it replaces is there
 * already, and stays.
 */
export async function addDrivers(inf: Inf): Promise<NotTaken | null> {
  const drivers = provided(inf);
  const names = drivers.map((d) => d.file.toLowerCase());
  if (names.some((n) => libraries.has(`${DRIVERS}/${n}`))) return null;
  for (const n of names) {
    known.delete(n);
    forgetDrivers(n);
    forgetJoiningDrivers(n);
  }
  await register(drivers);
  const all: NotTaken = { later: [], kept: [] };
  for (const n of names)
    for (const { later, kept } of [takeOver(n), await takeOverJoined(n)]) {
      all.later.push(...later);
      all.kept.push(...kept);
    }
  return all;
}

/** A driver, and whose its .inf says it is. Its file is in DRIVERS, or in the folder for others there. */
type Provided = InfDriver & { provider: string };
const provided = (inf: Inf): Provided[] =>
  inf.drivers.map((d) => ({
    ...d,
    file: d.interface !== null ? `${OTHER}/${d.file}` : d.file,
    provider: inf.provider,
  }));
const sourceOf = (d: Provided): DriverSource => ({
  file: d.file.toLowerCase(),
  provider: d.provider,
  outside: d.interface !== null,
});

/** Registers them all at once, so that a device that several match gets the one that suits it best. */
async function register(drivers: Provided[]): Promise<void> {
  // Those of one module share an agent, their own; the others join one that's the kernel's.
  const own = new Map<string, Provided[]>();
  const joining = new Map<string, Provided[]>();
  for (const d of drivers) {
    const file = d.file.toLowerCase();
    if (!known.has(file)) known.set(file, d);
    // (One from outside joins none; but USB's agent asks its own for it.)
    const joins =
      d.interface !== null && "usb" in d.matches[0] ? "usb" : d.agent;
    const [to, key] =
      joins !== null ? [joining, joins] : [own, `${file} ${d.module}`];
    const l = to.get(key);
    if (l !== undefined) l.push(d);
    else to.set(key, [d]);
  }
  registerAgentDrivers(
    [...own.values()].map((l) => {
      const name = l[0].file.replace(/^.*\/|\.sys$/gi, "");
      return {
        name,
        spawn: () =>
          l[0].interface === null
            ? new Worker(l[0].module, { name, driver: true })
            : spawnOutside(l[0].file, l[0].name, l[0].interface),
        drivers: l.map((d) => ({
          name: d.name,
          matches: d.matches,
          from: sourceOf(d),
        })),
        load: () => loadDriver(l[0]),
        firmware: l.flatMap((d) => d.firmware),
      };
    }),
  );
  for (const [agent, l] of joining) {
    try {
      await registerJoiningDrivers(
        agent,
        l.map((d) => {
          const path = `${DRIVERS}/${d.file}`;
          const from = sourceOf(d);
          if (d.interface !== null)
            return outsideForUsb(d, path, from, () => loadDriver(d));
          return { name: d.name, matches: d.matches, path, from };
        }),
      );
    } catch (e) {
      print(
        `drivers: ${l.map((d) => d.file).join(", ")}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }
}
