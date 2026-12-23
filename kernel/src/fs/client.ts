// Files, for the desktop and its apps: what they ask of the filesystem's agent
// (agent.ts), as promises. The desktop's agent says whom it asks for each time; an
// app's agent asks for who's logged on, whatever it says.
import { deserialize } from "@/clone";
import { onPeer, postPeer } from "@/globals";
import { FsError } from "./errors";
import type { Code } from "./errors";
import { basename, dirname, join, toBytes, toText } from "./names";
import {
  ATTACH,
  BLOCK,
  DETACH,
  NOTICE,
  OPEN_CREATE,
  OPEN_EXCLUSIVE,
  OPEN_TRUNCATE,
  REQUEST,
  RESPONSE,
  TIME_OMIT,
  unpack,
} from "./protocol";
import type {
  Device,
  Attach,
  MountInfo,
  Notice,
  Space,
  Stat,
} from "./protocol";
import type { Client, CallName, FileServer } from "./server";
import type { Credentials } from "./vnode";

const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;
const S_IFIFO = 0o010000;

/** Bytes read or written at once. */
const CHUNK = 256 * 1024;

type Args<K extends CallName> = FileServer[K] extends (
  c: Client,
  ...a: infer A
) => unknown
  ? A
  : never;
type Result<K extends CallName> = FileServer[K] extends (
  c: Client,
  ...a: never[]
) => infer R
  ? Awaited<R>
  : never;

// ------------------------------------------------------------ asking

/** The filesystem's agent. */
let agent = -1;
let nextId = 1;
const asked = new Map<
  number,
  { resolve(v: unknown): void; reject(e: unknown): void; path: string }
>();
const watches = new Map<number, () => void>();
/** Who answers the filesystem's agent's requests for disks' sectors (block/serve.ts). */
let blockServer: ((request: unknown) => void) | null = null;
export function serveBlocks(f: (request: unknown) => void): void {
  blockServer = f;
}

/** Files are that agent's from now on. */
export function connect(to: number): void {
  agent = to;
  onPeer((from, kind, data) => {
    if (from !== agent) return;
    if (kind === BLOCK) blockServer?.(deserialize(data));
    else if (kind === NOTICE) {
      const n = deserialize(data) as Notice;
      if (n.type === "watch") watches.get(n.key)?.();
    } else if (kind === RESPONSE) {
      const [id, how, a, b] = deserialize(data) as [
        number,
        string,
        unknown,
        unknown,
      ];
      const p = asked.get(id);
      asked.delete(id);
      if (how === "ok") p?.resolve(a);
      // (What's behind a portal is nobody's here.)
      else
        p?.reject(
          new FsError(
            how === "portal" ? "ENOENT" : (a as Code),
            p.path || String(b ?? ""),
          ),
        );
    }
  });
}
/** Its number, for others to ask it. */
export const filesAgent = (): number => agent;

/** (Who started the filesystem:) another agent may ask it, for `who` (null: for whom it says). */
export function attach(client: number, who: Credentials | null): void {
  postPeer(agent, ATTACH, { agent: client, who } satisfies Attach);
}
/** An agent is gone, with all it had. */
export function detach(client: number): void {
  if (agent >= 0) postPeer(agent, DETACH, client);
}

function call<K extends CallName>(
  path: string,
  name: K,
  ...args: Args<K>
): Promise<Result<K>> {
  return new Promise((resolve, reject) => {
    const id = nextId++;
    asked.set(id, { resolve: resolve as (v: unknown) => void, reject, path });
    if (postPeer(agent, REQUEST, [id, name, ...args])) return;
    asked.delete(id);
    reject(new FsError("EIO", path));
  });
}

// ------------------------------------------------------------ files

export const isDirectory = (mode: number): boolean =>
  (mode & S_IFMT) === S_IFDIR;
export const isFile = (mode: number): boolean => (mode & S_IFMT) === S_IFREG;
export const isLink = (mode: number): boolean => (mode & S_IFMT) === S_IFLNK;

/** An entry of a directory: a link has where it leads, and the mode of what's there (0: nothing). */
export type Entry = { name: string; stat: Stat; target: string; leads: number };
/** What it's of, seen through a link. */
export const modeOf = (e: Entry): number =>
  isLink(e.stat.mode) && e.leads !== 0 ? e.leads : e.stat.mode;

/** A copy or a removal under way: what's been done, and whether to go on. */
export type Job = {
  cancelled: boolean;
  /** Something is about to be done with that, or so many bytes of it were. */
  progress?(path: string, bytes: number): void;
  /** A file is there already. */
  conflict?(path: string): Promise<"replace" | "skip">;
};
export const newJob = (): Job => ({ cancelled: false });
function check(job: Job, path: string): void {
  if (job.cancelled) throw new FsError("ECANCELED", path);
}

/** The files there are, as somebody has them. */
export class Files {
  constructor(readonly who: Credentials) {}

  private at<K extends CallName>(
    name: K,
    path: string,
    ...rest: unknown[]
  ): Promise<Result<K>> {
    return call(
      path,
      name,
      ...([0, 0, toBytes(path), this.who, ...rest] as unknown as Args<K>),
    );
  }

  async stat(path: string, follow = true): Promise<Stat> {
    return unpack(await this.at("stat", path, follow));
  }
  /** What's there, or null. */
  async find(path: string, follow = true): Promise<Stat | null> {
    try {
      return await this.stat(path, follow);
    } catch (e) {
      if (e instanceof FsError && (e.code === "ENOENT" || e.code === "ENOTDIR"))
        return null;
      throw e;
    }
  }
  async access(path: string, want: number): Promise<boolean> {
    try {
      await this.at("access", path, true, want);
      return true;
    } catch (e) {
      if (e instanceof FsError) return false;
      throw e;
    }
  }
  /** What's in a directory. */
  async list(path: string): Promise<Entry[]> {
    const l = await this.at("entries", path);
    return l.names.map((n, i) => ({
      name: toText(n),
      stat: unpack(l.stats[i]),
      target: toText(l.targets[i]),
      leads: l.leads[i],
    }));
  }
  async realpath(path: string): Promise<string> {
    return toText(await this.at("realpath", path));
  }

  /** Some of what's in a file, and how long that is. */
  read(
    path: string,
    pos: number,
    length: number,
  ): Promise<{ data: Uint8Array; size: number }> {
    return this.at("load", path, pos, length);
  }
  async readFile(path: string, max = Infinity): Promise<Uint8Array> {
    const first = await this.read(path, 0, Math.min(max, CHUNK));
    const size = Math.min(max, first.size);
    if (first.data.length >= size) return first.data.subarray(0, size);
    let out = new Uint8Array(size);
    out.set(first.data);
    for (let pos = first.data.length; pos < out.length;) {
      const { data } = await this.read(
        path,
        pos,
        Math.min(CHUNK, out.length - pos),
      );
      if (data.length === 0) {
        out = out.slice(0, pos);
        break;
      }
      out.set(data, pos);
      pos += data.length;
    }
    return out;
  }
  async readText(path: string, max = Infinity): Promise<string> {
    return new TextDecoder().decode(await this.readFile(path, max));
  }
  /** Makes a file of that, or puts it in place of what's in it. */
  async writeFile(
    path: string,
    data: Uint8Array | string,
    options: { mode?: number; exclusive?: boolean; append?: boolean } = {},
  ): Promise<void> {
    const b = typeof data === "string" ? new TextEncoder().encode(data) : data;
    let flags =
      OPEN_CREATE |
      (options.exclusive ? OPEN_EXCLUSIVE : 0) |
      (options.append ? 0 : OPEN_TRUNCATE);
    for (let pos = 0; ;) {
      pos += await this.at(
        "save",
        path,
        options.append ? -1 : pos,
        b.slice(pos, pos + CHUNK),
        flags,
        options.mode ?? 0o644,
      );
      flags = 0;
      if (pos >= b.length) return;
    }
  }
  /** Writes into a file that's there, from `pos` on: how much was written. */
  write(path: string, pos: number, data: Uint8Array): Promise<number> {
    return this.at("save", path, pos, data, 0, 0o644);
  }
  async truncate(path: string, length: number): Promise<void> {
    await this.at("truncate", path, length);
  }

  async mkdir(path: string, mode = 0o755): Promise<void> {
    await this.at("mkdir", path, mode);
  }
  /** (Root's:) that directory and those it's in, as far as they aren't there. */
  async mkdirs(path: string, mode = 0o755, uid = 0, gid = 0): Promise<void> {
    await this.at("mkdirs", path, mode, uid, gid);
  }
  /** (Root's, but for FIFOs:) a FIFO, or a character device. */
  async mknod(path: string, mode: number, rdev = 0): Promise<void> {
    await this.at("mknod", path, mode, rdev, false);
  }
  async symlink(target: string, path: string): Promise<void> {
    await this.at("symlink", path, toBytes(target));
  }
  async readlink(path: string): Promise<string> {
    return toText(await this.at("readlink", path));
  }
  async link(path: string, to: string): Promise<void> {
    await this.at("link", path, 0, toBytes(to), false);
  }
  async unlink(path: string): Promise<void> {
    await this.at("unlink", path, false);
  }
  async rmdir(path: string): Promise<void> {
    await this.at("unlink", path, true);
  }
  /** Moves, in place of what's there. */
  async rename(path: string, to: string): Promise<void> {
    await this.at("rename", path, 0, toBytes(to));
  }
  async chmod(path: string, mode: number, follow = true): Promise<void> {
    await this.at("chmod", path, follow, mode);
  }
  async chown(
    path: string,
    uid: number,
    gid: number,
    follow = true,
  ): Promise<void> {
    await this.at("chown", path, follow, uid, gid);
  }
  async utimes(
    path: string,
    atime: number,
    mtime: number,
    follow = true,
  ): Promise<void> {
    await this.at("utimes", path, follow, atime, mtime);
  }

  space(path: string): Promise<Space> {
    return this.at("space", path);
  }
  async mounts(): Promise<MountInfo[]> {
    return (await call("", "mounted")).map((m) => ({
      ...m,
      path: toText(m.path),
      source: toText(m.source),
    }));
  }
  async mount(
    type: string,
    source: string,
    path: string,
    options: Record<string, string> = {},
  ): Promise<void> {
    await this.at("mount", path, type, toBytes(source), options);
  }
  async umount(path: string): Promise<void> {
    await this.at("umount", path);
  }
  async sync(): Promise<void> {
    await call("", "sync");
  }
  /** The same of the filesystem that's on alone. */
  async fsync(path: string): Promise<void> {
    await this.at("fsync", path);
  }
  /** The power's about to go: everything's written, and nothing can be any more. What couldn't be, and why. */
  end(): Promise<string[]> {
    return call("", "end");
  }
  /** The disks and partitions there are, and what's on them. */
  async devices(): Promise<Device[]> {
    return (await call("", "devices")).map((d) => ({
      ...d,
      label: toText(d.label),
      mounted: d.mounted === null ? null : toText(d.mounted),
    }));
  }
  /** Calls `f` when that changes, until the function it gives is called. */
  async watchDevices(f: () => void): Promise<() => void> {
    const key = nextId++;
    watches.set(key, f);
    await call("", "watchDevices", key);
    return () => {
      if (watches.delete(key)) void call("", "unwatch", key).catch(() => {});
    };
  }

  /** Calls `f` when something about what's there changes (and, of a directory, about what's in it), until the function it gives is called. */
  async watch(path: string, f: () => void): Promise<() => void> {
    const key = nextId++;
    watches.set(key, f);
    try {
      await this.at("watch", path, key);
    } catch (e) {
      watches.delete(key);
      throw e;
    }
    return () => {
      if (watches.delete(key)) void call("", "unwatch", key).catch(() => {});
    };
  }

  // ------------------------------------------------------------ whole trees

  /** How much there is in a file or a directory. */
  async measure(
    path: string,
    job: Job = newJob(),
  ): Promise<{ bytes: number; files: number; folders: number }> {
    const sum = { bytes: 0, files: 0, folders: 0 };
    const add = async (p: string, s: Stat): Promise<void> => {
      check(job, p);
      if (!isDirectory(s.mode)) {
        sum.files++;
        sum.bytes += s.size;
        return;
      }
      sum.folders++;
      let entries: Entry[];
      try {
        entries = await this.list(p);
      } catch (e) {
        // (What may not be looked into isn't counted.)
        if (e instanceof FsError && e.code === "EACCES") return;
        throw e;
      }
      for (const e of entries)
        if (e.stat.dev === s.dev) await add(join(p, e.name), e.stat);
    };
    await add(path, await this.stat(path, false));
    return sum;
  }
  /** Removes a file, or a directory with all in it. */
  async remove(path: string, job: Job = newJob()): Promise<void> {
    check(job, path);
    const s = await this.stat(path, false);
    if (isDirectory(s.mode)) {
      for (const e of await this.list(path))
        await this.remove(join(path, e.name), job);
      await this.rmdir(path);
    } else await this.unlink(path);
    job.progress?.(path, isFile(s.mode) ? s.size : 0);
  }
  /** Copies a file, or a directory with all in it (into what's in one that's there). */
  async copy(from: string, to: string, job: Job = newJob()): Promise<void> {
    check(job, from);
    const s = await this.stat(from, false);
    const old = await this.find(to, false);
    if (old !== null && old.id === s.id) throw new FsError("EEXIST", to);
    job.progress?.(from, 0);
    if (isDirectory(s.mode)) {
      if (`${to}/`.startsWith(`${from === "/" ? "" : from}/`))
        throw new FsError("EINVAL", to);
      if (old === null) await this.mkdir(to, 0o700);
      else if (!isDirectory(old.mode)) throw new FsError("ENOTDIR", to);
      for (const e of await this.list(from))
        await this.copy(join(from, e.name), join(to, e.name), job);
      if (old === null) await this.chmod(to, s.mode & 0o7777);
    } else {
      if (old !== null) {
        if (isDirectory(old.mode)) throw new FsError("EISDIR", to);
        if (job.conflict !== undefined && (await job.conflict(to)) === "skip")
          return;
        await this.unlink(to);
      }
      if (isLink(s.mode)) return this.symlink(await this.readlink(from), to);
      if ((s.mode & S_IFMT) === S_IFIFO)
        return this.mknod(to, S_IFIFO | (s.mode & 0o777));
      if (!isFile(s.mode)) throw new FsError("ENXIO", from);
      await this.copyFile(from, to, s.mode & 0o777, job);
    }
    await this.utimes(to, TIME_OMIT, s.mtime);
  }
  private async copyFile(
    from: string,
    to: string,
    mode: number,
    job: Job,
  ): Promise<void> {
    let flags = OPEN_CREATE | OPEN_EXCLUSIVE;
    for (let pos = 0; ;) {
      const { data, size } = await this.read(from, pos, CHUNK);
      for (let done = 0; ;) {
        done += await this.at(
          "save",
          to,
          pos + done,
          done === 0 ? data : data.slice(done),
          flags,
          mode | 0o200,
        );
        flags = 0;
        if (done >= data.length) break;
      }
      pos += data.length;
      job.progress?.(from, data.length);
      if (pos >= size || data.length === 0) break;
      if (!job.cancelled) continue;
      await this.unlink(to);
      throw new FsError("ECANCELED", from);
    }
    if (!(mode & 0o200)) await this.chmod(to, mode);
  }
  /** Moves, from one filesystem to another too. */
  async move(from: string, to: string, job: Job = newJob()): Promise<void> {
    if (job.conflict !== undefined && join("/", from) !== join("/", to)) {
      const old = await this.find(to, false);
      if (
        old !== null &&
        !isDirectory(old.mode) &&
        (await job.conflict(to)) === "skip"
      )
        return;
    }
    try {
      await this.rename(from, to);
    } catch (e) {
      if (!(e instanceof FsError) || e.code !== "EXDEV") throw e;
      await this.copy(from, to, {
        ...job,
        conflict: undefined,
        get cancelled() {
          return job.cancelled;
        },
      } as Job);
      await this.remove(from, job);
    }
  }
  /** A path in a directory that nothing's at: that name, or one like it. */
  async freeName(dir: string, name: string): Promise<string> {
    const dot = name.lastIndexOf(".");
    const [base, end] =
      dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
    for (let n = 1; ; n++) {
      const path = join(dir, n === 1 ? name : `${base} (${n})${end}`);
      if ((await this.find(path, false)) === null) return path;
    }
  }
}

export { FsError, basename, dirname, join };
