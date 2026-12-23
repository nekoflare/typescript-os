// The drivers for disks on the host: random operations through the file server
// (fs/server.ts, as the filesystem's agent makes them, again after each
// Wait) against a model of what the files should be, on images mkfs.fat and mke2fs
// made and images our own formatters made; after each run the
// volume is unmounted, fsck.fat -n or e2fsck -fn checks the image, and it's mounted
// again to see that everything lasted. And trees that mke2fs put on an ext2 are read.
// And the disk a browser keeps (platform/web/disk.ts), ended at every point of a flush.
//
//   node tests/fstest.mjs [SEED] [OPS] [WHICH]     (from kernel/; needs dosfstools, mtools and e2fsprogs)
//
// WHICH is a part of an image's name. FSTEST_KIB is how much memory there is for files.
//
// The kernel's modules are bundled by esbuild with jsos:intrinsics and
// hw/wait replaced by what Node has, and hw/link and hw/device (drivers'
// agents, which the block layer passes disks on to) by nothing.
import esbuild from "esbuild";
import { execFileSync, spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";

const seed = Number(process.argv[2] ?? 1);
const OPS = Number(process.argv[3] ?? 1500);
const WHICH = process.argv[4] ?? "";

const shims = {
  name: "shims",
  setup(b) {
    b.onResolve({ filter: /^jsos:intrinsics$/ }, () => ({
      path: "intrinsics",
      namespace: "shim",
    }));
    b.onResolve({ filter: /\/hw\/wait$/ }, () => ({
      path: "wait",
      namespace: "shim",
    }));
    b.onResolve({ filter: /\/hw\/(link|device)$/ }, (a) => ({
      path: a.path.slice(a.path.lastIndexOf("/") + 1),
      namespace: "shim",
    }));
    b.onLoad({ filter: /^link$/, namespace: "shim" }, () => ({
      contents: `
        export const isDriverAgent = () => false;
        export const handle = () => {};
        export const tell = () => false;
        export const ask = () => Promise.reject(new Error("no agents here"));
        export const askNow = () => { throw new Error("no agents here"); };`,
      loader: "js",
    }));
    b.onLoad({ filter: /^device$/, namespace: "shim" }, () => ({
      contents: `export const deviceAt = () => null;`,
      loader: "js",
    }));
    b.onLoad({ filter: /^intrinsics$/, namespace: "shim" }, () => ({
      contents: `
        export const wallClock = () => Date.now();
        export const timeNow = () => performance.now();
        export const machineInfo = () => ({ memory: 1 << 30 });
        export const print = (s) => console.log(s);`,
      loader: "js",
    }));
    b.onLoad({ filter: /^wait$/, namespace: "shim" }, () => ({
      contents: `export const sleep = (ms) => new Promise((r) => setTimeout(r, ms).unref());`,
      loader: "js",
    }));
  },
};

const entry = `
  export { startFiles } from "./src/fs/boot";
  export { perform } from "./src/fs/server";
  export { Wait, ROOT } from "./src/fs/vnode";
  export { codeOf } from "./src/fs/errors";
  export { toBytes, toText } from "./src/fs/names";
  export { PAGE } from "./src/fs/frames";
  export { addDisk } from "./src/block/disk";
  export { formatFat } from "./src/fs/fat/mkfs";
  export { formatExt2 } from "./src/fs/ext2/mkfs";
  export { PageDisk } from "./platform/web/disk";
`;
const out = path.join(os.tmpdir(), `jsos-fstest-${process.pid}.mjs`);
await esbuild.build({
  stdin: { contents: entry, resolveDir: process.cwd(), loader: "ts" },
  bundle: true,
  format: "esm",
  platform: "node",
  define: { __JSOS_ARCH__: '"x86_64"', __JSOS_USER_ARCH__: '"x86_64"' },
  outfile: out,
  plugins: [shims],
  logLevel: "error",
});
const k = await import(out);
fs.unlinkSync(out);

// ---------------------------------------------------------------- the file server

const OPEN_READ = 1;
const OPEN_CREATE = 8;
const OPEN_TRUNCATE = 32;

const later = async () => {
  for (let i = 0; i < 3; i++) await null;
};
/** An image, as a disk whose blocks take their time. */
const diskOf = (image) => ({
  blockSize: 512,
  blocks: image.length / 512,
  read: async (block, count) => {
    await later();
    return image.slice(block * 512, (block + count) * 512);
  },
  write: async (block, data) => {
    await later();
    if (block * 512 + data.length > image.length)
      fail(
        `a write of ${data.length} bytes at ${block * 512} of ${image.length}`,
      );
    image.set(data, block * 512);
  },
  flush: later,
  unkept: false,
});
let device;
const memory = new Uint8Array(Number(process.env.FSTEST_KIB ?? 65536) << 10);
const server = await k.startFiles({
  memory: () => memory,
  root: null,
  clock: () => Date.now(),
  device: (s) => (s === "img" ? device : null),
});
const client = server.connect(null, () => {});

/** A call, made again as often as it has to wait. */
async function call(name, ...args) {
  for (let tries = 0; ; tries++) {
    try {
      return await k.perform(server, client, name, args);
    } catch (e) {
      if (!(e instanceof k.Wait) || tries > 100000) throw e;
      await e.ready;
    }
  }
}
const at = (name, p, ...rest) =>
  call(name, 0, 0, k.toBytes(p), k.ROOT, ...rest);
const api = {
  space: async (p) => (await at("space", p)).available * k.PAGE,
  async put(p, pos, data, flags, mode) {
    for (let done = 0; ; flags = 0) {
      done += await at(
        "save",
        p,
        pos < 0 ? -1 : pos + done,
        data.subarray(done),
        flags,
        mode,
      );
      if (done >= data.length) return;
    }
  },
  writeFile: (p, data) =>
    api.put(p, 0, data, OPEN_CREATE | OPEN_TRUNCATE, 0o644),
  appendFile: (p, data) => api.put(p, -1, data, OPEN_CREATE, 0o644),
  pwrite: (p, pos, data) => api.put(p, pos, data, 0, 0),
  truncate: (p, length) => at("truncate", p, length),
  mkdir: (p) => at("mkdir", p, 0o755),
  unlink: (p) => at("unlink", p, false),
  rmdir: (p) => at("unlink", p, true),
  rename: (p, q) => at("rename", p, 0, k.toBytes(q)),
  readdir: async (p) => (await at("entries", p)).names.map(k.toText),
  isDir: async (p) => ((await at("stat", p, false))[3] & 0o170000) === 0o040000,
  size: async (p) => (await at("stat", p, true))[8],
  readFile: async (p) => {
    const size = await api.size(p);
    const out = new Uint8Array(size);
    for (let pos = 0; pos < size;) {
      const { data } = await at("load", p, pos, size - pos);
      if (data.length === 0) fail(`${p}: ends at ${pos} of ${size}`);
      out.set(data, pos);
      pos += data.length;
    }
    return out;
  },
  async rm(p) {
    if (await api.isDir(p)) {
      for (const n of await api.readdir(p)) await api.rm(`${p}/${n}`);
      await api.rmdir(p);
    } else await api.unlink(p);
  },
  /** Opens a file to read: its id. */
  open: async (p) => (await at("open", p, OPEN_READ, 0)).stat[0],
  readId: async (id, length) => {
    const out = new Uint8Array(length);
    for (let pos = 0; pos < length;) {
      const n = await call("read", id, pos, length - pos);
      if (n === 0) fail(`ends at ${pos} of ${length}`);
      out.set(server.frames.transfer(n), pos);
      pos += n;
    }
    return out;
  },
  release: (id) => call("release", id, 1),
  symlink: (p, to) => at("symlink", p, k.toBytes(to)),
  readlink: async (p) => k.toText(await at("readlink", p)),
  link: (p, q) => at("link", p, 0, k.toBytes(q), false),
  chmod: (p, mode) => at("chmod", p, true, mode),
  chown: (p, uid, gid) => at("chown", p, true, uid, gid),
  stat: async (p, follow = true) => {
    const s = await at("stat", p, follow);
    return {
      ino: s[1],
      mode: s[3],
      nlink: s[4],
      uid: s[5],
      gid: s[6],
      rdev: s[7],
      size: s[8],
      mtime: s[10],
      blocks: s[12],
    };
  },
  mount: (p, type) => at("mount", p, type, "img", {}),
  umount: (p) => at("umount", p),
};
await api.mkdir("/mnt");

// ---------------------------------------------------------------- randomness

let state = seed >>> 0 || 1;
function rand() {
  state = (state + 0x6d2b79f5) >>> 0;
  let t = state;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const pick = (a) => a[Math.floor(rand() * a.length)];
const int = (n) => Math.floor(rand() * n);

const NAMES = [
  "a.txt",
  "A.TXT",
  "readme.md",
  "Readme.MD",
  "x",
  "DIR",
  "sub dir",
  ".hidden",
  "name.with.dots.tar.gz",
  "UPPER.TXT",
  "lower.txt",
  "MiXeD.Txt",
  "long file name number one.text",
  "long file name number two.text",
  "long file name number three.text",
  "long file name number four.text",
  "long file name number five.text",
  "ünïcødé ✓.txt",
  "日本語のファイル名",
  "PROGRA~1",
  "a b c",
  "trailing.",
  "12345678.123",
  "123456789.1234",
  "verylongnamewithoutanydotsatallbutquitelong",
  "é",
];
// Windows drops trailing dots and spaces, and case doesn't matter; to Unix names are bytes.
let unix = false;
let old = false;
const fold = (n) =>
  unix
    ? n
    : [...n.replace(/[. ]+$/, "")]
        .map((c) => (c.toUpperCase().length === c.length ? c.toUpperCase() : c))
        .join("");
const stored = (n) => (unix ? n : n.replace(/[. ]+$/, ""));

// ---------------------------------------------------------------- the model

// A directory: Map(fold(name) -> { name, dir?: Map, data?: Uint8Array }).
const newDir = () => ({ name: "", dir: new Map() });
let model;

function* walkModel(d, p) {
  for (const e of d.dir.values()) {
    const q = `${p}/${e.name}`;
    yield [q, e];
    if (e.dir) yield* walkModel(e, q);
  }
}
const dirs = (root) => [
  ["", root],
  ...[...walkModel(root, "")].filter(([, e]) => e.dir),
];
const files = (root) => [...walkModel(root, "")].filter(([, e]) => e.file);

function bytes(n) {
  const b = new Uint8Array(n);
  const s = int(256);
  for (let i = 0; i < n; i++) b[i] = (s + i * 7 + (i >> 9)) & 0xff;
  return b;
}
const size = () =>
  pick([
    0,
    1,
    100,
    511,
    512,
    513,
    2000,
    4096,
    5000,
    9000,
    20000,
    70000,
    ...(unix ? [300000] : []),
  ]);

function fail(msg) {
  throw new Error(msg);
}
function same(a, b, what) {
  if (a.length !== b.length)
    fail(`${what}: ${a.length} bytes, not ${b.length}`);
  for (let i = 0; i < a.length; i++)
    if (a[i] !== b[i]) fail(`${what}: byte ${i} is ${a[i]}, not ${b[i]}`);
}

// ---------------------------------------------------------------- operations

const room = (M) => api.space(M);

async function step(M, log) {
  const ds = dirs(model);
  const fsList = files(model);
  const free = await room(M);
  const op = pick([
    "write",
    "write",
    "append",
    "pwrite",
    "truncate",
    "mkdir",
    "unlink",
    "rmdir",
    "rename",
    "rename",
    "read",
    "openUnlink",
    "readdir",
    "sync",
    ...(unix ? ["symlink", "link", "sparse", "attributes", "many"] : []),
  ]);
  if (
    [
      "write",
      "append",
      "pwrite",
      "truncate",
      "mkdir",
      "sparse",
      "many",
    ].includes(op) &&
    free < (unix ? 900000 : 200000)
  )
    return step(M, log);
  switch (op) {
    case "symlink": {
      const [p, d] = pick(ds);
      const name = pick(NAMES);
      if (d.dir.has(fold(name))) return;
      const to = "x".repeat(pick([1, 10, 59, 60, 61, 200, 900]));
      log(`symlink ${p}/${name} ${to.length}`);
      await api.symlink(`${M}${p}/${name}`, to);
      d.dir.set(fold(name), { name: stored(name), link: to });
      return;
    }
    case "link": {
      if (!fsList.length) return;
      const [p, f] = pick(fsList);
      const [q, d] = pick(ds);
      const name = pick(NAMES);
      if (d.dir.has(fold(name))) return;
      log(`link ${p} ${q}/${name}`);
      await api.link(`${M}${p}`, `${M}${q}/${name}`);
      d.dir.set(fold(name), { name: stored(name), file: f.file });
      return;
    }
    // Far past the end: a hole, through blocks of blocks of blocks.
    case "sparse": {
      const [p, d] = pick(ds);
      const name = pick(NAMES);
      if (d.dir.has(fold(name))) return;
      const at = pick([
        50000,
        300000,
        5000000,
        70000000,
        ...(old ? [] : [5000000000]),
      ]);
      const data = bytes(5000);
      log(`sparse ${p}/${name} @${at}`);
      await api.writeFile(`${M}${p}/${name}`, new Uint8Array(0));
      await api.pwrite(`${M}${p}/${name}`, at, data);
      const got = (await atPath(`${M}${p}/${name}`, at - 100, 5100)).data;
      const want = new Uint8Array(5100);
      want.set(data, 100);
      same(got, want, "sparse");
      const s = await api.stat(`${M}${p}/${name}`);
      if (s.size !== at + 5000 || s.blocks > 100)
        fail(`sparse: ${s.size} bytes, ${s.blocks} blocks`);
      const cut = at + 1000;
      await api.truncate(`${M}${p}/${name}`, cut);
      await api.truncate(`${M}${p}/${name}`, at + 6000);
      want.fill(0, 1100);
      same(
        (await atPath(`${M}${p}/${name}`, at - 100, 5100)).data,
        want,
        "sparse, cut",
      );
      if (rand() < 0.5) await call("sync");
      await api.unlink(`${M}${p}/${name}`);
      return;
    }
    case "attributes": {
      const all = [...walkModel(model, "")].filter(([, e]) => !e.link);
      if (!all.length) return;
      const [p, e] = pick(all);
      const mode = pick([0o644, 0o4755, 0o1777, 0o600, 0]);
      log(`chmod ${p} ${mode.toString(8)}`);
      await api.chmod(`${M}${p}`, mode);
      await api.chown(`${M}${p}`, 70000, 1);
      const keep = e.file ?? e;
      // (chown takes programs' set-ID bits.)
      keep.mode = e.file && mode & 0o111 ? mode & ~0o6000 : mode;
      keep.owner = 70000;
      return;
    }
    case "many": {
      const [p, d] = pick(ds);
      const name = pick(NAMES);
      if (d.dir.has(fold(name)) || p.split("/").length > 4) return;
      log(`many in ${p}/${name}`);
      await api.mkdir(`${M}${p}/${name}`);
      const inside = newDir();
      const n = 100 + int(200);
      const long = "n".repeat(int(100));
      for (let i = 0; i < n; i++) {
        await api.writeFile(`${M}${p}/${name}/${long}${i}`, new Uint8Array(0));
        inside.dir.set(`${long}${i}`, {
          name: `${long}${i}`,
          file: { data: new Uint8Array(0) },
        });
      }
      for (let i = 0; i < n; i++)
        if (rand() < 0.8) {
          await api.unlink(`${M}${p}/${name}/${long}${i}`);
          inside.dir.delete(`${long}${i}`);
        }
      d.dir.set(fold(name), { ...inside, name: stored(name) });
      return;
    }
    case "write": {
      const [p, d] = pick(ds);
      const name = pick(NAMES);
      const old = d.dir.get(fold(name));
      if (old?.dir || old?.link) return;
      const data = bytes(size());
      log(`write ${p}/${name} ${data.length}`);
      await api.writeFile(`${M}${p}/${name}`, data);
      if (old) old.file.data = data;
      else d.dir.set(fold(name), { name: stored(name), file: { data } });
      return;
    }
    case "append": {
      if (!fsList.length) return;
      const [p, f] = pick(fsList);
      const data = bytes(size());
      log(`append ${p} ${data.length}`);
      await api.appendFile(`${M}${p}`, data);
      const n = new Uint8Array(f.file.data.length + data.length);
      n.set(f.file.data);
      n.set(data, f.file.data.length);
      f.file.data = n;
      return;
    }
    case "pwrite": {
      if (!fsList.length) return;
      const [p, f] = pick(fsList);
      const at = int(f.file.data.length + 10000);
      const data = bytes(size());
      log(`pwrite ${p} @${at} ${data.length}`);
      await api.pwrite(`${M}${p}`, at, data);
      // Writing nothing doesn't make a file longer.
      if (!data.length) return;
      const n = new Uint8Array(Math.max(f.file.data.length, at + data.length));
      n.set(f.file.data);
      n.set(data, at);
      f.file.data = n;
      return;
    }
    case "truncate": {
      if (!fsList.length) return;
      const [p, f] = pick(fsList);
      const len = pick([
        0,
        int(f.file.data.length + 1),
        f.file.data.length + int(9000),
      ]);
      log(`truncate ${p} ${len}`);
      await api.truncate(`${M}${p}`, len);
      const n = new Uint8Array(len);
      n.set(f.file.data.subarray(0, len));
      f.file.data = n;
      return;
    }
    case "mkdir": {
      const [p, d] = pick(ds);
      if (p.split("/").length > 4) return;
      const name = pick(NAMES);
      if (d.dir.has(fold(name))) return;
      log(`mkdir ${p}/${name}`);
      await api.mkdir(`${M}${p}/${name}`);
      d.dir.set(fold(name), { ...newDir(), name: stored(name) });
      return;
    }
    case "unlink": {
      if (!fsList.length) return;
      const [p] = pick(fsList);
      log(`unlink ${p}`);
      await api.unlink(`${M}${p}`);
      parentOf(p).dir.delete(fold(base(p)));
      return;
    }
    case "rmdir": {
      const [p, d] = pick(ds);
      if (p === "") return;
      log(`rm -r ${p}`);
      await api.rm(`${M}${p}`);
      parentOf(p).dir.delete(fold(base(p)));
      void d;
      return;
    }
    case "rename": {
      const all = [...walkModel(model, "")];
      if (!all.length) return;
      const [p, e] = pick(all);
      const [q, d] = pick(ds);
      // A directory can't go into itself.
      if (e.dir && (q === p || q.startsWith(`${p}/`))) return;
      // Sometimes only the case changes.
      const name = rand() < 0.2 ? base(p).toUpperCase() : pick(NAMES);
      const target = d.dir.get(fold(name));
      const src = parentOf(p);
      const same_ = src === d && fold(base(p)) === fold(name);
      // (The same entry, whatever its case: the VFS finds it there already, and leaves it.)
      if (same_) return;
      if (target) {
        if (!!target.dir !== !!e.dir) return;
        if (target.dir && target.dir.size) return;
        // (Two names of one file: nothing happens.)
        if (target.file && target.file === e.file) return;
      }
      if (!fold(name)) return;
      log(`rename ${p} -> ${q}/${name}`);
      await api.rename(`${M}${p}`, `${M}${q}/${name}`);
      src.dir.delete(fold(base(p)));
      d.dir.set(fold(name), { ...e, name: stored(name) });
      return;
    }
    case "read": {
      if (!fsList.length) return;
      const [p, f] = pick(fsList);
      log(`read ${p}`);
      same(await api.readFile(`${M}${p}`), f.file.data, p);
      return;
    }
    case "openUnlink": {
      if (!fsList.length) return;
      const [p, f] = pick(fsList);
      log(`open, unlink, read ${p}`);
      const h = await api.open(`${M}${p}`);
      await api.unlink(`${M}${p}`);
      parentOf(p).dir.delete(fold(base(p)));
      // Another file may take the name and clusters meanwhile.
      await api.writeFile(`${M}${p}`, bytes(5000));
      parentOf(p).dir.set(fold(base(p)), {
        name: stored(base(p)),
        file: { data: await api.readFile(`${M}${p}`) },
      });
      same(
        await api.readId(h, f.file.data.length),
        f.file.data,
        `${p} (unlinked, open)`,
      );
      await api.release(h);
      return;
    }
    case "sync": {
      log("sync");
      await call("sync");
      return;
    }
    case "readdir": {
      const [p, d] = pick(ds);
      log(`readdir ${p}`);
      await checkDir(M, p, d);
      return;
    }
  }
}

const base = (p) => p.slice(p.lastIndexOf("/") + 1);
function parentOf(p) {
  let d = model;
  for (const part of p.split("/").slice(1, -1)) d = d.dir.get(fold(part));
  return d;
}

async function checkDir(M, p, d) {
  const got = (await api.readdir(`${M}${p}`)).sort();
  const want = [...d.dir.values()].map((e) => e.name).sort();
  if (JSON.stringify(got) !== JSON.stringify(want))
    fail(`readdir ${p}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
}

async function checkAll(M) {
  for (const [p, d] of dirs(model)) await checkDir(M, p, d);
  const names = new Map();
  for (const [p, f] of files(model)) {
    same(await api.readFile(`${M}${p}`), f.file.data, p);
    const size = await api.size(`${M}${p}`);
    if (size !== f.file.data.length) fail(`stat ${p}: ${size}`);
    names.set(f.file, (names.get(f.file) ?? 0) + 1);
  }
  if (!unix) return;
  for (const [p, e] of walkModel(model, "")) {
    if (e.link) {
      const to = await api.readlink(`${M}${p}`);
      if (to !== e.link) fail(`readlink ${p}: ${to}`);
      continue;
    }
    const s = await api.stat(`${M}${p}`);
    const links = e.dir
      ? 2 + [...e.dir.values()].filter((x) => x.dir).length
      : names.get(e.file);
    if (s.nlink !== links) fail(`${p}: ${s.nlink} links, not ${links}`);
    const keep = e.file ?? e;
    if (keep.mode !== undefined && (s.mode & 0o7777) !== keep.mode)
      fail(`${p}: mode ${s.mode.toString(8)}, not ${keep.mode.toString(8)}`);
    if (keep.owner !== undefined && (s.uid !== 70000 || s.gid !== 1))
      fail(`${p}: ${s.uid}:${s.gid}`);
  }
}

// ---------------------------------------------------------------- directed cases

/** FAT12/16's root is full (a, README.TXT, F0, F1, ... in that order): renaming onto a name that needs more slots than the old file's took is ENOSPC, and leaves both; with room, the old file goes. */
async function fullRename(M) {
  const a = bytes(700);
  const old_ = bytes(1300);
  await api.writeFile(`${M}/a`, a);
  await api.writeFile(`${M}/README.TXT`, old_);
  const fillers = [];
  for (let n = 0; ; n++) {
    try {
      await api.writeFile(`${M}/F${n}`, new Uint8Array(0));
    } catch (e) {
      if (k.codeOf(e) !== "ENOSPC") throw e;
      break;
    }
    fillers.push(`${M}/F${n}`);
  }
  // "ReadMe.txt" is README.TXT's name, in mixed case: an 8.3 entry and a long name's.
  let code = "none";
  try {
    await api.rename(`${M}/a`, `${M}/ReadMe.txt`);
  } catch (e) {
    code = k.codeOf(e);
  }
  if (code !== "ENOSPC") fail(`rename in a full root: ${code}, not ENOSPC`);
  same(
    await api.readFile(`${M}/README.TXT`),
    old_,
    "README.TXT, after a rename onto it failed",
  );
  same(await api.readFile(`${M}/a`), a, "a, after its rename failed");
  // One slot more is enough, next to README.TXT's (a long name's slots are in a row).
  await api.unlink(fillers.shift());
  await api.rename(`${M}/a`, `${M}/ReadMe.txt`);
  const names = await api.readdir(M);
  if (
    !names.includes("ReadMe.txt") ||
    names.includes("a") ||
    names.includes("README.TXT")
  )
    fail(
      `after the rename: ${JSON.stringify(names.filter((n) => !n.startsWith("F")))}`,
    );
  same(await api.readFile(`${M}/ReadMe.txt`), a, "ReadMe.txt, renamed from a");
  for (const f of fillers) await api.unlink(f);
  await api.unlink(`${M}/ReadMe.txt`);
}

// ---------------------------------------------------------------- runs

const atPath = (p, pos, length) => at("load", p, pos, length);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jsos-fstest-"));
const images = [
  { what: "FAT12, mkfs.fat", size: 1440 << 10, mkfs: ["-F", "12"] },
  { what: "FAT16, mkfs.fat", size: 16 << 20, mkfs: ["-F", "16", "-s", "4"] },
  { what: "FAT32, mkfs.fat", size: 48 << 20, mkfs: ["-F", "32", "-s", "1"] },
  { what: "FAT12, ours", size: 1440 << 10, kind: 12 },
  { what: "FAT16, ours", size: 8 << 20, kind: 16 },
  { what: "FAT32, ours", size: 40 << 20, kind: 32 },
  {
    what: "ext2, 1 KiB blocks",
    size: 32 << 20,
    mke2fs: ["-b", "1024", "-I", "256"],
  },
  {
    what: "ext2, 2 KiB blocks, small groups",
    size: 24 << 20,
    mke2fs: ["-b", "2048", "-I", "128", "-g", "1024"],
  },
  {
    what: "ext2, 4 KiB blocks",
    size: 64 << 20,
    mke2fs: ["-b", "4096", "-I", "256"],
  },
  {
    what: "ext2, as old as they get",
    size: 12 << 20,
    mke2fs: ["-E", "revision=0", "-b", "1024"],
  },
  {
    what: "ext2, with an index and little room",
    size: 8 << 20,
    mke2fs: ["-b", "1024", "-O", "dir_index", "-m", "0"],
  },
  { what: "ext2, ours", size: 40 << 20, ext2: true },
  { what: "ext2, ours, of two groups", size: 200 << 20, ext2: true },
  // Its last group is too short to be one.
  { what: "ext2, ours, and a bit", size: (128 << 20) + 65536, ext2: true },
];

/**
 * The disk a browser keeps (platform/web/disk.ts), whose page ends at every point there is:
 * it has all of a flush then, or nothing of it.
 */
function keptDisk() {
  const B = 4096;
  const N = 64;
  let left = Infinity;
  class Ended extends Error {}
  const file = (bytes) => ({
    bytes,
    read(into, { at }) {
      const b = this.bytes.subarray(at, at + into.length);
      into.set(b);
      return b.length;
    },
    write(data, { at }) {
      // (What ends in the middle of a write leaves the half of it.)
      const n = left-- > 0 ? data.length : data.length >> 1;
      if (at + n > this.bytes.length) {
        const b = new Uint8Array(at + n);
        b.set(this.bytes);
        this.bytes = b;
      }
      this.bytes.set(data.subarray(0, n), at);
      if (n < data.length) throw new Ended();
      return n;
    },
    truncate(size) {
      if (left-- <= 0) throw new Ended();
      const b = new Uint8Array(size);
      b.set(this.bytes.subarray(0, size));
      this.bytes = b;
    },
    getSize() {
      return this.bytes.length;
    },
    flush() {
      if (left-- <= 0) throw new Ended();
    },
  });
  const block = (v) => new Uint8Array(B).fill(v);
  const all = (d) => {
    const b = new Uint8Array(N * B);
    d.read(0, N, b);
    return Array.from({ length: N }, (_, i) => {
      const x = b.subarray(i * B, (i + 1) * B);
      if (!x.every((v) => v === x[0])) fail(`block ${i} is torn`);
      return x[0];
    }).join();
  };
  let ends = 0;
  let whole = 0;
  for (let end = 0; ; end++) {
    left = Infinity;
    const disk = file(new Uint8Array(0));
    const log = file(new Uint8Array(0));
    const d = new k.PageDisk(disk, log, N * B);
    for (let i = 0; i < N; i++) d.write(i, 1, block(1));
    d.flush();
    const before = all(d);
    for (const i of [3, 4, 5, 9, 40, 63]) d.write(i, 1, block(2));
    const after = all(d);
    left = end;
    let done = true;
    try {
      d.flush();
    } catch (e) {
      if (!(e instanceof Ended)) throw e;
      done = false;
    }
    // And again as what was left is put in its places.
    for (let more = 0; more < 8; more++) {
      const d2 = file(disk.bytes.slice());
      const l2 = file(log.bytes.slice());
      left = more;
      try {
        new k.PageDisk(d2, l2, N * B);
      } catch (e) {
        if (!(e instanceof Ended)) throw e;
      }
      left = Infinity;
      const had = all(new k.PageDisk(d2, l2, N * B));
      if (had !== after && (done || had !== before))
        fail(`ended after ${end} steps and ${more} more, it has ${had}`);
    }
    left = Infinity;
    const has = all(new k.PageDisk(disk, log, N * B));
    if (has !== after && (done || has !== before))
      fail(`ended after ${end} steps, it has ${has}`);
    if (has === after) whole++;
    ends++;
    if (done) break;
  }
  console.log(
    `the disk a browser keeps: ended at ${ends} points, ${whole} of them with what was written, none with a part`,
  );
}

/**
 * What a disk was given is flushed before sync says that it's kept: also where the flush
 * before that failed, or the disk was given it without the filesystem knowing of a change.
 */
async function flushes() {
  const image = new Uint8Array(8 << 20);
  const disk = k.addDisk(null, "ram", {
    sectorSize: 512,
    sectors: image.length / 512,
    read: async (lba, n, into) =>
      into.set(image.subarray(lba * 512, (lba + n) * 512)),
    write: async (lba, n, data) => image.set(data, lba * 512),
  });
  await k.formatExt2(disk, {
    uuid: new Uint8Array(16).fill(1),
    label: "",
    at: Date.now(),
  });
  const on = diskOf(image);
  let broken = false;
  device = {
    ...on,
    write: async (block, data) => {
      await on.write(block, data);
      device.unkept = true;
    },
    flush: async () => {
      if (broken) throw new Error("the flush failed");
      device.unkept = false;
    },
  };
  await api.mkdir("/mnt/flush");
  await api.mount("/mnt/flush", "ext2");
  await api.writeFile("/mnt/flush/a", new Uint8Array(10000).fill(1));
  broken = true;
  for (let i = 0; i < 2; i++)
    if (
      await call("sync").then(
        () => true,
        () => false,
      )
    )
      fail(`sync ${i + 1} says that it's kept, though no flush worked`);
  broken = false;
  await call("sync");
  if (device.unkept) fail("sync didn't flush after a flush that failed");
  await device.write(4000, new Uint8Array(512));
  await call("sync");
  if (device.unkept) fail("sync didn't flush what it knew no change of");
  await api.umount("/mnt/flush");
  console.log("flushes: every sync that worked had one that worked");
}

let failed = false;
if ("flushes".includes(WHICH))
  try {
    await flushes();
  } catch (e) {
    failed = true;
    console.log(`flushes: FAILED: ${e.stack ?? e}`);
  }
if ("the disk a browser keeps".includes(WHICH))
  try {
    keptDisk();
  } catch (e) {
    failed = true;
    console.log(`the disk a browser keeps: FAILED: ${e.stack ?? e}`);
  }
for (const [i, img] of images.entries()) {
  if (!img.what.includes(WHICH)) continue;
  unix = img.mke2fs !== undefined || img.ext2 === true;
  old = img.what.includes("old");
  const type = unix ? "ext2" : "vfat";
  const file = path.join(tmp, `img${i}`);
  fs.writeFileSync(file, Buffer.alloc(0));
  fs.truncateSync(file, img.size);
  if (img.mkfs)
    execFileSync("mkfs.fat", [...img.mkfs, "-n", "TEST", file], {
      stdio: "ignore",
    });
  if (img.mke2fs)
    execFileSync(
      "mke2fs",
      ["-q", "-t", "ext2", "-L", "TEST", ...img.mke2fs, file],
      { stdio: "ignore" },
    );
  const bytes_ = new Uint8Array(fs.readFileSync(file));
  device = diskOf(bytes_);
  if (img.kind || img.ext2) {
    const disk = k.addDisk(null, "ram", {
      sectorSize: 512,
      sectors: bytes_.length / 512,
      read: async (lba, n, into) =>
        into.set(bytes_.subarray(lba * 512, (lba + n) * 512)),
      write: async (lba, n, data) =>
        bytes_.set(data.subarray(0, n * 512), lba * 512),
    });
    if (img.ext2) {
      const uuid = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
      await k.formatExt2(disk, { uuid, label: "OURS", at: Date.now() });
      fs.writeFileSync(file, bytes_);
      const r = spawnSync("e2fsck", ["-fn", file], { encoding: "utf8" });
      if (r.status !== 0) {
        failed = true;
        console.log(`${img.what}: e2fsck of a new one says:\n${r.stdout}`);
      }
    } else await k.formatFat(disk, { kind: img.kind, label: "OURS" });
  }
  const M = `/mnt/t${i}`;
  await api.mkdir(M);
  model = newDir();
  if (unix) model.dir.set("lost+found", { ...newDir(), name: "lost+found" });
  const history = [];
  const log = (s) => history.push(s);
  try {
    await api.mount(M, type);
    if (/FAT1[26]/.test(img.what)) {
      log("a rename in a full root");
      await fullRename(M);
    }
    for (let n = 0; n < OPS; n++) await step(M, log);
    await checkAll(M);
    await api.umount(M);
    fs.writeFileSync(file, bytes_);
    if (unix) {
      const r = spawnSync("e2fsck", ["-fn", file], { encoding: "utf8" });
      if (r.status !== 0) fail(`e2fsck says:\n${r.stdout}${r.stderr}`);
      await api.mount(M, type);
      await checkAll(M);
      await api.umount(M);
      console.log(
        `${img.what}: ${OPS} operations, e2fsck clean, remounted the same`,
      );
      continue;
    }
    const r = spawnSync("fsck.fat", ["-n", file], { encoding: "utf8" });
    if (r.status !== 0) fail(`fsck.fat says:\n${r.stdout}${r.stderr}`);
    // mtools sees the same names (long names, lowercase 8.3 names).
    const env = { ...process.env, MTOOLS_SKIP_CHECK: "1", LC_ALL: "C.UTF-8" };
    const listed = execFileSync("mdir", ["-/", "-b", "-i", file, "::"], {
      encoding: "utf8",
      env,
    })
      .split("\n")
      .filter((l) => l.startsWith("::/"))
      .map((l) => l.slice(2).replace(/\/$/, ""))
      .sort();
    const want = [...walkModel(model, "")].map(([p]) => p).sort();
    if (process.env.FSTEST_DEBUG)
      console.log(listed.length, listed.slice(0, 6));
    if (JSON.stringify(listed) !== JSON.stringify(want))
      fail(
        `mdir lists ${JSON.stringify(listed)},\n  not ${JSON.stringify(want)}`,
      );
    await api.mount(M, type);
    await checkAll(M);
    await api.umount(M);
    console.log(
      `${img.what}: ${OPS} operations, fsck.fat clean, remounted the same`,
    );
  } catch (e) {
    failed = true;
    console.log(`${img.what}: FAILED: ${e.stack ?? e}`);
    console.log(
      `  last operations:\n    ${(process.env.FSTEST_GREP ? history.filter((l) => l.includes(process.env.FSTEST_GREP)) : history.slice(-12)).join("\n    ")}`,
    );
    fs.writeFileSync(file, bytes_);
    console.log(`  image: ${file}`);
  }
}
if (!failed) fs.rmSync(tmp, { recursive: true });
process.exit(failed ? 1 : 0);
