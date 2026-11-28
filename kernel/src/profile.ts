// Where the time goes: named spans timed with the TSC (real time, even on
// the scripted boot's virtual clock), totalled until report(). Cheap enough
// to stay on: a span is two clock reads and a map update.
import { timeNow } from "jsos:intrinsics";

type Total = { ms: number; n: number; max: number };
const totals = new Map<string, Total>();

/** The clock spans use: milliseconds since boot. */
export const clock = timeNow;

/** Adds the time since `t0` (a clock() reading) to `name`; returns now. */
export function span(name: string, t0: number): number {
  const t = timeNow();
  const ms = t - t0;
  const s = totals.get(name);
  if (s === undefined) totals.set(name, { ms, n: 1, max: ms });
  else {
    s.ms += ms;
    s.n++;
    if (ms > s.max) s.max = ms;
  }
  return t;
}

/** Adds `n` spans, `ms` in all and `max` the longest, timed elsewhere. */
export function addSpans(name: string, ms: number, n: number, max: number): void {
  if (n === 0) return;
  const s = totals.get(name);
  if (s === undefined) totals.set(name, { ms, n, max });
  else {
    s.ms += ms;
    s.n += n;
    if (max > s.max) s.max = max;
  }
}

/** The totals so far, biggest first, one line each; then starts over. */
export function report(): string[] {
  const rows = [...totals].sort((a, b) => b[1].ms - a[1].ms);
  totals.clear();
  // (no toFixed yet: TODO.md)
  const f = (x: number) => String(Math.round(x * 100) / 100);
  return rows.map(([name, s]) => `${name}: ${f(s.ms)} ms in ${s.n}, ${f(s.ms / s.n)} avg, ${f(s.max)} max`);
}
