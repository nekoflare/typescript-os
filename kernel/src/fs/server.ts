// The filesystem's calls: what its clients ask of it, each done at once and whole
// (or, where a driver has to wait, made again: agent.ts). Nothing here knows of agents.
//
// A path starts at `root` (if it's absolute) or `at`, which are vnodes' ids (0: the
// root directory's), and may be empty: `at` itself. Whom a call is for decides what's
// permitted: a client that's trusted says so each time, another one always asks for the
// same.
//
// A client may keep a vnode (a POSIX program's open file, or working directory): it's
// there until it's released, names or not. One that maps files gets their frames, which
// stay as they are until it says that it uses none of them any more, and is told when
// others change such a file.
import { fail } from "./errors";
import type { Frames } from "./frames";
import { DevFs, DiskFile } from "./devfs";
import { readMemory, writeMemory } from "./devices";
import { makeFileSystem } from "./driver";
import type { BlockDevice, Options } from "./driver";
import {
  OPEN_CREATE,
  OPEN_DIRECTORY,
  OPEN_EXCLUSIVE,
  OPEN_EXEC,
  OPEN_NOFOLLOW,
  OPEN_READ,
  OPEN_TRUNCATE,
  OPEN_WRITE,
  TIME_NOW,
  TIME_OMIT,
} from "./protocol";
import type {
  Device,
  DiskInfo,
  Entries,
  Listing,
  MountInfo,
  Notice,
  Opened,
  PackedStat,
  Space,
} from "./protocol";
import {
  MountTable,
  create,
  forCreation,
  isName,
  link,
  list,
  makeDirectories,
  mayAdd,
  parentOf,
  pathOf,
  rename,
  resolve,
  throughMounts,
  unlink,
  walk,
} from "./vfs";
import type { Walker } from "./vfs";
import {
  Directory,
  R_OK,
  RegularFile,
  S_IFBLK,
  S_IFCHR,
  S_IFDIR,
  S_IFIFO,
  S_IFLNK,
  S_IFMT,
  S_IFREG,
  S_IFSOCK,
  S_ISGID,
  S_ISUID,
  Symlink,
  W_OK,
  Wait,
  X_OK,
  now,
} from "./vnode";
import type { Credentials, FileSystem, Mount, Vnode } from "./vnode";

/** The most one call reads or writes. */
const IO_MAX = 1 << 20;
/** How long clients have to let go of files they still have mapped, though nobody uses them, as their filesystem is unmounted (ms). */
const LET_GO = 500;
const LOOK_AGAIN = 10;

export class Client {
  /** Vnodes it keeps, how many times. */
  readonly holds = new Map<number, number>();
  /** Files it has frames of. */
  readonly mapped = new Set<number>();
  /** What it watches, by its own numbers. */
  readonly watches = new Map<number, () => void>();

  constructor(
    /** Its number among those who have frames. */
    readonly id: number,
    /** Whom it asks for (null: whom it says). */
    readonly who: Credentials | null,
    /** It's told of what it watches, has mapped, or holds. */
    readonly tell: (n: Notice) => void,
  ) {}
}

/** A vnode as it goes to clients. */
export function pack(n: Vnode): PackedStat {
  return [
    n.id,
    n.ino,
    n.fs.dev,
    n.mode,
    n.nlink,
    n.uid,
    n.gid,
    n.rdev,
    n.size,
    n.atime,
    n.mtime,
    n.ctime,
    n.blocks,
  ];
}

export class FileServer {
  readonly mounts: MountTable;
  /** /dev, once it's there. */
  devfs: DevFs | null = null;
  /** Vnodes clients hold or have mapped, by their ids. */
  private readonly vnodes = new Map<number, Vnode>();
  private readonly clients: Client[] = [];
  private nextClient = 1;
  /** Which client has each frame (0: it's the filesystem's own). */
  private readonly lentTo: Uint8Array;

  constructor(
    root: FileSystem,
    readonly frames: Frames,
    private readonly on: {
      /** Finds what `mount` is told to mount. */
      device?: ((source: string) => BlockDevice | null) | undefined;
      /** The devices there are. */
      devices?: (() => Promise<Omit<Device, "mounted">[]>) | undefined;
      /** What the root is. */
      source?: string | undefined;
      /** What random bytes are from. */
      random?: ((out: Uint8Array) => void) | undefined;
    } = {},
  ) {
    this.mounts = new MountTable(root, on.source);
    this.lentTo = new Uint8Array(frames.total);
  }
  get root(): Directory {
    return this.mounts.root;
  }

  connect(who: Credentials | null, tell: (n: Notice) => void): Client {
    const c = new Client(this.nextClient++, who, tell);
    this.clients.push(c);
    return c;
  }
  /** It's gone, with all it had. */
  disconnect(c: Client): void {
    for (const stop of c.watches.values()) stop();
    c.watches.clear();
    for (const id of [...c.mapped]) this.unmap(c, id);
    for (const [id, n] of [...c.holds]) this.release(c, id, n);
    const back: number[] = [];
    for (let f = 0; f < this.lentTo.length; f++)
      if (this.lentTo[f] === c.id) back.push(f);
    this.give(c, Int32Array.from(back));
    this.clients.splice(this.clients.indexOf(c), 1);
  }

  // ------------------------------------------------------------ what's held

  private hold(c: Client, n: Vnode): void {
    n.hold();
    c.holds.set(n.id, (c.holds.get(n.id) ?? 0) + 1);
    this.vnodes.set(n.id, n);
  }
  private vnode(id: number): Vnode {
    return id === 0 ? this.root : (this.vnodes.get(id) ?? fail("ENOENT"));
  }
  private directory(id: number): Directory {
    const n = this.vnode(id);
    return n instanceof Directory ? n : fail("ENOTDIR");
  }
  private file(id: number): RegularFile {
    const n = this.vnode(id);
    return n instanceof RegularFile ? n : fail("EINVAL");
  }
  /** Whether anybody still speaks of it by its id. */
  private forget(n: Vnode): void {
    if (n.holds === 0 && !(n instanceof RegularFile && n.mapped > 0))
      this.vnodes.delete(n.id);
  }
  release(c: Client, id: number, count: number): void {
    const n = this.vnodes.get(id);
    const had = c.holds.get(id) ?? 0;
    const k = Math.min(had, count);
    if (n === undefined || k <= 0) return;
    if (k === had) c.holds.delete(id);
    else c.holds.set(id, had - k);
    n.release(k);
    this.forget(n);
  }
  /** It uses none of a file's frames any more. */
  unmap(c: Client, id: number): void {
    const n = this.vnodes.get(id);
    if (!c.mapped.delete(id) || !(n instanceof RegularFile)) return;
    n.removeMapping();
    this.forget(n);
  }
  /** A file changed, by `by`'s doing: the others that have it mapped are told. */
  private changed(by: Client, n: RegularFile): void {
    if (n.mapped > 0)
      for (const c of this.clients)
        if (c !== by && c.mapped.has(n.id))
          c.tell({ type: "changed", id: n.id });
  }
  /** What has lost its last name is said to who holds it or has it mapped (but the caller, to whom it's returned: 0 if it hasn't). */
  private gone(by: Client, n: Vnode | null): number {
    if (n === null || n.nlink > 0) return 0;
    for (const c of this.clients)
      if (c !== by && (c.holds.has(n.id) || c.mapped.has(n.id)))
        c.tell({ type: "gone", id: n.id });
    return by.holds.has(n.id) || by.mapped.has(n.id) ? n.id : 0;
  }

  // ------------------------------------------------------------ places

  private walker(root: number, who: Credentials): Walker {
    return { root: this.directory(root), who };
  }
  /** Where a path starts (`at` needn't be a directory, if it isn't needed). */
  private start(root: number, at: number, path: string): Directory {
    return path.charCodeAt(0) === 47
      ? this.directory(root)
      : this.directory(at);
  }
  /** What (at, path) names. */
  private place(
    root: number,
    at: number,
    path: string,
    who: Credentials,
    follow: boolean,
  ): Vnode {
    return path === ""
      ? this.vnode(at)
      : resolve(
          this.walker(root, who),
          this.start(root, at, path),
          path,
          follow,
        );
  }
  private writable(n: Vnode): void {
    if (n.fs.readOnly) fail("EROFS");
  }

  // ------------------------------------------------------------ opening

  /** Opens what a path names, as OPEN_* say; the caller then holds it. */
  open(
    c: Client,
    root: number,
    at: number,
    path: string,
    who: Credentials,
    flags: number,
    mode: number,
  ): Opened {
    const { node, made, where } = this.lookup(root, at, path, who, flags, mode);
    if (
      flags & OPEN_TRUNCATE &&
      !made &&
      node.type === S_IFREG &&
      node instanceof RegularFile
    ) {
      node.truncate(0);
      this.changed(c, node);
    }
    this.hold(c, node);
    return {
      stat: pack(node),
      path: where,
      made,
      version: node instanceof RegularFile ? node.version : 0,
      noSuid: node.fs.mount?.noSuid ?? false,
    };
  }
  private lookup(
    root: number,
    at: number,
    path: string,
    who: Credentials,
    flags: number,
    mode: number,
  ): { node: Vnode; made: boolean; where: string } {
    const making = (flags & OPEN_CREATE) !== 0;
    let node: Vnode | undefined;
    let where = "";
    let made = false;
    if (path === "") {
      node = this.vnode(at);
      if (node instanceof Directory) where = pathOf(node, this.directory(root));
    } else {
      const w = this.walker(root, who);
      const found = walk(
        w,
        this.start(root, at, path),
        path,
        !(flags & OPEN_NOFOLLOW) && !(making && flags & OPEN_EXCLUSIVE),
      );
      node = found.node;
      if (node === undefined) {
        if (!making) fail("ENOENT");
        if (found.name.endsWith("/")) fail("EISDIR");
        mayAdd(who, found.dir);
        node = create(
          found.dir,
          found.name,
          {
            type: S_IFREG,
            mode: mode & 0o7777,
            uid: who.uid,
            gid: groupIn(found.dir, who),
          },
          who,
        );
        made = true;
      }
      if (node instanceof Directory) where = pathOf(node, w.root);
      else {
        const d = pathOf(found.dir, w.root);
        where = `${d === "/" ? "" : d}/${found.name}`;
      }
    }
    if (made) return { node, made, where };
    if (making && flags & OPEN_EXCLUSIVE) fail("EEXIST");
    if (node instanceof Symlink) fail("ELOOP");
    if (
      (node.type === S_IFCHR || node.type === S_IFBLK) &&
      node.fs.mount?.noDev
    )
      fail("EACCES");
    if (node.type === S_IFBLK && !(node instanceof DiskFile)) fail("ENXIO");
    if (flags & OPEN_DIRECTORY && !(node instanceof Directory)) fail("ENOTDIR");
    if (flags & OPEN_EXEC) {
      node.check(who, X_OK);
      node.willRun();
    } else {
      if (node instanceof Directory && (flags & OPEN_WRITE || making))
        fail("EISDIR");
      node.check(
        who,
        (flags & OPEN_READ ? R_OK : 0) |
          (flags & (OPEN_WRITE | OPEN_TRUNCATE) ? W_OK : 0),
      );
      if (flags & (OPEN_WRITE | OPEN_TRUNCATE) && node.type !== S_IFCHR)
        this.writable(node);
      if (flags & OPEN_WRITE && node instanceof DiskFile)
        node.claim(this.mounts.mounts);
    }
    return { node, made, where };
  }

  // ------------------------------------------------------------ what's in what's held

  list(_c: Client, id: number): Listing {
    const d = this.directory(id);
    d.wasRead();
    const all = d.listing().filter((e) => isName(e.name));
    const covered = new Map<string, number>();
    for (const e of d.known())
      if (e.node instanceof Directory && e.node.mountedHere !== null)
        covered.set(e.name, throughMounts(e.node).ino);
    return {
      parent: parentOf(d).ino,
      portal: d.portal,
      names: all.map((e) => e.name),
      inos: all.map((e) => covered.get(e.name) ?? e.ino),
      types: all.map((e) => e.type),
    };
  }
  // (Data goes through the transfer area.)
  read(_c: Client, id: number, pos: number, length: number): number {
    const n = this.file(id);
    const done = n.read(this.frames.transfer(length), pos);
    n.wasRead();
    return done;
  }
  /** Writes at `pos`, or (-1) at the end: how much, and where it ends. */
  write(
    c: Client,
    id: number,
    pos: number,
    length: number,
    root: boolean,
  ): [number, number] {
    const n = this.file(id);
    const at = pos < 0 ? n.size : pos;
    const done = n.write(this.frames.transfer(length), at, root);
    this.changed(c, n);
    return [done, at + done];
  }
  /** Makes a file at least so long, with room for what it grows by. */
  allocate(c: Client, id: number, length: number): void {
    const n = this.file(id);
    if (length <= n.size) return;
    n.extend(length);
    this.changed(c, n);
  }
  pages(
    c: Client,
    id: number,
    first: number,
    count: number,
    root: boolean,
  ): { frames: Int32Array; version: number } {
    const n = this.file(id);
    const frames = n.pages(first, count, root);
    if (!c.mapped.has(id)) {
      c.mapped.add(id);
      n.addMapping();
    }
    return { frames, version: n.version };
  }
  /** A page is about to be written where it's mapped. */
  touched(c: Client, id: number, index: number): void {
    const n = this.file(id);
    n.touched(index);
    this.changed(c, n);
  }
  lend(c: Client, count: number, root: boolean): Int32Array {
    const out = this.frames.lend(count, root);
    if (
      out.length === 0 &&
      (this.frames.available > 0 || this.frames.arriving.size > 0)
    ) {
      const cleaned = this.frames.clean();
      if (cleaned !== null) throw new Wait(cleaned);
    }
    for (let i = 0; i < out.length; i++) this.lentTo[out[i]] = c.id;
    return out;
  }
  give(c: Client, frames: Int32Array): void {
    const mine = frames.filter((f) => this.lentTo[f] === c.id);
    for (let i = 0; i < mine.length; i++) this.lentTo[mine[i]] = 0;
    this.frames.giveAll(mine);
  }
  /** How big a disk's sectors are. */
  sectorSize(_c: Client, id: number): number {
    const n = this.vnode(id);
    return n instanceof DiskFile ? n.device.blockSize : fail("EINVAL");
  }
  /** The path of a directory that's held. */
  path(_c: Client, id: number, root: number): string {
    return pathOf(this.directory(id), this.directory(root));
  }

  // ------------------------------------------------------------ what's read and written by its path

  stat(
    _c: Client,
    root: number,
    at: number,
    path: string,
    who: Credentials,
    follow: boolean,
  ): PackedStat {
    return pack(this.place(root, at, path, who, follow));
  }
  /** Everything in a directory. */
  entries(
    _c: Client,
    root: number,
    at: number,
    path: string,
    who: Credentials,
  ): Entries {
    const d = this.place(root, at, path, who, true);
    if (!(d instanceof Directory)) return fail("ENOTDIR");
    d.check(who, R_OK | X_OK);
    const w = this.walker(root, who);
    const all = list(d);
    return {
      path: pathOf(d, w.root),
      names: all.map((e) => e.name),
      stats: all.map((e) => pack(throughMounts(e.node))),
      targets: all.map((e) => (e.node instanceof Symlink ? e.node.target : "")),
      // (What a link leads to; 0 where that's nothing.)
      leads: all.map((e) => {
        if (!(e.node instanceof Symlink)) return 0;
        try {
          return resolve(w, d, e.name).mode;
        } catch (x) {
          if (x instanceof Wait) throw x;
          return 0;
        }
      }),
    };
  }
  /** What a device of memory's gives. */
  private memory(n: Vnode, out: Uint8Array): Uint8Array {
    if (n.fs.mount?.noDev) fail("EACCES");
    const { random } = this.on;
    const got = readMemory(n.rdev, out, random ?? (() => fail("ENXIO")));
    return got === undefined ? fail("ENXIO") : out.subarray(0, got);
  }
  /** What's at `pos` in a file, and how long that is. */
  load(
    _c: Client,
    root: number,
    at: number,
    path: string,
    who: Credentials,
    pos: number,
    length: number,
  ): { data: Uint8Array; size: number } {
    const n = this.place(root, at, path, who, true);
    if (n instanceof Directory) fail("EISDIR");
    n.check(who, R_OK);
    if (n.type === S_IFCHR)
      return {
        data: this.memory(
          n,
          new Uint8Array(Math.max(0, Math.min(length, IO_MAX))),
        ),
        size: 0,
      };
    if (!(n instanceof RegularFile)) return fail("ENXIO");
    const data = new Uint8Array(
      Math.max(0, Math.min(length, IO_MAX, n.size - pos)),
    );
    const got = n.read(data, pos);
    n.wasRead();
    return {
      data: got < data.length ? data.slice(0, got) : data,
      size: n.size,
    };
  }
  /** Writes a file at `pos` (-1: at its end), opened as OPEN_* say: how much of it there was room for, so far. */
  save(
    c: Client,
    root: number,
    at: number,
    path: string,
    who: Credentials,
    pos: number,
    data: Uint8Array,
    flags: number,
    mode: number,
  ): number {
    const { node: n, made } = this.lookup(
      root,
      at,
      path,
      who,
      flags | OPEN_WRITE,
      mode,
    );
    if (n.type === S_IFCHR) {
      const took = writeMemory(n.rdev, data) ?? fail("ENXIO");
      return took < 0 ? fail("ENOSPC") : took;
    }
    if (!(n instanceof RegularFile)) return fail("ENXIO");
    // A file made here is all this call does (nothing's written): writing may wait, and the call that's made
    // again then would find it there (and fail, if it was to be made exclusively). The client writes next.
    if (made) {
      this.changed(c, n);
      return 0;
    }
    if (flags & OPEN_TRUNCATE && n.type === S_IFREG) n.truncate(0);
    const done = n.write(data, pos < 0 ? n.size : pos, who.uid === 0);
    this.changed(c, n);
    return done;
  }
  truncate(
    c: Client,
    root: number,
    at: number,
    path: string,
    who: Credentials,
    length: number,
  ): number {
    const n = this.place(root, at, path, who, true);
    if (path !== "") {
      if (n instanceof Directory) fail("EISDIR");
      n.check(who, W_OK);
      this.writable(n);
    }
    if (!(n instanceof RegularFile)) return fail("EINVAL");
    n.truncate(length);
    this.changed(c, n);
    return n.id;
  }
  readlink(
    _c: Client,
    root: number,
    at: number,
    path: string,
    who: Credentials,
  ): string {
    const n = this.place(root, at, path, who, false);
    return n instanceof Symlink ? n.target : fail("EINVAL");
  }
  realpath(
    _c: Client,
    root: number,
    at: number,
    path: string,
    who: Credentials,
  ): string {
    const w = this.walker(root, who);
    const found = walk(w, this.start(root, at, path), path, true);
    if (found.node === undefined) fail("ENOENT");
    if (found.node instanceof Directory) return pathOf(found.node, w.root);
    const d = pathOf(found.dir, w.root);
    return `${d === "/" ? "" : d}/${found.name}`;
  }

  // ------------------------------------------------------------ names

  mkdir(
    _c: Client,
    root: number,
    at: number,
    path: string,
    who: Credentials,
    mode: number,
  ): PackedStat {
    const { dir, name } = forCreation(
      this.walker(root, who),
      this.start(root, at, path),
      path,
      true,
    );
    return pack(
      create(
        dir,
        name,
        {
          type: S_IFDIR,
          mode: (mode & 0o1777) | (dir.mode & S_ISGID),
          uid: who.uid,
          gid: groupIn(dir, who),
        },
        who,
      ),
    );
  }
  /** That directory and those it's in, as far as they aren't there (who can't write everywhere finds them made). */
  mkdirs(
    _c: Client,
    _root: number,
    _at: number,
    path: string,
    who: Credentials,
    mode: number,
    uid: number,
    gid: number,
  ): PackedStat {
    if (who.uid !== 0) fail("EPERM");
    return pack(makeDirectories(this.root, path, mode, uid, gid));
  }
  /** Makes a file, a FIFO, a socket or a device, which the caller then holds (if it's to). */
  mknod(
    c: Client,
    root: number,
    at: number,
    path: string,
    who: Credentials,
    mode: number,
    rdev: number,
    hold: boolean,
  ): PackedStat {
    const type = mode & S_IFMT;
    if (
      type === S_IFCHR
        ? who.uid !== 0
        : type !== S_IFREG && type !== S_IFIFO && type !== S_IFSOCK
    )
      fail("EPERM");
    const { dir, name } = forCreation(
      this.walker(root, who),
      this.start(root, at, path),
      path,
    );
    const n = create(
      dir,
      name,
      { type, mode: mode & 0o7777, uid: who.uid, gid: groupIn(dir, who), rdev },
      who,
    );
    if (hold) this.hold(c, n);
    return pack(n);
  }
  symlink(
    _c: Client,
    root: number,
    at: number,
    path: string,
    who: Credentials,
    target: string,
  ): void {
    if (target === "") fail("ENOENT");
    if (target.length >= 4096) fail("ENAMETOOLONG");
    const { dir, name } = forCreation(
      this.walker(root, who),
      this.start(root, at, path),
      path,
    );
    create(
      dir,
      name,
      {
        type: S_IFLNK,
        mode: 0o777,
        uid: who.uid,
        gid: groupIn(dir, who),
        target,
      },
      who,
    );
  }
  link(
    _c: Client,
    root: number,
    at: number,
    path: string,
    who: Credentials,
    toAt: number,
    to: string,
    follow: boolean,
  ): void {
    const n = this.place(root, at, path, who, follow);
    const { dir, name } = forCreation(
      this.walker(root, who),
      this.start(root, toAt, to),
      to,
    );
    link(dir, name, n, who);
  }
  /** Takes a name away; the id of what's gone with it, if the caller has that. */
  unlink(
    c: Client,
    root: number,
    at: number,
    path: string,
    who: Credentials,
    directory: boolean,
  ): number {
    return this.gone(
      c,
      unlink(
        this.walker(root, who),
        this.start(root, at, path),
        path,
        directory,
      ),
    );
  }
  rename(
    c: Client,
    root: number,
    at: number,
    path: string,
    who: Credentials,
    toAt: number,
    to: string,
  ): number {
    return this.gone(
      c,
      rename(
        this.walker(root, who),
        this.start(root, at, path),
        path,
        this.start(root, toAt, to),
        to,
      ),
    );
  }

  // ------------------------------------------------------------ attributes

  chmod(
    _c: Client,
    root: number,
    at: number,
    path: string,
    who: Credentials,
    follow: boolean,
    mode: number,
  ): void {
    const n = this.place(root, at, path, who, follow);
    if (!n.owned(who)) fail("EPERM");
    this.writable(n);
    if (n instanceof Symlink) fail("EOPNOTSUPP");
    // (Only who's in a group makes programs that act for it.)
    if (
      who.uid !== 0 &&
      n.type === S_IFREG &&
      n.gid !== who.gid &&
      !who.groups.includes(n.gid)
    )
      mode &= ~S_ISGID;
    n.mode = (n.mode & S_IFMT) | (mode & 0o7777);
    this.attributesChanged(n);
  }
  chown(
    _c: Client,
    root: number,
    at: number,
    path: string,
    who: Credentials,
    follow: boolean,
    uid: number,
    gid: number,
  ): void {
    const n = this.place(root, at, path, who, follow);
    if (who.uid !== 0) {
      if (uid !== -1 && uid !== n.uid) fail("EPERM");
      if (
        gid !== -1 &&
        gid !== n.gid &&
        !(who.uid === n.uid && (gid === who.gid || who.groups.includes(gid)))
      )
        fail("EPERM");
    }
    this.writable(n);
    if (uid !== -1) n.uid = uid;
    if (gid !== -1) n.gid = gid;
    if (n.type === S_IFREG && n.mode & 0o111) n.mode &= ~(S_ISUID | S_ISGID);
    this.attributesChanged(n);
  }
  utimes(
    _c: Client,
    root: number,
    at: number,
    path: string,
    who: Credentials,
    follow: boolean,
    atime: number,
    mtime: number,
  ): void {
    const n = this.place(root, at, path, who, follow);
    const explicit = (v: number): boolean => v !== TIME_NOW && v !== TIME_OMIT;
    const changes = explicit(atime) || explicit(mtime) || atime !== mtime;
    if (!n.owned(who) && (changes || !n.allows(who, W_OK)))
      fail(changes ? "EPERM" : "EACCES");
    this.writable(n);
    const t = now();
    if (atime !== TIME_OMIT) n.atime = atime === TIME_NOW ? t : atime;
    if (mtime !== TIME_OMIT) n.mtime = mtime === TIME_NOW ? t : mtime;
    this.attributesChanged(n);
  }
  private attributesChanged(n: Vnode): void {
    n.ctime = now();
    n.saveAttributes();
    n.notify();
  }
  access(
    _c: Client,
    root: number,
    at: number,
    path: string,
    who: Credentials,
    follow: boolean,
    want: number,
  ): PackedStat {
    const n = this.place(root, at, path, who, follow);
    if (want !== 0) n.check(who, want);
    if (want & W_OK && n.type !== S_IFCHR) this.writable(n);
    return pack(n);
  }

  // ------------------------------------------------------------ filesystems

  space(
    _c: Client,
    root: number,
    at: number,
    path: string,
    who: Credentials,
  ): Space {
    const { fs } = this.place(root, at, path, who, true);
    return {
      dev: fs.dev,
      type: fs.type,
      readOnly: fs.readOnly,
      noSuid: fs.mount?.noSuid ?? false,
      ...fs.space(),
    };
  }
  mounted(_c: Client): MountInfo[] {
    return this.mounts.mounts.map((m) => ({
      path: this.mounts.path(m),
      type: m.fs.type,
      source: m.source,
      dev: m.fs.dev,
      readOnly: m.fs.readOnly,
      noSuid: m.noSuid,
      noDev: m.noDev,
      ...m.fs.space(),
    }));
  }
  /** Mounts a filesystem of that type on a directory. */
  mount(
    _c: Client,
    root: number,
    at: number,
    path: string,
    who: Credentials,
    type: string,
    source: string,
    options: Options,
  ): void {
    if (who.uid !== 0) fail("EPERM");
    const on = this.place(root, at, path, who, true);
    if (!(on instanceof Directory)) return fail("ENOTDIR");
    this.mountOn(on, type, source, options);
  }
  /** Where a disk is mounted (one that's gone, and had its name, isn't it). */
  private mountOf(source: string): Mount | undefined {
    return this.mounts.mounts.find((m) => m.source === source && !m.fs.over);
  }
  /** Mounts a filesystem of a type, on what `source` names (a disk; or nothing, for one in memory), on a directory. */
  mountOn(on: Directory, type: string, source: string, options: Options): void {
    const { ro, nosuid, nodev, ...own } = options;
    const device = this.on.device?.(source) ?? null;
    if (device !== null && !source.startsWith("/dev/"))
      source = `/dev/${source}`;
    if (device !== null && this.mountOf(source) !== undefined) fail("EBUSY");
    if (device !== null)
      this.devfs?.find(source.slice("/dev/".length))?.settle();
    const fs = makeFileSystem(type, device, own, this.frames);
    this.mounts.mount(fs, on, {
      source,
      readOnly: ro !== undefined,
      noSuid: nosuid !== undefined,
      noDev: nodev !== undefined,
    });
    on.notify();
    this.devicesChanged();
  }
  /** Unmounts what's mounted on a directory. */
  umount(
    c: Client,
    root: number,
    at: number,
    path: string,
    who: Credentials,
  ): void {
    if (who.uid !== 0) fail("EPERM");
    const n = this.place(root, at, path, who, true);
    if (!(n instanceof Directory)) return fail("EINVAL");
    const covered = n.fs.mount?.covered ?? null;
    if (n === n.fs.root && n.fs.held === 0) this.letGo(c, n.fs);
    this.mounts.unmount(n);
    this.tellGone(n.fs);
    covered?.notify();
    this.devicesChanged();
  }
  private readonly lettingGo = new WeakMap<
    FileSystem,
    { over: boolean; ready: Promise<void> }
  >();
  /**
   * Clients keep files mapped that nobody uses any more, in case somebody does again.
   * They're told to forget those of a filesystem, which is waited for a little: what's
   * mapped then is in use. (Who asks for that has forgotten its own.)
   */
  private letGo(by: Client, fs: FileSystem): void {
    const kept = (): boolean =>
      [...fs.mapped].some((f) => f.mapped > (by.mapped.has(f.id) ? 1 : 0));
    if (fs.over || !kept()) return;
    let asked = this.lettingGo.get(fs);
    if (asked?.over === true) return void this.lettingGo.delete(fs);
    if (asked === undefined) {
      const a = { over: false, ready: Promise.resolve() };
      a.ready = (async () => {
        this.tellGone(fs);
        for (let t = 0; t < LET_GO && kept(); t += LOOK_AGAIN)
          await new Promise<void>(
            (resolve) => void setTimeout(resolve, LOOK_AGAIN),
          );
        a.over = true;
      })();
      this.lettingGo.set(fs, (asked = a));
    }
    throw new Wait(asked.ready);
  }
  /** Who has files of a filesystem mapped is told that they're gone. */
  private tellGone(fs: FileSystem): void {
    for (const f of fs.mapped)
      for (const c of this.clients)
        if (c.mapped.has(f.id)) c.tell({ type: "gone", id: f.id });
  }
  /** Settles once everything's where it's kept. */
  async sync(_c: Client): Promise<void> {
    await Promise.all(this.mounts.mounts.map((m) => m.fs.sync()));
  }
  /** Settles once everything of the filesystem that (at, path) is on is where it's kept: what's wrong with others is no matter. */
  fsync(
    _c: Client,
    root: number,
    at: number,
    path: string,
    who: Credentials,
  ): Promise<void> {
    return this.place(root, at, path, who, true).fs.sync();
  }
  /** The power's about to go: everything's written, and nothing can be any more. What couldn't be, and why. */
  async end(_c: Client): Promise<string[]> {
    return (await this.mounts.finishAll()).map(
      ({ mount, error }) =>
        `${mount.source}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  // ------------------------------------------------------------ devices

  /** The disks and partitions there are, what's on them, and where that's mounted. */
  async devices(_c: Client): Promise<Device[]> {
    const all = (await this.on.devices?.()) ?? [];
    return all.map((d) => {
      const m = this.mountOf(`/dev/${d.name}`);
      return { ...d, mounted: m === undefined ? null : this.mounts.path(m) };
    });
  }
  /** These are the disks there are: /dev has them. What was mounted from one that's gone is unmounted by whoever did that, but isn't written any more. */
  setDisks(disks: readonly DiskInfo[]): void {
    for (const { fs } of this.mounts.mounts)
      if (fs.device?.gone === true) fs.abandon();
    this.devfs?.update(disks, (name) => this.on.device?.(name) ?? null);
    this.devicesChanged();
  }
  private readonly deviceWatchers = new Set<() => void>();
  /** There's another, or one less, or one was mounted or unmounted. */
  devicesChanged(): void {
    for (const w of [...this.deviceWatchers]) w();
  }
  /** Tells the caller, by `key`, when that's so. */
  watchDevices(c: Client, key: number): void {
    this.unwatch(c, key);
    const heard = (): void => c.tell({ type: "watch", key });
    this.deviceWatchers.add(heard);
    c.watches.set(key, () => void this.deviceWatchers.delete(heard));
  }

  // ------------------------------------------------------------ watching

  /** Tells the caller, by `key`, when something about what's there changes (and, of a directory, about what's in it). */
  watch(
    c: Client,
    root: number,
    at: number,
    path: string,
    who: Credentials,
    key: number,
  ): void {
    const n = this.place(root, at, path, who, true);
    n.check(who, R_OK);
    this.unwatch(c, key);
    const heard = (): void => c.tell({ type: "watch", key });
    (n.watchers ??= new Set()).add(heard);
    c.watches.set(key, () => {
      n.watchers?.delete(heard);
      if (n.watchers?.size === 0) n.watchers = null;
    });
  }
  unwatch(c: Client, key: number): void {
    c.watches.get(key)?.();
    c.watches.delete(key);
  }
}

/** Whose group something new in a directory is. */
const groupIn = (dir: Directory, who: Credentials): number =>
  dir.mode & S_ISGID ? dir.gid : who.gid;

/** The calls: those of clients who are trusted, and those of everybody (which take a place, and whom it's for, first). */
export type CallName = {
  [K in keyof FileServer]: FileServer[K] extends (
    c: Client,
    ...args: never[]
  ) => unknown
    ? K
    : never;
}[keyof FileServer];
const TRUSTED = [
  "release",
  "unmap",
  "open",
  "list",
  "read",
  "write",
  "allocate",
  "pages",
  "touched",
  "lend",
  "give",
  "path",
  "sectorSize",
  "end",
] as const;
const PLACES = [
  "stat",
  "entries",
  "load",
  "save",
  "truncate",
  "readlink",
  "realpath",
  "mkdir",
  "mkdirs",
  "mknod",
  "symlink",
  "link",
  "unlink",
  "rename",
  "chmod",
  "chown",
  "utimes",
  "access",
  "space",
  "fsync",
  "mount",
  "umount",
  "watch",
] as const;
const OTHERS = [
  "mounted",
  "sync",
  "unwatch",
  "devices",
  "watchDevices",
] as const;
const trusted = new Set<string>(TRUSTED);
const places = new Set<string>(PLACES);
const others = new Set<string>(OTHERS);

/** Makes a call of somebody's, checked. */
export function perform(
  s: FileServer,
  c: Client,
  name: string,
  args: unknown[],
): unknown {
  if (c.who !== null) {
    if (places.has(name)) {
      // Such a client has no vnodes: its paths start at the root; nor anybody else's rights.
      args = [0, 0, ...args.slice(2)];
      args[3] = c.who;
      if (name === "rename" || name === "link") args[4] = 0;
    } else if (!others.has(name)) fail("EPERM");
  } else if (!trusted.has(name) && !places.has(name) && !others.has(name))
    fail("EINVAL");
  return (s[name as keyof FileServer] as (...a: unknown[]) => unknown).call(
    s,
    c,
    ...args,
  );
}
