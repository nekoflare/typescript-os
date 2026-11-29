// /proc: what programs look at processes and the system through.
import { EINVAL, ENOENT, fail } from "./errno";
import { PAGE } from "../riscv/pool";
import type { TcpSocket } from "./inet";
import type { Kernel, Process, Thread } from "./process";
import { State } from "./process";
import { SIG } from "./signals";
import { Directory, FileSystem, Inode, MagicLink, OpenFile, S_IFREG, Symlink, bytesOf, pathOf } from "./vfs";

/** A file whose contents are made when it's opened. */
class TextFile extends Inode {
  constructor(
    fs: FileSystem,
    mode: number,
    private readonly text: (t: Thread | null) => string,
    private readonly store: ((t: Thread, s: string) => void) | null = null,
  ) {
    super(fs, S_IFREG | mode, 0, 0);
  }
  open(t: Thread | null, flags: number): OpenFile {
    return new TextOpen(this, flags, bytesOf(this.text(t)), this.store);
  }
  override truncate(): void {}
}
class TextOpen extends OpenFile {
  constructor(
    inode: Inode,
    flags: number,
    private readonly data: Uint8Array,
    private readonly store: ((t: Thread, s: string) => void) | null,
  ) {
    super(inode, flags);
  }
  override get seekable(): boolean {
    return true;
  }
  read(_t: Thread, out: Uint8Array): number {
    const n = this.readAt(out, this.pos);
    this.pos += n;
    return n;
  }
  override readAt(out: Uint8Array, pos: number): number {
    const n = Math.max(0, Math.min(out.length, this.data.length - pos));
    out.set(this.data.subarray(pos, pos + n));
    return n;
  }
  write(t: Thread, data: Uint8Array): number {
    if (this.store === null) return fail(EINVAL);
    let s = "";
    for (let i = 0; i < data.length; i++) s += String.fromCharCode(data[i]);
    this.store(t, s.replace(/\n$/, ""));
    return data.length;
  }
}

/** A directory whose entries are made when they're looked for. */
class DynamicDirectory extends Directory {
  private readonly made = new Map<string, Inode>();
  constructor(
    fs: FileSystem,
    parent: Directory | null,
    private readonly find: (name: string) => Inode | undefined,
    private readonly names: () => string[],
    mode = 0o555,
  ) {
    super(fs, mode, 0, 0, parent);
  }
  lookup(name: string): Inode | undefined {
    const old = this.made.get(name);
    if (old !== undefined && !(old instanceof MagicLink) && this.names().includes(name)) return old;
    const i = this.find(name);
    if (i === undefined) {
      this.made.delete(name);
      return undefined;
    }
    this.made.set(name, i);
    if (i instanceof Directory) {
      i.parent = this;
      i.name = name;
    }
    return i;
  }
  entries(): [string, Inode][] {
    const out: [string, Inode][] = [];
    for (const n of this.names()) {
      const i = this.lookup(n);
      if (i !== undefined) out.push([n, i]);
    }
    return out;
  }
}

const kb = (bytes: number): string => String(Math.round(bytes / 1024)).padStart(8);

export class ProcFs extends FileSystem {
  constructor(private readonly k: Kernel) {
    super("proc", null);
    const fixed: Record<string, () => Inode> = {
      self: () => new MagicLink(this, "self", (t) => (t === null ? fail(ENOENT) : String(t.proc.pid))),
      "thread-self": () => new MagicLink(this, "thread-self", (t) => (t === null ? fail(ENOENT) : `${t.proc.pid}/task/${t.tid}`)),
      meminfo: () => this.text(() => this.meminfo()),
      cpuinfo: () => this.text(() => this.cpuinfo()),
      uptime: () => this.text(() => `${Math.round(k.now() / 10) / 100} ${Math.round(k.idleTime / 10) / 100}\n`),
      loadavg: () => this.text(() => `0.00 0.00 0.00 ${[...k.threads.values()].filter((t) => t.state === State.Runnable).length}/${k.threads.size} ${k.processes.size}\n`),
      version: () => this.text(() => "TypeScriptOS version 0.1 (TypeScript, on an emulated riscv64)\n"),
      stat: () => this.text(() => this.stat()),
      mounts: () => new Symlink(this, 0, 0, "self/mounts"),
      filesystems: () => this.text(() => "nodev\ttmpfs\nnodev\tproc\nnodev\tdevpts\n"),
      net: () => {
        const files: Record<string, () => Inode> = {
          dev: () => this.text((t) => k.inet.devices(t)),
          route: () => this.text(() => k.inet.routes()),
          tcp: () => this.text(() => k.inet.table(k.inet.tcp.all(), (s) => (s as TcpSocket).state)),
          udp: () => this.text(() => k.inet.table(k.inet.udp.all(), (s) => (s.connected ? 1 : 7))),
        };
        return new DynamicDirectory(this, null, (n) => files[n]?.(), () => Object.keys(files));
      },
      sys: () =>
        new DynamicDirectory(this, null, (n) => (n === "kernel" ? this.sysKernel() : undefined), () => ["kernel"]),
    };
    this.root = new DynamicDirectory(
      this,
      null,
      (name) => {
        if (name in fixed) return fixed[name]();
        const p = k.processes.get(Number(name));
        return p !== undefined && String(p.pid) === name ? this.process(p) : undefined;
      },
      () => [...Object.keys(fixed), ...[...k.processes.keys()].map(String)],
    );
  }
  private text(f: (t: Thread | null) => string, mode = 0o444): TextFile {
    return new TextFile(this, mode, f);
  }
  private sysKernel(): Directory {
    const files: Record<string, () => Inode> = {
      hostname: () => new TextFile(this, 0o644, () => `${this.k.hostname}\n`, (_t, s) => void (this.k.hostname = s)),
      ostype: () => this.text(() => "TypeScriptOS\n"),
      osrelease: () => this.text(() => "0.1\n"),
      pid_max: () => this.text(() => "4194304\n"),
    };
    return new DynamicDirectory(this, null, (n) => files[n]?.(), () => Object.keys(files));
  }

  private meminfo(): string {
    const pool = this.k.pool;
    const total = pool.frames * PAGE;
    const free = pool.available * PAGE;
    return `MemTotal:       ${kb(total)} kB\nMemFree:        ${kb(free)} kB\nMemAvailable:   ${kb(free)} kB\nBuffers:        ${kb(0)} kB\nCached:         ${kb(0)} kB\nSwapTotal:      ${kb(0)} kB\nSwapFree:       ${kb(0)} kB\n`;
  }
  private cpuinfo(): string {
    return "processor\t: 0\nhart\t\t: 0\nisa\t\t: rv64imafdcbv_zicsr_zifencei_zicond_zfa_zfhmin_zcb_zvbb_zvfhmin (RVA23U64)\nuarch\t\t: TypeScript\n";
  }
  private stat(): string {
    let user = 0;
    let system = 0;
    for (const p of this.k.processes.values()) {
      user += p.utime;
      system += p.stime;
    }
    const t = (ms: number): number => Math.round(ms / 10);
    return `cpu  ${t(user)} 0 ${t(system)} ${t(this.k.idleTime)} 0 0 0 0 0 0\ncpu0 ${t(user)} 0 ${t(system)} ${t(this.k.idleTime)} 0 0 0 0 0 0\nbtime ${Math.floor(this.k.bootTime / 1000)}\nprocesses ${this.k.processes.size}\n`;
  }

  private process(p: Process): Directory {
    const k = this.k;
    const files: Record<string, () => Inode> = {
      exe: () => new MagicLink(this, p.exe, () => p.exe),
      cwd: () => new MagicLink(this, pathOf(p.cwd, p.root), () => p.cwd),
      root: () => new MagicLink(this, pathOf(p.root, k.root), () => p.root),
      cmdline: () => this.text(() => p.args.map((a) => `${a}\0`).join("")),
      environ: () => new TextFile(this, 0o400, () => p.env.map((a) => `${a}\0`).join("")),
      comm: () => this.text(() => `${p.name}\n`),
      stat: () => this.text(() => this.processStat(p)),
      statm: () => this.text(() => `${Math.round(vsize(p) / PAGE)} ${p.space.resident} 0 0 0 0 0\n`),
      status: () => this.text(() => this.processStatus(p)),
      maps: () => this.text(() => this.maps(p)),
      mounts: () => this.text(() => "rootfs / tmpfs rw 0 0\ndev /dev tmpfs rw 0 0\ndevpts /dev/pts devpts rw 0 0\nproc /proc proc rw 0 0\ntmpfs /tmp tmpfs rw 0 0\ntmpfs /run tmpfs rw 0 0\n"),
      limits: () => this.text(() => "Limit                     Soft Limit           Hard Limit           Units\n"),
      fd: () => this.fds(p),
      task: () =>
        new DynamicDirectory(
          this,
          null,
          (n) => (p.threads.some((t) => String(t.tid) === n) ? new DynamicDirectory(this, null, (f) => (f === "fd" ? undefined : files[f]?.()), () => Object.keys(files).filter((f) => f !== "task")) : undefined),
          () => p.threads.map((t) => String(t.tid)),
        ),
    };
    const d = new DynamicDirectory(this, null, (n) => files[n]?.(), () => Object.keys(files));
    d.uid = p.euid;
    d.gid = p.egid;
    return d;
  }
  private fds(p: Process): Directory {
    return new DynamicDirectory(
      this,
      null,
      (n) => {
        const fd = Number(n);
        const e = String(fd) === n ? p.fds.get(fd) : null;
        if (e === null) return undefined;
        const l = new MagicLink(this, describe(e.file, p), () => e.file.inode);
        l.mode = (l.mode & ~0o777) | (e.file.readable ? 0o500 : 0) | (e.file.writable ? 0o300 : 0);
        return l;
      },
      () => p.fds.fds.flatMap((e, i) => (e === null ? [] : [String(i)])),
      0o500,
    );
  }
  private state(p: Process): string {
    if (p.status !== null) return "Z";
    if (p.stopped) return "T";
    return p.threads.some((t) => t.state === State.Runnable) ? "R" : "S";
  }
  private processStat(p: Process): string {
    const tty = p.session.tty;
    const t = (ms: number): number => Math.round(ms / 10);
    return `${[
      p.pid, `(${p.name})`, this.state(p), p.parent?.pid ?? 0, p.pgid, p.session.id, tty === null ? 0 : (136 << 8) | tty.index, tty === null ? -1 : tty.foreground,
      0, 0, 0, 0, 0, t(p.utime), t(p.stime), t(p.childUtime), t(p.childStime), 20 + p.nice, p.nice, p.threads.length, 0, t(p.startTime), vsize(p), p.space.resident,
      "18446744073709551615", 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, SIG.CHLD, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    ].join(" ")}\n`;
  }
  private processStatus(p: Process): string {
    const names: Record<string, string> = { R: "R (running)", S: "S (sleeping)", T: "T (stopped)", Z: "Z (zombie)" };
    return `Name:\t${p.name}\nState:\t${names[this.state(p)]}\nTgid:\t${p.pid}\nPid:\t${p.pid}\nPPid:\t${p.parent?.pid ?? 0}\nUid:\t${p.ruid}\t${p.euid}\t${p.suid}\t${p.euid}\nGid:\t${p.rgid}\t${p.egid}\t${p.sgid}\t${p.egid}\nFDSize:\t${p.fds.fds.length}\nGroups:\t${p.groups.join(" ")}\nVmSize:\t${kb(vsize(p))} kB\nVmRSS:\t${kb(p.space.resident * PAGE)} kB\nThreads:\t${p.threads.length}\n`;
  }
  private maps(p: Process): string {
    const hex = (v: number): string => v.toString(16).padStart(8, "0");
    return p.space.mappings
      .map((m) => {
        const inode = m.source instanceof Inode ? m.source.ino : 0;
        const prot = `${m.prot & 1 ? "r" : "-"}${m.prot & 2 ? "w" : "-"}${m.prot & 4 ? "x" : "-"}${m.shared ? "s" : "p"}`;
        return `${hex(m.start)}-${hex(m.end)} ${prot} ${hex(m.offset)} 00:00 ${inode}${m.name === "" ? "" : ` ${m.name}`}\n`;
      })
      .join("");
  }
}

function vsize(p: Process): number {
  let n = 0;
  for (const m of p.space.mappings) n += m.end - m.start;
  return n;
}

/** What a file descriptor's link says: the path it was opened by, or what it is. */
function describe(f: OpenFile, p: Process): string {
  const opened = (f as { path?: string }).path;
  if (opened !== undefined) return opened;
  if (f.inode instanceof Directory) return pathOf(f.inode, p.root);
  const kinds: Record<number, string> = { 0o010000: "pipe", 0o140000: "socket" };
  return `${kinds[f.inode.type] ?? "anon_inode"}:[${f.inode.ino}]`;
}
