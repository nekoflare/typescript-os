// The POSIX kernel put together: the root file system from an initramfs,
// and programs started on terminals. Nothing here needs the machine: what
// it needs of it is process.ts's Host.
import { setClock } from "../riscv/interp";
import { AddressSpace } from "../riscv/space";
import { SysError } from "./errno";
import { mountSystem } from "./devices";
import { findProgram, prepare, replace } from "./elf";
import { Inet } from "./inet";
import { Kernel } from "./process";
import type { Host, Process } from "./process";
import type { FromNet } from "./protocol";
import { fileCalls } from "./files";
import { memoryCalls } from "./memcalls";
import { processCalls } from "./proccalls";
import { signalCalls } from "./sigcalls";
import { Service, socketCalls } from "./sockets";
import type { Connection } from "./sockets";
import { systemCalls } from "./system";
import { terminalCalls } from "./termcalls";
import { timeCalls } from "./timecalls";
import { unpack } from "./tar";
import { Tty } from "./tty";
import type { PtyFs } from "./tty";
import { Directory, FileSystem, SocketNode, TmpDirectory, resolve, setWallClock, tmpfs } from "./vfs";

export type { Host, Process } from "./process";
export { Kernel, Tty };

export class Posix {
  readonly kernel: Kernel;
  readonly root: FileSystem;
  private readonly ptys: PtyFs;

  constructor(host: Host, initramfs: Uint8Array | null) {
    const k = new Kernel(host);
    this.kernel = k;
    setWallClock(() => host.wallClock());
    setClock(() => Math.floor(host.now() * 10000));
    const root = tmpfs(k.pool);
    this.root = root;
    const anonymous = new FileSystem("anon", k.pool);
    anonymous.root = new TmpDirectory(anonymous, 0, 0, 0, null);
    k.anonymous = anonymous;
    k.inet = new Inet(k);
    if (initramfs !== null) unpack(initramfs, root);
    k.root = root.root;
    this.ptys = mountSystem(k, root).ptys;
    processCalls(k);
    memoryCalls(k);
    timeCalls(k);
    signalCalls(k);
    fileCalls(k);
    terminalCalls(k, this.ptys);
    socketCalls(k);
    systemCalls(k);
  }

  /** A new terminal whose master is the caller: what's typed goes in by input(), output comes out by takeOutput(). */
  openTerminal(rows: number, cols: number): Tty {
    const tty = this.ptys.create(0, 5);
    tty.rows = rows;
    tty.cols = cols;
    tty.locked = false;
    return tty;
  }
  closeTerminal(tty: Tty): void {
    tty.hangUp();
    this.ptys.forget(tty);
  }

  /** Makes `path` a socket whose connections are the kernel's to serve, with the directories it's in. */
  serve(path: string, connected: (c: Connection) => void): void {
    const root = this.kernel.root;
    const walker = { root, cwd: root, creds: { euid: 0, egid: 0, groups: [] }, thread: null };
    const parts = path.split("/").filter((p) => p !== "");
    const name = parts.pop()!;
    let dir: Directory = root;
    for (const [i, p] of parts.entries()) {
      if (dir.lookup(p) === undefined) (dir as TmpDirectory).insert(p, new TmpDirectory(dir.fs, i === parts.length - 1 ? 0o700 : 0o755, 0, 0, dir));
      dir = resolve(walker, dir, p) as Directory;
    }
    const node = new SocketNode(dir.fs, 0o777, 0, 0);
    node.bound = new Service(connected);
    (dir as TmpDirectory).insert(name, node);
  }

  /** The network says something. */
  network(m: FromNet): void {
    this.kernel.inet.net?.receive(m);
  }

  /** Starts a program in a session of its own, on a terminal (or with /dev/null). Throws SysError. */
  start(path: string, args: string[], env: string[], tty: Tty | null, cwd = "/", uid = 0, gid = 0): Process {
    const k = this.kernel;
    k.checkThreads();
    const space = new AddressSpace(k.pool);
    const p = k.createProcess(null, space);
    if (k.init === null) k.init = p;
    else {
      p.parent = k.init;
      k.init.children.push(p);
    }
    const t = k.createThread(p, p.pid);
    try {
      p.ruid = p.euid = p.suid = uid;
      p.rgid = p.egid = p.sgid = gid;
      const dir = resolve(t.walker, p.cwd, cwd);
      if (dir instanceof Directory) p.cwd = dir;
      const file = findProgram(t.walker, p.cwd, path);
      replace(t, prepare(k, t.walker, file, path, args, env, p), env);
      const node = tty === null ? resolve(t.walker, p.cwd, "/dev/null") : this.ptys.node(tty)!;
      const f = node.open(t, 2);
      (f as { path?: string }).path = tty === null ? "/dev/null" : `/dev/pts/${tty.index}`;
      for (let fd = 0; fd < 3; fd++) p.fds.add(f, 0);
    } catch (e) {
      if (k.init === p) k.init = null;
      k.exitProcess(p, 127 << 8);
      if (p.parent !== null) k.reap(p);
      throw e;
    }
    k.enqueue(t);
    return p;
  }
}

export { SysError };
