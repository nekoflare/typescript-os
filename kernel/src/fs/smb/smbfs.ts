// smbfs: a share of another computer's, over SMB1 (net/smb/client.ts), as a filesystem.
// Mounted with the options ip (the server's address), server (its NetBIOS name), share,
// ours (our NetBIOS name), and uid, gid, fmask and dmask as FAT's: files there have no
// owners we know, so they're all the mount's, with the permissions the masks leave
// (and none to write where the server says a file is read-only).
//
// A file's pages are kept as a disk's are (block.ts's BlockFile): its "device" is the
// file itself, a byte at a time, read and written over the network, through a FID that's
// opened when it's first needed (and again after a connection was lost). What another
// computer changes is seen when a directory's listing is looked at again (it's believed
// for LISTING_FRESH): a file whose size or time changed there, that has nothing of ours
// to write, is read anew.
//
// The driver's methods are synchronous, as vnode.ts says: what takes a request throws a
// Wait for it, and the call, made again, takes the result (Ops), which is kept for a
// little while only.
import type { BlockDevice, Options } from "@/fs/driver";
import { registerDriver } from "@/fs/driver";
import { FsError, fail } from "@/fs/errors";
import type { Code } from "@/fs/errors";
import { PAGE } from "@/fs/frames";
import type { Frames } from "@/fs/frames";
import { toBytes, toText } from "@/fs/names";
import { BlockFile } from "@/fs/block";
import type { Extent } from "@/fs/block";
import { Directory, FileSystem, S_IFDIR, S_IFREG, Wait, now } from "@/fs/vnode";
import type { Credentials, Entry, New, Vnode } from "@/fs/vnode";
import { SmbError, Tree } from "@/net/smb/client";
import type { Connect, Info } from "@/net/smb/client";

/** How connections are made: the filesystem's agent says (./net.ts), where there's a network. */
let connect: Connect = () => Promise.reject(new Error("There's no network"));
export function useNetwork(c: Connect): void {
  connect = c;
}

/** How long a directory's listing is believed (ms). */
const LISTING_FRESH = 2000;
/** How long a request's result waits for the call that made it to be made again (ms). */
const OP_KEPT = 5000;
/** Files kept open on the server at once. */
const OPEN_MAX = 64;
/** A time that's off by less than this from the server's isn't news (ms). */
const TIME_SLACK = 5000;
/** How often the share's size is asked for (ms). */
const SPACE_FRESH = 30000;
const ATTR_READONLY = 0x01;

/** An SMB error as the filesystem says it. */
function codeOf(e: unknown): Code {
  if (e instanceof FsError) return e.code;
  if (!(e instanceof SmbError)) return "EIO";
  switch (e.status >>> 0) {
    case 0xc0000034:
    case 0xc000000f:
    case 0xc000003a:
    case 0xc00000cc:
    case 0xc0000056:
      return "ENOENT";
    case 0xc0000022:
    case 0xc000006d:
    case 0xc0000121:
      return "EACCES";
    case 0xc0000035:
      return "EEXIST";
    case 0xc0000101:
      return "ENOTEMPTY";
    case 0xc000007f:
      return "ENOSPC";
    case 0xc00000a2:
      return "EROFS";
    case 0xc0000043:
      return "EBUSY";
    case 0xc0000103:
      return "ENOTDIR";
    case 0xc00000ba:
      return "EISDIR";
    case 0xc0000033:
    case 0xc000000d:
      return "EINVAL";
    case 0xc0000106:
      return "ENAMETOOLONG";
    case 0xc00000bb:
    case 0xc0000002:
    case 0x00160002:
      return "EOPNOTSUPP";
    default:
      return "EIO";
  }
}

/** A name of ours (bytes) as SMB has it, refused if Windows wouldn't take it. */
function smbName(name: string): string {
  const text = toText(name);
  if (text.length > 255) fail("ENAMETOOLONG");
  if (
    /[\\/:*?"<>|\x00-\x1f]/.test(text) ||
    text.endsWith(" ") ||
    text.endsWith(".")
  )
    fail("EINVAL");
  return text;
}

type Op = {
  done: boolean;
  value?: unknown;
  error?: unknown;
  at: number;
  ready: Promise<void>;
};

export class SmbFs extends FileSystem {
  readonly root: SmbDir;
  private readonly ops = new Map<string, Op>();
  /** Files whose FIDs are open, the least recently used first. */
  readonly open = new Map<SmbFile, true>();
  /** Nodes whose attributes were changed here. */
  readonly dirtyAttributes = new Set<SmbDir | SmbFile>();
  private room: { total: number; free: number; at: number } | null = null;
  private roomComing: Promise<void> | null = null;

  constructor(
    readonly tree: Tree,
    rootInfo: Info,
    frames: Frames,
    readonly owner: { uid: number; gid: number; fmask: number; dmask: number },
  ) {
    super("smbfs", frames);
    this.root = new SmbDir(this, null, "", rootInfo);
  }

  override get label(): string {
    return this.tree.share;
  }

  /**
   * What a request comes to, the call being made again: the first time it's started (and
   * waited for), the next its result is taken (or what it failed with thrown).
   */
  once<T>(key: string, start: () => Promise<T>): T {
    const t = Date.now();
    for (const [k, o] of this.ops)
      if (o.done && t - o.at > OP_KEPT) this.ops.delete(k);
    const o = this.ops.get(key);
    if (o === undefined) {
      const op: Op = { done: false, at: t, ready: Promise.resolve() };
      op.ready = start().then(
        (v) => {
          op.done = true;
          op.value = v;
          op.at = Date.now();
        },
        (e: unknown) => {
          op.done = true;
          op.error = e;
          op.at = Date.now();
        },
      );
      this.ops.set(key, op);
      throw new Wait(op.ready);
    }
    if (!o.done) throw new Wait(o.ready);
    this.ops.delete(key);
    if (o.error !== undefined) fail(codeOf(o.error));
    return o.value as T;
  }

  /** The mode a file of the server's has here. */
  modeOf(directory: boolean, attributes: number): number {
    let mode = 0o777 & ~(directory ? this.owner.dmask : this.owner.fmask);
    if (!directory && attributes & ATTR_READONLY) mode &= ~0o222;
    return (directory ? S_IFDIR : S_IFREG) | mode;
  }

  /** A FID was opened: the oldest that nobody's using is closed if there are too many. */
  opened(f: SmbFile): void {
    this.open.delete(f);
    this.open.set(f, true);
    if (this.open.size <= OPEN_MAX) return;
    for (const old of this.open.keys()) {
      if (this.open.size <= OPEN_MAX) break;
      if (old !== f && old.closable) void old.closeHandle();
    }
  }
  /** Closes the FIDs of what's at or under a path (before it's renamed or removed). */
  async closeUnder(path: string): Promise<void> {
    await Promise.all(
      [...this.open.keys()]
        .filter((f) => f.path === path || f.path.startsWith(`${path}\\`))
        .map((f) =>
          f
            .writeBack()
            .catch(() => {})
            .then(() => f.closeHandle()),
        ),
    );
  }

  override space(): ReturnType<FileSystem["space"]> {
    const r = this.room;
    if (r === null || Date.now() - r.at > SPACE_FRESH) {
      this.roomComing ??= this.tree.space().then(
        (s) => {
          this.room = { ...s, at: Date.now() };
          this.roomComing = null;
        },
        () => {
          this.room = { total: 0, free: 0, at: Date.now() };
          this.roomComing = null;
        },
      );
      if (r === null) throw new Wait(this.roomComing);
    }
    const total = Math.floor(r!.total / PAGE);
    const free = Math.floor(r!.free / PAGE);
    return { total, free, available: free, files: 0, filesFree: 0 };
  }

  override get unsynced(): boolean {
    return super.unsynced || this.dirtyAttributes.size > 0;
  }
  /** What was changed of nodes' attributes (times, whether they can be written) goes to the server. */
  protected override async flush(): Promise<void> {
    const todo = [...this.dirtyAttributes];
    this.dirtyAttributes.clear();
    let failed: unknown = null;
    for (const n of todo) {
      if (n.gone) continue;
      try {
        await n.pushAttributes();
      } catch (e) {
        failed ??= e;
      }
    }
    if (failed !== null) throw new FsError(codeOf(failed));
  }
  override async finish(): Promise<void> {
    await Promise.all([...this.open.keys()].map((f) => f.closeHandle()));
  }
  override unmounted(): void {
    this.tree.close();
  }
}

/** What's common to files and directories here: where they are, and what the server said of them. */
interface Remote {
  home: SmbDir | null;
  smbName: string;
  gone: boolean;
  /** What the server said last of its size, time and attributes. */
  remote: Info;
  readonly path: string;
  observe(info: Info): void;
  pushAttributes(): Promise<void>;
}
/** A node's path on the server: `\a\b` (the root's is ""). */
const pathOf = (home: SmbDir | null, name: string): string =>
  home === null ? "" : `${home.path}\\${name}`;

function setTimes(n: Vnode, info: Info): void {
  if (info.mtime !== 0) n.mtime = info.mtime;
  if (info.atime !== 0) n.atime = info.atime;
  n.ctime = info.ctime !== 0 ? info.ctime : n.mtime;
}
/** Whether a node's attributes here are other than the server's: what's to be set. */
function attributeChanges(n: Vnode & Remote): {
  mtime: number | null;
  atime: number | null;
  readOnly: boolean | null;
} {
  const off = (a: number, b: number): boolean =>
    a !== 0 && Math.abs(a - b) > TIME_SLACK;
  const dir = n instanceof Directory;
  const readOnly = !(n.mode & 0o200);
  const wasReadOnly = (n.remote.attributes & ATTR_READONLY) !== 0;
  return {
    mtime: off(n.mtime, n.remote.mtime) ? n.mtime : null,
    atime: off(n.atime, n.remote.atime) ? n.atime : null,
    readOnly: !dir && readOnly !== wasReadOnly ? readOnly : null,
  };
}

export class SmbDir extends Directory implements Remote {
  private children: Map<string, SmbDir | SmbFile> | null = null;
  private listedAt = -Infinity;
  private fetching: Promise<void> | null = null;
  private failure: unknown = null;
  gone = false;

  constructor(
    readonly smb: SmbFs,
    public home: SmbDir | null,
    public smbName: string,
    public remote: Info,
  ) {
    super(
      smb,
      smb.modeOf(true, remote.attributes),
      smb.owner.uid,
      smb.owner.gid,
    );
    this.nlink = 2;
    setTimes(this, remote);
  }
  get path(): string {
    return pathOf(this.home, this.smbName);
  }
  override get size(): number {
    return 4096;
  }

  /** Its entries, listed again if what was listed is old. */
  private entries(): Map<string, SmbDir | SmbFile> {
    if (this.failure !== null) {
      const e = this.failure;
      this.failure = null;
      fail(codeOf(e));
    }
    if (this.children !== null && Date.now() - this.listedAt < LISTING_FRESH)
      return this.children;
    if (this.fetching === null) {
      const p = this.smb.tree.list(this.path).then(
        (infos) => this.merge(infos),
        (e: unknown) => {
          this.failure = e;
        },
      );
      this.fetching = p.finally(() => {
        this.fetching = null;
      });
    }
    // (What was listed before is good enough meanwhile for a walk; not for a listing.)
    throw new Wait(this.fetching);
  }
  private merge(infos: Info[]): void {
    const old = this.children ?? new Map<string, SmbDir | SmbFile>();
    const now = new Map<string, SmbDir | SmbFile>();
    for (const info of infos) {
      const name = toBytes(info.name);
      let n = old.get(name);
      if (n !== undefined && n instanceof SmbDir !== info.directory) {
        this.forget(n);
        n = undefined;
      }
      if (n === undefined)
        n = info.directory
          ? new SmbDir(this.smb, this, info.name, info)
          : new SmbFile(this.smb, this, info.name, info);
      else n.observe(info);
      now.set(name, n);
    }
    for (const [name, n] of old) if (!now.has(name)) this.forget(n);
    this.children = now;
    this.listedAt = Date.now();
    this.notify();
  }
  /** Something isn't there any more. */
  private forget(n: SmbDir | SmbFile): void {
    n.gone = true;
    n.nlink = 0;
    n.parents.delete(this);
    if (n instanceof SmbFile) void n.closeHandle();
    n.released();
  }

  observe(info: Info): void {
    this.remote = info;
    if (this.smb.dirtyAttributes.has(this)) return;
    setTimes(this, info);
  }
  override saveAttributes(): void {
    if (this.home !== null) this.smb.dirtyAttributes.add(this);
  }
  async pushAttributes(): Promise<void> {
    const c = attributeChanges(this);
    if (c.mtime === null && c.atime === null) return;
    await this.smb.tree.setInfo(this.path, c.mtime, c.atime, null, true);
    this.remote = {
      ...this.remote,
      mtime: c.mtime ?? this.remote.mtime,
      atime: c.atime ?? this.remote.atime,
    };
  }

  find(name: string): Vnode | undefined {
    return this.entries().get(name);
  }
  list(): Entry[] {
    return [...this.entries()].map(([name, node]) => ({ name, node }));
  }
  override known(): Entry[] {
    return [...(this.children ?? [])].map(([name, node]) => ({ name, node }));
  }
  isEmpty(): boolean {
    return this.entries().size === 0;
  }

  create(name: string, what: New, _who: Credentials): Vnode {
    const text = smbName(name);
    const path = `${this.path}\\${text}`;
    const children = this.entries();
    if (what.type === S_IFDIR) {
      const info = this.smb.once(`mkdir ${path}`, async () => {
        await this.smb.tree.mkdir(path);
        return this.smb.tree.stat(path);
      });
      const d = new SmbDir(this.smb, this, text, info);
      children.set(name, d);
      return d;
    }
    if (what.type !== S_IFREG) fail("EPERM");
    const made = this.smb.once(`create ${path}`, async () => {
      const r = await this.smb.tree.open(path, { write: true, create: true });
      if (what.contents !== undefined && what.contents.length > 0)
        await this.smb.tree.write(r.fid, r.generation, 0, what.contents);
      if (!(what.mode & 0o200))
        await this.smb.tree
          .setInfo(path, null, null, true, false)
          .catch(() => {});
      return {
        ...r,
        info: {
          ...r.info,
          size: what.contents?.length ?? 0,
          attributes:
            r.info.attributes | (what.mode & 0o200 ? 0 : ATTR_READONLY),
        },
      };
    });
    const f = new SmbFile(this.smb, this, text, made.info);
    f.adopt(made.fid, made.generation);
    children.set(name, f);
    return f;
  }
  link(_name: string, _node: Vnode, _who: Credentials): void {
    fail("EPERM");
  }
  unlink(name: string, node: Vnode): void {
    const n = node as SmbDir | SmbFile;
    const path = n.path;
    const children = this.entries();
    this.smb.once(`unlink ${path}`, async () => {
      if (n instanceof SmbFile) await n.closeHandle();
      await this.smb.tree.remove(path, n instanceof SmbDir);
    });
    children.delete(name);
    n.gone = true;
    n.nlink = 0;
    this.mtime = this.ctime = now();
  }
  move(
    name: string,
    node: Vnode,
    to: Directory,
    toName: string,
    old: Vnode | undefined,
  ): void {
    const n = node as SmbDir | SmbFile;
    const there = to as SmbDir;
    const toText = smbName(toName);
    const from = n.path;
    const dest = `${there.path}\\${toText}`;
    const children = this.entries();
    const theirs = there.entries();
    this.smb.once(`move ${from} ${dest}`, async () => {
      await this.smb.closeUnder(from);
      if (old !== undefined) {
        const o = old as SmbDir | SmbFile;
        if (o instanceof SmbFile) await o.closeHandle();
        await this.smb.tree.remove(o.path, o instanceof SmbDir);
      }
      await this.smb.tree.rename(from, dest);
    });
    if (old !== undefined) {
      const o = old as SmbDir | SmbFile;
      theirs.delete(toName);
      o.gone = true;
      o.nlink = 0;
    }
    children.delete(name);
    theirs.set(toName, n);
    n.home = there;
    n.smbName = toText;
    this.mtime = this.ctime = there.mtime = there.ctime = now();
  }
}

/** A file's bytes on the server, as a device of one-byte blocks (BlockFile reads and writes them as it would a disk's). */
class FileDevice implements BlockDevice {
  file!: SmbFile;
  readonly blockSize = 1;
  readonly blocks = 2 ** 53;
  read(block: number, count: number): Promise<Uint8Array> {
    return this.file.remoteRead(block, count);
  }
  write(block: number, data: Uint8Array): Promise<void> {
    return this.file.remoteWrite(block, data);
  }
  flush(): Promise<void> {
    return Promise.resolve();
  }
}

export class SmbFile extends BlockFile implements Remote {
  private length: number;
  gone = false;
  private handle: { fid: number; generation: number; write: boolean } | null =
    null;
  private opening: Promise<void> | null = null;
  /** Requests on their way with its FID. */
  private using = 0;

  constructor(
    readonly smb: SmbFs,
    public home: SmbDir | null,
    public smbName: string,
    public remote: Info,
  ) {
    super(
      smb,
      new FileDevice(),
      smb.modeOf(false, remote.attributes),
      smb.owner.uid,
      smb.owner.gid,
    );
    (this.device as FileDevice).file = this;
    this.length = remote.size;
    setTimes(this, remote);
  }
  get path(): string {
    return pathOf(this.home, this.smbName);
  }
  override get size(): number {
    return this.length;
  }
  protected resize(length: number): void {
    this.length = length;
  }
  protected extents(pos: number, length: number): Extent[] {
    return [{ at: pos, length }];
  }
  protected allocate(): void {}

  /** What the server says of it now (from a listing). */
  observe(info: Info): void {
    const before = this.remote;
    this.remote = info;
    if (
      this.smb.changedFiles.has(this) ||
      this.smb.mappedFiles.has(this) ||
      this.mapped > 0
    )
      return;
    if (info.size === before.size && Math.abs(info.mtime - before.mtime) < 1)
      return;
    // Somebody else changed it: what's here of it is old.
    this.length = info.size;
    setTimes(this, info);
    this.mode = this.smb.modeOf(false, info.attributes);
    this.refetch();
    this.version++;
    this.notify();
  }
  override saveAttributes(): void {
    this.smb.dirtyAttributes.add(this);
  }
  async pushAttributes(): Promise<void> {
    const c = attributeChanges(this);
    if (c.mtime === null && c.atime === null && c.readOnly === null) return;
    await this.smb.tree.setInfo(this.path, c.mtime, c.atime, c.readOnly, false);
    const info = await this.smb.tree.stat(this.path);
    this.remote = info;
  }
  /** After what was written went: the server's size and time, so its next listing isn't news. */
  protected async after(): Promise<void> {
    if (this.gone) return;
    try {
      this.remote = await this.smb.tree.stat(this.path);
    } catch {
      // (The next listing says.)
    }
  }

  override truncate(length: number): void {
    this.beforeCut();
    if (length !== this.remote.size) {
      const path = this.path;
      this.smb.once(`truncate ${path} ${length}`, async () => {
        await this.writeBack().catch(() => {});
        await this.withHandle(true, (h) =>
          this.smb.tree.setSize(h.fid, h.generation, length),
        );
        this.remote = { ...this.remote, size: length };
      });
    }
    super.truncate(length);
  }

  /** (Where its bytes are is the server's to say.) */
  override extend(length: number): void {
    this.truncate(length);
  }

  // ---- the FID

  /** It was made with this FID open. */
  adopt(fid: number, generation: number): void {
    this.handle = { fid, generation, write: true };
    this.smb.opened(this);
  }
  get closable(): boolean {
    return this.using === 0 && this.opening === null;
  }
  private async ensure(
    write: boolean,
  ): Promise<{ fid: number; generation: number }> {
    for (;;) {
      const h = this.handle;
      if (
        h !== null &&
        h.generation === this.smb.tree.generation &&
        (h.write || !write)
      )
        return h;
      if (this.opening !== null) {
        await this.opening;
        if (write && this.handle !== null && !this.handle.write)
          throw new FsError("EACCES");
        continue;
      }
      this.opening = (async () => {
        const old = this.handle;
        this.handle = null;
        if (old !== null)
          await this.smb.tree
            .closeFile(old.fid, old.generation)
            .catch(() => {});
        const writable = !this.smb.unwritable;
        try {
          const r = await this.smb.tree.open(this.path, { write: writable });
          this.handle = {
            fid: r.fid,
            generation: r.generation,
            write: writable,
          };
        } catch (e) {
          if (!writable || !(e instanceof SmbError) || e.status !== 0xc0000022)
            throw e;
          const r = await this.smb.tree.open(this.path, { write: false });
          this.handle = { fid: r.fid, generation: r.generation, write: false };
        }
        this.smb.opened(this);
      })().finally(() => {
        this.opening = null;
      });
      await this.opening;
      if (write && !this.handle!.write) throw new FsError("EACCES");
    }
  }
  /** Does something with its FID (opened again, once, if the connection was lost meanwhile). */
  private async withHandle<T>(
    write: boolean,
    f: (h: { fid: number; generation: number }) => Promise<T>,
  ): Promise<T> {
    for (let tries = 0; ; tries++) {
      const h = await this.ensure(write);
      this.using++;
      try {
        return await f(h);
      } catch (e) {
        if (tries > 0) throw e;
        // (A connection that was lost is made again, and the file opened again on it.)
        if (this.smb.tree.lost(e)) await this.smb.tree.ready();
        else if (h.generation === this.smb.tree.generation) throw e;
      } finally {
        this.using--;
      }
    }
  }
  async closeHandle(): Promise<void> {
    if (this.opening !== null) await this.opening.catch(() => {});
    const h = this.handle;
    this.handle = null;
    this.smb.open.delete(this);
    if (h !== null)
      await this.smb.tree.closeFile(h.fid, h.generation).catch(() => {});
  }
  remoteRead(pos: number, count: number): Promise<Uint8Array> {
    return this.withHandle(false, (h) =>
      this.smb.tree.read(h.fid, h.generation, pos, count),
    ).catch((e: unknown) => {
      throw new FsError(codeOf(e));
    });
  }
  remoteWrite(pos: number, data: Uint8Array): Promise<void> {
    return this.withHandle(true, (h) =>
      this.smb.tree.write(h.fid, h.generation, pos, data),
    ).catch((e: unknown) => {
      throw new FsError(codeOf(e));
    });
  }
  protected override destroy(): void {
    super.destroy();
    void this.closeHandle();
  }
}

// ------------------------------------------------------------ mounting

/** Mounts on their way, by what they're of. */
const mounting = new Map<
  string,
  { tree: Tree; ready: Promise<void>; root?: Info; error?: unknown }
>();

function mount(
  device: BlockDevice | null,
  options: Options,
  frames: Frames,
): SmbFs {
  if (device !== null) fail("EINVAL");
  const ip = (options.ip ?? "").split(".").map(Number);
  const share = options.share ?? "";
  if (ip.length !== 4 || ip.some((x) => !(x >= 0 && x <= 255)) || share === "")
    fail("EINVAL");
  const address = ((ip[0] << 24) | (ip[1] << 16) | (ip[2] << 8) | ip[3]) >>> 0;
  const key = `${options.ip}\\${options.server ?? ""}\\${share}`;
  let m = mounting.get(key);
  if (m === undefined) {
    const tree = new Tree(
      connect,
      address,
      options.server ?? "",
      share,
      options.ours ?? "TSOS",
    );
    const entry: {
      tree: Tree;
      ready: Promise<void>;
      root?: Info;
      error?: unknown;
    } = { tree, ready: Promise.resolve() };
    entry.ready = tree
      .ready()
      .then(() => tree.stat(""))
      .then(
        (root) => {
          entry.root = root;
        },
        (e: unknown) => {
          entry.error = e;
          tree.close();
        },
      );
    mounting.set(key, entry);
    throw new Wait(entry.ready);
  }
  if (m.root === undefined && m.error === undefined) throw new Wait(m.ready);
  mounting.delete(key);
  if (m.error !== undefined) {
    const e = m.error;
    // (A server that isn't there is no such device.)
    fail(e instanceof SmbError && e.status !== 0 ? codeOf(e) : "ENODEV");
  }
  const mask = (name: string, or: number): number => {
    const v = options[name] ?? options.umask;
    return v === undefined ? or : parseInt(v, 8) & 0o777;
  };
  return new SmbFs(m.tree, m.root!, frames, {
    uid: Number(options.uid ?? 0),
    gid: Number(options.gid ?? 0),
    fmask: mask("fmask", 0o022),
    dmask: mask("dmask", 0o022),
  });
}

registerDriver({ name: "smbfs", ownerless: true, mount });
