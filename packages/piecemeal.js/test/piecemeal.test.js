import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import zlib from "node:zlib";
import { readTar } from "../bin/tar.js";
import { find, openTree } from "../dist/index.js";
import { pack } from "../dist/pack.js";

const PIECE = 128 << 10;
const dir = fs.mkdtempSync(`${tmpdir()}/piecemeal-`);
after(() => fs.rmSync(dir, { recursive: true }));

/** Bytes that are the same each time, and don't deflate well. */
function noise(n, seed) {
  const b = new Uint8Array(n);
  let x = seed;
  for (let i = 0; i < n; i++) {
    x = (Math.imul(x, 1103515245) + 12345) | 0;
    b[i] = x >>> 16;
  }
  return b;
}
async function packed(items) {
  const served = new Map();
  const result = await pack(items, {
    deflate: async (b) => zlib.deflateRawSync(b),
    hash: () => {
      const h = createHash("sha256");
      return { add: (b) => h.update(b), done: () => h.digest("hex") };
    },
    put: async (name, b) => void served.set(name, b),
  });
  return { served, result };
}
const inflate = (b) => zlib.inflateRawSync(b);
function open(served, options = {}) {
  const asked = [];
  return openTree({
    fetch: async (name) => {
      asked.push(name);
      if (!served.has(name)) throw new Error(`${name} isn't there`);
      return served.get(name);
    },
    inflate,
    pause: 1,
    ...options,
  }).then((pieces) => ({ pieces, tree: pieces.tree, asked }));
}
async function read(pieces, file, from = 0, length = file.size) {
  for (;;) {
    const got = pieces.read(file, from, length);
    if (!(got instanceof Promise)) return got;
    await got;
  }
}
const base = { mode: 0o644, uid: 0, gid: 0, mtime: 0 };
const file = (name, bytes, more = {}) => ({
  ...base,
  type: "file",
  path: name,
  size: bytes.length,
  read: (from, length) => bytes.subarray(from, from + length),
  ...more,
});

for (const format of ["pax", "gnu", "ustar"])
  test(`what's in an archive (${format}) is there again`, async (t) => {
    const from = path.join(dir, format);
    const long = `long-${"x".repeat(format === "ustar" ? 60 : 180)}`;
    const files = {
      "usr/bin/big": noise(3 * PIECE + 77, 1),
      "usr/bin/exact": noise(2 * PIECE, 2),
      "usr/lib/empty": new Uint8Array(0),
      "usr/lib/just-small": noise(64 << 10, 3),
      "usr/lib/just-big": noise((64 << 10) + 1, 4),
      "usr/share/größe": noise(5, 5),
      [`usr/share/${long}/${long}`]: noise(100, 6),
    };
    for (let n = 0; n < 300; n++)
      files[`usr/share/many/${n}`] = noise((n * 37) % 3000, n);
    for (const [name, bytes] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(from, name)), { recursive: true });
      fs.writeFileSync(path.join(from, name), bytes);
    }
    fs.mkdirSync(path.join(from, "usr/none"));
    fs.symlinkSync("usr/bin", path.join(from, "bin"));
    fs.symlinkSync("../lib/just-big", path.join(from, "usr/share/link"));
    // (A name that comes before the one that's in the archive first.)
    fs.linkSync(path.join(from, "usr/bin/big"), path.join(from, "usr/a-name"));
    fs.chmodSync(path.join(from, "usr/bin/big"), 0o4755);
    const archive = path.join(dir, `${format}.tar`);
    try {
      execFileSync(
        "tar",
        [
          ...["--create", `--file=${archive}`, `--format=${format}`],
          ...["--owner=root:0", "--group=wheel:10", "--mtime=@1234567"],
          ...["-C", from, "usr/bin", "."],
        ],
        { stdio: "pipe" },
      );
    } catch (e) {
      return t.skip(`no such tar: ${String(e.stderr)}`);
    }
    const { served } = await packed(readTar(archive));
    const { pieces, tree } = await open(served);

    for (const [name, bytes] of Object.entries(files)) {
      const f = find(tree, name);
      assert.equal(f?.kind, "file", name);
      assert.equal(f.size, bytes.length);
      assert.deepEqual([f.uid, f.gid, f.mtime], [0, 10, 1234567]);
      assert.deepEqual(Buffer.from(await read(pieces, f)), Buffer.from(bytes));
    }
    assert.equal(find(tree, "usr/bin/big").mode, 0o4755);
    assert.equal(find(tree, "usr/a-name"), find(tree, "/usr/bin/big"));
    assert.equal(find(tree, "usr/a-name").names, 2);
    assert.equal(find(tree, "/usr/none").entries.size, 0);
    assert.equal(find(tree, "/bin").name, "bin");
    assert.equal(find(tree, "/bin", false).target, "usr/bin");
    assert.equal(find(tree, "/bin/../lib/./just-big").name, "just-big");
    assert.equal(find(tree, "/usr/share/link").name, "just-big");
    assert.equal(find(tree, "/usr/bin/big/more"), null);
    assert.equal(find(tree, "/usr/nothing"), null);
    // The same names as on the disk, everywhere.
    const same = (at, d) => {
      assert.deepEqual([...d.entries.keys()].sort(), fs.readdirSync(at).sort());
      for (const [name, e] of d.entries)
        if (e.kind === "directory") same(path.join(at, name), e);
    };
    same(from, tree.root);
  });

test("parts of files, wherever they are", async () => {
  const big = noise(5 * PIECE + 1234, 9);
  const small = noise(1000, 10);
  const { served } = await packed([
    file("a", small),
    file("b", big),
    file("c", small),
  ]);
  const { pieces, tree } = await open(served, { memory: 2 * PIECE });
  const f = find(tree, "b");
  for (const [from, length] of [
    [0, 1],
    [PIECE - 1, 2],
    [PIECE, PIECE],
    [100, 2 * PIECE],
    [5 * PIECE, 99999],
    [big.length - 1, 5],
    [big.length, 5],
    [big.length + 9, 5],
    // (More than is kept in memory.)
    [0, big.length],
  ])
    assert.deepEqual(
      Buffer.from(await read(pieces, f, from, length)),
      Buffer.from(big.subarray(from, from + length)),
      `${length} from ${from}`,
    );
  assert.deepEqual(
    Buffer.from(await read(pieces, find(tree, "c"), 990, 50)),
    Buffer.from(small.subarray(990)),
  );
});

test("only what's read is fetched, and once", async () => {
  const { served } = await packed([
    ...Array.from({ length: 50 }, (_, n) => file(`etc/${n}`, noise(500, n))),
    file("big", noise(40 * PIECE, 3)),
  ]);
  const { pieces, tree, asked } = await open(served);
  assert.deepEqual(asked, ["index"]);
  // Small files share a piece.
  for (let n = 0; n < 50; n++) await read(pieces, find(tree, `etc/${n}`));
  assert.equal(asked.length, 2);
  // Two at once ask once.
  const big = find(tree, "big");
  await Promise.all([read(pieces, big, 0, 10), read(pieces, big, 5, 10)]);
  assert.equal(asked.length, 3);
  // Somewhere else: that piece alone.
  await read(pieces, big, 30 * PIECE, 10);
  assert.equal(asked.length, 4);
  // In order: what's next is there before it's asked for.
  let waited = 0;
  for (let k = 10; k < 28; k++) {
    if (pieces.read(big, k * PIECE, PIECE) instanceof Promise) waited++;
    await read(pieces, big, k * PIECE, PIECE);
    await new Promise((go) => setTimeout(go, 5));
  }
  assert.ok(waited <= 2, `waited ${waited} times`);
  assert.equal(new Set(asked).size, asked.length);
});

test("a request that fails is made again, and then says so", async () => {
  const bytes = noise(1000, 1);
  const { served } = await packed([file("a", bytes)]);
  let fails = 2;
  const flaky = async (name) => {
    if (name !== "index" && fails-- > 0) throw new Error("the line's bad");
    return served.get(name);
  };
  const { pieces, tree } = await open(served, { fetch: flaky });
  assert.equal((await read(pieces, find(tree, "a"))).length, 1000);

  fails = 4;
  const again = await open(served, { fetch: flaky });
  await assert.rejects(read(again.pieces, find(again.tree, "a")), /bad/);
  // (And the next time it's asked for, it's tried again.)
  assert.equal((await read(again.pieces, find(again.tree, "a"))).length, 1000);
});

test("what isn't whole isn't taken", async () => {
  const { served } = await packed([
    file("a", noise(1000, 1)),
    file("b", new Uint8Array(70000)),
  ]);
  for (const [name, b] of served)
    if (name !== "index") served.set(name, b.subarray(0, b.length - 3));
  const { pieces, tree } = await open(served);
  for (const name of ["a", "b"])
    await assert.rejects(read(pieces, find(tree, name)));
});

test("a cache has it the next time", async () => {
  const { served } = await packed([file("a", noise(3 * PIECE, 1))]);
  const kept = new Map();
  const cache = {
    get: async (name) => kept.get(name),
    put: async (name, b) => void kept.set(name, b),
  };
  const first = await open(served, { cache });
  await read(first.pieces, find(first.tree, "a"));
  const second = await open(served, { cache });
  await read(second.pieces, find(second.tree, "a"));
  assert.deepEqual(second.asked, ["index"]);
  assert.equal(second.pieces.stats.cached, 3);
  // One that doesn't work is none.
  const broken = async () => {
    throw new Error("the disk's full");
  };
  const third = await open(served, { cache: { get: broken, put: broken } });
  assert.equal(
    (await read(third.pieces, find(third.tree, "a"))).length,
    3 * PIECE,
  );
});

test("so many requests at a time, what's waited for first", async () => {
  const { served } = await packed([
    file("a", noise(20 * PIECE, 1)),
    file("b", noise(PIECE, 2)),
  ]);
  const asked = [];
  let now = 0;
  let most = 0;
  const { pieces, tree } = await open(served, {
    requests: 3,
    fetch: async (name) => {
      asked.push(name);
      most = Math.max(most, ++now);
      await new Promise((go) => setTimeout(go, 2));
      now--;
      return served.get(name);
    },
  });
  pieces.ahead(find(tree, "a"), 0, 20 * PIECE);
  const b = find(tree, "b");
  await read(pieces, b);
  assert.equal(most, 3);
  const place = asked.indexOf(`${b.blob.slice(0, 2)}/${b.blob.slice(2)}.0`);
  assert.ok(place > 0 && place <= 5, `it was number ${place}`);
});

/** A program that needs libraries: headers, the dynamic section and its strings. */
function elf({ loader, needs = [], runpath, size = 4096 }) {
  const b = new Uint8Array(Math.max(size, 4096));
  const v = new DataView(b.buffer);
  const long = (at, x) => v.setBigUint64(at, BigInt(x), true);
  b.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  long(32, 64);
  let string = 1;
  const strings = (s) => {
    const at = string;
    b.set(new TextEncoder().encode(s), 2048 + at);
    string += s.length + 1;
    return at;
  };
  const dynamic = needs.map((s) => [1, strings(s)]);
  if (runpath) dynamic.push([29, strings(runpath)]);
  dynamic.push([5, 0x1000 + 2048], [0, 0]);
  dynamic.forEach(([tag, x], n) => {
    long(1024 + 16 * n, tag);
    long(1024 + 16 * n + 8, x);
  });
  // PT_LOAD of it all; PT_DYNAMIC; PT_INTERP
  const segments = [
    [1, 0, 0x1000, b.length],
    [2, 1024, 0x1000 + 1024, 16 * dynamic.length],
  ];
  if (loader) {
    b.set(new TextEncoder().encode(loader), 3072);
    segments.push([3, 3072, 0x1000 + 3072, loader.length + 1]);
  }
  segments.forEach(([type, offset, at, size], n) => {
    const h = 64 + 56 * n;
    v.setUint32(h, type, true);
    v.setUint32(h + 4, 4, true);
    long(h + 8, offset);
    long(h + 16, at);
    long(h + 32, size);
  });
  v.setUint16(56, segments.length, true);
  return b;
}

test("a program that begins brings what it needs", async () => {
  const { served } = await packed([
    file(
      "usr/bin/tool",
      elf({
        loader: "/lib/ld.so",
        needs: ["liba.so", "libown.so"],
        runpath: "$ORIGIN/../tool",
        size: 80000,
      }),
    ),
    file(
      "usr/bin/script",
      new TextEncoder().encode("#! /bin/tool -x\nhello\n"),
    ),
    file("usr/lib/ld.so", elf({ size: 80001 })),
    file("usr/lib/liba.so.1", elf({ needs: ["libb.so"], size: 80002 })),
    { ...base, type: "link", path: "usr/lib/liba.so", target: "liba.so.1" },
    // (They need each other.)
    file(
      "usr/lib/libb.so",
      elf({ needs: ["liba.so", "libmissing.so"], size: 3 * PIECE }),
    ),
    file("usr/tool/libown.so", elf({ size: 80004 })),
    file("usr/lib/other.so", elf({ size: 80005 })),
    { ...base, type: "link", path: "lib", target: "usr/lib" },
    { ...base, type: "link", path: "bin", target: "usr/bin" },
  ]);
  const { pieces, tree, asked } = await open(served);
  const names = (f) =>
    find(tree, f)
      .needs.map((n) => n.name)
      .sort();
  assert.deepEqual(names("usr/bin/tool"), ["ld.so", "liba.so.1", "libown.so"]);
  assert.deepEqual(names("usr/bin/script"), ["tool"]);
  assert.deepEqual(names("usr/lib/libb.so"), ["liba.so.1"]);
  pieces.begin(find(tree, "usr/bin/script"));
  await new Promise((go) => setTimeout(go, 50));
  const before = asked.length;
  for (const f of [
    "bin/tool",
    "lib/ld.so",
    "lib/liba.so",
    "lib/libb.so",
    "usr/tool/libown.so",
  ])
    assert.ok(!(pieces.read(find(tree, f), 0, 1e6) instanceof Promise), f);
  assert.equal(asked.length, before);
  assert.ok(pieces.read(find(tree, "lib/other.so"), 0, 1) instanceof Promise);
});

test("what didn't change is where it was", async () => {
  const tree = (changed) => [
    file("big", noise(9 * PIECE, 1)),
    ...["a", "b", "c"].flatMap((d) =>
      Array.from({ length: 40 }, (_, n) =>
        file(
          `${d}/${n}`,
          noise(2000, d === "b" && n === 7 && changed ? 999 : n),
        ),
      ),
    ),
  ];
  const [one, two] = [await packed(tree(false)), await packed(tree(true))];
  const id = async ({ served }) => (await open(served)).tree.id;
  assert.notEqual(await id(one), await id(two));
  assert.equal(await id(one), await id(await packed(tree(false))));
  const fresh = [...two.served.keys()].filter((k) => !one.served.has(k));
  assert.equal(fresh.length, 1);
});

test("what an archive must not be", async () => {
  await assert.rejects(
    packed([{ ...base, type: "same", path: "a", as: "b" }]),
    /isn't there/,
  );
});
