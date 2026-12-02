// tmpfs: a filesystem that's all in memory, files in the frames they're mapped from,
// or (the image's) in the bytes they came with until they're written or mapped.
import { registerDriver } from "./driver";
import { fail } from "./errors";
import { PAGE } from "./frames";
import type { Frames } from "./frames";
import {
  Directory,
  FileSystem,
  RegularFile,
  S_IFBLK,
  S_IFCHR,
  S_IFDIR,
  S_IFIFO,
  S_IFLNK,
  S_IFREG,
  S_IFSOCK,
  Special,
  Symlink,
  now,
} from "./vnode";
import type { Credentials, Entry, New, Vnode } from "./vnode";

/** Names a filesystem's directories can have in all (a long link's counts as more); of them, one in so many is kept for root. */
const NAMES_MAX = 131072;
const ROOTS_PART = 8;

const NOTHING = new Uint8Array(0);

class TmpFile extends RegularFile {
  private length = 0;
  constructor(
    fs: Tmpfs,
    mode: number,
    uid: number,
    gid: number,
    private contents: Uint8Array,
  ) {
    super(fs, S_IFREG | mode, uid, gid);
    this.length = contents.length;
  }
  override get size(): number {
    return this.length;
  }
  override get blocks(): number {
    return Math.max(
      super.blocks,
      Math.ceil(this.contents.length / PAGE) * (PAGE / 512),
    );
  }
  protected override view(index: number): Uint8Array {
    return index * PAGE < this.contents.length
      ? this.contents.subarray(index * PAGE, (index + 1) * PAGE)
      : NOTHING;
  }
  protected fill(index: number, page: Uint8Array): void {
    page.set(this.view(index));
  }
  protected resize(length: number): void {
    if (length < this.contents.length)
      this.contents = this.contents.subarray(0, length);
    this.length = length;
  }
  protected override destroy(): void {
    super.destroy();
    this.contents = NOTHING;
    this.length = 0;
  }
}

class TmpSymlink extends Symlink {
  constructor(
    fs: Tmpfs,
    uid: number,
    gid: number,
    readonly target: string,
  ) {
    super(fs, S_IFLNK | 0o777, uid, gid);
  }
}

class TmpDirectory extends Directory {
  private readonly names = new Map<string, Vnode>();
  constructor(
    private readonly tmp: Tmpfs,
    mode: number,
    uid: number,
    gid: number,
  ) {
    super(tmp, S_IFDIR | mode, uid, gid);
    this.nlink = 2;
  }
  override get size(): number {
    return Math.max(64, this.names.size * 32);
  }
  find(name: string): Vnode | undefined {
    return this.names.get(name);
  }
  list(): Entry[] {
    return [...this.names].map(([name, node]) => ({ name, node }));
  }
  isEmpty(): boolean {
    return this.names.size === 0;
  }

  private static cost(node: Vnode): number {
    return node instanceof Symlink ? 1 + (node.target.length >> 8) : 1;
  }
  private checkRoom(who: Credentials): void {
    if (
      this.tmp.names >=
      (who.uid === 0 ? NAMES_MAX : NAMES_MAX - NAMES_MAX / ROOTS_PART)
    )
      fail("ENOSPC");
  }
  private put(name: string, node: Vnode): void {
    this.names.set(name, node);
    this.tmp.names += TmpDirectory.cost(node);
    if (node instanceof TmpDirectory) this.nlink++;
    this.mtime = this.ctime = now();
  }
  private drop(name: string, node: Vnode): void {
    this.names.delete(name);
    this.tmp.names -= TmpDirectory.cost(node);
    if (node instanceof TmpDirectory) this.nlink--;
    this.mtime = this.ctime = now();
  }

  /** Has an entry from now on. */
  adopt(name: string, node: Vnode): void {
    this.put(name, node);
  }
  /** Everything in it goes. */
  empty(): void {
    for (const [name, node] of [...this.names]) {
      if (node instanceof TmpDirectory) node.empty();
      this.unlink(name, node);
      node.released();
    }
  }

  create(name: string, what: New, who: Credentials): Vnode {
    this.checkRoom(who);
    const { type, uid, gid, mode } = what;
    const node =
      type === S_IFREG
        ? new TmpFile(this.tmp, mode, uid, gid, what.contents ?? NOTHING)
        : type === S_IFDIR
          ? new TmpDirectory(this.tmp, mode, uid, gid)
          : type === S_IFLNK
            ? new TmpSymlink(this.tmp, uid, gid, what.target ?? "")
            : type === S_IFIFO ||
                type === S_IFSOCK ||
                type === S_IFCHR ||
                type === S_IFBLK
              ? new Special(this.tmp, type | mode, uid, gid)
              : fail("EPERM");
    node.rdev = what.rdev ?? 0;
    this.put(name, node);
    return node;
  }
  link(name: string, node: Vnode, who: Credentials): void {
    this.checkRoom(who);
    node.nlink++;
    node.ctime = now();
    this.put(name, node);
  }
  unlink(name: string, node: Vnode): void {
    this.drop(name, node);
    if (node instanceof Directory) node.nlink = 0;
    else node.nlink--;
    node.ctime = now();
  }
  move(
    name: string,
    node: Vnode,
    to: Directory,
    toName: string,
    old: Vnode | undefined,
  ): void {
    const there = to as TmpDirectory;
    if (old !== undefined) there.unlink(toName, old);
    this.drop(name, node);
    there.put(toName, node);
    node.ctime = now();
  }
}

export class Tmpfs extends FileSystem {
  /** Names in its directories. */
  names = 0;
  readonly root: TmpDirectory;
  constructor(frames: Frames, mode: number, type = "tmpfs") {
    super(type, frames);
    this.root = new TmpDirectory(this, mode, 0, 0);
  }
  override space(): ReturnType<FileSystem["space"]> {
    return {
      ...super.space(),
      files: NAMES_MAX,
      filesFree: Math.max(0, NAMES_MAX - this.names),
    };
  }
  override unmounted(): void {
    this.root.empty();
  }
}

registerDriver({
  name: "tmpfs",
  /** Options: mode, the root's permissions. */
  mount: (_source, options, frames) =>
    new Tmpfs(frames, parseInt(options.mode ?? "755", 8)),
});
