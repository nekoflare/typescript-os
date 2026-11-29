// /dev: null, zero, full, random, the terminals; and the file systems a
// system starts with.
import { EINVAL, ENOSPC, fail } from "./errno";
import type { Kernel, Thread } from "./process";
import { ProcFs } from "./procfs";
import { PtyFs, openControlling } from "./tty";
import { CharDevice, Directory, OpenFile, Symlink, TmpDirectory, mount, tmpfs } from "./vfs";
import type { FileSystem, Inode } from "./vfs";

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

/** Mounts /dev, /dev/pts, /dev/shm, /proc, /tmp and /run on `root`'s directories (made if they aren't there). */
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
  const add = (name: string, mode: number, major: number, minor: number, open: (n: CharDevice, t: Thread | null, flags: number) => OpenFile, gid = 0): void =>
    dev.root.insert(name, new CharDevice(dev, mode, major, minor, open, 0, gid));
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
  add("null", 0o666, 1, 3, simple(() => 0, all));
  add("zero", 0o666, 1, 5, simple(zero, all));
  add("full", 0o666, 1, 7, simple(zero, () => fail(ENOSPC)));
  add("random", 0o666, 1, 8, simple(random, all));
  add("urandom", 0o666, 1, 9, simple(random, all));
  const log = (d: Uint8Array): number => {
    let s = "";
    for (let i = 0; i < d.length; i++) s += String.fromCharCode(d[i]);
    k.host.log(s.replace(/\n$/, ""));
    return d.length;
  };
  add("kmsg", 0o600, 1, 11, simple(() => fail(EINVAL), log));
  add("console", 0o600, 5, 1, simple(() => 0, log));
  add("tty", 0o666, 5, 0, (_n, t, flags) => openControlling(t, flags, ptys), 5);
  add("ptmx", 0o666, 5, 2, (n, t, flags) => ptys.openMaster(n, t, flags), 5);
  for (const [name, to] of [["fd", "/proc/self/fd"], ["stdin", "/proc/self/fd/0"], ["stdout", "/proc/self/fd/1"], ["stderr", "/proc/self/fd/2"]] as const)
    dev.root.insert(name, new Symlink(dev, 0, 0, to));
  const pts = new TmpDirectory(dev, 0o755, 0, 0, dev.root);
  dev.root.insert("pts", pts);
  const shm = new TmpDirectory(dev, 0o1777, 0, 0, dev.root);
  dev.root.insert("shm", shm);
  mount(ptys, pts);
  mount(dev, dirAt("dev"));
  mount(new ProcFs(k), dirAt("proc"));
  const tmp = tmpfs(k.pool, 0o1777);
  mount(tmp, dirAt("tmp"));
  mount(tmpfs(k.pool, 0o755), dirAt("run"));
  return { ptys };
}
