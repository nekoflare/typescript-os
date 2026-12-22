// What's in a tar archive (ustar, with pax's and GNU's long names), without
// reading files' bytes until they're asked for.
import fs from "node:fs";

const BLOCK = 512;
const decoder = new TextDecoder();

export function readTar(archive) {
  const fd = fs.openSync(archive, "r");
  const end = fs.fstatSync(fd).size;
  const bytes = (at, length) => {
    const b = new Uint8Array(length);
    let done = 0;
    while (done < length) {
      const n = fs.readSync(fd, b, done, length - done, at + done);
      if (n === 0) throw new Error(`${archive} is cut short`);
      done += n;
    }
    return b;
  };
  const text = (b) => {
    const n = b.indexOf(0);
    return decoder.decode(n < 0 ? b : b.subarray(0, n));
  };
  // (Of those that go in the same place, the last one stays.)
  const items = new Map();
  let next = {};
  let all = {};
  for (let at = 0; at + BLOCK <= end;) {
    const h = bytes(at, BLOCK);
    if (h.every((x) => x === 0)) break;
    const field = (from, length) => text(h.subarray(from, from + length));
    const number = (from, length) => {
      if (h[from] & 0x80)
        return h
          .subarray(from + 1, from + length)
          .reduce((n, x) => n * 256 + x, 0);
      return parseInt(field(from, length).trim() || "0", 8);
    };
    const data = at + BLOCK;
    const type = String.fromCharCode(h[156] || 48);
    const special = { ...all, ...next };
    const plain = "xgLK".includes(type);
    const size = plain
      ? number(124, 12)
      : Number(special.size ?? number(124, 12));
    at = data + Math.ceil(size / BLOCK) * BLOCK;
    if (type === "x" || type === "g") {
      const found = {};
      const b = bytes(data, size);
      for (let p = 0; p < b.length;) {
        const space = b.indexOf(32, p);
        const length = parseInt(decoder.decode(b.subarray(p, space)), 10);
        const line = decoder.decode(b.subarray(space + 1, p + length - 1));
        found[line.slice(0, line.indexOf("="))] = line.slice(
          line.indexOf("=") + 1,
        );
        p += length;
      }
      if (type === "x") next = { ...next, ...found };
      else all = { ...all, ...found };
      continue;
    }
    if (type === "L" || type === "K") {
      next[type === "L" ? "path" : "linkpath"] = text(bytes(data, size));
      continue;
    }
    next = {};
    const prefix =
      field(257, 5) === "ustar" && h[263] === 48 ? field(345, 155) : "";
    const clean = (p) =>
      p
        .split("/")
        .filter((x) => x !== "" && x !== ".")
        .join("/");
    const path = clean(
      special.path ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100)),
    );
    const common = {
      path,
      mode: number(100, 8) & 0o7777,
      uid: Number(special.uid ?? number(108, 8)),
      gid: Number(special.gid ?? number(116, 8)),
      mtime: Math.floor(Number(special.mtime ?? number(136, 12))),
    };
    const target = special.linkpath ?? field(157, 100);
    if (type === "5") items.set(path, { ...common, type: "directory" });
    else if (type === "2") items.set(path, { ...common, type: "link", target });
    else if (type === "1") {
      // (A file that's archived twice is a link to itself the second time.)
      if (clean(target) !== path)
        items.set(path, { ...common, type: "same", as: clean(target) });
    } else if (type === "0" || type === "7")
      items.set(path, {
        ...common,
        type: "file",
        size,
        read: (from, length) => bytes(data + from, length),
      });
    // (Devices and the like aren't files' business.)
  }
  return [...items.values()];
}
