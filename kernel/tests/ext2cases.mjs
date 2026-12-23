// What fstest.mjs' random operations don't come to, of ext2: the power going at any point
// of a flush, disks that fail or are damaged, and things that are full, or many, or gone.
// fstest.mjs runs it, with the kernel's modules it bundled.
//
// A cut leaves of what the disk was given all up to a flush that was done, and of what
// came after that any part (a disk does what it has in any order).
import { execFileSync, spawnSync } from "child_process";
import fs from "fs";
import path from "path";

const CREATE = 8;
const TRUNCATE = 32;
const later = async () => {
  for (let i = 0; i < 3; i++) await null;
};
const pause = (ms = 10) => new Promise((r) => setTimeout(r, ms));
const fill = (n, v) =>
  new Uint8Array(n).fill(typeof v === "string" ? v.charCodeAt(0) : v);
function fail(msg) {
  throw new Error(msg);
}
const is = (got, want, what) => {
  if (got !== want) fail(`${what}: ${got}, not ${want}`);
};

/** The cases, by name; `rand` gives numbers from 0 to 1, `rounds` is how often what's random is done. */
export function ext2Cases(k, tmp, rand, rounds) {
  // ------------------------------------------------------------ images

  const file = path.join(tmp, "ext2case");
  const run = (program, args, image) => {
    fs.writeFileSync(file, image);
    const r = spawnSync(program, [...args, file], { encoding: "utf8" });
    return {
      status: r.status,
      said: `${r.stdout}${r.stderr}`,
      image: new Uint8Array(fs.readFileSync(file)),
    };
  };
  const make = (mib, ...args) => {
    fs.writeFileSync(file, "");
    fs.truncateSync(file, mib << 20);
    execFileSync("mke2fs", ["-q", "-t", "ext2", "-I", "256", ...args, file], {
      stdio: "ignore",
    });
    return new Uint8Array(fs.readFileSync(file));
  };
  const clean = (image, what) => {
    const r = run("e2fsck", ["-fn"], image);
    if (r.status !== 0) fail(`${what}: e2fsck says:\n${r.said}`);
  };
  const debugfs = (image, command) =>
    run("debugfs", ["-w", "-R", command], image).image;

  /** An image as a disk, which notes what it's given; `fails` and `held` say of a request ("read" or "write", from and to which byte) whether it fails, or what it waits for. */
  function diskOf(image) {
    const d = {
      image,
      blockSize: 512,
      blocks: image.length / 512,
      log: [],
      start: null,
      fails: null,
      held: null,
      async asked(what, from, to) {
        await later();
        await d.held?.(what, from, to);
        if (d.fails?.(what, from, to)) throw new Error("a bad sector");
      },
      async read(block, count) {
        await d.asked("read", block * 512, (block + count) * 512);
        return image.slice(block * 512, (block + count) * 512);
      },
      async write(block, data) {
        const copy = data.slice();
        d.log.push({ at: block * 512, data: copy });
        await d.asked("write", block * 512, block * 512 + copy.length);
        image.set(copy, block * 512);
      },
      async flush() {
        await later();
        d.log.push(null);
      },
      /** Cuts are of what comes from here on. */
      begin() {
        d.log = [];
        d.start = image.slice();
      },
    };
    return d;
  }
  /** What a cut may leave of what a disk was given: the first of it, all but one block, or one alone, since each flush. */
  function* cuts(d, bs) {
    const had = d.start.slice();
    let given = [];
    for (const e of [...d.log, null]) {
      if (e !== null) {
        for (let o = 0; o < e.data.length; o += bs)
          given.push({ at: e.at + o, data: e.data.subarray(o, o + bs) });
        continue;
      }
      const left = (there) => {
        const image = had.slice();
        given.forEach((w, i) => there(i) && image.set(w.data, w.at));
        return image;
      };
      for (let n = 0; n <= given.length; n++) yield () => left((i) => i < n);
      if (given.length > 1)
        for (let n = 0; n < given.length; n++) {
          yield () => left((i) => i !== n);
          yield () => left((i) => i === n);
        }
      for (const w of given) had.set(w.data, w.at);
      given = [];
    }
  }

  // ------------------------------------------------------------ a system of its own for each

  async function system(disk, kib = 32768) {
    const memory = new Uint8Array(kib << 10);
    const server = await k.startFiles({
      memory: () => memory,
      root: null,
      clock: () => Date.now(),
      device: (s) => (s === "img" ? disk : null),
    });
    const client = server.connect(null, () => {});
    const call = async (name, ...args) => {
      for (let tries = 0; ; tries++)
        try {
          return await k.perform(server, client, name, args);
        } catch (e) {
          if (!(e instanceof k.Wait) || tries > 10000) throw e;
          await e.ready.catch(() => {});
        }
    };
    const at = (name, p, ...rest) =>
      call(name, 0, 0, k.toBytes(p), k.ROOT, ...rest);
    const s = {
      server,
      call,
      at,
      async put(p, pos, data, flags = 0) {
        for (let done = 0; ; flags = 0) {
          const part = data.subarray(done);
          done += await at("save", p, pos + done, part, flags, 0o644);
          if (done >= data.length) return;
        }
      },
      write: (p, data) => s.put(p, 0, data, CREATE | TRUNCATE),
      async read(p) {
        const out = new Uint8Array((await at("stat", p, true))[8]);
        for (let pos = 0; pos < out.length;) {
          const { data } = await at("load", p, pos, out.length - pos);
          if (data.length === 0) fail(`${p} ends at ${pos}`);
          out.set(data, pos);
          pos += data.length;
        }
        return out;
      },
      /** "9 of A": what a file has in it. */
      async look(p) {
        try {
          const b = await s.read(p);
          const kinds = [...new Set(b)].map((c) => String.fromCharCode(c));
          return `${b.length} of ${kinds.join("")}`;
        } catch (e) {
          return k.codeOf(e);
        }
      },
      ls: async (p) => (await at("entries", p)).names.map(k.toText),
      stat: async (p) => {
        const a = await at("stat", p, false);
        return {
          ino: a[1],
          nlink: a[4],
          size: a[8],
          atime: a[9],
          mtime: a[10],
        };
      },
      mkdir: (p) => at("mkdir", p, 0o755),
      unlink: (p) => at("unlink", p, false),
      rmdir: (p) => at("unlink", p, true),
      rename: (p, q, from = 0) => at("rename", p, from, k.toBytes(q)),
      link: (p, q) => at("link", p, 0, k.toBytes(q), false),
      truncate: (p, n) => at("truncate", p, n),
      open: async (p) => (await at("open", p, 1, 0)).stat[0],
      sync: () => call("sync"),
      mount: () => at("mount", "/m", "ext2", "img", {}),
      umount: () => at("umount", "/m"),
      get fs() {
        return server.mounts.mounts.at(-1).fs;
      },
    };
    await s.mkdir("/m");
    await s.mount();
    return s;
  }
  const on = async (image, kib) => {
    const d = diskOf(image);
    return [await system(d, kib), d];
  };
  /** The same with what `before` makes on it, mounted anew. */
  async function ready(before, image = make(4, "-b", "4096"), kib) {
    const [s, d] = await on(image, kib);
    await before(s);
    await s.umount();
    await s.mount();
    d.begin();
    return [s, d];
  }
  const code = (p) =>
    p.then(
      () => "ok",
      (e) => k.codeOf(e),
    );
  /** What e2fsck makes of every cut: `check` is given a system that has it, and what e2fsck said. */
  async function everyCut(d, check) {
    for (const cut of cuts(d, 4096)) {
      const r = run("e2fsck", ["-fy"], cut());
      if (r.status > 1 || /Multiply/.test(r.said))
        fail(`after a cut, e2fsck says:\n${r.said}`);
      const [s] = await on(r.image);
      await check(s, r.said);
    }
  }
  /** The block that says where a file's 13th and on are. */
  const indirect = async (s, p) => {
    const { ino } = await s.stat(p);
    const b = s.fs.vnodes.peek(ino).inode.block[12];
    return (what, from, to) =>
      what === "read" && from <= b * 4096 && b * 4096 < to;
  };

  return {
    // ------------------------------------------------------------ cuts

    async "a file replaced by rename is the old one or the new one"() {
      for (const synced of [true, false]) {
        const [s, d] = await ready((s) => s.write("/m/a", fill(5000, "O")));
        await s.write("/m/b", fill(6000, "N"));
        if (synced) await s.sync();
        await s.rename("/m/b", "/m/a");
        await s.sync();
        await everyCut(d, async (s, said) => {
          const a = await s.look("/m/a");
          if (a !== "5000 of O" && a !== "6000 of N") fail(`${a}\n${said}`);
        });
      }
    },
    async "what's moved to another directory is in one of them"() {
      const [s, d] = await ready(async (s) => {
        for (const p of ["/m/a", "/m/b", "/m/a/d"]) await s.mkdir(p);
        await s.write("/m/a/x", fill(5000, "O"));
        await s.write("/m/a/y", fill(700, "Y"));
      });
      await s.rename("/m/a/x", "/m/b/x");
      await s.link("/m/a/y", "/m/b/y");
      await s.unlink("/m/a/y");
      await s.rename("/m/a/d", "/m/b/d");
      await s.rmdir("/m/a");
      await s.sync();
      await everyCut(d, async (s, said) => {
        for (const [n, want] of [
          ["x", "5000 of O"],
          ["y", "700 of Y"],
        ]) {
          const at = [await s.look(`/m/a/${n}`), await s.look(`/m/b/${n}`)];
          if (!at.includes(want)) fail(`${n}: ${at}\n${said}`);
        }
      });
      await s.umount();
      clean(d.image, "after the moves");
    },
    async "what's freed isn't somebody else's too soon"() {
      const [s, d] = await ready(async (s) => {
        await s.write("/m/big", fill(30 * 4096, "G"));
        await s.write("/m/a", fill(5000, "O"));
        await s.write("/m/b", fill(5000, "N"));
      });
      await s.unlink("/m/big");
      await s.rename("/m/b", "/m/a");
      await pause();
      await s.write("/m/c", fill(300, "C"));
      await s.write("/m/d", fill(40 * 4096, "D"));
      await s.sync();
      await everyCut(d, async (s) => {
        const a = await s.look("/m/a");
        const big = await s.look("/m/big");
        if (!/of [ON]$/.test(a)) fail(`a file has ${a}`);
        if (!/of G$|ENOENT/.test(big)) fail(`a deleted file has ${big}`);
      });
    },
    async "a file has what was written before the disk leads there"() {
      const [s, d] = await ready(async (s) => {
        await s.write("/m/secret", fill(12288, "S"));
        await s.sync();
        await s.unlink("/m/secret");
      });
      await s.write("/m/a", fill(10, "A"));
      const syncing = s.sync();
      while (d.log.length === 0) await null;
      await s.write("/m/b", fill(12288, "B"));
      await syncing;
      await everyCut(d, async (s) => {
        const b = await s.look("/m/b");
        if (/S/.test(b)) fail(`a new file has ${b}`);
      });
    },
    async "a disk that was cut off says so, if it isn't whole"() {
      const [s, d] = await ready((s) => s.write("/m/a", fill(5000, "A")));
      await s.unlink("/m/a");
      await s.write("/m/b", fill(9000, "B"));
      await s.sync();
      for (const cut of cuts(d, 4096)) {
        const image = cut();
        const [t] = await on(image.slice());
        if (!t.fs.unclean) clean(image, "one that's said to be clean");
      }
    },
    async "a new filesystem is there whole, or none"() {
      const [s, d] = await ready((s) => s.write("/m/a", fill(5000, "A")));
      await s.umount();
      d.begin();
      const disk = k.addDisk(null, "ram", {
        sectorSize: 512,
        sectors: d.blocks,
        read: async (at, n, into) => into.set(await d.read(at, n)),
        write: (at, n, data) => d.write(at, data.subarray(0, n * 512)),
        flush: () => d.flush(),
      });
      await k.formatExt2(disk, { uuid: fill(16, 7), at: Date.now() });
      for (const cut of cuts(d, 4096)) {
        const image = cut();
        if ((await code(on(image.slice()))) === "ok") clean(image, "formatted");
      }
    },
    /** Files whose bytes say whose they are, written, replaced, moved and deleted, with syncs meanwhile; and the power goes. */
    async "random changes, and cuts"() {
      const pick = (a) => a[Math.floor(rand() * a.length)];
      const image = make(4, "-b", "4096", "-N", "128");
      const [s, d] = await on(image);
      const dirs = ["/m", "/m/a", "/m/b", "/m/b/c"];
      for (const p of dirs.slice(1)) await s.mkdir(p);
      let tag = 0;
      /** What's where: a tag, and how long it is. */
      const now = new Map();
      /** Tags a name ever had. */
      const ever = new Map();
      const content = (t, n) =>
        new Uint8Array(new Uint32Array(n / 4).fill(t).buffer);
      const has = (p, v) => {
        now.set(p, v);
        ever.set(p, (ever.get(p) ?? new Set()).add(v.tag));
      };
      /** Files that were there at the last sync: where they may be, and what they may have; null: anything of theirs. */
      let kept = [];
      const at = (p) => kept.filter((f) => f.where.at(-1) === p);
      const drop = (these) => (kept = kept.filter((f) => !these.includes(f)));
      const fresh = () => ({
        tag: ++tag,
        size: 4 * Math.floor(rand() * 20000),
      });
      const name = () => `${pick(dirs)}/${Math.floor(rand() * 12)}`;
      const change = async () => {
        const p = name();
        const v = fresh();
        const there = [...now.keys()];
        switch (pick(["write", "replace", "replace", "move", "unlink"])) {
          case "write":
            for (const f of at(p)) f.may = null;
            has(p, v);
            return s.write(p, content(v.tag, v.size));
          case "replace":
            await s.write(`${p}.new`, content(v.tag, v.size));
            for (const f of at(p)) f.may?.push(v);
            has(p, v);
            return s.rename(`${p}.new`, p);
          case "move": {
            const from = pick(there);
            if (from === undefined || from === p) return;
            const moved = now.get(from);
            for (const f of at(p)) {
              f.may?.push(moved);
              f.replaced = true;
            }
            // (Of one that was replaced, nothing's known once that has gone, too.)
            drop(at(from).filter((f) => f.replaced));
            for (const f of at(from)) f.where.push(p);
            has(p, moved);
            // (What's there may be of any that was moved from there.)
            for (const t of ever.get(from)) ever.get(p).add(t);
            now.delete(from);
            return s.rename(from, p);
          }
          case "unlink": {
            const gone = pick(there);
            if (gone === undefined) return;
            drop(at(gone));
            now.delete(gone);
            return s.unlink(gone);
          }
        }
      };
      const check = async (image) => {
        const r = run("e2fsck", ["-fy"], image);
        if (r.status > 1 || /Multiply/.test(r.said))
          fail(`after a cut, e2fsck says:\n${r.said}`);
        const [t] = await on(r.image);
        const found = new Map();
        for (const dir of dirs)
          for (const n of await t.ls(dir)) {
            const p = `${dir}/${n}`;
            if (dirs.includes(p) || n === "lost+found") continue;
            const b = await t.read(p);
            const words = new Set(new Uint32Array(b.buffer));
            found.set(p, { size: b.length, words });
            const may = ever.get(p.replace(".new", "")) ?? new Set();
            if (!p.endsWith(".new"))
              for (const w of words)
                if (!may.has(w)) fail(`${p} has bytes of ${w}'s\n${r.said}`);
          }
        for (const f of kept) {
          const good = f.where.some((p) => {
            const b = found.get(p);
            if (b === undefined) return false;
            return (
              f.may === null ||
              f.may.some(
                (v) =>
                  v.size === b.size &&
                  (v.size === 0 || (b.words.size === 1 && b.words.has(v.tag))),
              )
            );
          });
          if (!good)
            fail(
              `${JSON.stringify(f)} isn't there: ${JSON.stringify([...found].map(([p, b]) => [p, b.size, ...b.words]))}\n${r.said}`,
            );
        }
      };
      for (let n = 0; n < rounds; n++) {
        await s.sync();
        kept = [...now].map(([p, v]) => ({ where: [p], may: [v] }));
        d.begin();
        for (let i = Math.floor(rand() * 12); i >= 0; i--) {
          await change();
          if (rand() < 0.3) await pause(0);
        }
        const syncing = s.sync();
        for (let i = Math.floor(rand() * 6); i > 0; i--) {
          for (let t = rand() * 60; t > 0; t--) await null;
          await change();
        }
        await syncing;
        await s.sync();
        const all = [...cuts(d, 4096)];
        for (let i = 0; i < 8; i++) await check(pick(all)());
      }
      await s.umount();
      clean(d.image, "at the end");
    },

    // ------------------------------------------------------------ disks that fail, or are damaged

    async "a read that fails once while something's freed"() {
      const big = (s) => s.write("/m/a", fill(20 * 4096, "A"));
      for (const how of ["deleted", "cut short"]) {
        const [s, d] = await ready(big);
        const bad = await indirect(s, "/m/a");
        let n = 0;
        d.fails = (...r) => bad(...r) && n++ === 0;
        if (how === "deleted") await s.unlink("/m/a");
        else {
          await s.truncate("/m/a", 10);
          await pause();
          await s.truncate("/m/a", 20 * 4096);
          const b = await s.read("/m/a");
          if (b.subarray(10).some((x) => x !== 0)) fail("it's back");
        }
        await code(s.sync());
        await s.umount();
        clean(d.image, how);
      }
      // (One that always fails: it says that it's to be checked.)
      const [s, d] = await ready(big);
      d.fails = await indirect(s, "/m/a");
      await s.unlink("/m/a");
      is(await code(s.sync()), "EIO", "sync");
      is(await code(s.umount()), "EIO", "umount");
      const [t] = await on(d.image);
      is(t.fs.unclean, true, "unclean");
    },
    async "a block of inodes that can't be read doesn't keep the rest from the disk"() {
      const [s, d] = await ready(async (s) => {
        for (let i = 0; i < 40; i++) await s.write(`/m/${i}`, fill(5, "f"));
      });
      const { ino } = await s.stat("/m/0");
      const block = s.fs.inodeBlock(ino);
      await s.read("/m/0");
      s.fs.cache.forget(block);
      d.fails = (what, from, to) =>
        what === "read" && from <= block * 4096 && block * 4096 < to;
      await s.put("/m/0", 5, fill(5, "g"));
      await s.write("/m/new", fill(5000, "N"));
      is(await code(s.sync()), "EIO", "sync");
      const [t] = await on(d.image.slice());
      is(await t.look("/m/new"), "5000 of N", "the other file");
    },
    async "names of inodes that aren't in use"() {
      const [s, d] = await ready(async (s) => {
        await s.mkdir("/m/d");
        await s.write("/m/d/good", fill(9, "g"));
        await s.write("/m/d/bad", fill(9, "b"));
      });
      const { ino } = await s.stat("/m/d/bad");
      const [t, e] = await on(debugfs(d.image, `clri <${ino}>`));
      is((await t.ls("/m/d")).join(), "good,bad", "what's there");
      is(await t.look("/m/d/good"), "9 of g", "the good one");
      await t.write("/m/d/new", fill(9, "n"));
      await t.unlink("/m/d/bad");
      is((await t.ls("/m/d")).join(), "good,new", "what's left");
      await t.umount();
      const [u] = await on(e.image);
      is(u.fs.unclean, true, "unclean");
    },
    async "names that lead elsewhere"() {
      const [, d] = await ready(async (s) => {
        await s.mkdir("/m/d");
        await s.write("/m/d/good", fill(9, "g"));
        await s.write("/m/d/xxxkeep", fill(9, "x"));
      });
      const { buffer, byteOffset, length } = d.image;
      const at = Buffer.from(buffer, byteOffset, length).indexOf("xxxkeep");
      d.image.set(new TextEncoder().encode("../keep"), at);
      const [s] = await on(d.image);
      is((await s.ls("/m/d")).join(), "good", "what's there");
    },
    async "a directory that's in itself"() {
      const [, d] = await ready(async (s) => {
        await s.mkdir("/m/a");
        await s.mkdir("/m/a/b");
        await s.write("/m/a/b/f", fill(9, "f"));
      });
      const [t] = await on(debugfs(d.image, "link /a /a/b/a"));
      is((await t.ls("/m/a/b")).join(), "f", "what's there");
      is(await code(t.ls("/m/a/b/a")), "EIO", "the way round");
    },
    async "blocks that can't be a file's"() {
      for (const b of [1, 2, 3, 4, 99999]) {
        const [, d] = await ready((s) => s.write("/m/a", fill(4096, "A")));
        const bad = debugfs(d.image, `set_inode_field /a block[0] ${b}`);
        const [s, e] = await on(bad);
        await s.unlink("/m/a");
        await s.sync();
        await s.write("/m/b", fill(9000, "B"));
        await s.umount();
        const r = run("e2fsck", ["-fn"], e.image);
        if (/Multiply|metadata/.test(r.said)) fail(`${b}: ${r.said}`);
        await s.mount();
        is(await s.look("/m/b"), "9000 of B", "another file");
        is(s.fs.unclean, true, "unclean");
      }
    },
    async "counts in the superblock that are wrong"() {
      for (const [at, v, want] of [
        [12, 0, "ok"],
        [16, 0, "ok"],
        [12, 5000, "ENOSPC"],
      ]) {
        const image = make(4, "-b", "4096");
        new DataView(image.buffer).setUint32(1024 + at, v, true);
        const [s, d] = await on(image);
        is(await code(s.write("/m/a", fill(9, "a"))), "ok", "a small file");
        if (want !== "ok")
          is(
            await code(s.write("/m/b", fill(5 << 20, "b"))),
            want,
            "a big one",
          );
        await s.umount();
        clean(d.image, "then");
      }
    },
    async "a revision that isn't known"() {
      const image = make(4, "-b", "4096");
      image[1024 + 76] = 2;
      const [s] = await on(image);
      is(await code(s.write("/m/a", fill(9, "a"))), "EROFS", "writing");
    },

    // ------------------------------------------------------------ much, and little

    async "more vnodes than are kept"() {
      const image = make(64, "-b", "4096", "-N", "16384");
      const [s, d] = await ready(async (s) => {
        await s.mkdir("/m/many");
        await s.mkdir("/m/b");
        await s.write("/m/f", fill(9000, "F"));
      }, image);
      for (let i = 0; i < 4200; i++) await s.write(`/m/many/${i}`, fill(0, 0));
      await s.link("/m/f", "/m/b/h");
      is((await s.stat("/m/b/h")).nlink, 2, "links");
      await s.unlink("/m/f");
      await s.sync();
      for (let i = 0; i < 20; i++) await s.write(`/m/${i}`, fill(12000, "X"));
      await s.umount();
      clean(d.image, "then");
      await s.mount();
      is(await s.look("/m/b/h"), "9000 of F", "the file");
    },
    async "a directory of more blocks than are kept"() {
      const image = make(40, "-b", "4096");
      const commands = `${file}.cmd`;
      fs.writeFileSync(file, image);
      fs.writeFileSync(commands, `mkdir /d\n${"expand_dir /d\n".repeat(4200)}`);
      execFileSync("debugfs", ["-w", "-f", commands, file], {
        stdio: "ignore",
      });
      const [s] = await on(new Uint8Array(fs.readFileSync(file)));
      is((await s.ls("/m/d")).length, 0, "what's there");
      await s.write("/m/d/a", fill(9, "a"));
      is(await s.look("/m/d/a"), "9 of a", "a file");
    },
    async "what was deleted makes room at once"() {
      const [s, d] = await on(make(4, "-b", "4096", "-N", "32", "-m", "0"));
      let n = 0;
      while ((await code(s.write(`/m/${n}`, fill(0, 0)))) === "ok") n++;
      await s.umount();
      await s.mount();
      await s.ls("/m");
      await s.unlink("/m/0");
      await s.write("/m/0", fill(0, 0));
      is(await code(s.write("/m/1", fill(5 << 20, "x"))), "ENOSPC", "too much");
      await s.unlink("/m/1");
      await s.write("/m/1", fill(3 << 20, "y"));
      is(await s.look("/m/1"), `${3 << 20} of y`, "the file");
      await s.umount();
      clean(d.image, "then");
    },
    async "how long a file can be"() {
      for (const [bs, most] of [
        [1024, (12 + 256 + 256 ** 2 + 256 ** 3) * 1024],
        [4096, 2 ** 41],
      ]) {
        const [s, d] = await on(make(4, "-b", String(bs)));
        await s.write("/m/a", fill(9, "a"));
        is(await code(s.truncate("/m/a", most + 1)), "EFBIG", `${bs}: more`);
        await s.truncate("/m/a", most);
        await s.umount();
        clean(d.image, `${bs}`);
      }
    },
    async "something put in a directory that's gone"() {
      const [s, d] = await ready(async (s) => {
        await s.mkdir("/m/d");
        await s.write("/m/f", fill(9, "f"));
      });
      const id = await s.open("/m/d");
      await s.rmdir("/m/d");
      is(await code(s.rename("/m/f", "g", id)), "ENOENT", "rename");
      is(await s.look("/m/f"), "9 of f", "the file");
      await s.call("release", id, 1);
      await s.umount();
      clean(d.image, "then");
    },
    async "what's deleted while it's open, or written, is gone at the end"() {
      {
        const [s, d] = await ready((s) => s.write("/m/a", fill(50000, "A")));
        await s.open("/m/a");
        await s.unlink("/m/a");
        is((await s.call("end")).join(), "", "what failed");
        clean(d.image, "open");
      }
      const [s, d] = await ready((s) => s.write("/m/a", fill(9, "A")));
      await s.write("/m/b", fill(3 << 20, "B"));
      let go;
      const gate = new Promise((r) => (go = r));
      d.held = (what, from, to) => (to - from > 1e5 ? gate : null);
      void s.fs.frames.clean();
      await pause();
      await s.unlink("/m/b");
      const over = s.umount();
      await pause();
      go();
      await over;
      clean(d.image, "written");
    },
    async "what fits of a write is written"() {
      for (const [bs, at, n, left, want] of [
        [4096, 4000, 200, 0, 96],
        [1024, 0, 4096, 3, 3072],
      ]) {
        const [s] = await on(make(4, "-b", String(bs), "-m", "0"));
        await s.write("/m/a", fill(at, "a"));
        await s.write("/m/x", fill(0, 0));
        for (let p = 0; s.fs.free > left; p += bs)
          await s.put("/m/x", p, fill(bs, "x"));
        const id = await s.open("/m/a");
        const [got] = await s.call("write", id, at, n, true);
        is(got, want, `${bs}-byte blocks`);
      }
    },
    async "a page that's written where it's mapped, once it's cut off"() {
      const [s, d] = await ready((s) => s.write("/m/a", fill(100, "a")));
      const id = await s.open("/m/a");
      await s.call("pages", id, 0, 1, true);
      await s.truncate("/m/a", 0);
      await s.truncate("/m/a", 100);
      await s.call("touched", id, 0);
      await s.call("unmap", id);
      await s.call("release", id, 1);
      await s.sync();
      is(s.fs.unsynced, false, "unsynced");
      await s.umount();
      clean(d.image, "then");
    },
    async "more read at once than there's memory for"() {
      const names = Array.from({ length: 12 }, (_, i) => `/m/${i}`);
      const [s, d] = await ready(
        async (s) => {
          for (const p of names) await s.write(p, fill(1 << 20, "f"));
        },
        make(32, "-b", "4096"),
        8192,
      );
      d.held = (what, from, to) => (to - from > 1e5 ? pause() : null);
      const all = await Promise.all(names.map((p) => code(s.read(p))));
      is([...new Set(all)].join(), "ok", "reads");
    },
    async "times last, as they are"() {
      const [s] = await ready((s) => s.write("/m/a", fill(9, "a")));
      const t = [1700000000123.456, 1500.1, -1500.25];
      for (const at of t) {
        await s.at("utimes", "/m/a", true, at, at);
        await s.umount();
        await s.mount();
        is((await s.stat("/m/a")).mtime, at, "mtime");
      }
      await s.read("/m/a");
      const { atime } = await s.stat("/m/a");
      await s.umount();
      await s.mount();
      is((await s.stat("/m/a")).atime, atime, "atime");
    },
  };
}
