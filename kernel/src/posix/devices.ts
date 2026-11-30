// /dev: null, zero, random, the terminals, and a process's own descriptors;
// and the file systems a system starts with.
import type { Kernel, Thread } from "./process";
import { PtyFs, openControlling } from "./tty";
import { CharDevice, Directory, FileSystem, Inode, MagicLink, OpenFile, Symlink, TmpDirectory, mount, tmpfs } from "./vfs";
import { ENOENT, fail } from "./errno";

class DeviceOpen extends OpenFile {
  constructor(
    node: Inode,
    flags: number,
    private readonly onRead: (out: Uint8Array) => number,
    private readonly onWrite: (data: Uint8Array) => number,
  ) {
    super(node, flags);
  }
  override get seekable(): boolean {
    return true;
  }
  read(_t: Thread, out: Uint8Array): number {
    return this.onRead(out);
  }
  write(_t: Thread, data: Uint8Array): number {
    return this.onWrite(data);
  }
  override readAt(out: Uint8Array): number {
    return this.onRead(out);
  }
  override writeAt(data: Uint8Array): number {
    return this.onWrite(data);
  }
}

/** /dev/fd: whoever looks sees its own descriptors, and opening one opens what it's of. */
class FdDirectory extends Directory {
  /** Who looks: what runs a system call (one at a time does). */
  constructor(
    fs: FileSystem,
    private readonly k: Kernel,
  ) {
    super(fs, 0o555, 0, 0, null);
  }
  lookup(name: string): Inode | undefined {
    const fd = Number(name);
    if (String(fd) !== name || this.k.current?.proc.fds.get(fd) == null) return undefined;
    return new MagicLink(this.fs, name, (t) => t?.proc.fds.get(fd)?.file.inode ?? fail(ENOENT));
  }
  entries(): [string, Inode][] {
    const fds = this.k.current?.proc.fds.fds ?? [];
    return fds.flatMap((e, fd): [string, Inode][] => (e === null ? [] : [[String(fd), this.lookup(String(fd))!]]));
  }
}

/** Mounts /dev, /dev/pts, /tmp and /run on `root`'s directories (made if they aren't there). */
export function mountSystem(k: Kernel, root: FileSystem): { ptys: PtyFs } {
  const dirAt = (name: string): Directory => {
    let d = root.root.lookup(name);
    if (d instanceof Symlink) d = undefined;
    if (d === undefined) {
      d = new TmpDirectory(root, 0o755, 0, 0, root.root);
      root.root.insert(name, d);
    }
    return d as Directory;
  };
  const dev = tmpfs(k.pool);
  const ptys = new PtyFs(k);
  const add = (name: string, mode: number, major: number, minor: number, open: (n: CharDevice, t: Thread | null, flags: number) => OpenFile, gid = 0): CharDevice => {
    const node = new CharDevice(dev, mode, major, minor, open, 0, gid);
    dev.root.insert(name, node);
    return node;
  };
  const simple = (read: (out: Uint8Array) => number, write: (d: Uint8Array) => number) => (n: CharDevice, _t: Thread | null, flags: number) =>
    new DeviceOpen(n, flags, read, write);
  const zero = (out: Uint8Array): number => {
    out.fill(0);
    return out.length;
  };
  const random = (out: Uint8Array): number => {
    k.host.random(out);
    return out.length;
  };
  const all = (d: Uint8Array): number => d.length;
  const log = (d: Uint8Array): number => {
    let s = "";
    for (let i = 0; i < d.length; i++) s += String.fromCharCode(d[i]);
    k.host.log(s.replace(/\n$/, ""));
    return d.length;
  };
  add("null", 0o666, 1, 1, simple(() => 0, all));
  add("zero", 0o666, 1, 2, simple(zero, all)).zeros = true;
  add("random", 0o666, 1, 3, simple(random, all));
  add("urandom", 0o666, 1, 4, simple(random, all));
  add("console", 0o600, 2, 1, simple(() => 0, log));
  add("tty", 0o666, 2, 2, (_n, t, flags) => openControlling(t, flags, ptys), 5);
  const fds = new FileSystem("fd", null);
  fds.root = new FdDirectory(fds, k);
  const own = (name: string): void => {
    const d = new TmpDirectory(dev, 0o755, 0, 0, dev.root);
    dev.root.insert(name, d);
    mount(name === "fd" ? fds : ptys, d);
  };
  own("fd");
  own("pts");
  for (const [fd, name] of ["stdin", "stdout", "stderr"].entries()) dev.root.insert(name, new Symlink(dev, 0, 0, `fd/${fd}`));
  mount(dev, dirAt("dev"));
  mount(tmpfs(k.pool, 0o1777), dirAt("tmp"));
  mount(tmpfs(k.pool, 0o755), dirAt("run"));
  return { ptys };
}
