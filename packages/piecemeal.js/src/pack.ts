// Makes the pieces and the index of a list of files. It does no I/O of its
// own: what the files are, deflate, SHA-256 and where pieces go are given.
import { find, FIRST, NAME, readIndex } from "./tree.js";
import type { File, Index } from "./tree.js";
import { DEFLATED, HEADER, INDEX, pathOf, STORED } from "./pieces.js";

export type Item = {
  /** Without a slash at the beginning or the end ("usr/bin/bash"); "" is the root. */
  readonly path: string;
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  readonly mtime: number;
} & (
  | { readonly type: "directory" }
  | { readonly type: "link"; readonly target: string }
  /** Another name of a file that's in the list. */
  | { readonly type: "same"; readonly as: string }
  | {
      readonly type: "file";
      readonly size: number;
      read(from: number, length: number): Uint8Array;
    }
);
type FileItem = Extract<Item, { type: "file" }>;
export type Host = {
  deflate(bytes: Uint8Array): Promise<Uint8Array>;
  /** SHA-256, in hexadecimal digits: `add` what it's of, and `done`. */
  hash(): { add(bytes: Uint8Array): void; done(): string };
  /** Keeps what's to be served at a path. */
  put(path: string, bytes: Uint8Array): Promise<void>;
  /** Whether that's there already (pieces of the same name are the same). */
  has?(path: string): boolean;
};
export type Packed = {
  files: number;
  pieces: number;
  /** Bytes of files, of what's served for them, and of the index. */
  bytes: number;
  served: number;
  index: number;
};

const PIECE = 128 << 10;
const SMALL = 64 << 10;
/** At once: enough for all of a machine's CPUs. */
const PARALLEL = 32;

type Dir = { item: Item | null; entries: Map<string, Dir | Item> };
const isDir = (x: Dir | Item): x is Dir => "entries" in x;

export async function pack(items: Iterable<Item>, host: Host): Promise<Packed> {
  const root: Dir = { item: null, entries: new Map() };
  const originals = new Map<string, FileItem>();
  const inside = (path: string[]): Dir => {
    let d = root;
    for (const name of path) {
      let next = d.entries.get(name);
      if (next === undefined || !isDir(next)) {
        next = { item: null, entries: new Map() };
        d.entries.set(name, next);
      }
      d = next;
    }
    return d;
  };
  for (const item of items) {
    const path = item.path.split("/").filter((x) => x !== "" && x !== ".");
    if (item.type === "directory") inside(path).item = item;
    else {
      inside(path.slice(0, -1)).entries.set(path[path.length - 1], item);
      if (item.type === "file") originals.set(path.join("/"), item);
    }
  }

  const result: Packed = { files: 0, pieces: 0, bytes: 0, served: 0, index: 0 };
  const running = new Set<Promise<void>>();
  async function keep(path: string, bytes: Uint8Array): Promise<void> {
    const small = await host.deflate(bytes);
    const deflated = small.length < bytes.length;
    const data = deflated ? small : bytes;
    const out = new Uint8Array(HEADER + data.length);
    out[0] = deflated ? DEFLATED : STORED;
    for (let n = 0; n < 4; n++) out[1 + n] = bytes.length >>> (8 * n);
    out.set(data, HEADER);
    await host.put(path, out);
    if (path === INDEX) result.index = out.length;
    else result.served += out.length;
  }
  const kept = new Set<string>();
  async function piece(
    blob: string,
    n: number,
    read: () => Uint8Array,
  ): Promise<void> {
    const path = pathOf(blob, n);
    if (kept.has(path)) return;
    kept.add(path);
    result.pieces++;
    if (host.has?.(path)) return;
    while (running.size >= PARALLEL) await Promise.race(running);
    const p: Promise<void> = keep(path, read()).finally(() =>
      running.delete(p),
    );
    running.add(p);
  }

  // ---------------------------------------------------- what there is, in order

  const index: Index = {
    version: 1,
    id: "",
    piece: PIECE,
    small: SMALL,
    names: "",
    kinds: [],
    what: "",
    sizes: [],
    targets: [],
    same: [],
    mtime: 0,
    mtimes: {},
    shared: [],
    blobs: "",
    needs: {},
    starts: {},
  };
  const kinds = new Map<string, number>();
  const kind = (type: "d" | "l" | "f" | "h", i: Item | null): string => {
    const { mode, uid, gid } = i ?? { mode: 0o755, uid: 0, gid: 0 };
    const key = `${type} ${mode} ${uid} ${gid}`;
    let n = kinds.get(key);
    if (n === undefined) {
      kinds.set(key, (n = kinds.size));
      index.kinds.push({ type, mode, uid, gid });
    }
    return String.fromCharCode(FIRST + n);
  };
  const lists: string[] = [];
  const mtimes: number[] = [];
  const files: FileItem[] = [];
  const numbers = new Map<string, number>();
  let what = "";
  const byName = (a: [string, unknown], b: [string, unknown]): number =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0;
  const clean = (path: string): string => path.replace(/^(\.?\/)+/, "");
  function list(d: Dir): void {
    const entries = [...d.entries].sort(byName);
    lists.push(entries.map(([name]) => name).join("/"));
    for (const [, e] of entries) {
      if (isDir(e)) {
        what += kind("d", e.item);
        mtimes.push(e.item?.mtime ?? 0);
        continue;
      }
      mtimes.push(e.mtime);
      if (e.type === "link") {
        what += kind("l", e);
        index.targets.push(e.target);
        continue;
      }
      // (Whichever of a file's names comes first is the file.)
      const path = clean(e.type === "same" ? e.as : e.path);
      const file = originals.get(path);
      if (file === undefined)
        throw new Error(
          `piecemeal.js: ${e.path} is another name of ${path}, which isn't there`,
        );
      const n = numbers.get(path);
      if (n !== undefined) {
        what += kind("h", file);
        index.same.push(n);
        continue;
      }
      what += kind("f", file);
      numbers.set(path, files.length);
      files.push(file);
      index.sizes.push(file.size);
    }
    for (const [, e] of entries) if (isDir(e)) list(e);
  }
  kind("d", root.item);
  list(root);
  index.names = lists.join("//");
  index.what = what;
  const often = new Map<number, number>();
  for (const t of mtimes) often.set(t, (often.get(t) ?? 0) + 1);
  index.mtime = [...often].reduce((a, b) => (b[1] > a[1] ? b : a), [0, 0])[0];
  mtimes.forEach((t, n) => {
    if (t !== index.mtime) index.mtimes[n] = t;
  });

  // ---------------------------------------------------- their bytes

  const hashed = (parts: Iterable<Uint8Array>): string => {
    const h = host.hash();
    for (const p of parts) h.add(p);
    return h.done().slice(0, NAME);
  };
  const shared: string[] = [];
  const big: string[] = [];
  let group: FileItem[] = [];
  let size = 0;
  const directory = (f: FileItem): string =>
    f.path.slice(0, f.path.lastIndexOf("/") + 1);
  async function close(): Promise<void> {
    if (group.length === 0) return;
    const bytes = new Uint8Array(size);
    let at = 0;
    for (const f of group) {
      bytes.set(f.read(0, f.size), at);
      at += f.size;
    }
    const name = hashed([bytes]);
    shared.push(name);
    index.shared.push(group.length);
    group = [];
    size = 0;
    await piece(name, 0, () => bytes);
  }
  for (const f of files) {
    result.files++;
    result.bytes += f.size;
    if (f.size === 0) continue;
    if (f.size > SMALL) {
      const parts = function* (): Iterable<Uint8Array> {
        for (let at = 0; at < f.size; at += PIECE)
          yield f.read(at, Math.min(PIECE, f.size - at));
      };
      const name = hashed(parts());
      big.push(name);
      for (let n = 0; n * PIECE < f.size; n++)
        await piece(name, n, () =>
          f.read(n * PIECE, Math.min(PIECE, f.size - n * PIECE)),
        );
      continue;
    }
    // (A directory begins a new one if there's something in this: what changes
    // in one leaves the others' as they were.)
    const other =
      group.length > 0 && directory(f) !== directory(group[group.length - 1]);
    if (size + f.size > PIECE || (other && size >= SMALL)) await close();
    group.push(f);
    size += f.size;
  }
  await close();
  await Promise.all(running);
  index.blobs = [...shared, ...big].join("");

  // ---------------------------------------------------- what programs need

  const tree = readIndex(index);
  const number = new Map<File, number>();
  for (const [path, n] of numbers) {
    const node = find(tree, path, false);
    if (node?.kind === "file") number.set(node, n);
  }
  files.forEach((f, n) => {
    const about = program(f);
    if (about === null) return;
    const needs = new Set<number>();
    const from = `/${directory(f)}`;
    for (const name of about.needs) {
      const places = name.includes("/")
        ? [name]
        : [
            ...about.path.map(
              (d) => `${d.replace(/\$\{?ORIGIN\}?/g, from)}/${name}`,
            ),
            `/usr/lib/${name}`,
          ];
      for (const p of places) {
        const node = find(tree, p);
        if (node?.kind !== "file") continue;
        needs.add(number.get(node)!);
        break;
      }
    }
    needs.delete(n);
    if (needs.size > 0) index.needs[n] = [...needs];
    if (f.size > SMALL && about.starts.length > 0)
      index.starts[n] = about.starts;
  });
  const text = (): Uint8Array =>
    new TextEncoder().encode(JSON.stringify(index));
  index.id = hashed([text()]);
  await keep(INDEX, text());
  return result;
}
const { TextEncoder } = globalThis as unknown as {
  TextEncoder: new () => { encode(s: string): Uint8Array };
};

type Program = { needs: string[]; path: string[]; starts: [number, number][] };
const LONGEST = 1 << 16;
/** Of a program or a library (ELF, of 64 bits and little-endian) or a script, what it needs to begin. */
function program(f: FileItem): Program | null {
  if (f.size < 4) return null;
  const head = f.read(0, Math.min(f.size, 4096));
  const text = (b: Uint8Array, from: number): string => {
    let s = "";
    for (let n = from; n < b.length && b[n] !== 0; n++)
      s += String.fromCharCode(b[n]);
    return s;
  };
  if (head[0] === 0x23 && head[1] === 0x21) {
    const line = /^#!\s*(\/\S+)/.exec(text(head.subarray(0, 256), 0));
    return line === null ? null : { needs: [line[1]], path: [], starts: [] };
  }
  if (head.length < 64 || text(head.subarray(0, 4), 1) !== "ELF") return null;
  if (head[4] !== 2 || head[5] !== 1) return null;
  const view = (b: Uint8Array): DataView =>
    new DataView(b.buffer, b.byteOffset, b.byteLength);
  const h = view(head);
  const long = (v: DataView, at: number): number =>
    v.getUint32(at, true) + v.getUint32(at + 4, true) * 2 ** 32;
  const [table, count] = [long(h, 32), h.getUint16(56, true)];
  if (table + 56 * count > head.length) return null;
  const out: Program = { needs: [], path: [], starts: [] };
  const loads: { offset: number; at: number; size: number }[] = [];
  let dynamic: [number, number] | null = null;
  for (let n = 0; n < count; n++) {
    const p = table + 56 * n;
    const type = h.getUint32(p, true);
    const flags = h.getUint32(p + 4, true);
    const [offset, at, size] = [8, 16, 32].map((k) => long(h, p + k));
    if (offset + size > f.size) return null;
    if (type === 3) out.needs.push(text(f.read(offset, size), 0));
    if (type === 2) dynamic = [offset, Math.min(size, LONGEST)];
    if (type !== 1 || size === 0) continue;
    // (What the loader goes through: symbols and relocations, before the
    // code, and what it writes.)
    if (flags & 2 || (loads.length === 0 && !(flags & 1)))
      out.starts.push([offset, offset + size]);
    loads.push({ offset, at, size });
  }
  if (dynamic === null) return out;
  const d = f.read(...dynamic);
  const v = view(d);
  const entries: [number, number][] = [];
  for (let n = 0; n + 16 <= d.length; n += 16) {
    const tag = long(v, n);
    if (tag === 0) break;
    entries.push([tag, long(v, n + 8)]);
  }
  const strings = entries.find(([tag]) => tag === 5)?.[1];
  const load = loads.find(
    (l) => strings !== undefined && strings >= l.at && strings < l.at + l.size,
  );
  if (strings === undefined || load === undefined) return out;
  const string = (n: number): string => {
    const at = strings - load.at + load.offset + n;
    return text(f.read(at, Math.min(1024, f.size - at)), 0);
  };
  for (const [tag, n] of entries) {
    if (tag === 1) out.needs.push(string(n));
    // (RPATH, and RUNPATH.)
    if (tag === 15 || tag === 29) out.path.push(...string(n).split(":"));
  }
  return out;
}
