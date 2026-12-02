// fdescfs: a directory whose entries are the descriptors of whoever looks, which only
// the client knows (BSD's, for /dev/fd). There's nothing in it here.
import { registerDriver } from "./driver";
import { fail } from "./errors";
import type { Frames } from "./frames";
import { Directory, FileSystem, S_IFDIR } from "./vnode";
import type { Vnode } from "./vnode";

class DescriptorDirectory extends Directory {
  override readonly portal = "fd";
  constructor(fs: FileSystem) {
    super(fs, S_IFDIR | 0o555, 0, 0);
    this.nlink = 2;
  }
  find(): undefined {
    return undefined;
  }
  list(): [] {
    return [];
  }
  isEmpty(): boolean {
    return false;
  }
  create(): Vnode {
    return fail("EACCES");
  }
  link(): void {
    fail("EACCES");
  }
  unlink(): void {
    fail("EACCES");
  }
  move(): void {
    fail("EACCES");
  }
}

class FdescFs extends FileSystem {
  readonly root: Directory;
  constructor(frames: Frames) {
    super("fdescfs", frames, true);
    this.root = new DescriptorDirectory(this);
  }
  override space(): ReturnType<FileSystem["space"]> {
    return { total: 0, free: 0, available: 0, files: 0, filesFree: 0 };
  }
}

registerDriver({
  name: "fdescfs",
  mount: (_device, _options, frames) => new FdescFs(frames),
});
