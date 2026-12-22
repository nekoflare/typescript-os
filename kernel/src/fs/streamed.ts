// Files that are fetched as they're read (on the web only: platform/web/userland.ts, of
// packages/piecemeal.js): a tree whose names are all there from the start, and that can't
// be written. The system's programs are on it, mounted on /usr. The rest of what a
// userland has (/etc) is copied from it to the root, once.
import { BlockFile, VnodeCache } from "./block";
import type { Extent } from "./block";
import { makeFileSystem, registerDriver } from "./driver";
import type { BlockDevice } from "./driver";
import { fail } from "./errors";
import { PAGE } from "./frames";
import type { Frames } from "./frames";
import {
  Directory,
  FileSystem,
  S_IFDIR,
  S_IFLNK,
  S_IFREG,
  Symlink,
} from "./vnode";
import type { Entry, Vnode } from "./vnode";

type Common = {
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  /** Seconds. */
  readonly mtime: number;
  readonly id: number;
};
export type StreamedDirectory = Common & {
  readonly kind: "directory";
  readonly entries: ReadonlyMap<string, StreamedNode>;
};
export type StreamedLink = Common & {
  readonly kind: "link";
  readonly target: string;
};
export type StreamedFile = Common & {
  readonly kind: "file";
  readonly size: number;
  /** How many names it has. */
  readonly names: number;
};
export type StreamedNode = StreamedDirectory | StreamedLink | StreamedFile;

/** A tree, and how what's in its files is had. */
export interface Streamed {
  readonly root: StreamedDirectory;
  /** What it's called: another one, another name. */
  readonly version: string;
  read(file: StreamedFile, from: number, length: number): Promise<Uint8Array>;
  /** It's about to be run: what that takes is fetched together. */
  begin(file: StreamedFile): void;
}

/** What there is of them (before the filesystem starts). */
let tree: Streamed | null = null;
export function setStreamed(t: Streamed): void {
  tree = t;
}
/** Numbers of directories that the tree itself hasn't. */
let nextOwn = 2 ** 31;
/** There's a directory at `path` for something to be mounted on, whether the tree has one or not. */
export function makePlace(t: Streamed, path: string): void {
  let dir = t.root;
  for (const name of path.split("/").filter((p) => p !== "")) {
    let next = dir.entries.get(name);
    if (next === undefined) {
      const { mode, uid, gid, mtime } = dir;
      next = {
        ...{ kind: "directory", entries: new Map(), id: nextOwn++ },
        ...{ mode, uid, gid, mtime },
      } as StreamedDirectory;
      (dir.entries as Map<string, StreamedNode>).set(name, next);
    }
    if (next.kind !== "directory") fail("ENOTDIR");
    dir = next as StreamedDirectory;
  }
}

const never = (): never => fail("EROFS");

class PieceFile extends BlockFile {
  constructor(
    private readonly tree: Streamed,
    fs: StreamedFs,
    readonly file: StreamedFile,
  ) {
    // (Its own pages are what it's kept on, a block each.)
    const device: BlockDevice = {
      blockSize: PAGE,
      blocks: Math.ceil(file.size / PAGE),
      readOnly: true,
      read: (block, count) => tree.read(file, block * PAGE, count * PAGE),
      write: never,
      flush: () => Promise.resolve(),
    };
    super(fs, device, S_IFREG | file.mode, file.uid, file.gid);
    about(this, file);
    this.nlink = file.names;
  }
  override get ino(): number {
    return this.file.id;
  }
  override get size(): number {
    return this.file.size;
  }
  override get blocks(): number {
    return Math.ceil(this.file.size / PAGE) * (PAGE / 512);
  }
  override willRun(): void {
    this.tree.begin(this.file);
  }
  protected override extents(pos: number, length: number): Extent[] {
    return [{ at: pos, length }];
  }
  protected override allocate(): void {
    never();
  }
  protected override resize(): void {
    never();
  }
}

class StreamedSymlink extends Symlink {
  constructor(
    fs: StreamedFs,
    private readonly link: StreamedLink,
  ) {
    super(fs, S_IFLNK | 0o777, link.uid, link.gid);
    about(this, link);
  }
  override get ino(): number {
    return this.link.id;
  }
  get target(): string {
    return this.link.target;
  }
}

class StreamedDir extends Directory {
  constructor(
    private readonly streamed: StreamedFs,
    private readonly dir: StreamedDirectory,
  ) {
    super(streamed, S_IFDIR | dir.mode, dir.uid, dir.gid);
    about(this, dir);
    this.nlink = 2;
    for (const e of dir.entries.values())
      if (e.kind === "directory") this.nlink++;
  }
  override get ino(): number {
    return this.dir.id;
  }
  override get size(): number {
    return Math.max(64, this.dir.entries.size * 32);
  }
  find(name: string): Vnode | undefined {
    const e = this.dir.entries.get(name);
    return e === undefined ? undefined : this.streamed.node(e);
  }
  list(): Entry[] {
    return [...this.dir.entries].map(([name, e]) => ({
      name,
      node: this.streamed.node(e),
    }));
  }
  override listing(): { name: string; ino: number; type: number }[] {
    return [...this.dir.entries].map(([name, e]) => ({
      name,
      ino: e.id,
      type: TYPES[e.kind],
    }));
  }
  override known(): Entry[] {
    const out: Entry[] = [];
    for (const [name, e] of this.dir.entries) {
      const node = this.streamed.vnodes.peek(e.id);
      if (node !== undefined) out.push({ name, node });
    }
    return out;
  }
  isEmpty(): boolean {
    return this.dir.entries.size === 0;
  }
  create = never;
  link = never;
  unlink = never;
  move = never;
}
const TYPES = { directory: S_IFDIR, link: S_IFLNK, file: S_IFREG };
function about(v: Vnode, of: Common): void {
  v.atime = v.mtime = v.ctime = of.mtime * 1000;
}

class StreamedFs extends FileSystem {
  readonly vnodes = new VnodeCache();
  readonly root: Directory;
  constructor(
    private readonly tree: Streamed,
    frames: Frames,
    dir: StreamedDirectory,
  ) {
    super("streamed", frames, true);
    this.root = this.node(dir) as Directory;
  }
  node(e: StreamedNode): Vnode {
    return this.vnodes.get(e.id, () =>
      e.kind === "file"
        ? new PieceFile(this.tree, this, e)
        : e.kind === "link"
          ? new StreamedSymlink(this, e)
          : new StreamedDir(this, e),
    );
  }
  override space(): ReturnType<FileSystem["space"]> {
    return { total: 0, free: 0, available: 0, files: 0, filesFree: 0 };
  }
}

/** A directory of the tree's as a filesystem. */
export const streamedAt = (frames: Frames, name: string): FileSystem =>
  makeFileSystem("streamed", null, { dir: name }, frames);

if (__JSOS_ARCH__ === "web")
  registerDriver({
    name: "streamed",
    /** Options: dir, the directory of the tree's root that's its root. */
    mount: (_source, options, frames) => {
      const dir = tree?.root.entries.get(options.dir ?? "");
      if (tree === null || dir?.kind !== "directory") return fail("ENODEV");
      return new StreamedFs(tree, frames, dir);
    },
  });
