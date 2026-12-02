// Where IE's time goes, on the serial console ("ie: ..." lines): each page
// loaded, each layout and each slow paint, with what took the time in it
// (spans timed with the TSC, and counts). Off with PERF = false.
import { timeNow } from "jsos:intrinsics";
import { log } from "@/shell/log";

export const PERF = true;

type Total = { ms: number; n: number };
const totals = new Map<string, Total>();

/** Now, in milliseconds (with a fraction). */
export const now = timeNow;

/** Adds the time since `t0` (a now() reading) to `name`; returns now. */
export function span(name: string, t0: number): number {
  const t = timeNow();
  if (!PERF) return t;
  const s = totals.get(name);
  if (s === undefined) totals.set(name, { ms: t - t0, n: 1 });
  else {
    s.ms += t - t0;
    s.n++;
  }
  return t;
}

/** Counts `k` of `name` (no time). */
export function count(name: string, k = 1): void {
  if (!PERF) return;
  const s = totals.get(name);
  if (s === undefined) totals.set(name, { ms: -1, n: k });
  else s.n += k;
}

const ms = (v: number) => (v >= 10 ? Math.round(v) : Math.round(v * 10) / 10);

/** Prints `title` and what was totalled since the last report (biggest first), and starts over. */
export function report(title: string): void {
  if (!PERF) return;
  const rows = [...totals].sort((a, b) => b[1].ms - a[1].ms);
  totals.clear();
  const parts = rows.map(([name, s]) =>
    s.ms < 0
      ? `${name} ${s.n}`
      : s.n === 1
        ? `${name} ${ms(s.ms)} ms`
        : `${name} ${ms(s.ms)} ms/${s.n}`,
  );
  log("ie", parts.length === 0 ? title : `${title}: ${parts.join(", ")}`);
}

/** Prints one line. */
export function note(line: string): void {
  if (PERF) log("ie", line);
}

/** Drops what was totalled (work that isn't to be reported). */
export function discard(): void {
  totals.clear();
}

export { ms as round };
