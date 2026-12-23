// `disks=root` on the host: whatever asks for it, no disk's driver is given a
// write but the root's, and not before the filesystem has said which that is.
//
//   node tests/sparetest.mjs     (from kernel/)
import esbuild from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";

const shim = {
  "jsos:intrinsics": `
    export const bootOption = (n) => globalThis.options[n];
    export const print = (s) => void globalThis.log.push(s);
    export const timeNow = () => performance.now();
    export const machineInfo = () => ({ memory: 2 ** 30 });`,
  device: `export const deviceAt = () => null;`,
  link: `
    export const isDriverAgent = () => false, handle = () => {}, tell = () => {};
    export const ask = async () => {}, askNow = () => {};`,
  wait: `
    export const waitFor = () => true;
    export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));`,
  globals: `
    export const postPeer = (to, kind, m) => void globalThis.posted.push(m);
    export const setDeviceSettler = () => {};`,
  client: `
    export const filesAgent = () => 1;
    export const serveBlocks = (f) => void (globalThis.request = f);`,
};
const out = path.join(os.tmpdir(), `jsos-sparetest-${process.pid}.mjs`);
await esbuild.build({
  stdin: {
    contents: `
      export * from "./src/block/disk";
      export { serveDisks } from "./src/block/serve";`,
    resolveDir: process.cwd(),
    loader: "ts",
  },
  bundle: true,
  format: "esm",
  platform: "node",
  define: { __JSOS_ARCH__: '"x86_64"', __JSOS_USER_ARCH__: '"x86_64"' },
  outfile: out,
  plugins: [
    {
      name: "shims",
      setup(b) {
        b.onResolve(
          {
            filter:
              /^jsos:intrinsics$|\/hw\/(device|link|wait)$|^@\/globals$|^@\/fs\/client$/,
          },
          (a) => ({ path: a.path.replace(/^.*\//, ""), namespace: "shim" }),
        );
        b.onLoad({ filter: /.*/, namespace: "shim" }, (a) => ({
          contents: shim[a.path],
          loader: "js",
        }));
      },
    },
  ],
  logLevel: "error",
});

let failures = 0;
const is = (what, got, want) => {
  const [g, w] = [got, want].map((v) => JSON.stringify(v));
  if (g === w) return;
  failures++;
  console.log(`FAIL ${what}: ${g}, not ${w}`);
};
const part = (number, start) => ({
  number,
  start,
  scheme: "gpt",
  type: "",
  typeName: "",
  label: "",
  id: `${number}`,
  bootable: false,
});

/** A system started with that option, with a root's disk, another, one that can't be written and one that comes later. */
async function system(disks) {
  Object.assign(globalThis, { options: { disks }, log: [], posted: [] });
  // (A module of its own each: it keeps what it was started with.)
  const k = await import(`${out}?${disks}`);
  const written = [];
  const add = (name, more) =>
    k.addDisk(null, "sd", {
      sectorSize: 512,
      sectors: 1000,
      serial: name,
      read: async (lba, n, into) => void into.fill(7, 0, n * 512),
      write: async (lba) => void written.push(`${name} ${lba}`),
      flush: async () => void written.push(`${name} flush`),
      stop: async () => {},
      ...more,
    });
  const [root, other] = [add("root"), add("other")];
  const fixed = add("fixed", { readOnly: true });
  const rootPart = k.addPartition(root, part(2, 100), 500);
  const otherPart = k.addPartition(other, part(1, 10), 500);
  k.serveDisks();
  let id = 0;
  /** What the filesystem's agent asks, and what's answered. */
  const ask = async (disk, op, ...more) => {
    const n = ++id;
    request([n, disk.number, op, ...more]);
    for (;;) {
      const a = posted.find((m) => Array.isArray(m) && m[0] === n);
      if (a !== undefined) return a[1];
      await new Promise((r) => setImmediate(r));
    }
  };
  /** Every way to write a disk (its cache writes a page, from sector 0). */
  const tryAll = async (...all) => {
    for (const d of all) {
      await ask(d, "write", 3, new Uint8Array(512));
      await d.write(4, 1, new Uint8Array(512)).catch(() => {});
      await d.cache.write(512 * 5, new Uint8Array(512)).catch(() => {});
      await d.cache.sync().catch(() => {});
      await ask(d, "flush");
      await d.flush();
    }
    return written.splice(0);
  };
  return { k, add, root, other, fixed, rootPart, otherPart, ask, tryAll };
}

for (const option of ["root", "rot"]) {
  const s = await system(option);
  const { root, other, fixed, rootPart, otherPart, ask, tryAll } = s;
  const all = [root, other, fixed, rootPart, otherPart];
  is("before the root is known", await tryAll(...all), []);
  is(
    "all are read-only",
    all.map((d) => d.readOnly),
    [true, true, true, true, true],
  );
  is("they're read", await ask(otherPart, "read", 0, 1), "ok");
  posted.length = 0;
  is("the root is said", await ask(rootPart, "root"), "ok");
  is(
    "what the filesystem hears, before its answer",
    posted.map((m) => (Array.isArray(m) ? m[1] : `${m.name} ${m.readOnly}`)),
    ["sda false", "sda2 false", "ok"],
  );
  is("another root", await ask(otherPart, "root"), "ok");
  is(
    "read-only",
    all.map((d) => d.readOnly),
    [false, true, true, false, true],
  );
  is("the others", await tryAll(other, otherPart, fixed), []);
  is(
    "the root's whole disk and partition",
    (await tryAll(root, rootPart)).filter((w) => w !== "root flush"),
    ["root 3", "root 4", "root 0", "root 103", "root 104", "root 100"],
  );
  is(
    "refusals are told",
    log.filter((l) => l.startsWith("sdb: a write refused")).length > 0,
    true,
  );
  is(
    "what the installer sees",
    [root, other, fixed].map((d) => [d.spared, d.writeProtected]),
    [
      [false, false],
      [true, false],
      [true, true],
    ],
  );
  // One that comes later, and the root's own, back under its name.
  is("a disk that comes", await tryAll(s.add("late")), []);
  s.k.removeDisk(root);
  const back = s.add("root again");
  is("its name", back.name, "sda");
  is("the root's name, but another disk", await tryAll(back), []);
}
for (const option of [undefined, "all"]) {
  const s = await system(option);
  is(
    "without it",
    (await s.tryAll(s.other)).filter((w) => w !== "other flush"),
    ["other 3", "other 4", "other 0"],
  );
  await s.ask(s.rootPart, "root");
  is("nor after", s.other.readOnly, false);
  is("nothing's said of it", log, []);
}
fs.unlinkSync(out);
console.log(
  failures ? `sparetest: ${failures} failed` : "sparetest: all right",
);
process.exit(failures ? 1 : 0);
