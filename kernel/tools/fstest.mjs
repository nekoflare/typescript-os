// The FAT driver on the host: random operations through the file server
// (fs/server.ts, as the filesystem's agent makes them, again after each
// Wait) against a model of what the files should be, on images mkfs.fat made and images
// the driver's own formatter made (FAT12, 16 and 32); after each run the
// volume is unmounted, fsck.fat -n checks the image, and it's mounted
// again to see that everything lasted.
//
//   node tools/fstest.mjs [SEED] [OPS]     (from kernel/; needs mkfs.fat, fsck.fat)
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

const shims = {
  name: "shims",
  setup(b) {
    b.onResolve({ filter: /^jsos:intrinsics$/ }, () => ({ path: "intrinsics", namespace: "shim" }));
    b.onResolve({ filter: /\/hw\/wait$/ }, () => ({ path: "wait", namespace: "shim" }));
    b.onResolve({ filter: /\/hw\/(link|device)$/ }, (a) => ({ path: a.path.slice(a.path.lastIndexOf("/") + 1), namespace: "shim" }));
    b.onLoad({ filter: /^link$/, namespace: "shim" }, () => ({
      contents: `
        export const isDriverAgent = () => false;
        export const handle = () => {};
        export const tell = () => false;
        export const ask = () => Promise.reject(new Error("no agents here"));
        export const askNow = () => { throw new Error("no agents here"); };`,
      loader: "js",
    }));
    b.onLoad({ filter: /^device$/, namespace: "shim" }, () => ({ contents: `export const deviceAt = () => null;`, loader: "js" }));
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
`;
const out = path.join(os.tmpdir(), `jsos-fstest-${process.pid}.mjs`);
await esbuild.build({
  stdin: { contents: entry, resolveDir: process.cwd(), loader: "ts" },
  bundle: true,
  format: "esm",
  platform: "node",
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

/** The image being tested, as a disk whose blocks take their time. */
let image = new Uint8Array(0);
const later = async () => {
  for (let i = 0; i < 3; i++) await null;
};
const device = {
  blockSize: 512,
  get blocks() {
    return image.length / 512;
  },
  read: async (block, count) => {
    await later();
    return image.slice(block * 512, (block + count) * 512);
  },
  write: async (block, data) => {
    await later();
    image.set(data, block * 512);
  },
  flush: later,
};
const server = k.startFiles({ memory: new Uint8Array(Number(process.env.FSTEST_KIB ?? 65536) << 10), initramfs: null, clock: () => Date.now(), device: (s) => (s === "img" ? device : null) });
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
const at = (name, p, ...rest) => call(name, 0, 0, k.toBytes(p), k.ROOT, ...rest);
const api = {
  space: async (p) => (await at("space", p)).available * k.PAGE,
  async put(p, pos, data, flags, mode) {
    for (let done = 0; ; flags = 0) {
      done += await at("save", p, pos < 0 ? -1 : pos + done, data.subarray(done), flags, mode);
      if (done >= data.length) return;
    }
  },
  writeFile: (p, data) => api.put(p, 0, data, OPEN_CREATE | OPEN_TRUNCATE, 0o644),
  appendFile: (p, data) => api.put(p, -1, data, OPEN_CREATE, 0o644),
  pwrite: (p, pos, data) => api.put(p, pos, data, 0, 0),
  truncate: (p, length) => at("truncate", p, length),
  mkdir: (p) => at("mkdir", p, 0o755),
  unlink: (p) => at("unlink", p, false),
  rmdir: (p) => at("unlink", p, true),
  rename: (p, q) => at("rename", p, 0, k.toBytes(q)),
  readdir: async (p) => (await at("entries", p)).names.map(k.toText),
  isDir: async (p) => ((await at("stat", p, true))[3] & 0o170000) === 0o040000,
  size: async (p) => (await at("stat", p, true))[8],
  readFile: async (p) => {
    const size = await api.size(p);
    const out = new Uint8Array(size);
    for (let pos = 0; pos < size; ) {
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
    for (let pos = 0; pos < length; ) {
      const n = await call("read", id, pos, length - pos);
      if (n === 0) fail(`ends at ${pos} of ${length}`);
      out.set(server.frames.transfer(n), pos);
      pos += n;
    }
    return out;
  },
  release: (id) => call("release", id, 1),
  mount: (p) => at("mount", p, "vfat", "img", {}),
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
  "a.txt", "A.TXT", "readme.md", "Readme.MD", "x", "DIR", "sub dir", ".hidden", "name.with.dots.tar.gz",
  "UPPER.TXT", "lower.txt", "MiXeD.Txt", "long file name number one.text", "long file name number two.text",
  "long file name number three.text", "long file name number four.text", "long file name number five.text",
  "ünïcødé ✓.txt", "日本語のファイル名", "PROGRA~1", "a b c", "trailing.", "12345678.123", "123456789.1234",
  "verylongnamewithoutanydotsatallbutquitelong", "é",
];
// Windows drops trailing dots and spaces, and case doesn't matter.
const fold = (n) => [...n.replace(/[. ]+$/, "")].map((c) => (c.toUpperCase().length === c.length ? c.toUpperCase() : c)).join("");
const stored = (n) => n.replace(/[. ]+$/, "");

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
const dirs = (root) => [["", root], ...[...walkModel(root, "")].filter(([, e]) => e.dir)];
const files = (root) => [...walkModel(root, "")].filter(([, e]) => !e.dir);

function bytes(n) {
  const b = new Uint8Array(n);
  const s = int(256);
  for (let i = 0; i < n; i++) b[i] = (s + i * 7 + (i >> 9)) & 0xff;
  return b;
}
const size = () => pick([0, 1, 100, 511, 512, 513, 2000, 4096, 5000, 9000, 20000, 70000]);

function fail(msg) {
  throw new Error(msg);
}
function same(a, b, what) {
  if (a.length !== b.length) fail(`${what}: ${a.length} bytes, not ${b.length}`);
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) fail(`${what}: byte ${i} is ${a[i]}, not ${b[i]}`);
}

// ---------------------------------------------------------------- operations

const room = (M) => api.space(M);

async function step(M, log) {
  const ds = dirs(model);
  const fsList = files(model);
  const free = await room(M);
  const op = pick(["write", "write", "append", "pwrite", "truncate", "mkdir", "unlink", "rmdir", "rename", "rename", "read", "openUnlink", "readdir", "sync"]);
  if (["write", "append", "pwrite", "truncate", "mkdir"].includes(op) && free < 200000) return step(M, log);
  switch (op) {
    case "write": {
      const [p, d] = pick(ds);
      const name = pick(NAMES);
      const old = d.dir.get(fold(name));
      if (old?.dir) return;
      const data = bytes(size());
      log(`write ${p}/${name} ${data.length}`);
      await api.writeFile(`${M}${p}/${name}`, data);
      if (old) old.data = data;
      else d.dir.set(fold(name), { name: stored(name), data });
      return;
    }
    case "append": {
      if (!fsList.length) return;
      const [p, f] = pick(fsList);
      const data = bytes(size());
      log(`append ${p} ${data.length}`);
      await api.appendFile(`${M}${p}`, data);
      const n = new Uint8Array(f.data.length + data.length);
      n.set(f.data);
      n.set(data, f.data.length);
      f.data = n;
      return;
    }
    case "pwrite": {
      if (!fsList.length) return;
      const [p, f] = pick(fsList);
      const at = int(f.data.length + 10000);
      const data = bytes(size());
      log(`pwrite ${p} @${at} ${data.length}`);
      await api.pwrite(`${M}${p}`, at, data);
      // Writing nothing doesn't make a file longer.
      if (!data.length) return;
      const n = new Uint8Array(Math.max(f.data.length, at + data.length));
      n.set(f.data);
      n.set(data, at);
      f.data = n;
      return;
    }
    case "truncate": {
      if (!fsList.length) return;
      const [p, f] = pick(fsList);
      const len = pick([0, int(f.data.length + 1), f.data.length + int(9000)]);
      log(`truncate ${p} ${len}`);
      await api.truncate(`${M}${p}`, len);
      const n = new Uint8Array(len);
      n.set(f.data.subarray(0, len));
      f.data = n;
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
      same(await api.readFile(`${M}${p}`), f.data, p);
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
      parentOf(p).dir.set(fold(base(p)), { name: stored(base(p)), data: bytes(0) });
      parentOf(p).dir.get(fold(base(p))).data = await api.readFile(`${M}${p}`);
      same(await api.readId(h, f.data.length), f.data, `${p} (unlinked, open)`);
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
  if (JSON.stringify(got) !== JSON.stringify(want)) fail(`readdir ${p}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
}

async function checkAll(M) {
  for (const [p, d] of dirs(model)) await checkDir(M, p, d);
  for (const [p, f] of files(model)) {
    same(await api.readFile(`${M}${p}`), f.data, p);
    const size = await api.size(`${M}${p}`);
    if (size !== f.data.length) fail(`stat ${p}: ${size}`);
  }
}

// ---------------------------------------------------------------- runs

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "jsos-fstest-"));
const images = [
  { what: "FAT12, mkfs.fat", size: 1440 << 10, mkfs: ["-F", "12"] },
  { what: "FAT16, mkfs.fat", size: 16 << 20, mkfs: ["-F", "16", "-s", "4"] },
  { what: "FAT32, mkfs.fat", size: 48 << 20, mkfs: ["-F", "32", "-s", "1"] },
  { what: "FAT12, ours", size: 1440 << 10, kind: 12 },
  { what: "FAT16, ours", size: 8 << 20, kind: 16 },
  { what: "FAT32, ours", size: 40 << 20, kind: 32 },
];

let failed = false;
for (const [i, img] of images.entries()) {
  const file = path.join(tmp, `img${i}`);
  fs.writeFileSync(file, Buffer.alloc(0));
  fs.truncateSync(file, img.size);
  if (img.mkfs) execFileSync("mkfs.fat", [...img.mkfs, "-n", "TEST", file], { stdio: "ignore" });
  const bytes_ = (image = new Uint8Array(fs.readFileSync(file)));
  if (img.kind) {
    const disk = k.addDisk(null, "ram", {
      sectorSize: 512,
      sectors: bytes_.length / 512,
      read: async (lba, n, into) => into.set(bytes_.subarray(lba * 512, (lba + n) * 512)),
      write: async (lba, n, data) => bytes_.set(data.subarray(0, n * 512), lba * 512),
    });
    await k.formatFat(disk, { kind: img.kind, label: "OURS" });
  }
  const M = `/mnt/t${i}`;
  await api.mkdir(M);
  model = newDir();
  const history = [];
  const log = (s) => history.push(s);
  try {
    await api.mount(M);
    for (let n = 0; n < OPS; n++) await step(M, log);
    await checkAll(M);
    await api.umount(M);
    fs.writeFileSync(file, bytes_);
    const r = spawnSync("fsck.fat", ["-n", file], { encoding: "utf8" });
    if (r.status !== 0) fail(`fsck.fat says:\n${r.stdout}${r.stderr}`);
    // mtools sees the same names (long names, lowercase 8.3 names).
    const env = { ...process.env, MTOOLS_SKIP_CHECK: "1", LC_ALL: "C.UTF-8" };
    const listed = execFileSync("mdir", ["-/", "-b", "-i", file, "::"], { encoding: "utf8", env })
      .split("\n")
      .filter((l) => l.startsWith("::/"))
      .map((l) => l.slice(2).replace(/\/$/, ""))
      .sort();
    const want = [...walkModel(model, "")].map(([p]) => p).sort();
    if (process.env.FSTEST_DEBUG) console.log(listed.length, listed.slice(0, 6));
    if (JSON.stringify(listed) !== JSON.stringify(want)) fail(`mdir lists ${JSON.stringify(listed)},\n  not ${JSON.stringify(want)}`);
    await api.mount(M);
    await checkAll(M);
    await api.umount(M);
    console.log(`${img.what}: ${OPS} operations, fsck.fat clean, remounted the same`);
  } catch (e) {
    failed = true;
    console.log(`${img.what}: FAILED: ${e.stack ?? e}`);
    console.log(`  last operations:\n    ${history.slice(-12).join("\n    ")}`);
    fs.writeFileSync(file, bytes_);
    console.log(`  image: ${file}`);
  }
}
if (!failed) fs.rmSync(tmp, { recursive: true });
process.exit(failed ? 1 : 0);
