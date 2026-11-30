// The POSIX kernel put together: the root file system from an initramfs,
// and programs started on terminals. Nothing here needs the machine: what
// it needs of it is process.ts's Host.
import { setClock } from "../riscv/interp";
import { AddressSpace } from "../riscv/space";
import { ROOT, accountFor, desktopUser } from "./accounts";
import type { Account } from "./accounts";
import { SysError } from "./errno";
import { mountSystem } from "./devices";
import { findProgram, prepare, replace } from "./elf";
import { Inet } from "./inet";
import { Kernel } from "./process";
import type { Host, Process } from "./process";
import { SIG } from "./signals";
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

export type { Account } from "./accounts";
export type { Host, Process } from "./process";
export { Kernel, Tty };

/** The group terminals are for writing to. */
const TTY_GROUP = 5;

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
    // Process 1 is the kernel's own: it runs nothing, and whoever else's parent is gone is its child.
    k.init = k.createProcess(null, new AddressSpace(k.pool));
    k.init.name = "init";
    k.init.actions[SIG.CHLD].handler = 1;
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

  /** Whose the desktop is. */
  desktopUser(): number {
    return desktopUser(this.kernel.root);
  }
  account(uid: number): Account {
    return accountFor(this.kernel.root, uid);
  }

  /** A new terminal, `uid`'s, whose master is the caller: what's typed goes in by input(), output comes out by takeOutput(). */
  openTerminal(rows: number, cols: number, uid = 0): Tty {
    const tty = this.ptys.create(uid, TTY_GROUP);
    tty.rows = rows;
    tty.cols = cols;
    tty.locked = false;
    return tty;
  }
  closeTerminal(tty: Tty): void {
    tty.hangUp();
    this.ptys.forget(tty);
  }

  /** A directory, `uid`'s alone, made if it isn't there with those it's in. */
  directory(path: string, uid: number, gid: number): Directory {
    const root = this.kernel.root;
    const walker = { root, cwd: root, creds: { euid: 0, egid: 0, groups: [] }, thread: null };
    const parts = path.split("/").filter((p) => p !== "");
    let dir: Directory = root;
    for (const [i, p] of parts.entries()) {
      const its = i === parts.length - 1;
      if (dir.lookup(p) === undefined) (dir as TmpDirectory).insert(p, new TmpDirectory(dir.fs, its ? 0o700 : 0o755, its ? uid : 0, its ? gid : 0, dir));
      dir = resolve(walker, dir, p) as Directory;
    }
    return dir;
  }
  /** Makes `name` in a directory (which is `uid`'s) a socket whose connections are the kernel's to serve. */
  serve(directory: string, name: string, uid: number, gid: number, connected: (c: Connection) => void): void {
    const dir = this.directory(directory, uid, gid);
    const node = new SocketNode(dir.fs, 0o700, uid, gid);
    node.bound = new Service(connected);
    (dir as TmpDirectory).insert(name, node);
  }

  /** The network says something. */
  network(m: FromNet): void {
    this.kernel.inet.net?.receive(m);
  }

  /** Starts a program in a session of its own, on a terminal (or with /dev/null). Throws SysError. */
  start(path: string, args: string[], env: string[], tty: Tty | null, cwd = "/", who: Pick<Account, "uid" | "gid" | "groups"> = ROOT): Process {
    const k = this.kernel;
    k.checkThreads();
    const space = new AddressSpace(k.pool);
    const p = k.createProcess(null, space);
    p.parent = k.init;
    k.init.children.push(p);
    const t = k.createThread(p, p.pid);
    try {
      p.ruid = p.euid = p.suid = who.uid;
      p.rgid = p.egid = p.sgid = who.gid;
      p.groups = [...who.groups];
      const dir = resolve(t.walker, p.cwd, cwd);
      if (dir instanceof Directory) p.cwd = dir;
      const file = findProgram(t.walker, p.cwd, path);
      replace(t, prepare(k, t.walker, file, path, args, env, p), env);
      const node = tty === null ? resolve(t.walker, p.cwd, "/dev/null") : this.ptys.node(tty)!;
      const f = node.open(t, 2);
      (f as { path?: string }).path = tty === null ? "/dev/null" : `/dev/pts/${tty.index}`;
      for (let fd = 0; fd < 3; fd++) p.fds.add(f, 0);
    } catch (e) {
      k.exitProcess(p, 127 << 8);
      throw e;
    }
    k.enqueue(t);
    return p;
  }
}

export { SysError };
