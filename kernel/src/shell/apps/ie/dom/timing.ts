// What a page is told of its downloads: PerformanceObserver's "resource"
// entries. The engine's own know only of the sandbox's blobs (./world), so
// these are made of what IE got for the page; other kinds are the engine's.
import type { Ask, Fetched } from "./net";

type Entry = Record<string, unknown>;
type List = { getEntries(): Entry[] };
type Heard = (l: unknown, o: PerformanceObserver) => void;
type What = { type?: string; entryTypes?: string[]; buffered?: boolean };

const Native = (globalThis as any).PerformanceObserver as
  typeof globalThis.PerformanceObserver | undefined;
const { Promise } = globalThis;
const now = performance.now.bind(performance);
/** As many are kept as browsers keep. */
const KEPT = 250;
const kept: Entry[] = [];
const watching = new Set<PerformanceObserver>();
let origin = (): string => "null";
export function timingFor(o: () => string): void {
  origin = o;
}

/** `r` came, asked for as `a` at `start`. */
export function got(a: Ask, r: Fetched, start: number): void {
  if (r.error !== null || a.by === "" || /^(data|blob):/.test(a.url)) return;
  const header = (name: string): string | undefined =>
    r.headers.find(([k]) => k.toLowerCase() === name)?.[1];
  // Another site's sizes are its own business, unless it says otherwise.
  const allowed = (header("timing-allow-origin") ?? "")
    .split(",")
    .map((s) => s.trim());
  const told =
    new URL(a.url).origin === origin() ||
    allowed.includes("*") ||
    allowed.includes(origin());
  // (How long it was on the way, if that's known.)
  const encoded = header("content-encoding")
    ? Number(header("content-length") ?? 0)
    : r.body.length;
  const end = now();
  const e: Entry = {
    name: a.url,
    entryType: "resource",
    initiatorType: a.by ?? (a.script ? "script" : "other"),
    startTime: start,
    fetchStart: start,
    responseEnd: end,
    duration: end - start,
    encodedBodySize: told ? encoded : 0,
    decodedBodySize: told ? r.body.length : 0,
    transferSize: told ? encoded + 300 : 0,
    responseStatus: told ? r.status : 0,
  };
  e.toJSON = () => ({ ...e });
  if (kept.length < KEPT) kept.push(e);
  for (const o of watching) o.take([e]);
}

const listOf = (l: Entry[]): List & Record<string, unknown> => ({
  getEntries: () => [...l],
  getEntriesByType: (t: string) => l.filter((e) => e.entryType === t),
  getEntriesByName: (n: string) => l.filter((e) => e.name === n),
});

export class PerformanceObserver {
  static get supportedEntryTypes(): readonly string[] {
    return [
      ...new Set([...(Native?.supportedEntryTypes ?? []), "resource"]),
    ].sort();
  }
  private readonly native: globalThis.PerformanceObserver | null;
  private records: Entry[] = [];
  constructor(private readonly heard: Heard) {
    if (typeof heard !== "function")
      throw new TypeError("PerformanceObserver: the callback isn't a function");
    this.native =
      Native === undefined ? null : new Native((l) => heard(l, this));
  }
  observe(o: What): void {
    const types = o.entryTypes ?? (o.type === undefined ? [] : [o.type]);
    if (types.includes("resource")) {
      watching.add(this);
      if (o.buffered === true) this.take(kept);
    }
    const others = types.filter((t) => t !== "resource");
    if (others.length === 0) return;
    this.native?.observe(
      o.entryTypes === undefined ? (o as object) : { entryTypes: others },
    );
  }
  disconnect(): void {
    watching.delete(this);
    this.records = [];
    this.native?.disconnect();
  }
  takeRecords(): Entry[] {
    const l = this.records;
    this.records = [];
    return [...l, ...((this.native?.takeRecords() ?? []) as object as Entry[])];
  }
  /** (Ours: not a page's to call.) */
  take(l: Entry[]): void {
    if (l.length === 0) return;
    const first = this.records.length === 0;
    this.records.push(...l);
    if (first)
      void Promise.resolve().then(() => {
        const l = this.records;
        this.records = [];
        if (l.length > 0) this.heard(listOf(l), this);
      });
  }
}
