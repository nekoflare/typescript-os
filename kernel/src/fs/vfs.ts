// What's the same whatever the filesystem: paths, through links and mounts, and what
// changes directories, once permissions allow it.
import { FsError, fail } from "./errors";
import {
  Directory,
  Mount,
  ROOT,
  S_IFDIR,
  S_ISVTX,
  Symlink,
  W_OK,
  Wait,
  X_OK,
} from "./vnode";
import type { Credentials, FileSystem, New, Vnode } from "./vnode";

const PATH_MAX = 4096;
const LINKS_MAX = 40;
/** How long writing what's left to a filesystem may take as the power's about to go (ms). */
const END_PATIENCE = 20000;

// ------------------------------------------------------------ mounts

export type MountOptions = {
  source?: string | undefined;
  readOnly?: boolean;
  noSuid?: boolean;
  noDev?: boolean;
};

/** What's mounted, from the root filesystem on, oldest first. */
export class MountTable {
  readonly mounts: Mount[] = [];

  constructor(root: FileSystem, source?: string) {
    this.add(root, null, { source });
  }
  get root(): Directory {
    return this.mounts[0].fs.root;
  }
  private add(
    fs: FileSystem,
    covered: Directory | null,
    o: MountOptions,
  ): Mount {
    const m = new Mount(
      fs,
      covered,
      o.source ?? fs.type,
      o.readOnly,
      o.noSuid,
      o.noDev,
    );
    fs.mount = m;
    this.mounts.push(m);
    return m;
  }
  /** Mounts a filesystem on a directory (on top of what's mounted there, if something is). */
  mount(fs: FileSystem, on: Directory, options: MountOptions = {}): Mount {
    if (fs.mount !== null) fail("EBUSY");
    const top = throughMounts(on) as Directory;
    return (top.mountedHere = this.add(fs, top, options));
  }
  /** Takes away what's mounted on a directory, whose root is given. Nothing of it may be in use. */
  unmount(root: Directory): void {
    const m = root.fs.mount;
    if (m === null || root !== m.fs.root) return fail("EINVAL");
    const { problem } = m;
    m.problem = null;
    if (
      m.covered === null ||
      m.fs.held > 0 ||
      (m.fs.mapped.size > 0 && !m.fs.over) ||
      root.mountedHere !== null ||
      this.mounts.some((o) => o.covered?.fs === m.fs)
    ) {
      // (It goes on being used: it's finished anew when it's unmounted.)
      m.finished = false;
      fail("EBUSY");
    }
    // (What's written to it meanwhile is, too: nobody has anything of it open.)
    if (
      problem === null &&
      !m.fs.over &&
      (!m.finished || m.fs.pending || m.fs.device?.unflushed)
    )
      throw new Wait(this.finish(m).catch((e) => void (m.problem = e)));
    m.covered.mountedHere = null;
    this.mounts.splice(this.mounts.indexOf(m), 1);
    // (What can't be written any more is lost, but it's gone all the same.)
    m.fs.abandon();
    m.fs.mount = null;
    m.fs.unmounted();
    const lost = problem ?? m.fs.failure;
    if (lost !== null) throw lost;
  }
  /** Writes everything there is to write of a filesystem, which is as if it weren't mounted then. */
  private async finish(m: Mount): Promise<void> {
    do await m.fs.sync();
    while (m.fs.pending);
    if (!m.fs.over) await m.fs.finish?.();
    m.finished = !m.fs.pending;
  }
  /** The power's about to go: so it is with all of them, and none can be written any more. Those that couldn't be written, and why. */
  async finishAll(): Promise<{ mount: Mount; error: unknown }[]> {
    const failed: { mount: Mount; error: unknown }[] = [];
    const end = async (m: Mount): Promise<void> => {
      try {
        await m.fs.sync();
      } finally {
        m.ended = true;
      }
      await this.finish(m);
    };
    /** (A disk that doesn't answer is waited for so long, and no other's filesystem for it.) */
    const inTime = async (m: Mount): Promise<void> => {
      let late: ReturnType<typeof setTimeout> | null = null;
      try {
        await Promise.race([
          end(m),
          new Promise<never>((_, reject) => {
            // (The POSIX kernel's tests, which run without the rest, have no timers.)
            if (typeof setTimeout !== "function") return;
            late = setTimeout(
              () => reject(new Error("its disk doesn't answer")),
              END_PATIENCE,
            );
          }),
        ]);
      } catch (error) {
        failed.push({ mount: m, error });
      } finally {
        if (late !== null) clearTimeout(late);
      }
    };
    const [root, ...others] = [...this.mounts];
    await Promise.all(others.map(inTime));
    await inTime(root);
    return failed;
  }
  /** Where something's mounted. */
  path(m: Mount): string {
    return m.covered === null ? "/" : pathOf(m.covered, this.root);
  }
}

/** What's mounted whose root that is. */
const coveredBy = (d: Directory): Directory | null =>
  d.fs.root === d ? (d.fs.mount?.covered ?? null) : null;

/** The directory `..` of d leads to, out of a mount if d is its root. */
export function parentOf(d: Directory): Directory {
  for (let on = coveredBy(d); on !== null; on = coveredBy(d)) d = on;
  return d.parent;
}
/** What's really there: the top of what's mounted on a directory. */
export function throughMounts(n: Vnode): Vnode {
  while (n instanceof Directory && n.mountedHere !== null)
    n = n.mountedHere.fs.root;
  return n;
}
/** The absolute path of a directory, as seen from `root`. */
export function pathOf(d: Directory, root: Directory): string {
  let s = "";
  while (d !== root) {
    const on = coveredBy(d);
    if (on !== null) d = on;
    else if (d.parent === d) break;
    else {
      s = `/${d.name}${s}`;
      d = d.parent;
    }
  }
  return s === "" ? "/" : s;
}

// ------------------------------------------------------------ a directory's entries

/** A directory has that entry: who watches it hears of the node. */
function belongs(dir: Directory, name: string, node: Vnode): Vnode {
  if (node instanceof Directory) {
    // (A damaged disk may say so. Nobody would come to an end in there.)
    if (isIn(dir, node))
      throw new FsError("EIO", `directory ${node.ino} is in itself`);
    node.parent = dir;
    node.name = name;
  }
  node.parents.add(dir);
  return node;
}
/** Whether a directory is `node`, or in it (on the same filesystem). */
function isIn(dir: Directory, node: Directory): boolean {
  for (let d = dir; ; d = d.parent) {
    if (d === node) return true;
    if (d.parent === d) return false;
  }
}
export function find(dir: Directory, name: string): Vnode | undefined {
  const node = dir.find(name);
  return node === undefined ? undefined : belongs(dir, name, node);
}
/** Whether something can be called that. A damaged disk, or another computer, may say what can't be: put after a directory's path, it would lead elsewhere. */
export const isName = (name: string): boolean =>
  name !== "" && name !== "." && name !== ".." && !name.includes("/");
export function list(dir: Directory): { name: string; node: Vnode }[] {
  return dir.list().filter((e) => {
    if (!isName(e.name)) return false;
    // (What would be an error by itself is just not there.)
    if (e.node instanceof Directory && isIn(dir, e.node)) return false;
    belongs(dir, e.name, e.node);
    return true;
  });
}
function changed(dir: Directory): void {
  dir.saveAttributes();
  dir.notify();
}
export function create(
  dir: Directory,
  name: string,
  what: New,
  who: Credentials,
): Vnode {
  const node = belongs(dir, name, dir.create(name, what, who));
  changed(dir);
  return node;
}
export function link(
  dir: Directory,
  name: string,
  node: Vnode,
  who: Credentials,
): void {
  if (node instanceof Directory) fail("EPERM");
  if (node.fs !== dir.fs) fail("EXDEV");
  dir.link(name, node, who);
  belongs(dir, name, node);
  changed(dir);
}
/** Takes `node` out of `dir`, where it's `name`. */
export function take(dir: Directory, name: string, node: Vnode): void {
  dir.unlink(name, node);
  node.parents.delete(dir);
  node.saveAttributes();
  changed(dir);
  node.released();
}

// ------------------------------------------------------------ paths

/** The walk came to a directory whose entries are the client's to know: which, and the rest of the path there. */
export class AtPortal {
  constructor(
    readonly portal: string,
    readonly rest: string,
  ) {}
}

/** A path's last step: the directory it's in, its name there (with a slash after it if the path had one), and what's there. */
export type Found = { dir: Directory; name: string; node: Vnode | undefined };

export type Walker = { root: Directory; who: Credentials };

/** Walks a path from `at`; its last component is followed if it's a link and `follow`. */
export function walk(
  w: Walker,
  at: Directory,
  path: string,
  follow: boolean,
): Found {
  if (path === "") fail("ENOENT");
  if (path.length >= PATH_MAX) fail("ENAMETOOLONG");
  let dir = path.charCodeAt(0) === 47 ? w.root : at;
  let parts = path.split("/").filter((p) => p !== "" && p !== ".");
  let mustBeDir = path.endsWith("/") || path.endsWith("/.") || path === ".";
  let links = 0;
  for (let i = 0; ;) {
    if (i === parts.length) return { dir: parentOf(dir), name: ".", node: dir };
    const name = parts[i++];
    const last = i === parts.length;
    dir.check(w.who, X_OK);
    if (name.length > dir.fs.nameMax) fail("ENAMETOOLONG");
    let node: Vnode | undefined;
    if (name === "..") node = dir === w.root ? dir : parentOf(dir);
    else if (dir.portal !== null)
      throw new AtPortal(
        dir.portal,
        parts.slice(i - 1).join("/") + (mustBeDir ? "/" : ""),
      );
    else node = find(dir, name);
    if (node === undefined) {
      if (!last) fail("ENOENT");
      return { dir, name: mustBeDir ? name + "/" : name, node: undefined };
    }
    node = throughMounts(node);
    if (node instanceof Symlink && (!last || follow || mustBeDir)) {
      if (++links > LINKS_MAX) fail("ELOOP");
      const to = node.target;
      if (to === "") fail("ENOENT");
      if (to.charCodeAt(0) === 47) dir = w.root;
      if (last && to.endsWith("/")) mustBeDir = true;
      parts = [
        ...to.split("/").filter((p) => p !== "" && p !== "."),
        ...parts.slice(i),
      ];
      i = 0;
      continue;
    }
    if (last) {
      if (mustBeDir && !(node instanceof Directory)) fail("ENOTDIR");
      if (node instanceof Directory && name === "..")
        return { dir: parentOf(node), name: "..", node };
      return { dir, name, node };
    }
    if (!(node instanceof Directory)) fail("ENOTDIR");
    dir = node;
  }
}

/** The node a path names. */
export function resolve(
  w: Walker,
  at: Directory,
  path: string,
  follow = true,
): Vnode {
  return walk(w, at, path, follow).node ?? fail("ENOENT");
}

/** Where a new entry goes: throws if there's one already, or nothing may be added. */
export function forCreation(
  w: Walker,
  at: Directory,
  path: string,
  directory = false,
): { dir: Directory; name: string } {
  const f = walk(w, at, path, false);
  if (f.node !== undefined) fail("EEXIST");
  let name = f.name;
  if (name.endsWith("/")) {
    if (!directory) fail("ENOENT");
    name = name.slice(0, -1);
  }
  mayAdd(w.who, f.dir);
  return { dir: f.dir, name };
}
export function mayAdd(who: Credentials, dir: Directory): void {
  if (dir.fs.readOnly) fail("EROFS");
  if (dir.nlink === 0) fail("ENOENT");
  dir.check(who, W_OK | X_OK);
}
/** Whether `who` may remove or rename `node` in `dir`. */
export function checkRemoval(
  who: Credentials,
  dir: Directory,
  node: Vnode,
): void {
  if (dir.fs.readOnly) fail("EROFS");
  dir.check(who, W_OK | X_OK);
  if (
    dir.mode & S_ISVTX &&
    who.uid !== 0 &&
    who.uid !== node.uid &&
    who.uid !== dir.uid
  )
    fail("EPERM");
}

/** Takes an entry away: what was there. */
export function unlink(
  w: Walker,
  at: Directory,
  path: string,
  directory: boolean,
): Vnode {
  const f = walk(w, at, path, false);
  if (f.node === undefined) fail("ENOENT");
  if (f.name === "." || f.name === "..")
    fail(f.name === "." ? "EINVAL" : "ENOTEMPTY");
  const node = find(f.dir, f.name)!;
  checkRemoval(w.who, f.dir, node);
  if (directory) {
    if (!(node instanceof Directory)) fail("ENOTDIR");
    if (node.mountedHere !== null) fail("EBUSY");
    if (!node.isEmpty()) fail("ENOTEMPTY");
  } else {
    if (node instanceof Directory) fail("EPERM");
    if (path.endsWith("/")) fail("ENOTDIR");
  }
  take(f.dir, f.name, node);
  return node;
}

/** Moves what a path names: what that replaced, if anything. */
export function rename(
  w: Walker,
  fromAt: Directory,
  from: string,
  toAt: Directory,
  to: string,
): Vnode | null {
  const a = walk(w, fromAt, from, false);
  const b = walk(w, toAt, to, false);
  if (a.node === undefined) fail("ENOENT");
  if (a.name === "." || a.name === ".." || b.name === "." || b.name === "..")
    fail("EBUSY");
  const node = find(a.dir, a.name)!;
  const toName = b.name.endsWith("/") ? b.name.slice(0, -1) : b.name;
  if (b.name !== toName && !(node instanceof Directory)) fail("ENOTDIR");
  if (a.dir.fs !== b.dir.fs) fail("EXDEV");
  checkRemoval(w.who, a.dir, node);
  mayAdd(w.who, b.dir);
  let old = find(b.dir, toName);
  if (old === node) {
    if (a.dir !== b.dir || !a.dir.respells(node, toName)) return null;
    old = undefined;
  }
  if (old !== undefined) {
    checkRemoval(w.who, b.dir, old);
    if (node instanceof Directory) {
      if (!(old instanceof Directory)) fail("ENOTDIR");
      if (old.mountedHere !== null) fail("EBUSY");
      if (!old.isEmpty()) fail("ENOTEMPTY");
    } else if (old instanceof Directory) fail("EISDIR");
  }
  // A directory can't go into itself.
  if (node instanceof Directory) {
    if (node.mountedHere !== null) fail("EBUSY");
    if (isIn(b.dir, node)) fail("EINVAL");
  }
  a.dir.move(a.name, node, b.dir, toName, old);
  node.parents.delete(a.dir);
  belongs(b.dir, toName, node);
  node.saveAttributes();
  changed(a.dir);
  if (b.dir !== a.dir) changed(b.dir);
  if (old !== undefined) {
    old.parents.delete(b.dir);
    old.released();
  }
  return old ?? null;
}

/** A directory with that path, made where it isn't there: those it's in root's, it somebody's. */
export function makeDirectories(
  root: Directory,
  path: string,
  mode = 0o755,
  uid = 0,
  gid = 0,
): Directory {
  const who = ROOT;
  let dir = root;
  const parts = path.split("/").filter((p) => p !== "");
  parts.forEach((name, i) => {
    let n = find(dir, name);
    if (n === undefined) {
      const its = i === parts.length - 1;
      n = create(
        dir,
        name,
        {
          type: S_IFDIR,
          mode: its ? mode : 0o755,
          uid: its ? uid : 0,
          gid: its ? gid : 0,
        },
        who,
      );
    }
    n = throughMounts(
      n instanceof Symlink ? resolve({ root, who }, dir, name) : n,
    );
    dir = n instanceof Directory ? n : fail("ENOTDIR");
  });
  return dir;
}
