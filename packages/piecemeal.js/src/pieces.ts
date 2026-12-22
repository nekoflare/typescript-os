// Files' bytes, fetched as they're read, a piece at a time. What's read next
// is fetched ahead: the pieces after one that's read, if they're read in
// order, and all that a program needs to begin, once it's known that it will.
import type { File, Index, Tree } from "./tree.js";
import { readIndex } from "./tree.js";

/** Pieces kept somewhere for the next time. (They never change: one that's named so is that.) */
export interface Cache {
  get(name: string): Promise<Uint8Array | undefined>;
  put(name: string, bytes: Uint8Array): Promise<void>;
}
export type Options = {
  /** Fetches what's at a path relative to the tree's: rejects if it can't. */
  fetch(path: string): Promise<Uint8Array>;
  /** Undoes deflate (without zlib's or gzip's header). `size`: how many bytes that is. */
  inflate(bytes: Uint8Array, size: number): Uint8Array | Promise<Uint8Array>;
  cache?: Cache;
  /** Bytes of pieces kept in memory (64 MiB). */
  memory?: number;
  /** Requests at a time (12). */
  requests?: number;
  /** How often a request is made again if it fails (3 times), and after how many milliseconds (200, then twice as many each time). */
  retries?: number;
  pause?: number;
};
export type Stats = {
  /** Pieces that were fetched, and their bytes as they came. */
  fetched: number;
  bytes: number;
  /** Pieces the cache had. */
  cached: number;
  /** Reads that had to wait. */
  waits: number;
};

/** The index's name, where the tree is served. */
export const INDEX = "index";
/** Where a blob's piece is served. */
export const pathOf = (blob: string, piece: number): string =>
  `${blob.slice(0, 2)}/${blob.slice(2)}.${piece}`;
// What's served begins with a byte that says how it is, and four with its size.
export const STORED = 0;
export const DEFLATED = 1;
export const HEADER = 5;

/** The most that's fetched ahead of what's read in order. */
const AHEAD = 1 << 20;
/**
 * Files up to here are fetched whole for a program that begins: most of it is
 * wanted sooner or later, and one after another is a round trip each.
 */
const WHOLE = 8 << 20;

type Fetch = {
  readonly path: string;
  readonly ready: Promise<void>;
  start: (() => void) | null;
  /** Somebody waits for it: it's before what may only be needed. */
  wanted: boolean;
};
// (What browsers and Node have alike.)
const { setTimeout, TextDecoder } = globalThis as unknown as {
  setTimeout(f: () => void, ms: number): unknown;
  TextDecoder: new () => { decode(b: Uint8Array): string };
};

async function unwrap(
  bytes: Uint8Array,
  inflate: Options["inflate"],
): Promise<Uint8Array> {
  if (bytes.length < HEADER)
    throw new Error("piecemeal.js: a piece is cut short");
  const size =
    (bytes[1] | (bytes[2] << 8) | (bytes[3] << 16) | (bytes[4] << 24)) >>> 0;
  const data = bytes.subarray(HEADER);
  if (bytes[0] !== STORED && bytes[0] !== DEFLATED)
    throw new Error("piecemeal.js: that isn't a piece");
  const got = bytes[0] === STORED ? data : await inflate(data, size);
  if (got.length !== size)
    throw new Error("piecemeal.js: a piece is cut short");
  return got;
}

/** The tree that's served there. */
export async function openTree(options: Options): Promise<Pieces> {
  const bytes = await again(() => options.fetch(INDEX), options);
  const text = new TextDecoder().decode(await unwrap(bytes, options.inflate));
  return new Pieces(readIndex(JSON.parse(text) as Index), options);
}
async function again<T>(f: () => Promise<T>, options: Options): Promise<T> {
  const { retries = 3, pause = 200 } = options;
  for (let n = 0; ; n++) {
    try {
      return await f();
    } catch (e) {
      if (n >= retries) throw e;
      await new Promise<void>((go) => setTimeout(go, pause * 2 ** n));
    }
  }
}

export class Pieces {
  readonly stats: Stats = { fetched: 0, bytes: 0, cached: 0, waits: 0 };
  /** What's in memory, the one that wasn't used for longest first. */
  private readonly pieces = new Map<string, Uint8Array>();
  private held = 0;
  /** The most of them: what the options say, or enough for the longest read there was. */
  private limit: number;
  private readonly fetches = new Map<string, Fetch>();
  private readonly queue: Fetch[] = [];
  private running = 0;
  /** The piece of a blob's that was read last, and how many are fetched ahead of the next. */
  private readonly last = new Map<string, { piece: number; ahead: number }>();

  constructor(
    readonly tree: Tree,
    private readonly options: Options,
  ) {
    this.limit = options.memory ?? 1 << 26;
  }

  /**
   * `length` bytes of a file from `from` on, fewer at its end. If they aren't
   * all in memory it's a promise instead, and to be asked again once that's
   * settled (it rejects if they can't be had).
   */
  read(file: File, from: number, length: number): Uint8Array | Promise<void> {
    const n = Math.max(0, Math.min(length, file.size - from));
    if (n === 0) return new Uint8Array(0);
    const { piece } = this.tree;
    // (All of it has to be in memory at once.)
    this.limit = Math.max(this.limit, 2 * n + 2 * piece);
    const start = file.at + from;
    const first = Math.floor(start / piece);
    const final = Math.floor((start + n - 1) / piece);
    const parts: Uint8Array[] = [];
    const missing: Promise<void>[] = [];
    for (let k = first; k <= final; k++) {
      const have = this.have(pathOf(file.blob, k));
      if (have !== undefined) parts.push(have);
      else missing.push(this.want(pathOf(file.blob, k), true));
    }
    this.inOrder(file, first, final);
    if (missing.length > 0) {
      this.stats.waits++;
      return Promise.all(missing).then(() => undefined);
    }
    const at = start - first * piece;
    if (parts.length === 1) return parts[0].subarray(at, at + n);
    const out = new Uint8Array(n);
    let done = 0;
    parts.forEach((p, k) => {
      const b = p.subarray(k === 0 ? at : 0).subarray(0, n - done);
      out.set(b, done);
      done += b.length;
    });
    return out;
  }

  /** A program is about to begin, or a library to be loaded: what that takes is fetched, all at once. */
  begin(file: File): void {
    const seen = new Set<File>([file]);
    for (const f of seen) {
      for (const n of f.needs) seen.add(n);
      const parts: readonly (readonly [number, number])[] =
        f.size <= WHOLE
          ? [[0, f.size]]
          : f.starts.length > 0
            ? f.starts
            : [[0, this.tree.piece]];
      for (const [from, to] of parts) this.ahead(f, from, to);
    }
  }
  /** Fetches a part of a file, for later. */
  ahead(file: File, from: number, to: number): void {
    const { piece } = this.tree;
    const end = file.at + Math.min(to, file.size);
    for (let k = Math.floor((file.at + from) / piece); k * piece < end; k++) {
      const path = pathOf(file.blob, k);
      // (It's asked for again if it's needed: nobody hears that it failed.)
      if (!this.pieces.has(path)) this.want(path, false).catch(() => undefined);
    }
  }

  private inOrder(file: File, first: number, final: number): void {
    const { piece } = this.tree;
    if (file.size <= piece) return;
    const last = this.last.get(file.blob);
    if (last === undefined) {
      this.last.set(file.blob, { piece: final, ahead: 1 });
      return;
    }
    if (final === last.piece) return;
    // (Twice as far each time.)
    if (first === last.piece + 1 || first === last.piece) {
      const from = (final + 1) * piece;
      if (from < file.size) this.ahead(file, from, from + last.ahead * piece);
      last.ahead = Math.min(2 * last.ahead, Math.max(1, AHEAD / piece));
    } else last.ahead = 1;
    last.piece = final;
  }

  private have(path: string): Uint8Array | undefined {
    const p = this.pieces.get(path);
    if (p === undefined) return undefined;
    this.pieces.delete(path);
    this.pieces.set(path, p);
    return p;
  }
  private want(path: string, wanted: boolean): Promise<void> {
    let f = this.fetches.get(path);
    if (f === undefined) {
      let start!: () => void;
      const turn = new Promise<void>((go) => (start = go));
      f = {
        path,
        start,
        wanted,
        ready: turn
          .then(() => this.get(path))
          .finally(() => {
            this.fetches.delete(path);
            this.running--;
            this.next();
          }),
      };
      this.fetches.set(path, f);
      this.queue.push(f);
      this.next();
    } else if (wanted) f.wanted = true;
    return f.ready;
  }
  private next(): void {
    while (
      this.queue.length > 0 &&
      this.running < (this.options.requests ?? 12)
    ) {
      const n = this.queue.findIndex((f) => f.wanted);
      const [f] = this.queue.splice(Math.max(0, n), 1);
      this.running++;
      f.start!();
      f.start = null;
    }
  }
  private async get(path: string): Promise<void> {
    const { cache } = this.options;
    // (A cache that fails is as good as none.)
    let bytes = await cache?.get(path).catch(() => undefined);
    let piece: Uint8Array;
    if (bytes !== undefined) {
      piece = await unwrap(bytes, this.options.inflate);
      this.stats.cached++;
    } else {
      piece = await again(async () => {
        bytes = await this.options.fetch(path);
        return unwrap(bytes, this.options.inflate);
      }, this.options);
      this.stats.fetched++;
      this.stats.bytes += bytes!.length;
      void cache?.put(path, bytes!).catch(() => undefined);
    }
    this.pieces.set(path, piece);
    this.held += piece.length;
    for (const [old, p] of this.pieces) {
      if (this.held <= this.limit || old === path) break;
      this.pieces.delete(old);
      this.held -= p.length;
    }
  }
}
