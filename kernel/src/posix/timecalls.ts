// System calls on clocks and timers.
import { CLOCK, SI, SIGEV, TIMER_ABSTIME, TIMER_NOTIFY } from "./abi";
import { install, int, long, nanoseconds, time, ulong } from "./calls";
import * as E from "./errno";
import { fail } from "./errno";
import type { Kernel, Process, Thread, Timer } from "./process";
import { SIG } from "./signals";
import type { SigInfo } from "./signals";
import { now } from "./vfs";

function clockNow(t: Thread, clock: number): number {
  switch (clock) {
    case CLOCK.CLOCK_REALTIME:
      return now();
    case CLOCK.CLOCK_MONOTONIC:
      return t.kernel.now();
    case CLOCK.CLOCK_PROCESS_CPUTIME_ID:
    case CLOCK.CLOCK_THREAD_CPUTIME_ID:
      return t.proc.time;
  }
  return fail(E.EINVAL);
}

/** Timers a process can have. */
const TIMER_MAX = 256;
/** A timer doesn't go off again sooner than this (ms): whatever it missed counts as overrun. */
const TIMER_GAP = 0.5;
/** The largest overrun that's counted (DELAYTIMER_MAX). */
const OVERRUN_MAX = 0x7fffffff;

/** When a timer that went off at `at` does so next, and how often it should have in between. */
function rearmed(
  at: number,
  interval: number,
  now: number,
): { at: number; missed: number } {
  const next = at + interval;
  const missed = Math.max(0, Math.ceil((now + TIMER_GAP - next) / interval));
  return { at: Math.max(next + missed * interval, now + TIMER_GAP), missed };
}

type PosixTimer = {
  clock: number;
  notify: number;
  signo: number;
  value: bigint;
  thread: number;
  timer: Timer | null;
  at: number;
  interval: number;
  /** Its signal, while it's pending; how often it expired since, and how often while the last one was. */
  queued: SigInfo | null;
  missed: number;
  overrun: number;
};

export function timeCalls(k: Kernel): void {
  const timerOf = (t: Thread, id: number): PosixTimer =>
    (t.proc.posixTimers.get(id) as PosixTimer | undefined) ?? fail(E.EINVAL);
  const left = (x: { timer: Timer | null; at: number }): number =>
    x.timer === null ? 0 : Math.max(0.000001, x.at - k.now());
  /** Two times, in nanoseconds. */
  const putTimes = (t: Thread, addr: number, a: number, b: number): void => {
    if (addr === 0) return;
    t.writeU64(addr, nanoseconds(a));
    t.writeU64(addr + 8, nanoseconds(b));
  };
  const setAlarm = (p: Process, value: number, interval: number): void => {
    if (p.itimer !== null) k.cancel(p.itimer);
    p.itimer = null;
    p.itimerInterval = interval;
    p.itimerAt = 0;
    if (value <= 0) return;
    const arm = (when: number): void => {
      p.itimerAt = when;
      p.itimer = k.after(when, () => {
        p.itimer = null;
        p.itimerAt = 0;
        p.signal({ signo: SIG.ALRM, code: SI.SI_USER });
        if (p.itimerInterval > 0)
          arm(rearmed(when, p.itimerInterval, k.now()).at);
      });
    };
    arm(k.now() + value);
  };
  install(k, {
    clock_get: (t, c) => nanoseconds(clockNow(t, int(c, 0))),
    clock_set: (t, c) => {
      clockNow(t, int(c, 0));
      return fail(E.EPERM);
    },
    clock_resolution: (t, c) => {
      clockNow(t, int(c, 0));
      return 1000;
    },
    sleep: (t, c) => {
      t.call.noRestart = true;
      const clock = int(c, 0);
      const absolute = (int(c, 1) & TIMER_ABSTIME) !== 0;
      if (t.call.deadline === undefined) {
        if (clock === CLOCK.CLOCK_THREAD_CPUTIME_ID) fail(E.EINVAL);
        if (long(c, 2) < 0 && !absolute) fail(E.EINVAL);
        const there = clockNow(t, clock);
        t.call.deadline = k.now() + time(c, 2) - (absolute ? there : 0);
      }
      const until = t.call.deadline;
      if (until <= k.now() || t.timedOut) return 0;
      const rest = ulong(c, 3);
      if (!absolute && rest !== 0)
        t.call.interrupted = () =>
          t.writeU64(rest, nanoseconds(Math.max(0, until - k.now())));
      return t.block([], until);
    },
    timer_create: (t, c) => {
      const p = t.proc;
      clockNow(t, int(c, 0));
      if (p.posixTimers.size >= TIMER_MAX) fail(E.EAGAIN);
      let id = 0;
      while (p.posixTimers.has(id)) id++;
      const x: PosixTimer = {
        clock: int(c, 0),
        notify: SIGEV.SIGEV_SIGNAL,
        signo: SIG.ALRM,
        value: BigInt(id),
        thread: 0,
        timer: null,
        at: 0,
        interval: 0,
        queued: null,
        missed: 0,
        overrun: 0,
      };
      if (ulong(c, 1) !== 0) {
        const b = t.readBytes(ulong(c, 1), TIMER_NOTIFY.size);
        x.notify = TIMER_NOTIFY.get(b, "notify");
        x.signo = TIMER_NOTIFY.get(b, "signo");
        x.thread = TIMER_NOTIFY.get(b, "thread");
        x.value = TIMER_NOTIFY.set(b, "value");
        if (
          x.notify !== SIGEV.SIGEV_NONE &&
          (x.signo < 1 || x.signo > SIG.RTMAX)
        )
          fail(E.EINVAL);
        if (x.thread !== 0 && k.threads.get(x.thread)?.proc !== p)
          fail(E.EINVAL);
      }
      p.posixTimers.set(id, x);
      return id;
    },
    timer_delete: (t, c) => {
      const x = timerOf(t, int(c, 0));
      if (x.timer !== null) k.cancel(x.timer);
      t.proc.posixTimers.delete(int(c, 0));
      return 0;
    },
    timer_set: (t, c) => {
      const p = t.proc;
      const x = timerOf(t, int(c, 0));
      const value = time(c, 2);
      if (value < 0 || time(c, 3) < 0) fail(E.EINVAL);
      putTimes(t, ulong(c, 4), left(x), x.interval);
      if (x.timer !== null) k.cancel(x.timer);
      x.timer = null;
      x.interval = time(c, 3);
      x.missed = x.overrun = 0;
      if (value === 0) return 0;
      const id = int(c, 0);
      const fire = (): void => {
        x.timer = null;
        const named = x.thread !== 0 ? k.threads.get(x.thread) : undefined;
        const thread = named?.proc === p ? named : undefined;
        if (x.queued !== null) x.missed = Math.min(OVERRUN_MAX, x.missed + 1);
        else if (x.notify !== SIGEV.SIGEV_NONE) {
          const info: SigInfo = {
            signo: x.signo,
            code: SI.SI_TIMER,
            pid: id,
            value: x.value,
          };
          info.taken = () => {
            x.queued = null;
            x.overrun = x.missed;
            x.missed = 0;
          };
          if (thread !== undefined) p.signalThread(thread, info);
          else p.signal(info);
          if (
            (thread !== undefined ? thread.pending : p.pending).includes(info)
          )
            x.queued = info;
        }
        if (x.interval > 0 && p.status === null) {
          const next = rearmed(x.at, x.interval, k.now());
          if (x.queued !== null)
            x.missed = Math.min(OVERRUN_MAX, x.missed + next.missed);
          arm(next.at);
        }
      };
      const arm = (when: number): void => {
        x.at = when;
        x.timer = k.after(when, fire);
      };
      arm(
        k.now() +
          value -
          (int(c, 1) & TIMER_ABSTIME ? clockNow(t, x.clock) : 0),
      );
      return 0;
    },
    timer_get: (t, c) => {
      const x = timerOf(t, int(c, 0));
      putTimes(t, ulong(c, 1), left(x), x.interval);
      return 0;
    },
    timer_overrun: (t, c) => timerOf(t, int(c, 0)).overrun,
    alarm: (t, c) => {
      const p = t.proc;
      putTimes(
        t,
        ulong(c, 2),
        p.itimerAt === 0 ? 0 : Math.max(0.000001, p.itimerAt - k.now()),
        p.itimerInterval,
      );
      if (long(c, 0) >= 0) setAlarm(p, time(c, 0), Math.max(0, time(c, 1)));
      return 0;
    },
  });
}
