// The drivers for disks on the host: random operations through the file server
// (fs/server.ts, as the filesystem's agent makes them, again after each
// Wait) against a model of what the files should be, on images mkfs.fat and mke2fs
// made and images our own formatters made; after each run the
// volume is unmounted, fsck.fat -n or e2fsck -fn checks the image, and it's mounted
// again to see that everything lasted. And trees that mke2fs put on an ext2 are read.
// And the disk a browser keeps (platform/web/disk.ts), ended at every point of a flush.
// First come cases of their own (CASES, and ext2's in ext2cases.mjs): disks that fail,
// are slow, or are pulled out, and the power going.
//
//   node tests/fstest.mjs [SEED] [OPS] [WHICH]     (from kernel/; needs dosfstools, mtools and e2fsprogs)
//
// WHICH is a part of an image's name, or of a case's. FSTEST_KIB is how much memory there is for files.
//
// The kernel's modules are bundled by esbuild with jsos:intrinsics and
// hw/wait replaced by what Node has, and hw/link and hw/device (drivers'
// agents, which the block layer passes disks on to) by nothing.
import esbuild from "esbuild";
import { execFileSync, spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { ext2Cases } from "./ext2cases.mjs";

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
    b.onResolve({ filter: /^@\/(globals|clone)$|\/fs\/client$/ }, (a) => ({
      path: a.path.slice(a.path.lastIndexOf("/") + 1),
      namespace: "shim",
    }));
    // (Agent 0 and the filesystem's, which are one here: what one tells the other comes a little later.)
    b.onLoad({ filter: /^globals$/, namespace: "shim" }, () => ({
      contents: `
        export const heard = {};
        export const postPeer = (_to, kind, data) => {
          const copy = structuredClone(data);
          setTimeout(() => heard[kind]?.(copy), 0);
          return true;
        };
        export const setDeviceSettler = () => {};`,
      loader: "js",
    }));
    b.onLoad({ filter: /^client$/, namespace: "shim" }, () => ({
      contents: `
        import { heard } from "@/globals";
        import { BLOCK } from "./src/fs/protocol";
        export const filesAgent = () => 1;
        export const serveBlocks = (f) => void (heard[BLOCK] = f);`,
      loader: "ts",
      resolveDir: process.cwd(),
    }));
    b.onResolve({ filter: /\/hw\/(link|device)$/ }, (a) => ({
      path: a.path.slice(a.path.lastIndexOf("/") + 1),
      namespace: "shim",
    }));
    b.onLoad({ filter: /^link$/, namespace: "shim" }, () => ({
      contents: `
        export const isDriverAgent = () => false;
        export const onAgentEnded = () => {};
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
        export const bootOption = () => undefined;
        export const machineInfo = () => ({ memory: 1 << 30 });
        export const print = (s) => console.log(s);`,
      loader: "js",
    }));
    b.onLoad({ filter: /^wait$/, namespace: "shim" }, () => ({
      contents: `
        export const sleep = (ms) => new Promise((r) => setTimeout(r, ms).unref());
        export const waitFor = () => true;`,
      loader: "js",
    }));
  },
};

const entry = `
  export { mountTable, parseTable, startFiles } from "./src/fs/boot";
  export { perform } from "./src/fs/server";
  export { Wait, ROOT } from "./src/fs/vnode";
  export { codeOf } from "./src/fs/errors";
  export { toBytes, toText } from "./src/fs/names";
  export { PAGE } from "./src/fs/frames";
  export { addDisk, removeDisk } from "./src/block/disk";
  export { serveDisks, tellDisk } from "./src/block/serve";
  export * from "./src/fs/disks";
  export { heard } from "@/globals";
  export { BLOCK_DONE, DISK } from "./src/fs/protocol";
  export { identify } from "./src/fs/driver";
  export { parseBoot } from "./src/fs/fat/layout";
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
k.heard[k.DISK] = k.diskNews;
k.heard[k.BLOCK_DONE] = k.diskAnswer;
k.serveDisks();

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
  "straße.txt",
  "yazı.txt",
  "yazi.txt",
  "Ab~1.txt",
];
// Windows drops trailing dots and spaces, and case doesn't matter (but "ı" isn't "I"); to Unix names are bytes.
let unix = false;
let old = false;
const fold = (n) =>
  unix
    ? n
    : [...n.replace(/[. ]+$/, "")]
        .map((c) => {
          const u = c.toUpperCase();
          return u.length === c.length && (u > "\x7f" || c <= "\x7f") ? u : c;
        })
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
      if (same_ && unix) return;
      if (target && !same_) {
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

/** What a disk has, had the power gone in the middle of `log` (its writes and flushes): after each sector, and, as a disk may write in any order what no flush is between, with one of those only, or all but one. */
function* cuts(before, log) {
  const steps = [[]];
  for (const w of log)
    if (w === "flush") steps.push([]);
    else
      for (let i = 0; i < w[1].length; i += 512)
        steps.at(-1).push([w[0] * 512 + i, w[1].subarray(i, i + 512)]);
  const had = before.slice();
  const having = (list) => {
    const b = had.slice();
    for (const [at, d] of list) b.set(d, at);
    return b;
  };
  for (const s of steps) {
    for (let i = 0; i < s.length; i++) yield having(s.slice(0, i));
    if (s.length > 2)
      for (const one of s) {
        yield having([one]);
        yield having(s.filter((x) => x !== one));
      }
    for (const [at, d] of s) had.set(d, at);
  }
  yield had;
}

/** FAT volumes that are damaged or strange, or whose disk is; and what's left when the power goes. */
async function fatCases() {
  const M = "/mnt/fat";
  await api.mkdir(M);
  const text = (s) => new TextEncoder().encode(s);
  const filled = (n, v) => new Uint8Array(n).fill(v);
  const failure = async (p) => {
    try {
      await p;
      return "";
    } catch (e) {
      return k.codeOf(e);
    }
  };
  const is = (got, want, what) => {
    if (JSON.stringify(got) !== JSON.stringify(want))
      fail(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
  };
  const make = (kib, ...args) => {
    const f = path.join(tmp, "fat");
    fs.writeFileSync(f, "");
    fs.truncateSync(f, kib << 10);
    execFileSync("mkfs.fat", [...args, f], { stdio: "ignore" });
    return new Uint8Array(fs.readFileSync(f));
  };
  const fat16 = () => make(16384, "-F", "16", "-s", "4");
  const fat32 = () => make(40960, "-F", "32", "-s", "1");
  const fsck = (b, what) => {
    const f = path.join(tmp, "fat");
    fs.writeFileSync(f, b);
    const r = spawnSync("fsck.fat", ["-n", f], { encoding: "utf8" });
    if (r.status !== 0) fail(`${what}: fsck.fat says:\n${r.stdout}`);
  };
  const mount = (options = {}) => at("mount", M, "vfat", "img", options);
  const names = async (d = "") => (await api.readdir(M + d)).sort();
  /** Its disk is these bytes; `on` hears of what's read and written, and may throw. */
  const use = (b, on = {}) => {
    const d = diskOf(b);
    device = {
      ...d,
      read: async (...x) => (on.read?.(...x), d.read(...x)),
      write: async (...x) => {
        await d.write(...x);
        on.write?.(...x);
      },
      flush: async () => void on.flush?.(),
    };
    return b;
  };
  const u16 = (b, i) => b[i] | (b[i + 1] << 8);
  /** Where things are in a FAT16: cluster 2, and the root's entry of an 8.3 name. */
  const places = (b) => {
    const fat = u16(b, 14) * 512;
    const size = u16(b, 22) * 512;
    const root = fat + b[16] * size;
    return {
      fat,
      size,
      at: (c) => root + u16(b, 17) * 32 + (c - 2) * b[13] * 512,
      entry: (name) => {
        for (let e = root; ; e += 32)
          if (String.fromCharCode(...b.subarray(e, e + 11)) === name) return e;
      },
      link: (c, to) => {
        for (const at of [fat, fat + size])
          b.set([to & 255, to >> 8], at + 2 * c);
      },
    };
  };
  const cases = {
    async names() {
      const b = use(fat16());
      await mount();
      for (const n of [
        "großhand.txt",
        "ﬁ.txt",
        "kız",
        "yazı dosya.txt",
        "yazi dosya.txt",
        "я".repeat(200),
      ]) {
        await api.writeFile(`${M}/${n}`, text(n));
        await api.writeFile(`${M}/${n}`, text(n));
        same(await api.readFile(`${M}/${n}`), text(n), n);
        if (!(await names()).includes(n)) fail(`${n} isn't listed`);
      }
      is(
        await failure(api.writeFile(`${M}/a\uffffb`, text("x"))),
        "EINVAL",
        "U+FFFF",
      );
      // A name that could be another's 8.3 one.
      await api.writeFile(`${M}/a long name.txt`, text("1"));
      await api.writeFile(`${M}/Ab~1.txt`, text("2"));
      await api.unlink(`${M}/a long name.txt`);
      await api.writeFile(`${M}/a b.txt`, text("3"));
      same(await api.readFile(`${M}/Ab~1.txt`), text("2"), "Ab~1.txt");
      await api.unlink(`${M}/Ab~1.txt`);
      same(await api.readFile(`${M}/a b.txt`), text("3"), "a b.txt");
      await api.rename(`${M}/a b.txt`, `${M}/A B.txt`);
      if (!(await names()).includes("A B.txt")) fail("only its case changed");
      await api.umount(M);
      fsck(b, "names");
    },
    async "a mkdir without room"() {
      const b = use(fat16());
      await mount();
      await api.writeFile(`${M}/A`, filled(2048, 1));
      for (let n = 0; ; n++)
        if (await failure(api.writeFile(`${M}/F${n}`, filled(0, 0)))) break;
      is(await failure(api.mkdir(`${M}/D`)), "ENOSPC", "mkdir");
      await api.appendFile(`${M}/A`, filled(2048, 1));
      await api.umount(M);
      fsck(b, "a mkdir without room");
      await mount();
      same(await api.readFile(`${M}/A`), filled(4096, 1), "A");
      await api.umount(M);
    },
    async "the power goes"() {
      // [what's there, what's done, what one of these has to have in it then (or no such file)]
      const doc = filled(5000, 2);
      const was = filled(3000, 1);
      const many = async () => {
        for (let i = 0; i < 20; i++)
          await api.writeFile(`${M}/F${i}`, filled(10, i));
        await api.mkdir(`${M}/SUB`);
      };
      const moves = [
        ["new.tmp", "My document.txt", false],
        ["new.tmp", "My document.txt", true],
        ["new.tmp", "SUB/My document.txt", false],
        ["new.tmp", "SUB/My document.txt", true],
      ].map(([from, to, over]) => ({
        what: `${from} to ${to}${over ? ", which is there" : ""}`,
        before: async () => {
          await api.writeFile(`${M}/${from}`, doc);
          await many();
          if (over) await api.writeFile(`${M}/${to}`, was);
        },
        then: () => api.rename(`${M}/${from}`, `${M}/${to}`),
        check: async () => {
          for (const p of [from, to]) {
            const d = await api.readFile(`${M}/${p}`).catch(() => []);
            if (d.length === (d[0] === 1 ? 3000 : 5000)) return;
          }
          fail("neither is there");
        },
      }));
      const more = [
        {
          what: "clusters used again",
          before: () => api.writeFile(`${M}/OLD`, filled(9 << 20, 1)),
          then: async () => {
            await api.unlink(`${M}/OLD`);
            await api.writeFile(`${M}/NEW`, filled(9 << 20, 2));
          },
          check: async () => {
            if (!(await names()).includes("OLD")) return;
            const d = await api.readFile(`${M}/OLD`);
            if (!d.every((x) => x === 1)) fail("OLD has what NEW has");
          },
        },
        {
          what: "a directory made, another grown",
          before: async () => {
            await api.mkdir(`${M}/P`);
            for (let i = 0; i < 62; i++)
              await api.writeFile(`${M}/P/F${i}`, filled(0, 0));
          },
          then: async () => {
            await api.mkdir(`${M}/Q`);
            await api.writeFile(`${M}/P/LAST`, filled(0, 0));
          },
          check: async () => {
            const l = await names("/P");
            if (l.length < 62) fail(`${l.length} of 62 names`);
            if ((await names()).includes("Q")) is(await names("/Q"), [], "Q");
          },
        },
      ];
      for (const { what, before, then, check } of [...moves, ...more]) {
        const b = fat16();
        // (What was in free clusters is no directory's.)
        b.fill(0x41, places(b).at(3));
        const log = [];
        use(b, {
          write: (block, data) => log.push([block, data.slice()]),
          flush: () => log.push("flush"),
        });
        await mount();
        await before();
        await call("sync");
        const had = b.slice();
        log.length = 0;
        await then();
        await call("sync");
        const wrote = log.slice();
        await api.umount(M);
        // (Of what's big, a few are enough.)
        const big = wrote.some((w) => w[1].length > 1 << 18);
        const at = big
          ? wrote.map((_, i) => {
              const c = had.slice();
              for (const w of wrote.slice(0, i + 1))
                if (w !== "flush") c.set(w[1], w[0] * 512);
              return c;
            })
          : cuts(had, wrote);
        let n = 0;
        for (const c of at) {
          n++;
          use(c);
          await mount({ ro: "" });
          try {
            await check();
          } catch (e) {
            fail(`${what}, at point ${n}: ${e.message}`);
          }
          await api.umount(M);
        }
      }
    },
    async "damaged chains"() {
      const b = use(fat16());
      await mount();
      await api.writeFile(`${M}/SHORT`, filled(20000, 1));
      await api.writeFile(`${M}/LOOP`, filled(5000, 2));
      await api.mkdir(`${M}/DIR`);
      await api.mkdir(`${M}/NONE`);
      await api.umount(M);
      const p = places(b);
      const first = (n) => u16(b, p.entry(n.padEnd(11)) + 26);
      p.link(first("SHORT") + 2, 0xffff);
      p.link(first("LOOP") + 1, first("LOOP"));
      b.set([0xf0, 0xff], p.entry("DIR        ") + 26);
      b.set([0, 0], p.entry("NONE       ") + 26);
      await mount();
      is(await names(), ["DIR", "LOOP", "NONE", "SHORT"], "the root");
      const { data } = await at("load", `${M}/SHORT`, 0, 20000);
      same(data, filled(4096, 1), "what there is of SHORT");
      for (const at of [8192, 20000])
        is(
          await failure(api.pwrite(`${M}/SHORT`, at, filled(9000, 3))),
          "EIO",
          "written where it has no clusters",
        );
      for (const d of ["DIR", "NONE"]) {
        is(await failure(api.writeFile(`${M}/${d}/x`, data)), "EIO", d);
        await api.rmdir(`${M}/${d}`);
      }
      await api.truncate(`${M}/SHORT`, 100);
      await api.appendFile(`${M}/SHORT`, filled(9900, 1));
      same(await api.readFile(`${M}/SHORT`), filled(10000, 1), "SHORT, mended");
      await api.unlink(`${M}/LOOP`);
      await api.umount(M);
      // (What SHORT lost is lost.)
      await mount();
      is(await names(), ["SHORT"], "the root");
      await api.umount(M);
    },
    async "a directory that says what can't be"() {
      const b = use(fat16());
      await mount();
      for (const n of ["AAA.TXT", "BBB.TXT", "Cccc cccc", "keep"])
        await api.writeFile(`${M}/${n}`, text(n));
      await api.mkdir(`${M}/RO`);
      await api.umount(M);
      const p = places(b);
      b.set(text("A/A"), p.entry("AAA     TXT"));
      // Bytes 20 and 21 aren't the cluster's.
      const e = p.entry("BBB     TXT");
      b.set([0x34, 0x12], e + 20);
      // It has no dates, nor the archive attribute.
      b.fill(0, e + 14, e + 20);
      b.fill(0, e + 22, e + 26);
      b[e + 11] = 0;
      b[p.entry("RO         ") + 11] |= 1;
      // A long name that has half a character in it.
      const long = p.entry("CCCCCC~1   ") - 32;
      b.set([0x3d, 0xd8], long + 1);
      await mount({ uid: "1000", gid: "1000" });
      const l = await names();
      if (l.some((n) => n.includes("/"))) fail("a name with a slash");
      for (const n of l.filter((n) => n !== "RO"))
        await api.readFile(`${M}/${n}`);
      await api.unlink(`${M}/${l.find((n) => n.endsWith("ccc cccc"))}`);
      is((await api.stat(`${M}/BBB.TXT`)).mtime, Date.UTC(1980, 0), "no date");
      const user = { uid: 1000, gid: 1000, groups: [] };
      await call(
        "save",
        0,
        0,
        `${M}/RO/x`,
        user,
        0,
        text("x"),
        OPEN_CREATE,
        0o644,
      );
      await api.pwrite(`${M}/BBB.TXT`, 0, text("b"));
      await at("utimes", `${M}/keep`, true, 1700000001500, 1700000001500);
      const { mtime } = await api.stat(`${M}/keep`);
      await api.umount(M);
      is(
        [b[e + 11], b[e + 20], b[p.entry("RO         ") + 11]],
        [32, 0x34, 17],
        "BBB.TXT and RO",
      );
      await mount({ umask: "0222" });
      is((await api.stat(`${M}/keep`)).mtime, mtime, "a time");
      await api.pwrite(`${M}/keep`, 0, text("K"));
      await api.umount(M);
      is(b[p.entry("KEEP       ") + 11], 32, "an attribute nobody asked for");
    },
    async "a disk that fails"() {
      let bad = -1;
      const read = (at, n) => {
        if (bad >= at && bad < at + n) throw new Error("a bad sector");
      };
      for (const [make, sector] of [
        [fat32, 1],
        [fat16, 6],
      ]) {
        bad = -1;
        const b = use(make(), { read });
        await mount();
        await api.writeFile(`${M}/a`, text("a"));
        await api.umount(M);
        bad = sector;
        await mount();
        same(await api.readFile(`${M}/a`), text("a"), "a");
        await api.umount(M);
        fsck(b, "a disk that fails");
      }
      // Zeros that can't be written keep nothing else from being so.
      const b = use(fat16(), {
        write: (at, data) => read(at, data.length / 512),
      });
      bad = -1;
      await mount();
      await api.writeFile(`${M}/GROWN`, filled(2048, 1));
      await call("sync");
      const p = places(b);
      bad = p.at(u16(b, p.entry("GROWN      ") + 26) + 2) / 512;
      await api.truncate(`${M}/GROWN`, 20000);
      await api.writeFile(`${M}/OTHER`, filled(9000, 7));
      is(await failure(call("sync")), "EIO", "sync");
      is(await failure(api.umount(M)), "EIO", "umount");
      await mount({ ro: "" });
      same(await api.readFile(`${M}/OTHER`), filled(9000, 7), "OTHER");
      await api.umount(M);
    },
    async "only looked at"() {
      const b = fat32();
      b.fill(255, 512 + 488, 512 + 492);
      let writes = 0;
      use(b, { write: () => writes++ });
      for (const o of [{}, { ro: "" }]) {
        await mount(o);
        await names();
        await call("sync");
        await api.umount(M);
      }
      is(writes, 0, "writes");
      await mount();
      await api.writeFile(`${M}/a`, text("a"));
      await call("sync");
      use(b.slice());
      await api.umount(M);
      await mount();
      const { fs: f } = server.mounts.mounts.at(-1);
      is(f.unclean, true, "one that wasn't unmounted");
      await api.umount(M);
    },
    async "a big directory"() {
      const b = use(make(65536, "-F", "32", "-s", "8"));
      await mount();
      await api.mkdir(`${M}/BIG`);
      await api.umount(M);
      // 2 MiB of slots, all of which were deleted.
      const fat = u16(b, 14) * 512;
      const size = (b[36] | (b[37] << 8) | (b[38] << 16)) * 512;
      const at_ = (c) => fat + 2 * size + (c - 2) * 4096;
      for (let i = 0, c = 3; i < 512; i++) {
        const next = i === 511 ? 0x0fffffff : 1000 + i;
        for (const f of [fat, fat + size])
          for (let k = 0; k < 4; k++)
            b[f + 4 * c + k] = (next >>> (8 * k)) & 255;
        b.fill(0xe5, at_(c) + (i === 0 ? 64 : 0), at_(c) + 4096);
        c = next;
      }
      let reads = 0;
      use(b, { read: () => reads++ });
      await mount();
      for (let i = 0; i < 3; i++) await api.mkdir(`${M}/N${i}`);
      is(await names("/BIG"), [], "BIG");
      if (reads > 100) fail(`${reads} reads`);
      await api.umount(M);
    },
  };
  let failures = 0;
  for (const [what, f] of Object.entries(cases))
    try {
      await f();
    } catch (e) {
      failures++;
      console.log(`FAT, ${what}: FAILED: ${e.stack ?? e}`);
      device = diskOf(new Uint8Array(0));
      await api.umount(M).catch(() => {});
    }
  if (failures > 0) return false;
  console.log(
    `FAT that's damaged or strange, and when the power goes: ${Object.keys(cases).length} cases`,
  );
  return true;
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
    mke2fs: [...revision0(), "-b", "1024"],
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
function keptDisk(parts) {
  const B = 4096;
  /** (So many blocks are kept in memory: with fewer than are written, its log is in parts.) */
  const most = parts ? 4 : undefined;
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
    const d = new k.PageDisk(disk, log, N * B, most);
    for (let i = 0; i < N; i++) d.write(i, 1, block(1));
    d.flush();
    const before = all(d);
    // (Block 4 is in two parts.)
    const written = [
      [3, 2],
      [4, 9],
      [5, 2],
      [9, 2],
      [40, 2],
      [4, 2],
      [63, 2],
    ];
    const model = before.split(",");
    for (const [i, v] of written) model[i] = v;
    const after = model.join();
    left = end;
    let done = true;
    try {
      for (const [i, v] of written) d.write(i, 1, block(v));
      if (all(d) !== after) fail(`before the flush, it has ${all(d)}`);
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
        new k.PageDisk(d2, l2, N * B, most);
      } catch (e) {
        if (!(e instanceof Ended)) throw e;
      }
      left = Infinity;
      const had = all(new k.PageDisk(d2, l2, N * B, most));
      if (had !== after && (done || had !== before))
        fail(`ended after ${end} steps and ${more} more, it has ${had}`);
    }
    left = Infinity;
    const has = all(new k.PageDisk(disk, log, N * B, most));
    if (has !== after && (done || has !== before))
      fail(`ended after ${end} steps, it has ${has}`);
    if (has === after) whole++;
    ends++;
    if (done) break;
  }
  // Its log is whole, but putting it in its places fails: the next flush mustn't take its place before that's done.
  left = Infinity;
  const disk = file(new Uint8Array(0));
  const log = file(new Uint8Array(0));
  const d = new k.PageDisk(disk, log, N * B, most);
  for (const i of [3, 10, 20]) d.write(i, 1, block(2));
  const { write } = disk;
  let writes = 0;
  disk.write = function (...a) {
    if (++writes === 2) throw new Ended();
    return write.apply(this, a);
  };
  for (const end of [Infinity, 1]) {
    left = end;
    try {
      d.flush();
      fail("a flush that can't be done is");
    } catch (e) {
      if (!(e instanceof Ended)) throw e;
    }
    d.write(30, 1, block(3));
  }
  left = Infinity;
  const has = all(new k.PageDisk(disk, log, N * B, most)).split(",");
  if ([3, 10, 20].some((i) => has[i] !== "2")) fail(`it has ${has}`);
  console.log(
    `the disk a browser keeps${parts ? ", its log in parts" : ""}: ended at ${ends} points, ${whole} of them with what was written, none with a part`,
  );
}

// ---------------------------------------------------------------- disks that fail, or are slow

const MIB = 1 << 20;
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const fill = (n, v) => new Uint8Array(n).fill(v);
/** What came of a call: its code, or "ok"; "never" if it doesn't come to an end. */
const outcome = (p, ms = 4000) =>
  Promise.race([
    p.then(
      () => "ok",
      (e) => k.codeOf(e),
    ),
    tick(ms).then(() => "never"),
  ]);
function is(got, want, what) {
  if (JSON.stringify(got) !== JSON.stringify(want))
    fail(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
}
/** An image with a filesystem of ours: "ext2", or a kind of FAT. */
async function made(kind, mib, more = {}) {
  const image = new Uint8Array(mib * MIB);
  const disk = {
    size: image.length,
    sectorSize: 512,
    partition: null,
    write: async (lba, n, data) =>
      image.set(data.subarray(0, n * 512), lba * 512),
    flush: async () => {},
  };
  if (kind === "ext2") {
    const uuid = crypto.getRandomValues(new Uint8Array(16));
    await k.formatExt2(disk, { uuid, label: "OURS", at: Date.now(), ...more });
  } else await k.formatFat(disk, { kind, label: "OURS", ...more });
  return image;
}
// What has mke2fs make a filesystem of revision 0: older ones have an option
// of its own for that, which newer ones have no more.
function revision0() {
  const file = path.join(tmp, "revision0");
  fs.writeFileSync(file, Buffer.alloc(1 << 20));
  const option = ["-E", "revision=0"];
  try {
    execFileSync("mke2fs", ["-q", "-n", ...option, file], { stdio: "ignore" });
    return option;
  } catch {
    return ["-r", "0"];
  }
}

function mke2fs(mib, ...options) {
  const file = path.join(tmp, "made");
  fs.writeFileSync(file, "");
  fs.truncateSync(file, mib * MIB);
  execFileSync("mke2fs", ["-q", "-t", "ext2", ...options, file]);
  return new Uint8Array(fs.readFileSync(file));
}
/** What's wrong with an image ("": nothing). */
function checked(image, kind) {
  const file = path.join(tmp, "checked");
  fs.writeFileSync(file, image);
  const r =
    kind === "ext2"
      ? spawnSync("e2fsck", ["-fn", file], { encoding: "utf8" })
      : spawnSync("fsck.fat", ["-n", file], { encoding: "utf8" });
  return r.status === 0 ? "" : r.stdout;
}
/**
 * A disk that does one thing after the other, each in pieces of `pieces` sectors that
 * take `ms`, and has a cache of its own: `stable` is what's left when the power goes.
 * What `fail(op, block, count)` says fails; `log` has what was done.
 */
function slowDisk(image, pieces = 0) {
  let line = Promise.resolve();
  const turn = (op, block = 0, count = 0) => {
    const p = line.then(async () => {
      if (d.ms > 0) await tick(d.ms);
      else await later();
      if (d.fail?.(op, block, count)) throw new Error(`${op} fails`);
      d.log.push([op, block, count]);
    });
    line = p.catch(() => {});
    return p;
  };
  const d = {
    blockSize: 512,
    blocks: image.length / 512,
    image,
    stable: image.slice(),
    ms: 0,
    fail: null,
    log: [],
    async read(block, count) {
      await turn("read", block, count);
      return image.slice(block * 512, (block + count) * 512);
    },
    async write(block, data) {
      const step = (pieces || data.length / 512) * 512;
      for (let i = 0; i < data.length; i += step) {
        const part = data.subarray(i, i + step);
        await turn("write", block + i / 512, part.length / 512);
        image.set(part, block * 512 + i);
      }
    },
    async flush() {
      await turn("flush");
      d.stable = image.slice();
    },
  };
  return d;
}
/** A system with so much memory for files, and those disks. */
async function system(disks, kib = 65536, boot = {}) {
  const memory = new Uint8Array(kib << 10);
  const server = await k.startFiles({
    memory: () => memory,
    root: null,
    clock: () => Date.now(),
    device: (s) => disks[s.replace("/dev/", "")] ?? null,
    ...boot,
  });
  const client = server.connect(null, () => {});
  const once = (name, ...args) => k.perform(server, client, name, args);
  const call = async (name, ...args) => {
    for (;;)
      try {
        return await once(name, ...args);
      } catch (e) {
        if (!(e instanceof k.Wait)) throw e;
        await e.ready.catch(() => {});
      }
  };
  const at = (name, p, ...rest) =>
    call(name, 0, 0, k.toBytes(p), k.ROOT, ...rest);
  const s = {
    server,
    frames: server.frames,
    once,
    call,
    at,
    async put(p, pos, data, flags = 0) {
      for (let done = 0; ; flags = 0) {
        done += await at(
          "save",
          p,
          pos + done,
          data.subarray(done),
          flags,
          0o644,
        );
        if (done >= data.length) return;
      }
    },
    write: (p, data) => s.put(p, 0, data, OPEN_CREATE | OPEN_TRUNCATE),
    async read(p, pos = 0, length = Infinity) {
      const size = (await at("stat", p, true))[8];
      const out = new Uint8Array(Math.min(length, size - pos));
      for (let i = 0; i < out.length;) {
        const { data } = await at("load", p, pos + i, out.length - i);
        out.set(data, i);
        i += data.length;
      }
      return out;
    },
    open: async (p, flags = 3) => (await at("open", p, flags, 0)).stat[0],
    close: (id) => call("release", id, 1),
    unlink: (p) => at("unlink", p, false),
    sync: () => call("sync"),
    mount: (p, type, source, options = {}) =>
      at("mount", p, type, source, options),
    umount: (p) => at("umount", p),
    mounted: (source) =>
      server.mounts.mounts.find((m) => m.source === `/dev/${source}`)?.fs,
    /** A file or directory's vnode, which nobody holds. */
    async vnode(p) {
      const id = await s.open(p, OPEN_READ);
      const v = server.vnodes.get(id);
      await s.close(id);
      return v;
    },
  };
  return s;
}
/** The same with one disk, that's mounted on /m. */
async function on(d, kind, kib) {
  const s = await system({ img: d }, kib);
  await s.at("mkdir", "/m", 0o755);
  s.type = kind === "ext2" ? "ext2" : "vfat";
  await s.mount("/m", s.type, "img");
  return s;
}
/** Once, what a disk does fails if `which` says so. */
const failsOnce = (which) => {
  let failed = false;
  return (...a) => !failed && which(...a) && (failed = true);
};
const onlyBytes = (data, v, what) => {
  const wrong = data.reduce((n, x) => n + (x === v ? 0 : 1), 0);
  if (wrong > 0) fail(`${what}: ${wrong} of ${data.length} bytes are wrong`);
};

const KINDS = ["ext2", 32];
const CASES = {
  async "a file that's bigger than the memory for files"(kind) {
    const d = slowDisk(await made(kind, 48));
    const s = await on(d, kind, 16384);
    for (let i = 0; i < 24; i++)
      await s.put("/m/f", i * MIB, fill(MIB, i + 1), OPEN_CREATE);
    for (let i = 0; i < 24; i++)
      onlyBytes(await s.read("/m/f", i * MIB, MIB), i + 1, `MiB ${i}`);
    await s.umount("/m");
    is(checked(d.image, kind), "", "fsck");
  },
  async "what's synced while something else is being written"(kind) {
    const d = slowDisk(await made(kind, 64), 256);
    const s = await on(d, kind);
    await s.write("/m/f", fill(4096, 1));
    await s.sync();
    // Memory fills up, so it's written; then it's changed and synced.
    d.ms = 1;
    d.log.length = 0;
    let end = 4096;
    for (; !d.log.some(([op]) => op === "write"); end += 1 << 18)
      await s.put("/m/f", end, fill(1 << 18, 1));
    await s.put("/m/f", 0, fill(4096, 2));
    await s.put("/m/f", end, fill(65536, 2));
    await s.sync();
    let after = await on(slowDisk(d.stable.slice()), kind);
    onlyBytes(await after.read("/m/f", 0, 4096), 2, "changed during a write");
    onlyBytes(await after.read("/m/f", end), 2, "added during a write");
    // Another sync has begun.
    await s.write("/m/g", fill(4 * MIB, 3));
    const first = s.sync();
    await tick(3);
    await s.put("/m/f", 0, fill(4096, 4));
    await s.sync();
    await first;
    after = await on(slowDisk(d.stable.slice()), kind);
    onlyBytes(await after.read("/m/f", 0, 4096), 4, "synced during a sync");
  },
  async "flushes: what a disk was given is flushed before sync says that it's kept"(
    kind,
  ) {
    const d = slowDisk(await made(kind, 40));
    const s = await on(d, kind);
    const { fs } = await s.vnode("/m");
    const kept = () => d.log.at(-1)?.[0] === "flush";
    await s.write("/m/f", fill(10000, 1));
    // Every sync that's asked for has it told again; by itself, nothing does.
    d.fail = (op) => op === "flush";
    for (let i = 0; i < 2; i++)
      is(await outcome(s.sync()), "EIO", `sync ${i + 1}, with no flush`);
    d.fail = null;
    await s.sync();
    if (!kept()) fail("sync didn't flush after a flush that failed");
    await fs.device.write(d.blocks - 1, new Uint8Array(512));
    is(fs.pending, true, "something to flush");
    d.fail = (op) => op === "flush";
    is(await outcome(s.sync()), "EIO", "sync, with no flush");
    is(fs.pending, false, "something to flush by itself, after a refusal");
    is(await outcome(s.umount("/m")), "EIO", "umount, with no flush");
    is(s.mounted("img"), undefined, "what's mounted after it");
    d.fail = null;
    // What's written where it's mapped, which the filesystem hears nothing of.
    await s.mount("/m", s.type, "img");
    const id = await s.open("/m/f");
    const { frames } = await s.call("pages", id, 0, 1, true);
    await s.call("touched", id, 0);
    await s.sync();
    s.frames.bytes(frames[0])[5] = 9;
    d.log.length = 0;
    await s.sync();
    if (!kept()) fail("sync didn't flush what was written where it's mapped");
    const after = await on(slowDisk(d.stable.slice()), kind);
    is((await after.read("/m/f"))[5], 9, "what was written where it's mapped");
    await s.close(id);
    await s.call("unmap", id);
    await s.umount("/m");
  },
  async "flushes: what's written to a disk's device"() {
    const d = slowDisk(new Uint8Array(16 * MIB));
    const s = await system({ img: d });
    s.server.setDisks([
      {
        name: "img",
        number: 1,
        sectorSize: 512,
        sectors: d.blocks,
        readOnly: false,
        disk: "img",
      },
    ]);
    await s.put("/dev/img", 0, fill(8192, 3));
    const { fs } = await s.vnode("/dev/img");
    d.fail = (op) => op === "flush";
    for (let i = 0; i < 2; i++)
      is(await outcome(s.sync()), "EIO", `sync ${i + 1}, with no flush`);
    is(fs.pending, false, "something to flush by itself, after a refusal");
    d.fail = null;
    await s.sync();
    onlyBytes(d.stable.subarray(0, 8192), 3, "what was written");
  },
  async "a flush or a write that fails is made again"(kind) {
    const d = slowDisk(await made(kind, 40));
    const s = await on(d, kind);
    await s.write("/m/f", fill(4096, 1));
    await s.sync();
    for (const [v, op] of [
      [2, "flush"],
      [3, "write"],
    ]) {
      await s.put("/m/f", 0, fill(4096, v));
      d.fail = failsOnce((x) => x === op);
      is(await outcome(s.sync()), "EIO", `a sync whose ${op} fails`);
      is(await outcome(s.sync()), "ok", "the next");
      const after = await on(slowDisk(d.stable.slice()), kind);
      onlyBytes(await after.read("/m/f"), v, `after a ${op} that failed`);
    }
  },
  async "one disk that fails is no matter to others"(kind) {
    const [d, bad] = [
      slowDisk(await made("ext2", 48)),
      slowDisk(await made(kind, 40)),
    ];
    const s = await system({ img: d, bad }, 16384);
    for (const p of ["/m", "/b"]) await s.at("mkdir", p, 0o755);
    await s.mount("/m", "ext2", "img");
    await s.mount("/b", kind === "ext2" ? "ext2" : "vfat", "bad");
    // (With zeros still to be written, on FAT.)
    await s.write("/b/f", fill(10, 1));
    await s.sync();
    await s.at("truncate", "/b/f", MIB);
    await s.put("/b/f", MIB, fill(4096, 2));
    bad.fail = () => true;
    await s.write("/m/f", fill(0, 0));
    for (let i = 0; i < 12; i++)
      is(
        await outcome(s.put("/m/f", i * MIB, fill(MIB, 3))),
        "ok",
        `writing MiB ${i}`,
      );
    is(await outcome(s.at("fsync", "/m/f")), "ok", "syncing one that's well");
    is(await outcome(s.at("fsync", "/b/f")), "EIO", "and the one that isn't");
    is(await outcome(s.umount("/b")), "EIO", "unmounting it");
    is(
      s.server.mounts.mounts.some((m) => m.source === "/dev/bad"),
      false,
      "it's still mounted",
    );
    is(await outcome(s.call("end")), "ok", "the system's end");
  },
  async "a volume that's only read is unmounted, whatever its FSInfo says"() {
    const image = await made(32, 40);
    image.set([0xff, 0xff, 0xff, 0xff], 512 + 488);
    const s = await system({ img: slowDisk(image) });
    await s.at("mkdir", "/m", 0o755);
    await s.mount("/m", "vfat", "img", { ro: "" });
    // (It went round without letting anything else run: that can't be told by a timer.)
    const { fs: volume } = s.server.mounts.mounts.at(-1);
    let syncs = 0;
    const { sync } = volume;
    volume.sync = function () {
      if (++syncs > 100) throw new Error("it's synced again and again");
      return sync.call(this);
    };
    await s.umount("/m");
  },
  async "a file that's deleted as it's written, and unmounted"(kind) {
    const d = slowDisk(await made(kind, 48), 256);
    const s = await on(d, kind);
    d.ms = 1;
    d.log.length = 0;
    let end = 0;
    for (; !d.log.some(([op]) => op === "write"); end += 1 << 18)
      await s.put("/m/f", end, fill(1 << 18, 1), OPEN_CREATE);
    await s.unlink("/m/f");
    await s.umount("/m");
    is(checked(d.image, kind), "", "fsck");
  },
  async "a directory's blocks, given to files while it's written"() {
    const d = slowDisk(mke2fs(48, "-b", "4096"), 256);
    const s = await on(d, "ext2", 16384);
    const long = "n".repeat(240);
    await s.at("mkdir", "/m/d", 0o755);
    await s.write("/m/d/a", fill(0, 0));
    for (let i = 0; i < 3000; i++)
      await s.at("link", "/m/d/a", 0, `/m/d/${long}${i}`, false);
    const blocks = (await s.vnode("/m/d")).own().map((b) => b * 8);
    for (let i = 0; i < 3000; i++) await s.unlink(`/m/d/${long}${i}`);
    await s.unlink("/m/d/a");
    d.ms = 10;
    d.log.length = 0;
    const sync = s.sync();
    while (!d.log.some(([op, b]) => op === "write" && blocks.includes(b)))
      await tick(1);
    await s.at("unlink", "/m/d", true);
    await tick(1);
    for (let i = 0; i < 120; i++) await s.write(`/m/f${i}`, fill(65536, 5));
    await sync;
    d.ms = 0;
    await s.umount("/m");
    is(checked(d.image, "ext2"), "", "fsck");
    await s.mount("/m", "ext2", "img");
    for (let i = 0; i < 120; i++)
      onlyBytes(await s.read(`/m/f${i}`), 5, `file ${i}`);
  },
  async "an older version of a block doesn't come last"() {
    const d = slowDisk(mke2fs(16, "-b", "4096", "-I", "256"));
    const s = await on(d, "ext2");
    await s.write("/m/f", fill(4096, 1));
    await s.sync();
    const v = await s.vnode("/m/f");
    const block = v.ext.inodeBlock(v.ino) * 8;
    // The inodes' write takes long; another one fails at once.
    const { write } = d;
    let go;
    const gate = new Promise((r) => (go = r));
    let held = false;
    let fails = true;
    d.write = async (b, data) => {
      if (!held && b <= block && b + data.length / 512 > block) {
        held = true;
        const was = data.slice();
        await gate;
        return write(b, was);
      }
      if (held && fails) {
        fails = false;
        throw new Error("it fails");
      }
      return write(b, data);
    };
    await s.write("/m/g", fill(4096, 1));
    await s.at("chmod", "/m/f", true, 0o600);
    const first = s.sync().catch(() => {});
    await tick(20);
    await s.write("/m/h", fill(4096, 1));
    const second = s.sync().catch(() => {});
    await tick(20);
    go();
    await first;
    await second;
    await s.umount("/m");
    is(checked(d.image, "ext2"), "", "fsck");
  },
  async "a mount that was given up, and another filesystem made there"() {
    const d = slowDisk(mke2fs(16, "-b", "4096"));
    const s = await system({ img: d });
    await s.at("mkdir", "/m", 0o755);
    const about = {
      name: "img",
      number: 1,
      sectorSize: 512,
      sectors: d.blocks,
      readOnly: false,
      disk: "img",
    };
    s.server.setDisks([about]);
    let waits;
    try {
      s.once("mount", 0, 0, "/m", k.ROOT, "ext2", "/dev/img", {});
    } catch (e) {
      waits = e;
    }
    await waits.ready;
    await s.put("/dev/img", 0, mke2fs(16, "-b", "1024"));
    await s.sync();
    await s.mount("/m", "ext2", "/dev/img");
    is(s.mounted("img").bs, 1024, "its blocks' size");
  },
  async "a directory that can't be made leaves nothing"() {
    const d = slowDisk(await made(12, 1));
    const s = await on(d, 12);
    let n = 0;
    while ((await outcome(s.write(`/m/F${n}`, fill(0, 0)))) === "ok") n++;
    is(await outcome(s.at("mkdir", "/m/D", 0o755)), "ENOSPC", "mkdir");
    const volume = s.mounted("img");
    await s.put("/m/F0", 0, fill(volume.free * volume.g.clusterSize, 6));
    await s.umount("/m");
    await s.mount("/m", "vfat", "img");
    onlyBytes(await s.read("/m/F0"), 6, "the file that got its cluster");
  },
  async "a block that can't be read is told of to who asked for it"() {
    const d = slowDisk(await made("ext2", 40));
    const s = await on(d, "ext2");
    await s.at("mkdir", "/m/bad", 0o755);
    await s.write("/m/bad/f", fill(1, 1));
    await s.at("mkdir", "/m/good", 0o755);
    await s.write("/m/good/f", fill(9 * MIB, 1));
    const [block] = (await s.vnode("/m/bad")).own();
    await s.umount("/m");
    await s.mount("/m", "ext2", "img");
    for (const p of ["/m/good/f", "/m/bad"]) await s.at("stat", p, true);
    d.fail = (op, b, n) => op === "read" && b <= block * 8 && b + n > block * 8;
    let waits;
    try {
      s.once("stat", 0, 0, "/m/bad/f", k.ROOT, true);
    } catch (e) {
      waits = e;
    }
    const deleted = s.unlink("/m/good/f");
    await waits.ready;
    is(await outcome(s.write("/m/good/g", fill(1, 1))), "ok", "somebody else");
    is(await outcome(s.at("stat", "/m/bad/f", true)), "EIO", "who asked");
    await deleted;
    d.fail = null;
    await s.umount("/m");
    is(checked(d.image, "ext2"), "", "fsck");
  },
  async "what can't be freed is tried again, and isn't clean if it can't be"() {
    for (const times of [1, Infinity]) {
      const d = slowDisk(await made("ext2", 16));
      const s = await on(d, "ext2");
      await s.write("/m/f", fill(MIB, 1));
      const [, block] = [0, (await s.vnode("/m/f")).inode.block[12] * 8];
      await s.umount("/m");
      await s.mount("/m", "ext2", "img");
      let n = 0;
      d.fail = (op, b, c) =>
        op === "read" && b <= block && b + c > block && n++ < times;
      await s.unlink("/m/f");
      await tick(5);
      const whole = times === 1;
      is(await outcome(s.umount("/m")), whole ? "ok" : "EIO", "umount");
      is((d.image[1024 + 58] & 1) === 1, whole, "marked clean");
      if (whole) is(checked(d.image, "ext2"), "", "fsck");
    }
  },
  async "a full disk that can't say it's in use has no room, and says so"(
    kind,
  ) {
    const d = slowDisk(await made(kind, 40));
    let s = await on(d, kind);
    await s.write("/m/f", fill(20 * MIB, 1));
    await s.umount("/m");
    s = await on(d, kind);
    // (The boot sector, or the block with the superblock.)
    d.fail = (op, b) => op === "write" && b < 8;
    await s.unlink("/m/f");
    const why = await outcome(s.write("/m/g", fill(38 * MIB, 2)));
    if (why !== "EIO" && why !== "ENOSPC") fail(why);
    d.fail = null;
    await s.sync().catch(() => {});
    await s.write("/m/g", fill(MIB, 3));
    await s.umount("/m").catch(() => {});
    is(checked(d.image, kind), "", "fsck");
  },
  async "a bad sector fails its own page only"(kind) {
    const d = slowDisk(await made(kind, 40));
    const s = await on(d, kind);
    await s.write("/m/f", fill(100 * k.PAGE, 1));
    const v = await s.vnode("/m/f");
    const bad = v.extents(60 * k.PAGE, 512)[0].at / 512;
    await s.umount("/m");
    await s.mount("/m", s.type, "img");
    d.fail = (op, b, n) => op === "read" && b <= bad && b + n > bad;
    const failed = [];
    for (let p = 0; p < 100; p++) {
      const got = await outcome(s.at("load", "/m/f", p * k.PAGE, k.PAGE));
      if (got !== "ok") failed.push(p);
      await tick();
    }
    is(failed, [60], "pages that can't be read");
    await s.umount("/m");
    await s.mount("/m", s.type, "img");
    const { data } = await s.at("load", "/m/f", 0, 100 * k.PAGE);
    is(data.length, 60 * k.PAGE, "what's read at once");
  },
  async "an unmount that didn't come to be isn't the next one's"(kind) {
    const d = slowDisk(await made(kind, 40));
    const s = await on(d, kind);
    await s.write("/m/f", fill(4096, 1));
    d.fail = failsOnce((op) => op === "write");
    const umount = outcome(s.umount("/m"));
    const id = await s.open("/m/f");
    is(await umount, "EBUSY", "umount, as it's opened");
    await s.write("/m/g", fill(4096, 2));
    await s.close(id);
    is(await outcome(s.umount("/m")), "ok", "umount");
    await s.mount("/m", s.type, "img");
    onlyBytes(await s.read("/m/g"), 2, "what was written between them");
  },
  async "a file that's mapped grows, and is in use"() {
    const d = slowDisk(mke2fs(16, "-b", "1024"));
    const s = await on(d, "ext2");
    for (const [name, before] of [
      ["f", 0],
      ["g", 7],
    ]) {
      const p = `/m/${name}`;
      await s.write(p, fill(100, 1));
      const id = await s.open(p);
      const { frames } = await s.call("pages", id, 0, 1, true);
      await s.call("touched", id, 0);
      const page = s.frames.bytes(frames[0]);
      page[2000] = before;
      await s.at("truncate", p, 3000);
      is((await s.read(p))[2000], 0, "what was past its end");
      page[2001] = 8;
      await s.close(id);
      is(await outcome(s.umount("/m")), "EBUSY", "umount, as it's mapped");
      await s.call("unmap", id);
      await s.umount("/m");
      is(s.frames.dirty, 0, "changed pages after an unmount");
      await s.mount("/m", "ext2", "img");
      is((await s.read(p))[2001], 8, "what was written where it's mapped");
    }
  },
  async "room that's allocated is there"(kind) {
    const d = slowDisk(
      kind === "ext2" ? mke2fs(16, "-m", "0") : await made(16, 16),
    );
    const s = await on(d, kind);
    await s.write("/m/f", fill(10, 1));
    const id = await s.open("/m/f");
    await s.call("allocate", id, 4 * MIB);
    await s.close(id);
    let end = 0;
    while (
      (await outcome(s.put("/m/g", end, fill(1 << 16, 2), OPEN_CREATE))) ===
      "ok"
    )
      end += 1 << 16;
    is(
      await outcome(s.put("/m/f", 2 * MIB, fill(65536, 3))),
      "ok",
      "writing there",
    );
    is((await s.read("/m/f", MIB, 1))[0], 0, "what's there");
    await s.umount("/m");
    is(checked(d.image, kind), "", "fsck");
  },
  async "a directory as big as they get, and others changed"() {
    const d = slowDisk(await made(32, 40));
    const s = await on(d, 32);
    await s.at("mkdir", "/m/d", 0o755);
    (await s.vnode("/m/d")).grow(65000);
    await s.umount("/m");
    await s.mount("/m", "vfat", "img");
    for (let i = 0; i < 60; i++) await s.at("mkdir", `/m/e${i}`, 0o755);
    is(await outcome(s.at("entries", "/m/d")), "ok", "listing it");
  },
  async "the machine has no more memory"() {
    let pieces = 2;
    const s = await system({ img: slowDisk(await made("ext2", 16)) }, 1, {
      memory: () => ({
        bytes: 64 * MIB,
        take: (n) => (pieces-- > 0 ? new Uint8Array(n) : undefined),
      }),
    });
    await s.at("mkdir", "/m", 0o755);
    await s.mount("/m", "ext2", "img");
    for (let i = 0; i < 40; i++) {
      await s.write(`/m/f${i}`, fill(100000, i));
      await s.sync();
    }
    onlyBytes(await s.read("/m/f3"), 3, "a file");
  },
  async "it says it's in use before anything else is written"(kind) {
    const d = slowDisk(await made(kind, 40));
    const s = await on(d, kind);
    await s.write("/m/f", fill(4096, 1));
    d.fail = (op, b, n) =>
      op === "write" && n > 0 && d.log.some(([x]) => x === "flush");
    d.log.length = 0;
    await outcome(s.sync());
    const after = await on(slowDisk(d.stable.slice()), kind);
    is(after.mounted("img").unclean, true, "that it wasn't unmounted");
    is(
      (await after.at("entries", "/m")).names.includes("f"),
      false,
      "the file",
    );
  },
  async "a disk that's pulled out, and another in its place"(kind) {
    const type = kind === "ext2" ? "ext2" : "vfat";
    const stick = (image) => ({
      image,
      plug() {
        this.disk = k.addDisk(null, "sd", {
          sectorSize: 512,
          sectors: image.length / 512,
          read: async (lba, n, into) =>
            void into.set(image.subarray(lba * 512, (lba + n) * 512)),
          write: async (lba, n, data) =>
            void image.set(data.subarray(0, n * 512), lba * 512),
          flush: later,
        });
        return tick(5);
      },
      pull() {
        k.removeDisk(this.disk);
        return tick(5);
      },
    });
    const [a, b] = [stick(await made(kind, 40)), stick(await made(kind, 48))];
    const s = await system({}, 65536, {
      device: k.diskDevice,
      devices: k.listDevices,
    });
    const stop = k.whenDisks(() => s.server.setDisks(k.allDisks()));
    k.whenWritten((name, disk) => s.server.devfs.written(name, disk));
    s.server.devfs.onWritten = k.rewritten;
    for (const p of ["/a", "/b"]) await s.at("mkdir", p, 0o755);
    await a.plug();
    is(a.disk.name, "sda", "its name");
    await s.mount("/a", type, "sda");
    await s.write("/a/f", fill(100000, 1));
    await a.pull();
    is(await outcome(s.sync()), "EIO", "syncing what's gone");
    await b.plug();
    is(b.disk.name, "sda", "the other's name");
    const was = b.image.slice();
    is(await outcome(s.sync()), "ok", "and again");
    is(await outcome(s.at("mkdir", "/a/d", 0o755)), "EROFS", "changing it");
    same(b.image, was, "the other disk");
    await s.mount("/b", type, "sda");
    await s.umount("/a");
    await s.umount("/b");
    // Another filesystem is made on it, not by way of /dev: what's read there is that.
    await s.read("/dev/sda", 0, MIB);
    await k.formatFat(b.disk, { kind: 16, label: "NEW" });
    k.tellDisk(b.disk);
    await tick(5);
    same(await s.read("/dev/sda", 0, MIB), b.image.slice(0, MIB), "/dev/sda");
    // What can't be read when it comes is looked at again.
    const { read } = b.disk.ops;
    let fails = true;
    b.disk.ops.read = async (...x) => {
      if (fails) throw new Error("it fails");
      return read(...x);
    };
    k.tellDisk(b.disk);
    await tick(5);
    is(await k.findDisk("LABEL=NEW"), null, "one that can't be read");
    fails = false;
    is((await k.findDisk("LABEL=NEW"))?.name, "sda", "the same, later");
    await b.pull();
    stop();
  },
  async "requests that wait for a disk that goes"() {
    let go;
    const gate = new Promise((r) => (go = r));
    const pulled = async () => {
      await gate;
      throw new Error("pulled out");
    };
    const disk = k.addDisk(null, "sd", {
      sectorSize: 512,
      sectors: 2048,
      read: pulled,
      write: pulled,
    });
    const all = Array.from({ length: 5 }, (_, i) =>
      outcome(disk.write(i, 1, fill(512, 1)), 500),
    );
    const page = outcome(disk.cache.read(0, fill(4096, 0)), 500);
    await tick(5);
    k.removeDisk(disk);
    // Another's pages aren't those that are still being read into.
    const other = k.addDisk(null, "sd", {
      sectorSize: 512,
      sectors: 2048,
      read: async (_lba, _n, into) => void into.fill(2),
      write: async () => {},
    });
    const into = fill(4096, 0);
    await other.cache.read(0, into);
    go();
    is([...(await Promise.all(all)), await page], Array(6).fill("EIO"), "them");
    await other.cache.read(0, into);
    onlyBytes(into, 2, "another disk's page");
    k.removeDisk(other);
  },
  async "making a filesystem"() {
    const image = (await made(16, 16)).slice();
    /** A disk of so many bytes that goes after so many writes. */
    const target = (size, sectorSize, bytes = null, left = Infinity) => ({
      size,
      sectorSize,
      partition: null,
      write: async (lba, n, data) => {
        if (left-- <= 0) throw new Error("it's gone");
        bytes?.set(data.subarray(0, n * sectorSize), lba * sectorSize);
      },
      flush: later,
    });
    for (const [left, make] of [
      [1, (t) => k.formatFat(t, { kind: 16 })],
      [3, (t) => k.formatFat(t, { kind: 12 })],
      [2, (t) => k.formatExt2(t, { uuid: fill(16, 1), at: 0 })],
    ]) {
      const bytes = image.slice();
      is(
        await outcome(make(target(bytes.length, 512, bytes, left))),
        "EIO",
        "it",
      );
      is(await k.identify(slowDisk(bytes)), null, "what's there of it");
    }
    // As many clusters as can be mounted, whatever its size (what it writes isn't kept).
    for (const [size, sectorSize, kind, cluster] of [
      [9 * 1024 * MIB, 512, 32, 8192],
      [700 * 1024 * MIB, 512, 32, 65536],
      [40 * MIB, 512, undefined, 1024],
      [8 * MIB, 4096, undefined, 4096],
      [40 * MIB, 512, 32, 512],
    ]) {
      const boot = fill(4096, 0);
      const t = target(size, sectorSize);
      t.write = async (lba, _n, data) => {
        if (lba === 0) boot.set(data.subarray(0, 4096));
      };
      const got = await k.formatFat(t, { kind });
      const g = k.parseBoot(boot, size);
      if (typeof g === "string" || g.kind !== got || g.clusterSize !== cluster)
        fail(`${size} bytes: ${JSON.stringify(g)}`);
      if (((boot[17] | (boot[18] << 8)) * 32) % sectorSize !== 0)
        fail(`${size} bytes: a root directory that isn't whole sectors`);
      if (g.clusters > 16 << 20) fail(`${size} bytes: ${g.clusters} clusters`);
    }
    for (const label of ["CAFÉ", "A*B", "TWELVE CHARS"])
      is(await outcome(made(12, 1, { label })), "EIO", `the label ${label}`);
    const e = await made("ext2", 129);
    if (new DataView(e.buffer).getUint32(1024, true) < 8192)
      fail("an ext2 with too few inodes");
  },
  async "what can't be made as it starts is done without"() {
    const d = slowDisk(mke2fs(8, "-b", "1024", "-N", "128"));
    const said = [];
    const root = { type: "ext2", source: "/dev/img", device: d };
    const boot = { root, print: (s) => said.push(s) };
    let s = await system({}, 65536, boot);
    await s.at("symlink", "/etc/loop", "loop");
    let n = 0;
    while ((await outcome(s.write(`/root/f${n}`, fill(0, 0)))) === "ok") n++;
    await s.call("end");
    is(said, [], "what it says of a new one");
    s = await system({}, 65536, {
      ...boot,
      files: [
        ["/etc/loop/x", fill(10, 1)],
        ["/etc/new", fill(10, 1)],
      ],
    });
    is(said.length, 2, "what it couldn't make");
    is(s.server.mounts.mounts[0].fs.type, "ext2", "the root");
    // /etc/fstab: a # is a comment's where it begins the line; disks are waited for at once.
    const odd = [];
    const table = k.parseTable(
      "# one\n  # two\nLABEL=A#1 /a#b vfat ro\nthat's nothing\n",
      (line) => odd.push(line),
    );
    is(
      table,
      [{ spec: "LABEL=A#1", file: "/a#b", type: "vfat", options: ["ro"] }],
      "the table",
    );
    is(odd, ["that's nothing"], "what's no entry");
    await s.unlink("/root/f0");
    await s.sync();
    await s.write(
      "/etc/fstab",
      new TextEncoder().encode("LABEL=A /a ext2\nLABEL=B /b ext2\n"),
    );
    let waiting = 0;
    let most = 0;
    const disk = async () => {
      most = Math.max(most, ++waiting);
      await tick(5);
      waiting--;
      return null;
    };
    await k.mountTable(s.server, disk, () => {}, null);
    is(most, 2, "disks waited for at once");
  },
};

let failed = false;
for (const [name, run] of Object.entries(CASES)) {
  if (!name.includes(WHICH)) continue;
  // (Those that take one are run on each kind.)
  for (const kind of run.length > 0 ? KINDS : [undefined])
    try {
      await run(kind);
      console.log(
        `${name}${kind === undefined ? "" : `, ${kind}`}: as it should be`,
      );
    } catch (e) {
      failed = true;
      console.log(`${name}, ${kind}: FAILED: ${e.stack ?? e}`);
    }
}
// (A round of cuts for so many operations.)
const own = ext2Cases(k, tmp, rand, Math.ceil(OPS / 100));
for (const [name, run] of Object.entries(own)) {
  if (!`ext2: ${name}`.includes(WHICH)) continue;
  try {
    await run();
    console.log(`ext2: ${name}: as it should be`);
  } catch (e) {
    failed = true;
    console.log(`ext2: ${name}: FAILED: ${e.stack ?? e}`);
  }
}
if ("the disk a browser keeps".includes(WHICH))
  try {
    keptDisk(false);
    keptDisk(true);
  } catch (e) {
    failed = true;
    console.log(`the disk a browser keeps: FAILED: ${e.stack ?? e}`);
  }
if ("FAT that's damaged".includes(WHICH))
  if (!(await fatCases())) failed = true;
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
