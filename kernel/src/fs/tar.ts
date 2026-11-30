// The initramfs: a tar archive (ustar, with GNU's long names and pax
// headers) unpacked into a filesystem. Files are made of views of the archive,
// which a tmpfs keeps until they're written or mapped.
import { device } from "./devices";
import { create, find, link as addName, take } from "./vfs";
import { Directory, ROOT, S_IFBLK, S_IFCHR, S_IFDIR, S_IFIFO, S_IFLNK, S_IFREG, Symlink } from "./vnode";
import type { New, Vnode } from "./vnode";

const stringOf = (b: Uint8Array): string => {
  let s = "";
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return s;
};
const TYPES: Record<string, number> = { "0": S_IFREG, "\0": S_IFREG, "7": S_IFREG, "2": S_IFLNK, "3": S_IFCHR, "4": S_IFBLK, "5": S_IFDIR, "6": S_IFIFO };

function octal(b: Uint8Array, at: number, n: number): number {
  // Base 256, for numbers too big for octal digits.
  if (b[at] & 0x80) {
    let v = b[at] & 0x7f;
    for (let i = 1; i < n; i++) v = v * 256 + b[at + i];
    return v;
  }
  let v = 0;
  for (let i = 0; i < n; i++) {
    const c = b[at + i];
    if (c >= 48 && c < 56) v = v * 8 + c - 48;
    else if (v !== 0 || c === 0) break;
  }
  return v;
}
function text(b: Uint8Array, at: number, n: number): string {
  let end = at;
  while (end < at + n && b[end] !== 0) end++;
  return stringOf(b.subarray(at, end));
}

/** An entry, with its header at h. */
type Entry = { h: number; type: string; name: string; link: string; data: Uint8Array };

/** The entries of an archive, whose headers are checked if `check`: throws what's wrong, if anything is. */
export function* entries(tar: Uint8Array, check: boolean): IterableIterator<Entry> {
  let pos = 0;
  let longName: string | null = null;
  let longLink: string | null = null;
  let pax: Map<string, string> = new Map();
  while (pos + 512 <= tar.length) {
    const h = pos;
    if (tar[h] === 0) break;
    if (check) {
      let sum = 0;
      for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : tar[h + i];
      if (sum !== octal(tar, h + 148, 8)) throw new Error(`tar: bad checksum at ${pos}`);
    }
    let size = octal(tar, h + 124, 12);
    const type = String.fromCharCode(tar[h + 156]);
    let name = text(tar, h, 100);
    if (text(tar, h + 257, 5) === "ustar") {
      const prefix = text(tar, h + 345, 155);
      if (prefix !== "") name = `${prefix}/${name}`;
    }
    let link = text(tar, h + 157, 100);
    if (pax.has("size")) size = Number(pax.get("size"));
    const data = tar.subarray(h + 512, h + 512 + size);
    pos = h + 512 + Math.ceil(size / 512) * 512;
    if (type === "L") {
      longName = text(data, 0, data.length);
      continue;
    }
    if (type === "K") {
      longLink = text(data, 0, data.length);
      continue;
    }
    if (type === "x" || type === "g") {
      const records = new Map<string, string>();
      for (let i = 0; i < data.length; ) {
        let n = 0;
        let k = i;
        while (data[k] >= 48 && data[k] < 58) n = n * 10 + data[k++] - 48;
        if (n === 0) break;
        const r = stringOf(data.subarray(k + 1, i + n - 1));
        records.set(r.slice(0, r.indexOf("=")), r.slice(r.indexOf("=") + 1));
        i += n;
      }
      if (type === "x") pax = records;
      continue;
    }
    name = pax.get("path") ?? longName ?? name;
    link = pax.get("linkpath") ?? longLink ?? link;
    pax = new Map();
    longName = longLink = null;
    yield { h, type, name, link, data };
  }
}

/** Unpacks `tar` into a directory: how many entries there were. Throws what's wrong with it, if anything is. */
export function unpack(tar: Uint8Array, root: Directory): number {
  let count = 0;
  for (const { h, type, name, link, data } of entries(tar, true)) {
    const mode = octal(tar, h + 100, 8) & 0o7777;
    const uid = octal(tar, h + 108, 8);
    const gid = octal(tar, h + 116, 8);
    const mtime = octal(tar, h + 136, 12) * 1000;
    const parts = name.split("/").filter((p) => p !== "" && p !== ".");
    count++;
    if (type === "5" || parts.length === 0) {
      const d = directory(root, parts);
      d.mode = (d.mode & ~0o7777) | mode;
      d.uid = uid;
      d.gid = gid;
      d.mtime = d.ctime = d.atime = mtime;
      continue;
    }
    const dir = directory(root, parts.slice(0, -1));
    const base = parts[parts.length - 1];
    const old = find(dir, base);
    if (old !== undefined) take(dir, base, old);
    if (type === "1") {
      const to = link.split("/").filter((p) => p !== "" && p !== ".");
      const target = find(directory(root, to.slice(0, -1)), to[to.length - 1]);
      if (target === undefined) throw new Error(`tar: ${name} links to ${link}, which isn't there`);
      addName(dir, base, target, ROOT);
      continue;
    }
    const what: New = { type: TYPES[type] ?? 0, mode, uid, gid };
    if (what.type === 0) throw new Error(`tar: ${name} is of type ${type}`);
    if (what.type === S_IFREG) what.contents = data;
    if (what.type === S_IFLNK) what.target = link;
    if (what.type === S_IFCHR || what.type === S_IFBLK) what.rdev = device(octal(tar, h + 329, 8), octal(tar, h + 337, 8));
    const node = create(dir, base, what, ROOT);
    node.mtime = node.ctime = node.atime = mtime;
  }
  return count;
}

/** The directory of those names, made if it isn't there (through links between directories, as /bin -> usr/bin). */
function directory(root: Directory, parts: string[], depth = 0): Directory {
  let d = root;
  for (let i = 0; i < parts.length; i++) {
    const name = parts[i];
    if (name === "..") {
      d = d.parent;
      continue;
    }
    let next: Vnode | undefined = find(d, name);
    if (next instanceof Symlink && depth < 8) {
      const t = next.target;
      const base = t.startsWith("/") ? [] : parts.slice(0, i);
      next = directory(root, [...base, ...t.split("/").filter((p) => p !== "" && p !== ".")], depth + 1);
    }
    next ??= create(d, name, { type: S_IFDIR, mode: 0o755, uid: 0, gid: 0 }, ROOT);
    if (!(next instanceof Directory)) throw new Error(`tar: ${parts.join("/")} goes through something that isn't a directory`);
    d = next;
  }
  return d;
}
