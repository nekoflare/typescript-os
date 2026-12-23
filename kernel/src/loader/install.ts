// Installing a driver from a folder (a disk, a share, somebody's home), while
// the system runs: which models the folder's .inf files are for, whether
// what goes with one of them fits this kernel, and putting its files into
// /boot/drivers/other, from where they're loaded from then on (loader.ts).
// That's for drivers made with the SDK: the system's own files, beside that
// folder, are never touched, whatever names these have. Who asks
// (the Devices app: shell/apps/have-disk.tsx) sees to it that it's root, as a
// driver's code can do all that the kernel's can.
import { print } from "jsos:intrinsics";
import { Files, FsError, isFile, join, modeOf } from "@/fs/client";
import type { Entry } from "@/fs/client";
import { ROOT } from "@/fs/vnode";
import { allDevices, bindDrivers, starting, suits } from "@/hw/device";
import type { Device, Match, NotTaken } from "@/hw/device";
import { timer } from "@/hw/wait";
import { LibraryError } from "./elf";
import { DRIVERS, OTHER } from "./imports";
import { InfError, MAX_INF, matchOf, parseInf } from "./inf";
import type { Inf, InfDriver } from "./inf";
import { addDrivers, checkFile } from "./loader";

/** Why a driver can't be installed, for people. */
export class InstallError extends Error {}

/** An .inf that was read. */
export type InfFile = {
  folder: string;
  name: string;
  bytes: Uint8Array;
  inf: Inf;
};
/** A model that one is for. */
export type Model = {
  from: InfFile;
  driver: InfDriver;
  name: string;
  manufacturer: string;
  matches: Match[];
};

/** So many .inf files of a folder are read. */
const MAX_FILES = 256;
const MAX_SYS = 64 << 20;
/** How long a driver's start is waited for (ms). */
const START = 10000;

const system = new Files(ROOT);
/** Where they go. */
const FOLDER = join(DRIVERS, OTHER);

const isInf = (name: string): boolean =>
  /^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,63}\.inf$/i.test(name);
const filesIn = async (files: Files, folder: string): Promise<Entry[]> =>
  (await files.list(folder)).filter((e) => isFile(modeOf(e)));
const sameName = (a: string, b: string): boolean =>
  a.toLowerCase() === b.toLowerCase();

/** An .inf's models: what has the same name there is one of them, with all its IDs. */
function modelsOf(from: InfFile): Model[] {
  const out: Model[] = [];
  for (const driver of from.inf.drivers) {
    const named = new Map<string, Model>();
    for (const { name, manufacturer, ids } of driver.models) {
      const matches = ids.map(matchOf).filter((x) => x !== null);
      const key = `${manufacturer}\n${name}`;
      const had = named.get(key);
      if (had !== undefined) had.matches.push(...matches);
      else named.set(key, { from, driver, name, manufacturer, matches });
    }
    out.push(...named.values());
  }
  return out;
}

const byName = (a: Model, b: Model): number =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

/** The models the .inf files in `folder` are for, by name, and what's wrong with those that can't be read. */
export async function modelsIn(
  files: Files,
  folder: string,
): Promise<{ models: Model[]; wrong: string[] }> {
  const names = (await filesIn(files, folder))
    .map((e) => e.name)
    .filter(isInf)
    .sort();
  const models: Model[] = [];
  const wrong: string[] = [];
  for (const name of names.slice(0, MAX_FILES)) {
    try {
      const bytes = await files.readFile(join(folder, name), MAX_INF + 1);
      models.push(...modelsOf({ folder, name, bytes, inf: parseInf(bytes) }));
    } catch (e) {
      if (!(e instanceof InfError || e instanceof FsError)) throw e;
      wrong.push(e instanceof FsError ? e.message : `${name}: ${e.message}`);
    }
  }
  models.sort(byName);
  return { models, wrong };
}

/** What the system has already: its own, and those from outside. */
export async function installedModels(): Promise<{
  models: Model[];
  wrong: string[];
}> {
  const own = await modelsIn(system, DRIVERS);
  const others = await otherModels();
  return {
    models: [...own.models, ...others.models].sort(byName),
    wrong: [...own.wrong, ...others.wrong],
  };
}
/** Those from outside. (Without any, there may be no folder yet.) */
async function otherModels(): ReturnType<typeof modelsIn> {
  if ((await system.find(FOLDER)) === null) return { models: [], wrong: [] };
  return modelsIn(system, FOLDER);
}

/** What installing an .inf comes to. */
export type Plan = {
  inf: Inf;
  /** What goes into the folder, the .inf last (nothing: they're the system's already). */
  files: { name: string; bytes: Uint8Array }[];
  /** Those of them that are there, by the names they have. */
  replaces: string[];
};

/** Reads what goes with an .inf, and checks all that can be before anything's written. Throws an InstallError. */
export async function plan(files: Files, from: InfFile): Promise<Plan> {
  if (__JSOS_ARCH__ !== "x86_64")
    throw new InstallError("Only on x86-64 are drivers files.");
  if (from.folder === DRIVERS || from.folder === FOLDER)
    return { inf: from.inf, files: [], replaces: [] };
  if (from.inf.interface === null)
    throw new InstallError(
      `${from.name} is for one of the system's own drivers, which come with it.\nOnly those made with the driver SDK can be installed.`,
    );
  let there: Entry[] = [];
  try {
    // (The folder comes with the first driver.)
    await system.stat(DRIVERS);
    if ((await system.find(FOLDER)) !== null)
      there = await filesIn(system, FOLDER);
    if ((await system.space(DRIVERS)).readOnly)
      throw new InstallError(
        `Drivers go into ${FOLDER}, which is mounted read-only (/etc/fstab says how it's mounted).`,
      );
  } catch (e) {
    if (!(e instanceof FsError)) throw e;
    throw new InstallError(`There's nowhere to put drivers.\n${e.message}`);
  }

  const out: Plan["files"] = [];
  const beside = await filesIn(files, from.folder);
  for (const d of from.inf.drivers) {
    // (Several drivers may be in one file.)
    if (out.some((f) => sameName(f.name, d.file))) continue;
    const entry = beside.find((e) => sameName(e.name, d.file));
    if (entry === undefined)
      throw new InstallError(
        `${from.name} says the driver is in ${d.file}, but that isn't in\n${from.folder}.`,
      );
    const bytes = await files.readFile(
      join(from.folder, entry.name),
      MAX_SYS + 1,
    );
    try {
      checkFile(d, bytes);
    } catch (e) {
      if (!(e instanceof LibraryError)) throw e;
      throw new InstallError(`${entry.name}: ${e.message}`);
    }
    out.push({ name: d.file, bytes });
  }
  out.push({ name: from.name, bytes: from.bytes });

  // A file that another .inf there lists too wouldn't be what that says any more;
  // and two drivers from outside with one name can't be told apart.
  for (const m of (await otherModels()).models) {
    if (sameName(m.from.name, from.name)) continue;
    for (const d of from.inf.drivers)
      for (const [a, b] of [
        [d.file, m.driver.file],
        [d.name, m.driver.name],
      ])
        if (sameName(a, b))
          throw new InstallError(
            `There's another driver called ${b}, which ${m.from.name} lists.`,
          );
  }
  return {
    inf: from.inf,
    files: out,
    replaces: there
      .filter((e) => out.some((f) => sameName(f.name, e.name)))
      .map((e) => e.name),
  };
}

/** Writes them all beside what's there, and then puts each in its place: what fails until then changes nothing. */
async function write(p: Plan): Promise<void> {
  const placed = p.files.map((f) => ({
    ...f,
    path: join(FOLDER, p.replaces.find((n) => sameName(n, f.name)) ?? f.name),
  }));
  const made: string[] = [];
  try {
    await system.mkdirs(FOLDER);
    for (const f of placed) {
      const path = `${f.path}.new`;
      made.push(path);
      await system.writeFile(path, f.bytes);
    }
    await system.sync();
    for (const f of placed) await system.rename(`${f.path}.new`, f.path);
    await system.sync();
  } catch (e) {
    for (const path of made) await system.unlink(path).catch(() => {});
    if (!(e instanceof FsError)) throw e;
    throw new InstallError(
      e.code === "EROFS"
        ? `Drivers go into ${FOLDER}, which can't be written.`
        : `The driver's files couldn't be copied.\n${e.message}`,
    );
  }
}

export type Installed = {
  /** The devices it's for that are there. */
  devices: Device[];
  /** Those of them that a driver of the kernel's own has, and keeps. */
  kept: Device[];
  /** Something of it only comes with the next start. */
  restart: boolean;
};

/** Puts the files in their place, and starts the driver for its devices; settles once that's done, or took long. */
export async function install(p: Plan): Promise<Installed> {
  if (p.files.length > 0) {
    await write(p);
    for (const f of p.files)
      print(`drivers: installed ${join(FOLDER, f.name)}`);
  }
  // (What was there already is registered: it's only tried again.)
  if (p.files.length === 0) bindDrivers();
  const matches = p.inf.drivers.flatMap((d) => d.matches);
  const devices = allDevices().filter((d) => suits(d, matches));
  // (Once a driver is loaded, it starts, and that may take a while too.)
  const late = timer(START);
  const none: NotTaken = { later: [], kept: [] };
  const not = await Promise.race([
    p.files.length > 0 ? addDrivers(p.inf) : none,
    late.done.then(() => none),
  ]);
  const seen = new Set<Promise<void>>();
  const started = async (): Promise<void> => {
    for (;;) {
      const more = devices
        .flatMap((d) => starting(d))
        .filter((r) => !seen.has(r));
      if (more.length === 0) return;
      for (const r of more) seen.add(r);
      await Promise.allSettled(more);
    }
  };
  await Promise.race([started(), late.done]);
  late.cancel();
  return {
    devices,
    kept: not?.kept ?? [],
    restart: not === null || not.later.length > 0,
  };
}
