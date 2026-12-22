// The POSIX kernel put together, and programs started on terminals. Nothing here needs
// the machine: what it needs of it (the filesystem, too) is process.ts's Host.
import { AddressSpace } from "./space";
import { ROOT } from "@/fs/vnode";
import type { Credentials } from "@/fs/vnode";
import { EEXIST, ENOMEM, SysError } from "./errno";
import { OutOfMemory } from "./pool";
import { devices } from "./devices";
import { findProgram, openNull, prepare, replace } from "./elf";
import { Inet } from "./inet";
import { Kernel } from "./process";
import type { Host, Process } from "./process";
import { Sound } from "./oss";
import { Drm } from "./drm";
import { Serial } from "./serial";
import type { AdapterDesc } from "@/gfx/device";
import type { Renderer } from "./renderer";
import { SIG } from "./signals";
import type { FromNet, FromSerial, FromSound } from "./protocol";
import { fileCalls } from "./files";
import { memoryCalls } from "./memcalls";
import { processCalls } from "./proccalls";
import { signalCalls } from "./sigcalls";
import { Service, socketCalls } from "./sockets";
import type { Connection } from "./sockets";
import type { Node } from "./nodes";
import { systemCalls } from "./system";
import { terminalCalls } from "./termcalls";
import { timeCalls } from "./timecalls";
import { Ptys, Tty } from "./tty";
import { S_IFSOCK, bytesOf, setWallClock } from "./vfs";
import type { OpenFile } from "./vfs";

export type { Host, Process } from "./process";
export { Kernel, Tty };

/** How long programs have to end, when their session does (ms). */
const LAST_WORDS = 1000;

export class Posix {
  readonly kernel: Kernel;
  private readonly ptys: Ptys;

  constructor(host: Host) {
    const k = new Kernel(host);
    this.kernel = k;
    setWallClock(() => host.wallClock());
    k.inet = new Inet(k);
    // Process 1 is the kernel's own: it runs nothing, and whoever else's parent is gone is its child.
    k.init = k.createProcess(null, new AddressSpace(k.pool));
    k.init.name = "init";
    k.init.actions[SIG.CHLD].handler = 1;
    k.sound = new Sound(k, host.sound);
    k.serial = new Serial(k, host.serial);
    k.drm = new Drm();
    this.ptys = new Ptys(k);
    k.openDevice = devices(k, this.ptys);
    processCalls(k);
    memoryCalls(k);
    timeCalls(k);
    signalCalls(k);
    fileCalls(k);
    terminalCalls(k, this.ptys);
    socketCalls(k);
    systemCalls(k);
  }

  /** A new terminal, `uid`'s, whose master is the caller: what's typed goes in by input(), output comes out by takeOutput(). */
  openTerminal(rows: number, cols: number, uid = 0): Tty {
    const tty = this.ptys.create(uid);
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
  directory(path: string, uid: number, gid: number): void {
    this.kernel.nodes.port.call("mkdirs", 0, 0, path, ROOT, 0o700, uid, gid);
  }
  /** Makes `name` in a directory (which is `uid`'s) a socket whose connections are the kernel's to serve, until the function it gives is called. */
  serve(
    directory: string,
    name: string,
    uid: number,
    gid: number,
    connected: (c: Connection) => void,
  ): () => void {
    this.directory(directory, uid, gid);
    const { nodes } = this.kernel;
    const path = `${directory}/${name}`;
    const make = (): Node =>
      nodes.take({
        stat: nodes.port.call(
          "mknod",
          0,
          0,
          path,
          ROOT,
          S_IFSOCK | 0o700,
          0,
          true,
        ),
        version: 0,
      });
    let node: Node;
    try {
      node = make();
    } catch (e) {
      if (!(e instanceof SysError) || e.errno !== EEXIST) throw e;
      // (A kernel's that's gone.)
      nodes.port.call("unlink", 0, 0, path, ROOT, false);
      node = make();
    }
    nodes.port.call("chown", 0, node.id, "", ROOT, true, uid, gid);
    node.users++;
    node.bound = new Service(connected);
    return () => {
      node.bound = null;
      try {
        nodes.gone(nodes.port.call("unlink", 0, 0, path, ROOT, false));
      } catch (e) {
        if (!(e instanceof SysError)) throw e;
      }
      node.users--;
      node.released();
    };
  }

  /** The network says something. */
  network(m: FromNet): void {
    this.kernel.inet.net?.receive(m);
  }
  /** So does who plays sound. */
  sound(m: FromSound): void {
    this.kernel.sound.receive(m);
  }
  /** So do serial ports. */
  serial(m: FromSerial): void {
    this.kernel.serial.receive(m);
  }

  /** These are the GPUs programs may have: how many of them have a device. */
  gpus(
    gpus: readonly { desc: AdapterDesc; renderer: Renderer | null }[],
  ): number {
    return this.kernel.drm.attach(gpus);
  }

  /** A session of the desktop's is over: what was started in it is to end, and soon has to. */
  endDesktop(desktop: number): void {
    this.finish((p) => p.desktop === desktop);
  }
  /** The system's end: all programs are to; `done` hears when they have (or won't). */
  end(done: () => void): void {
    this.finish(() => true, done);
  }
  private finish(
    which: (p: Process) => boolean,
    done: () => void = () => {},
  ): void {
    const k = this.kernel;
    const all = (): Process[] =>
      [...k.processes.values()].filter(
        (p) => p !== k.init && p.status === null && which(p),
      );
    for (const p of all())
      for (const signo of [SIG.HUP, SIG.TERM, SIG.CONT])
        p.signal({ signo, code: 0 });
    const start = k.now();
    let killed = false;
    const look = (): void => {
      const left = all();
      const time = k.now() - start;
      if (left.length === 0 || time > 2 * LAST_WORDS) return done();
      if (time >= LAST_WORDS && !killed) {
        killed = true;
        for (const p of left) p.signal({ signo: SIG.KILL, code: 0 });
      }
      k.after(k.now() + 20, look);
    };
    look();
  }

  /**
   * Starts a program in a session of its own, on a terminal (or with /dev/null), for a
   * session of the desktop's: what there is to read for that is read while others go on,
   * and `failed` hears of it if it can't be. Throws a SysError if there can't be another.
   */
  start(
    path: string,
    args: string[],
    env: string[],
    tty: Tty | null,
    cwd = "/",
    who: Credentials = ROOT,
    desktop = 0,
    failed: (e: SysError) => void = () => {},
  ): Process {
    const k = this.kernel;
    k.checkThreads();
    const space = new AddressSpace(k.pool);
    const p = k.createProcess(null, space);
    p.desktop = desktop;
    p.parent = k.init;
    k.init.children.push(p);
    const t = k.createThread(p, p.pid);
    p.ruid = p.euid = p.suid = who.uid;
    p.rgid = p.egid = p.sgid = who.gid;
    p.groups = [...who.groups];
    t.starting = () => {
      try {
        try {
          p.changeDirectory(k.nodes.directory(0, 0, cwd, who));
        } catch (e) {
          // (Somebody whose home isn't there starts at the root.)
          if (!(e instanceof SysError)) throw e;
        }
        const file = findProgram(t, p.cwd, path);
        replace(t, prepare(t, file, path, args, env.map(bytesOf)));
        t.starting = null;
        let f: OpenFile;
        if (tty === null) f = openNull(k);
        else {
          f = this.ptys.node(tty)!.open(t, 2);
          f.path = tty.path;
        }
        for (let fd = 0; fd < 3; fd++) p.fds.add(f, 0);
      } catch (e) {
        if (!(e instanceof SysError || e instanceof OutOfMemory)) throw e;
        k.exitProcess(p, 127 << 8);
        failed(e instanceof SysError ? e : new SysError(ENOMEM));
      }
    };
    t.inCall = true;
    k.enqueue(t);
    return p;
  }
}

export { SysError };
