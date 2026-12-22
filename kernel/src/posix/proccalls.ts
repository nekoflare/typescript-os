// System calls on processes and threads.
import type { Cpu } from "./cpu";
import { PAGE } from "./pool";
import { notify } from "./atomics";
import {
  ID_TYPE,
  PRIO,
  RLIMIT,
  RLIMIT_STRUCT,
  RUSAGE,
  RUSAGE_STRUCT,
  SI_CODES,
  WAIT,
} from "./abi";
import { at, fileOf, install, int, privileged, readPath, ulong } from "./calls";
import { findProgram, prepare, programOf, replace } from "./elf";
import type { Executable } from "./elf";
import * as E from "./errno";
import { fail } from "./errno";
import type { Kernel, Process, Thread } from "./process";
import { forkLdt, sysarch } from "./segments";
import { SIG, siginfoBytes } from "./signals";
import { FileNode } from "./nodes";
import { S_IFREG, stringOf } from "./vfs";

function exec(t: Thread, c: Cpu): void {
  const strings = (a: number): Uint8Array[] => {
    const out: Uint8Array[] = [];
    if (a === 0) return out;
    let total = 0;
    for (let i = 0; ; i++) {
      const s = t.readU64(a + 8 * i);
      if (s === 0) return out;
      const v = t.readStringBytes(s, 131072);
      total += v.length;
      if (total > 1 << 20 || i > 65536) fail(E.E2BIG);
      out.push(v);
    }
  };
  const dirfd = int(c, 0);
  const args = strings(ulong(c, 2)).map(stringOf);
  const env = strings(ulong(c, 3));
  let path: string;
  let file: Executable;
  if (ulong(c, 1) === 0) {
    const f = fileOf(t, dirfd);
    if (!(f.inode instanceof FileNode) || f.inode.type !== S_IFREG)
      fail(E.EACCES);
    file = programOf(t, f.inode);
    path = f.path === "" ? `/dev/fd/${dirfd}` : f.path;
  } else {
    path = readPath(t, ulong(c, 1));
    file = findProgram(t, at(t, dirfd, path), path);
  }
  replace(t, prepare(t, file, path, args.length > 0 ? args : [""], env));
  t.kernel.enqueue(t);
}

function fork(t: Thread, cpu: Cpu): number {
  const k = t.kernel;
  const p = t.proc;
  k.checkProcesses(p);
  k.checkThreads();
  const child = k.createProcess(p, p.space.fork());
  let n: Thread;
  try {
    n = k.createThread(child, child.pid);
    n.cpu.copyRegisters(cpu);
    forkLdt(p, child, n.cpu);
  } catch (e) {
    k.abandon(child);
    throw e;
  }
  n.cpu.setResult(0, 0);
  n.mask = t.mask;
  n.altStack = t.altStack;
  k.enqueue(n);
  return child.pid;
}

function threadCreate(t: Thread, cpu: Cpu): number {
  const k = t.kernel;
  const tid = k.newPid();
  if (ulong(cpu, 4) !== 0) t.writeU32(ulong(cpu, 4), tid);
  const n = k.createThread(t.proc, tid);
  n.cpu.pc = ulong(cpu, 0);
  n.cpu.setArgument(0, ulong(cpu, 1));
  n.cpu.sp = ulong(cpu, 2);
  n.cpu.tp = ulong(cpu, 3);
  n.mask = t.mask;
  k.enqueue(n);
  return 0;
}
function threadExit(t: Thread, cpu: Cpu): void {
  const at = ulong(cpu, 0);
  if (at !== 0) {
    t.writeU32(at, 0);
    notify(t, at, Infinity);
  }
  t.kernel.endThread(t, 0);
}
/** x86-64's: elsewhere that's a register the program sets itself. */
function threadPointer(t: Thread, cpu: Cpu): number {
  if (__JSOS_USER_ARCH__ !== "x86_64") fail(E.ENOSYS);
  t.cpu.tp = ulong(cpu, 0);
  return 0;
}

/** The next change of a child `match` wants: taken, unless WNOWAIT says not. */
function waitFor(
  t: Thread,
  match: (c: Process) => boolean,
  options: number,
): { child: Process; code: number; status: number } | null {
  const p = t.proc;
  const keep = (options & WAIT.WNOWAIT) !== 0;
  let any = false;
  for (const c of [...p.children]) {
    if (!match(c)) continue;
    any = true;
    if (c.status !== null) {
      if (!(options & WAIT.WEXITED)) continue;
      const s = c.status;
      const killed = (s & 0x7f) !== 0;
      if (!keep) t.kernel.reap(c);
      return {
        child: c,
        code: killed
          ? s & 0x80
            ? SI_CODES.CLD_DUMPED
            : SI_CODES.CLD_KILLED
          : SI_CODES.CLD_EXITED,
        status: killed ? s & 0x7f : s >> 8,
      };
    }
    if (options & WAIT.WSTOPPED && c.stopSignal !== 0) {
      const status = c.stopSignal;
      if (!keep) c.stopSignal = 0;
      return { child: c, code: SI_CODES.CLD_STOPPED, status };
    }
    if (options & WAIT.WCONTINUED && c.continued) {
      if (!keep) c.continued = false;
      return { child: c, code: SI_CODES.CLD_CONTINUED, status: SIG.CONT };
    }
  }
  if (!any) fail(E.ECHILD);
  return null;
}
function rusage(user: number, system: number, rss: number): Uint8Array {
  return RUSAGE_STRUCT.encode({
    ru_utime: user,
    ru_stime: system,
    ru_maxrss: Math.round(rss / 1024),
  });
}

export function processCalls(k: Kernel): void {
  const pid = (t: Thread, n: number): Process => {
    const p = n === 0 ? t.proc : k.processes.get(n);
    return p === undefined ? fail(E.ESRCH) : p;
  };
  const limit = (p: Process, res: number): { cur: number; max: number } =>
    p.limits[res] ?? fail(E.EINVAL);
  /** Processes get_priority and set_priority speak of. */
  const prioritized = (t: Thread, which: number, who: number): Process[] => {
    const all = [...k.processes.values()];
    let list: Process[];
    if (which === PRIO.PRIO_PROCESS) list = [pid(t, who)];
    else if (which === PRIO.PRIO_PGRP)
      list = all.filter((p) => p.pgid === (who === 0 ? t.proc.pgid : who));
    else if (which === PRIO.PRIO_USER)
      list = all.filter((p) => p.euid === (who === 0 ? t.proc.euid : who));
    else return fail(E.EINVAL);
    return list.length > 0 ? list : fail(E.ESRCH);
  };
  install(k, {
    exit: (t, c) => k.exitProcess(t.proc, (int(c, 0) & 255) << 8),
    fork,
    exec,
    wait: (t, c) => {
      const type = int(c, 0);
      const id = int(c, 1);
      const options = int(c, 3);
      if (!(options & (WAIT.WEXITED | WAIT.WSTOPPED | WAIT.WCONTINUED)))
        fail(E.EINVAL);
      const group = id === 0 ? t.proc.pgid : id;
      const match = (p: Process): boolean =>
        type === ID_TYPE.P_ALL ||
        (type === ID_TYPE.P_PID && p.pid === id) ||
        (type === ID_TYPE.P_PGID && p.pgid === group);
      const r = waitFor(t, match, options);
      const info = ulong(c, 2);
      if (r === null) {
        if (!(options & WAIT.WNOHANG)) return t.block([t.proc.childChange]);
        if (info !== 0) t.writeBytes(info, siginfoBytes({ signo: 0, code: 0 }));
        return 0;
      }
      if (info !== 0)
        t.writeBytes(
          info,
          siginfoBytes({
            signo: SIG.CHLD,
            code: r.code,
            pid: r.child.pid,
            uid: r.child.ruid,
            status: r.status,
          }),
        );
      if (ulong(c, 4) !== 0)
        t.writeBytes(ulong(c, 4), rusage(r.child.utime, r.child.stime, 0));
      return 0;
    },
    get_pid: (t) => t.proc.pid,
    get_ppid: (t) => t.proc.parent?.pid ?? 0,
    get_pgid: (t, c) => pid(t, int(c, 0)).pgid,
    set_pgid: (t, c) => {
      const p = pid(t, int(c, 0));
      const g = int(c, 1) === 0 ? p.pid : int(c, 1);
      if (g < 0) fail(E.EINVAL);
      if (p !== t.proc && p.parent !== t.proc) fail(E.ESRCH);
      if (p !== t.proc && p.hasExeced) fail(E.EACCES);
      if (p.session !== t.proc.session || p.session.id === p.pid) fail(E.EPERM);
      if (g !== p.pid && !k.group(g).some((q) => q.session === p.session))
        fail(E.EPERM);
      p.pgid = g;
      // Whoever waits for children in its group may have none left.
      p.parent?.childChange.wake();
      return 0;
    },
    get_sid: (t, c) => pid(t, int(c, 0)).session.id,
    set_sid: (t) => {
      const p = t.proc;
      if (k.group(p.pid).length > 0) fail(E.EPERM);
      p.session = k.newSession(p.pid);
      p.pgid = p.pid;
      p.parent?.childChange.wake();
      return p.pid;
    },
    thread_create: threadCreate,
    thread_exit: threadExit,
    thread_self: (t) => t.tid,
    thread_pointer: threadPointer,
    sysarch,
    thread_robust: (t, c) => {
      t.robustList = ulong(c, 0);
      return 0;
    },
    yield: () => 0,
    get_id: (t, c) => {
      const p = t.proc;
      return (
        [p.ruid, p.euid, p.suid, p.rgid, p.egid, p.sgid][int(c, 0)] ??
        fail(E.EINVAL)
      );
    },
    set_ids: (t, c) => {
      const p = t.proc;
      const users = int(c, 0) === 0;
      const now = users ? [p.ruid, p.euid, p.suid] : [p.rgid, p.egid, p.sgid];
      const want = [int(c, 1), int(c, 2), int(c, 3)];
      if (p.euid !== 0)
        for (const v of want) if (v !== -1 && !now.includes(v)) fail(E.EPERM);
      const next = want.map((v, i) => (v === -1 ? now[i] : v));
      if (users) [p.ruid, p.euid, p.suid] = next;
      else [p.rgid, p.egid, p.sgid] = next;
      return 0;
    },
    get_groups: (t, c) => {
      const g = t.proc.groups;
      if (int(c, 0) === 0) return g.length;
      if (int(c, 0) < g.length) fail(E.EINVAL);
      g.forEach((v, i) => t.writeU32(ulong(c, 1) + 4 * i, v));
      return g.length;
    },
    set_groups: (t, c) => {
      privileged(t);
      const n = int(c, 0);
      if (n < 0 || n > 64) fail(E.EINVAL);
      const g: number[] = [];
      for (let i = 0; i < n; i++) g.push(t.readU32(ulong(c, 1) + 4 * i));
      t.proc.groups = g;
      return 0;
    },
    get_priority: (t, c) =>
      Math.min(...prioritized(t, int(c, 0), int(c, 1)).map((p) => p.nice)),
    set_priority: (t, c) => {
      const nice = Math.max(-20, Math.min(19, int(c, 2)));
      for (const p of prioritized(t, int(c, 0), int(c, 1))) {
        if (
          t.proc.euid !== 0 &&
          t.proc.euid !== p.euid &&
          t.proc.ruid !== p.euid
        )
          fail(E.EPERM);
        if (nice < p.nice && t.proc.euid !== 0) fail(E.EACCES);
        p.nice = nice;
      }
      return 0;
    },
    get_rlimit: (t, c) => {
      const l = limit(t.proc, int(c, 0));
      t.writeBytes(
        ulong(c, 1),
        RLIMIT_STRUCT.encode({ rlim_cur: l.cur, rlim_max: l.max }),
      );
      return 0;
    },
    set_rlimit: (t, c) => {
      const p = t.proc;
      const res = int(c, 0);
      const b = t.readBytes(ulong(c, 1), RLIMIT_STRUCT.size);
      // (All ones: no limit.)
      const value = (f: "rlim_cur" | "rlim_max"): number =>
        RLIMIT_STRUCT.get(b, f) > 1e18 ? Infinity : RLIMIT_STRUCT.get(b, f);
      const l = { cur: value("rlim_cur"), max: value("rlim_max") };
      if (l.cur > l.max) fail(E.EINVAL);
      if (l.max > limit(p, res).max && p.euid !== 0) fail(E.EPERM);
      p.limits[res] = l;
      if (res === RLIMIT.RLIMIT_NOFILE) p.fds.limit = Math.min(l.cur, 1 << 20);
      return 0;
    },
    get_rusage: (t, c) => {
      const p = t.proc;
      const who = int(c, 0);
      if (who !== RUSAGE.RUSAGE_SELF && who !== RUSAGE.RUSAGE_CHILDREN)
        fail(E.EINVAL);
      t.writeBytes(
        ulong(c, 1),
        who === RUSAGE.RUSAGE_CHILDREN
          ? rusage(p.childUtime, p.childStime, 0)
          : rusage(p.utime, p.stime, p.space.resident * PAGE),
      );
      return 0;
    },
    umask: (t, c) => {
      const old = t.proc.umask;
      t.proc.umask = int(c, 0) & 0o777;
      return old;
    },
  });
}
