// The buffer cache: 4 KiB pages of disks, read and written by bytes, what
// file systems go through. Every disk's pages share one budget (1/16 of
// memory, at least 8 MiB), allocated as it fills, least recently used
// pages going first. Reads of consecutive missing pages are one request;
// reading on from where the last read ended reads ahead. Writes stay in
// the cache (write-back) until sync(): of a disk, of every disk
// (syncAll), and on their own 5 s after a page was first dirtied.
//
// A page being used by an operation is pinned, so nothing evicts it
// while that operation waits for something else. Two readers of a page
// share its one read (its `loading` promise).
//
// A partition and its disk have caches of their own: whatever reads a
// whole disk (partition tables) reads it directly, never through a cache.
import { machineInfo, print } from "jsos:intrinsics";
import { sleep } from "@/hw/wait";
import type { Disk } from "./disk";

export const PAGE = 4096;
/** Pages read ahead of a read that carries on from the last. */
const READ_AHEAD = 32;
/** Dirty pages written back in one request at most. */
const WRITE_RUN = 64;
/** How long a dirty page waits before being written back. */
const WRITE_BACK_MS = 5000;
/** Pages the pool grows by. */
const CHUNK = 64;

class Slot {
  cache: BlockCache | null = null;
  index = 0;
  dirty = false;
  /** Bumped on every write: a write-back marks it clean only if nothing wrote it meanwhile. */
  gen = 0;
  pins = 0;
  loading: Promise<void> | null = null;
  constructor(readonly bytes: Uint8Array) {}
}

// ---------------------------------------------------------------- the pool

const budget = Math.max(2048, Math.floor(machineInfo().memory / 16 / PAGE));
let allocated = 0;
const free: Slot[] = [];
/** Pages in use, least recently used first (a Map keeps insertion order: touching one is delete + set). */
const lru = new Map<Slot, true>();
const caches = new Set<BlockCache>();

export type CacheStats = {
  pages: number;
  budget: number;
  dirty: number;
  hits: number;
  misses: number;
};
const totals = { hits: 0, misses: 0 };

/** How full the cache is, every disk's together. */
export function cacheStats(): CacheStats {
  let dirty = 0;
  for (const s of lru.keys()) if (s.dirty) dirty++;
  return {
    pages: lru.size,
    budget,
    dirty,
    hits: totals.hits,
    misses: totals.misses,
  };
}

function touch(s: Slot): void {
  lru.delete(s);
  lru.set(s, true);
}

function release(s: Slot): void {
  // (Its disk went while it was used: abandon().)
  if (s.cache === null) return;
  s.cache.forget(s);
  lru.delete(s);
  s.cache = null;
  s.dirty = false;
  s.loading = null;
  s.pins = 0;
  free.push(s);
}

/** A page of a disk that went, which is still being read into or written: nobody's again, as that may come yet. */
function abandon(s: Slot): void {
  s.cache?.forget(s);
  lru.delete(s);
  s.cache = null;
  s.dirty = false;
  allocated--;
}

/** A page from the free list, a new one while under budget, or the least recently used clean one; null if every page is pinned or dirty. */
function takeNow(): Slot | null {
  const f = free.pop();
  if (f !== undefined) return f;
  if (allocated < budget) {
    const n = Math.min(CHUNK, budget - allocated);
    const mem = new Uint8Array(n * PAGE);
    for (let i = 1; i < n; i++)
      free.push(new Slot(mem.subarray(i * PAGE, (i + 1) * PAGE)));
    allocated += n;
    return new Slot(mem.subarray(0, PAGE));
  }
  for (const s of lru.keys()) {
    if (s.pins === 0 && !s.dirty && s.loading === null) {
      release(s);
      return free.pop()!;
    }
  }
  return null;
}

/** A page, writing back dirty ones to make room when that's what it takes. */
async function take(): Promise<Slot> {
  for (;;) {
    const s = takeNow();
    if (s !== null) return s;
    let victim: BlockCache | null = null;
    for (const v of lru.keys())
      if (v.pins === 0 && v.dirty && v.cache !== null) {
        victim = v.cache;
        break;
      }
    if (victim === null) throw new Error("block cache: every page is in use");
    await victim.sync();
  }
}

/** Whether any disk has pages in the cache that aren't on it yet. */
export function anyDirty(): boolean {
  for (const s of lru.keys()) if (s.dirty) return true;
  return false;
}

/** Writes back every disk's dirty pages and flushes the disks. */
export async function syncAll(): Promise<void> {
  const errors: unknown[] = [];
  for (const c of [...caches])
    try {
      await c.sync();
    } catch (e) {
      errors.push(e);
    }
  if (errors.length) throw errors[0];
}

// ---------------------------------------------------------------- a disk's

export class BlockCache {
  private readonly pages = new Map<number, Slot>();
  private readonly perPage: number;
  /** Pages the disk has (the last may be partial). */
  private readonly count: number;
  /** Where the last read ended (a page index), for reading ahead. */
  private nextRead = -1;
  private syncing: Promise<void> | null = null;
  private timer = false;
  /** Pages were written that the disk wasn't yet told to keep. */
  private unkept = false;

  constructor(readonly disk: Disk) {
    if (disk.sectorSize > PAGE)
      throw new Error(
        `${disk.name}: the cache doesn't take ${disk.sectorSize}-byte sectors`,
      );
    this.perPage = PAGE / disk.sectorSize;
    this.count = Math.ceil(disk.size / PAGE);
    caches.add(this);
  }

  get size(): number {
    return this.disk.size;
  }

  /** Bytes of page i the disk has. */
  private length(i: number): number {
    return Math.min(PAGE, this.disk.size - i * PAGE);
  }

  /** Reads `into.length` bytes from byte `pos` of the disk. */
  async read(pos: number, into: Uint8Array): Promise<void> {
    if (into.length === 0) return;
    this.check(pos, into.length);
    const first = Math.floor(pos / PAGE);
    const last = Math.floor((pos + into.length - 1) / PAGE);
    // A read that carries on from the last reads ahead, once what was read
    // ahead before has been used up (the page after it isn't here).
    const ahead =
      first === this.nextRead &&
      last + 1 < this.count &&
      !this.pages.has(last + 1)
        ? Math.min(this.count - 1, last + READ_AHEAD)
        : last;
    this.nextRead = last + 1;
    const slots = await this.pin(first, last, ahead);
    for (let i = first; i <= last; i++) {
      const s = slots[i - first];
      const from = Math.max(pos, i * PAGE);
      const to = Math.min(pos + into.length, i * PAGE + PAGE);
      into.set(s.bytes.subarray(from - i * PAGE, to - i * PAGE), from - pos);
      s.pins--;
    }
  }

  /** Writes `data` at byte `pos` of the disk (to the cache: sync() puts it on the disk). */
  async write(pos: number, data: Uint8Array): Promise<void> {
    if (data.length === 0) return;
    if (this.disk.readOnly)
      throw new Error(`${this.disk.name}: the disk is read-only`);
    this.check(pos, data.length);
    const first = Math.floor(pos / PAGE);
    const last = Math.floor((pos + data.length - 1) / PAGE);
    const isWhole = (i: number): boolean =>
      pos <= i * PAGE && pos + data.length >= i * PAGE + this.length(i);
    // Pages the write covers in part are read first; the others needn't be.
    const partial: Slot[] = [];
    const spare: Slot[] = [];
    try {
      for (const i of new Set([first, last]))
        if (!isWhole(i)) partial.push(...(await this.pin(i, i, i)));
      // Whole pages are taken and filled in one go (nothing else runs in
      // between, so nobody sees one half made): wait until there are slots
      // for the missing ones and none of them is being read.
      for (;;) {
        let missing = 0;
        let reading: Promise<void> | null = null;
        for (let i = first; i <= last; i++) {
          if (!isWhole(i)) continue;
          const s = this.pages.get(i);
          if (s === undefined) missing++;
          else if (s.loading !== null) reading = s.loading;
        }
        if (reading !== null) {
          await reading.catch(() => {});
          continue;
        }
        if (spare.length >= missing) break;
        spare.push(takeNow() ?? (await take()));
      }
      for (let i = first; i <= last; i++) {
        let s = this.pages.get(i);
        if (s === undefined) {
          s = spare.pop()!;
          this.insert(s, i);
          s.bytes.fill(0);
        }
        touch(s);
        const from = Math.max(pos, i * PAGE);
        const to = Math.min(pos + data.length, i * PAGE + PAGE);
        s.bytes.set(data.subarray(from - pos, to - pos), from - i * PAGE);
        s.dirty = true;
        s.gen++;
      }
    } finally {
      for (const s of spare) free.push(s);
      for (const s of partial) if (this.holds(s)) s.pins--;
    }
    this.dirtied();
  }

  /** Writes back the dirty pages, in order, then flushes the disk. */
  async sync(): Promise<void> {
    while (this.syncing !== null) await this.syncing;
    const run = this.writeBack();
    this.syncing = run;
    try {
      await run;
    } finally {
      this.syncing = null;
    }
  }

  /** Drops every page: dirty ones are lost (the disk went, or a removable one's media changed). */
  drop(): void {
    for (const s of [...this.pages.values()])
      if (s.pins > 0 || s.loading !== null) abandon(s);
      else release(s);
    caches.delete(this);
  }

  /** Slot s is going (release). */
  forget(s: Slot): void {
    if (this.pages.get(s.index) === s) this.pages.delete(s.index);
  }

  private check(pos: number, length: number): void {
    if (!Number.isSafeInteger(pos) || pos < 0 || pos + length > this.disk.size)
      throw new RangeError(
        `${this.disk.name}: bytes ${pos}..${pos + length} of ${this.disk.size}`,
      );
  }

  private insert(s: Slot, i: number): void {
    s.cache = this;
    s.index = i;
    s.dirty = false;
    s.pins = 0;
    s.loading = null;
    this.pages.set(i, s);
  }

  /**
   * Pages first..last, loaded and pinned (the caller unpins them); pages
   * after them up to `ahead` are read too if they're missing, unpinned.
   */
  private async pin(
    first: number,
    last: number,
    ahead: number,
  ): Promise<Slot[]> {
    const slots: Slot[] = [];
    const fresh: Slot[] = [];
    const waits: Promise<void>[] = [];
    // Pages this read brings in are `loading` from the moment they're in
    // the map: whoever finds one meanwhile waits for the read.
    let opened!: () => void;
    let failed!: (e: unknown) => void;
    const gate = new Promise<void>((resolve, reject) => {
      opened = resolve;
      failed = reject;
    });
    gate.catch(() => {});
    try {
      try {
        for (let i = first; i <= ahead; i++) {
          let s = this.pages.get(i);
          let mine = false;
          if (s === undefined) {
            // A page that's only read ahead isn't worth writing back for.
            const t = i <= last ? (takeNow() ?? (await take())) : takeNow();
            if (t === null) break;
            // Someone else may have brought it in meanwhile.
            s = this.pages.get(i);
            if (s === undefined) {
              s = t;
              this.insert(s, i);
              s.loading = gate;
              fresh.push(s);
              mine = true;
            } else free.push(t);
          }
          if (i > last && !mine) continue;
          touch(s);
          s.pins++;
          if (i <= last) slots.push(s);
          if (s.loading !== null && !mine) waits.push(s.loading);
        }
      } catch (e) {
        failed(e);
        for (const s of fresh) release(s);
        throw e;
      }
      totals.misses += fresh.length;
      totals.hits += slots.length - fresh.filter((s) => s.index <= last).length;
      try {
        await this.load(fresh, last);
        opened();
      } catch (e) {
        failed(e);
        throw e;
      } finally {
        for (const s of fresh) if (s.index > last && this.holds(s)) s.pins--;
      }
      for (const w of waits) await w;
    } catch (e) {
      for (const s of slots) if (this.holds(s)) s.pins--;
      throw e;
    }
    // A page someone else was reading ahead may have gone again (its read
    // failed): then start over.
    if (slots.every((s) => this.holds(s))) return slots;
    for (const s of slots) if (this.holds(s)) s.pins--;
    return this.pin(first, last, last);
  }

  /** Whether slot s is still this cache's page. */
  private holds(s: Slot): boolean {
    return s.cache === this && this.pages.get(s.index) === s;
  }

  /** Reads the fresh pages; if reading ahead fails, reads only those asked for (pages up to `last`). */
  private async load(fresh: Slot[], last: number): Promise<void> {
    if (!fresh.length) return;
    try {
      await this.readRuns(fresh);
    } catch (e) {
      const wanted = fresh.filter((s) => s.index <= last);
      const ahead = fresh.filter((s) => s.index > last);
      for (const s of ahead) release(s);
      if (!ahead.length) {
        for (const s of wanted) release(s);
        throw e;
      }
      try {
        await this.readRuns(wanted);
      } catch (e2) {
        for (const s of wanted) release(s);
        throw e2;
      }
    }
    for (const s of fresh) if (this.holds(s)) s.loading = null;
  }

  /** Reads pages from the disk, a request per run of consecutive ones. */
  private async readRuns(fresh: Slot[]): Promise<void> {
    for (let k = 0; k < fresh.length;) {
      let n = 1;
      while (k + n < fresh.length && fresh[k + n].index === fresh[k].index + n)
        n++;
      const bytes = this.length(fresh[k].index + n - 1) + (n - 1) * PAGE;
      const buf =
        n === 1 && bytes === PAGE ? fresh[k].bytes : new Uint8Array(bytes);
      await this.disk.read(
        fresh[k].index * this.perPage,
        bytes / this.disk.sectorSize,
        buf,
      );
      if (buf !== fresh[k].bytes)
        for (let j = 0; j < n; j++)
          fresh[k + j].bytes.set(
            buf.subarray(j * PAGE, Math.min(bytes, (j + 1) * PAGE)),
          );
      k += n;
    }
  }

  private dirtied(): void {
    if (this.timer) return;
    this.timer = true;
    void sleep(WRITE_BACK_MS).then(async () => {
      this.timer = false;
      try {
        await this.sync();
      } catch (e) {
        print(
          `${this.disk.name}: write-back failed: ${e instanceof Error ? e.message : e}`,
        );
      }
    });
  }

  private async writeBack(): Promise<void> {
    const dirty = [...this.pages.values()]
      .filter((s) => s.dirty)
      .sort((a, b) => a.index - b.index);
    let failure: unknown = null;
    for (let k = 0; k < dirty.length;) {
      let n = 1;
      while (
        n < WRITE_RUN &&
        k + n < dirty.length &&
        dirty[k + n].index === dirty[k].index + n
      )
        n++;
      const run = dirty.slice(k, k + n);
      k += n;
      const bytes = this.length(run[n - 1].index) + (n - 1) * PAGE;
      const buf = new Uint8Array(bytes);
      const gens = run.map((s) => s.gen);
      for (let j = 0; j < n; j++) {
        buf.set(
          run[j].bytes.subarray(0, Math.min(PAGE, bytes - j * PAGE)),
          j * PAGE,
        );
        run[j].pins++;
      }
      try {
        await this.disk.write(
          run[0].index * this.perPage,
          bytes / this.disk.sectorSize,
          buf,
        );
        this.unkept = true;
        for (let j = 0; j < n; j++)
          if (run[j].gen === gens[j]) run[j].dirty = false;
      } catch (e) {
        failure ??= e;
      } finally {
        for (const s of run) s.pins--;
      }
    }
    if (failure !== null) throw failure;
    if (!this.unkept) return;
    this.unkept = false;
    try {
      await this.disk.flush();
    } catch (e) {
      this.unkept = true;
      throw e;
    }
  }
}
