// The initramfs: a tar archive (ustar, with GNU's long names and pax
// headers) unpacked into a tmpfs. Files keep pointing into the archive
// until they're written or mapped.
import { CharDevice, Directory, RegularFile, Symlink, TmpDirectory, device, stringOf } from "./vfs";
import type { FileSystem, Inode } from "./vfs";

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

/** Unpacks `tar` into `fs`: how many entries there were. Throws what's wrong with it, if anything is. */
export function unpack(tar: Uint8Array, fs: FileSystem): number {
  let count = 0;
  for (const { h, type, name, link, data } of entries(tar, true)) {
    const mode = octal(tar, h + 100, 8) & 0o7777;
    const uid = octal(tar, h + 108, 8);
    const gid = octal(tar, h + 116, 8);
    const mtime = octal(tar, h + 136, 12) * 1000;
    const parts = name.split("/").filter((p) => p !== "" && p !== ".");
    count++;
    if (parts.length === 0) {
      fs.root.mode = (fs.root.mode & ~0o7777) | mode;
      continue;
    }
    const dir = directory(fs, parts.slice(0, -1));
    const base = parts[parts.length - 1];
    let inode: Inode;
    switch (type) {
      case "0":
      case "\0":
      case "7":
        inode = new RegularFile(fs, mode, uid, gid, data);
        break;
      case "1": {
        const to = link.split("/").filter((p) => p !== "" && p !== ".");
        const target = directory(fs, to.slice(0, -1)).lookup(to[to.length - 1]);
        if (target === undefined) throw new Error(`tar: ${name} links to ${link}, which isn't there`);
        target.nlink++;
        dir.insert(base, target);
        continue;
      }
      case "2":
        inode = new Symlink(fs, uid, gid, link);
        break;
      case "3":
        inode = new CharDevice(fs, mode, octal(tar, h + 329, 8), octal(tar, h + 337, 8), () => {
          throw new Error("no such device");
        });
        inode.rdev = device(octal(tar, h + 329, 8), octal(tar, h + 337, 8));
        break;
      case "5": {
        const d = directory(fs, parts);
        d.mode = (d.mode & ~0o7777) | mode;
        d.uid = uid;
        d.gid = gid;
        d.mtime = d.ctime = d.atime = mtime;
        continue;
      }
      default:
        throw new Error(`tar: ${name} is of type ${type}`);
    }
    inode.mtime = inode.ctime = inode.atime = mtime;
    const old = dir.lookup(base);
    if (old !== undefined) dir.remove(base);
    dir.insert(base, inode);
  }
  return count;
}

/** The directory of those names, made if it isn't there (through links between directories, as /bin -> usr/bin). */
function directory(fs: FileSystem, parts: string[], depth = 0): Directory {
  let d = fs.root;
  for (let i = 0; i < parts.length; i++) {
    const name = parts[i];
    if (name === "..") {
      d = d.parent;
      continue;
    }
    let next = d.lookup(name);
    if (next instanceof Symlink && depth < 8) {
      const t = next.target;
      const base = t.startsWith("/") ? [] : parts.slice(0, i);
      next = directory(fs, [...base, ...t.split("/").filter((p) => p !== "" && p !== ".")], depth + 1);
    }
    if (next === undefined) {
      next = new TmpDirectory(fs, 0o755, 0, 0, d);
      d.insert(name, next);
    }
    if (!(next instanceof Directory)) throw new Error(`tar: ${parts.join("/")} goes through something that isn't a directory`);
    d = next;
  }
  return d;
}
