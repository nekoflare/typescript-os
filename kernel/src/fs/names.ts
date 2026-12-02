// The filesystem's names and paths are strings of bytes (a character for each);
// people's are text. Bytes that aren't UTF-8 are kept, each as a surrogate on its own,
// so that every name there is can be shown, and named again.

/** Text as the filesystem has it. */
export function toBytes(text: string): string {
  let out = "";
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) out += text[i];
    else if (c >= 0xdc80 && c <= 0xdcff) out += String.fromCharCode(c - 0xdc00);
    else {
      const low = c >= 0xd800 && c < 0xdc00 ? text.charCodeAt(i + 1) : 0;
      const p =
        low >= 0xdc00 && low < 0xe000
          ? 0x10000 + ((c - 0xd800) << 10) + (low - 0xdc00)
          : c;
      if (p > 0xffff) i++;
      if (p < 0x800)
        out += String.fromCharCode(0xc0 | (p >> 6), 0x80 | (p & 63));
      else if (p < 0x10000)
        out += String.fromCharCode(
          0xe0 | (p >> 12),
          0x80 | ((p >> 6) & 63),
          0x80 | (p & 63),
        );
      else
        out += String.fromCharCode(
          0xf0 | (p >> 18),
          0x80 | ((p >> 12) & 63),
          0x80 | ((p >> 6) & 63),
          0x80 | (p & 63),
        );
    }
  }
  return out;
}

/** The filesystem's bytes as text. */
export function toText(bytes: string): string {
  let out = "";
  for (let i = 0; i < bytes.length;) {
    const c = bytes.charCodeAt(i);
    const n =
      c < 0x80
        ? 1
        : c >= 0xc2 && c < 0xe0
          ? 2
          : c >= 0xe0 && c < 0xf0
            ? 3
            : c >= 0xf0 && c < 0xf5
              ? 4
              : 0;
    let p = n === 1 ? c : n === 2 ? c & 31 : n === 3 ? c & 15 : c & 7;
    let ok = n > 0 && i + n <= bytes.length;
    for (let k = 1; ok && k < n; k++) {
      const x = bytes.charCodeAt(i + k);
      if ((x & 0xc0) !== 0x80) ok = false;
      p = (p << 6) | (x & 63);
    }
    if (ok && n > 1)
      ok =
        p >= [0, 0, 0x80, 0x800, 0x10000][n] &&
        p <= 0x10ffff &&
        !(p >= 0xd800 && p < 0xe000);
    if (ok) {
      out += String.fromCodePoint(p);
      i += n;
    } else {
      out += String.fromCharCode(0xdc00 + c);
      i++;
    }
  }
  return out;
}

// ------------------------------------------------------------ paths

/** The path of `name`, seen from a directory: without `.`, `..` and slashes too many. */
export function join(dir: string, name: string): string {
  const out: string[] = [];
  for (const p of (name.startsWith("/") ? name : `${dir}/${name}`).split("/")) {
    if (p === "" || p === ".") continue;
    if (p === "..") out.pop();
    else out.push(p);
  }
  return `/${out.join("/")}`;
}
export function dirname(path: string): string {
  const i = path.replace(/\/+$/, "").lastIndexOf("/");
  return i <= 0 ? "/" : path.slice(0, i);
}
export function basename(path: string): string {
  const p = path.replace(/\/+$/, "");
  return p === "" ? "/" : p.slice(p.lastIndexOf("/") + 1);
}
/** A name's ending, in small letters (".txt"); empty where it has none. */
export function extension(name: string): string {
  const i = name.lastIndexOf(".");
  return i <= 0 ? "" : name.slice(i).toLowerCase();
}
