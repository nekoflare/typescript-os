// System calls on signals.
import { SI, SIGACTION, SIG_HOW, SS, STACK } from "./abi";
import { install, int, sigset, ulong, wait } from "./calls";
import * as E from "./errno";
import { fail } from "./errno";
import { temporaryMask } from "./files";
import { SIGQUEUE_MAX } from "./process";
import type { Kernel, Process, Thread } from "./process";
import {
  SIG,
  UNBLOCKABLE,
  altStackBytes,
  onAltStack,
  siginfoBytes,
  signalReturn,
  signalStackBytes,
} from "./signals";
import type { SigInfo } from "./signals";

export function signalCalls(k: Kernel): void {
  const check = (sig: number): void => {
    if (sig < 0 || sig > SIG.RTMAX) fail(E.EINVAL);
  };
  const may = (p: Process, q: Process, sig: number): boolean =>
    p.euid === 0 ||
    p.ruid === q.ruid ||
    p.euid === q.ruid ||
    p.euid === q.suid ||
    p.ruid === q.suid ||
    (sig === SIG.CONT && p.session === q.session);
  const kill = (t: Thread, to: number, info: SigInfo): number => {
    const p = t.proc;
    check(info.signo);
    let list: Process[];
    if (to > 0) {
      const q = k.processes.get(to);
      list = q === undefined ? [] : [q];
    } else if (to === 0) list = k.group(p.pgid);
    else if (to === -1)
      list = [...k.processes.values()].filter((q) => q.pid !== 1 && q !== p);
    else list = k.group(-to);
    if (list.length === 0) fail(E.ESRCH);
    const allowed = list.filter((q) => may(p, q, info.signo));
    if (allowed.length === 0) fail(E.EPERM);
    if (
      info.signo >= 32 &&
      allowed.every((q) => q.pending.length >= SIGQUEUE_MAX)
    )
      fail(E.EAGAIN);
    if (info.signo !== 0) for (const q of allowed) q.signal({ ...info });
    return 0;
  };
  const from = (t: Thread, signo: number, code: number): SigInfo => ({
    signo,
    code,
    pid: t.proc.pid,
    uid: t.proc.ruid,
  });
  install(k, {
    kill: (t, c) => kill(t, int(c, 0), from(t, int(c, 1), SI.SI_USER)),
    sigqueue: (t, c) => {
      const code = int(c, 3);
      if (
        code !== SI.SI_QUEUE &&
        code !== SI.SI_ASYNCIO &&
        code !== SI.SI_MESGQ
      )
        fail(E.EINVAL);
      return kill(t, int(c, 0), {
        ...from(t, int(c, 1), code),
        value: sigset(c, 2),
      });
    },
    thread_kill: (t, c) => {
      const n = k.threads.get(int(c, 1));
      const sig = int(c, 2);
      check(sig);
      if (n === undefined || n.proc.pid !== int(c, 0)) fail(E.ESRCH);
      // (Another process's, too, as kill allows: Wine's server suspends threads so.)
      if (!may(t.proc, n.proc, sig)) fail(E.EPERM);
      if (sig !== 0) n.proc.signalThread(n, from(t, sig, SI.SI_TKILL));
      return 0;
    },
    sigaction: (t, c) => {
      const p = t.proc;
      const sig = int(c, 0);
      if (sig < 1 || sig > SIG.RTMAX) fail(E.EINVAL);
      const a = p.actions[sig];
      const old = SIGACTION.encode({
        sa_handler: a.handler,
        sa_mask: a.mask,
        sa_flags: a.flags,
      });
      if (ulong(c, 1) !== 0) {
        const b = t.readBytes(ulong(c, 1), SIGACTION.size);
        const handler = SIGACTION.get(b, "sa_handler");
        if ((sig === SIG.KILL || sig === SIG.STOP) && handler !== 0)
          fail(E.EINVAL);
        a.handler = handler;
        a.flags = SIGACTION.get(b, "sa_flags");
        a.mask = SIGACTION.set(b, "sa_mask") & ~UNBLOCKABLE;
        // What's pending and now ignored goes.
        if (p.ignores(sig)) {
          p.pending = p.pending.filter((i) => i.signo !== sig);
          for (const n of p.threads)
            n.pending = n.pending.filter((i) => i.signo !== sig);
        }
      }
      if (ulong(c, 2) !== 0) t.writeBytes(ulong(c, 2), old);
      return 0;
    },
    sigmask: (t, c) => {
      const old = t.mask;
      const set = sigset(c, 1) & ~UNBLOCKABLE;
      switch (int(c, 0)) {
        case 0:
          break;
        case SIG_HOW.SIG_BLOCK:
          t.mask |= set;
          break;
        case SIG_HOW.SIG_UNBLOCK:
          t.mask &= ~set;
          break;
        case SIG_HOW.SIG_SETMASK:
          t.mask = set;
          break;
        default:
          fail(E.EINVAL);
      }
      return old;
    },
    sigpending: (t) => {
      let m = 0n;
      for (const i of [...t.pending, ...t.proc.pending])
        if (t.isBlocked(i.signo)) m |= 1n << BigInt(i.signo - 1);
      return m;
    },
    sigsuspend: (t, c) => {
      temporaryMask(t, sigset(c, 0));
      t.call.noRestart = true;
      return t.block([]);
    },
    sigwait: (t, c) => {
      const want = sigset(c, 0);
      const take = (list: SigInfo[]): SigInfo | undefined => {
        const i = list.findIndex(
          (s) => ((want >> BigInt(s.signo - 1)) & 1n) !== 0n,
        );
        return i < 0 ? undefined : list.splice(i, 1)[0];
      };
      const info = take(t.pending) ?? take(t.proc.pending);
      if (info !== undefined) {
        info.taken?.();
        if (ulong(c, 1) !== 0) t.writeBytes(ulong(c, 1), siginfoBytes(info));
        return info.signo;
      }
      if (t.timedOut) fail(E.EAGAIN);
      if (t.call.waitMask !== undefined && t.hasSignal()) fail(E.EINTR);
      if (t.call.deadline === undefined) t.call.deadline = k.now() + wait(c, 2);
      if (t.call.deadline <= k.now()) fail(E.EAGAIN);
      t.call.waitMask = want;
      return t.block([], t.call.deadline);
    },
    sigaltstack: (t, c) => {
      const old = altStackBytes(t);
      if (ulong(c, 0) !== 0) {
        if (onAltStack(t, t.cpu.sp)) fail(E.EPERM);
        const b = t.readBytes(ulong(c, 0), STACK.size);
        const flags = STACK.get(b, "ss_flags");
        const size = STACK.get(b, "ss_size");
        if (flags & ~SS.SS_DISABLE) fail(E.EINVAL);
        // (Less than a frame takes: AT_MINSIGSTKSZ, sysconf's _SC_MINSIGSTKSZ.)
        if (
          !(flags & SS.SS_DISABLE) &&
          size < signalStackBytes(t.cpu.fp.length)
        )
          fail(E.ENOMEM);
        t.altStack =
          flags & SS.SS_DISABLE ? null : { sp: STACK.get(b, "ss_sp"), size };
      }
      if (ulong(c, 1) !== 0) t.writeBytes(ulong(c, 1), old);
      return 0;
    },
    signal_entry: (t, c) => {
      t.proc.signalEntry = ulong(c, 0);
      return 0;
    },
    signal_return: (t, c) => {
      if (!signalReturn(t, ulong(c, 0))) k.exitProcess(t.proc, SIG.SEGV | 0x80);
    },
  });
}
