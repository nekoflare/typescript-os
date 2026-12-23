// Programs' address spaces (src/posix/space.ts) on the host: random mappings
// of a program's own memory, of memory that's shared, and of a device's (a
// GPU's, through its BAR), mapped, touched, protected, split, unmapped,
// forked and forgotten, for x86-64's page tables and aarch64's. After each
// step the tables are walked, as the CPU would, and compared with a model:
// what each page leads to, what's allowed there and how it's cached; at the
// end every frame has been given back. It's done with a small block of memory,
// and with frames all over the largest one there can be (src/fs/frames.ts),
// whose numbers are beyond what shifts and signed offsets can say.
//
//   node tests/spacetest.mjs [SEED] [ROUNDS]     (from kernel/)
import esbuild from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";
import { pathToFileURL } from "url";

const seed = Number(process.argv[2] ?? 1);
const ROUNDS = Number(process.argv[3] ?? 4000);
const PAGE = 4096;
const FRAMES = 4096;
/** Where the pool's memory is said to be, and the device's. */
const POOL = 0x140000000;
const BAR = 0x7800000000;

let failures = 0;
let checks = 0;
let label = "";
function check(what, ok, detail = "") {
  checks++;
  if (ok) return;
  if (++failures <= 40)
    console.log(
      `FAIL: ${label}: ${what}${detail === "" ? "" : ` (${detail})`}`,
    );
}
let state = seed >>> 0 || 1;
/** 0 to n - 1. */
function random(n) {
  state ^= state << 13;
  state >>>= 0;
  state ^= state >>> 17;
  state ^= state << 5;
  state >>>= 0;
  return state % n;
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spacetest-"));
async function load(arch) {
  const out = path.join(dir, `${arch}.mjs`);
  await esbuild.build({
    stdin: {
      contents: `export * from "./src/posix/space"; export * from "./src/posix/pool"; export { blockBytes } from "./src/fs/frames";`,
      resolveDir: process.cwd(),
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    outfile: out,
    alias: { "@": path.resolve("src") },
    define: {
      __JSOS_ARCH__: JSON.stringify(arch),
      __JSOS_USER_ARCH__: JSON.stringify(arch),
    },
    logLevel: "error",
  });
  return import(pathToFileURL(out).href);
}

const READ = 1;
const WRITE = 2;
const EXEC = 4;

/** What the CPU makes of a last table's entry: null if it faults there. */
const decode = {
  x86_64(lo, hi) {
    if ((lo & 1) === 0) return null;
    return {
      pfn: (hi & 0xfffff) * 0x100000 + (lo >>> 12),
      can: READ | (lo & 2 ? WRITE : 0) | (hi < 0 ? 0 : EXEC),
      // (PAT, PCD and PWT pick an entry of the PAT: hw.c's has WC at 5.)
      caching: ["wb", "?", "?", "uc", "?", "wc", "?", "?"][
        ((lo >> 7) & 1) * 4 + ((lo >> 4) & 1) * 2 + ((lo >> 3) & 1)
      ],
      user: (lo & 4) !== 0,
    };
  },
  aarch64(lo, hi) {
    if ((lo & 3) !== 3) return null;
    return {
      pfn: (hi & 0xffff) * 0x100000 + (lo >>> 12),
      can: READ | (lo & 0x80 ? 0 : WRITE) | (hi & (1 << 22) ? 0 : EXEC),
      caching: ["wb", "wc", "?", "?", "?", "?", "?", "?"][(lo >> 2) & 7],
      user: (lo & 0x40) !== 0,
    };
  },
};

/** The memory of a block: a small one, or the largest, of which only the frames that are used are ever there. */
const small = new Uint8Array(FRAMES * PAGE);
let large = null;
for (const [arch, big] of [
  ["x86_64", false],
  ["aarch64", false],
  ["x86_64", true],
]) {
  label = big ? `${arch}, the largest block` : arch;
  const S = await load(arch);
  if (big) {
    const GIB = 2 ** 30;
    const size = (memory, largest) => S.blockBytes(memory, largest) / GIB;
    const near = (x, y) => Math.abs(x - y) < 0.01;
    check("a block of 1 GiB's", near(size(GIB, GIB), 0.45));
    check("a block of 32 GiB's", near(size(32 * GIB, 29 * GIB), 13.05));
    check("a block of memory in two", near(size(4 * GIB, 2 * GIB), 1.5));
    large = new Uint8Array(S.blockBytes(2 ** 40, 2 ** 40));
    check("the largest block", large.length === 2 ** 34 - 2 ** 20);
  }
  const bytes = big ? large : small.fill(0);
  const free = [];
  const frames = bytes.length / PAGE;
  for (let i = FRAMES - 1; i > 1; i--)
    free.push(big ? frames - 1 - (i - 2) * Math.floor(frames / FRAMES) : i);
  const pool = new S.Pool({
    memory: { bytes, lo: 0, hi: 0, phys: POOL },
    lend: (n) => Int32Array.from(free.splice(-n)),
    give: (frames) => free.push(...frames),
    free: () => free.length,
  });
  const whole = pool.available;

  /** Memory of a device's, `pages` long, all of it in two places. */
  let devices = 0;
  class DeviceMemory {
    constructor(pages) {
      this.pages = pages;
      this.at = BAR / PAGE + 0x1000 * ++devices;
      this.users = 0;
    }
    devicePage(i) {
      if (i < 0 || i >= this.pages) return 0;
      return i < this.pages / 2 ? this.at + i : this.at + 0x800000 + i;
    }
    pageFrame() {
      throw new Error("a device's page was asked for as a frame");
    }
    mapped(n) {
      this.users += n;
    }
  }
  /** Memory that's shared: its frames are its. */
  class Shared {
    constructor(pages) {
      this.frames = Array.from({ length: pages }, () => pool.allocZeroed());
      this.users = 0;
    }
    pageFrame(i) {
      if (i < 0 || i >= this.frames.length) return 0;
      pool.ref(this.frames[i]);
      return this.frames[i];
    }
    mapped(n) {
      this.users += n;
    }
    end() {
      for (const f of this.frames) pool.unref(f);
    }
  }

  /** An address space, and what's in it: by page, what it's of. */
  class Program {
    constructor(space, pages = new Map()) {
      this.space = space;
      this.pages = pages;
    }
    walk(addr) {
      let table = this.space.root;
      for (let level = 3; level >= 0; level--) {
        const i = Math.floor(addr / PAGE / 512 ** level) % 512;
        const lo = pool.i32[table * 1024 + i * 2];
        const hi = pool.i32[table * 1024 + i * 2 + 1];
        if (level === 0) return decode[arch](lo, hi);
        if ((lo & 1) === 0) return null;
        const pfn = (hi & 0xffff) * 0x100000 + (lo >>> 12);
        table = pfn - POOL / PAGE;
      }
    }
    verify() {
      for (const [n, p] of this.pages) {
        const e = this.walk(n * PAGE);
        if (e === null) continue;
        check("a page is the program's", e.user);
        check(
          "it allows no more than its mapping",
          (e.can & ~(p.prot === 0 ? 0 : p.prot | READ)) === 0,
          `${e.can} of ${p.prot}`,
        );
        if (p.of instanceof DeviceMemory) {
          check(
            "a device's page is the device's",
            e.pfn === p.of.devicePage(p.index),
            `${e.pfn.toString(16)} for ${p.index}`,
          );
          check("it's write-combined", e.caching === "wc", e.caching);
          check("nothing's run there", (e.can & EXEC) === 0);
        } else {
          const frame = e.pfn - POOL / PAGE;
          check("a frame is the pool's", frame > 0 && frame < frames);
          check("it's cached", e.caching === "wb", e.caching);
          check("somebody has it", pool.refs[frame] > 0);
          if (p.of instanceof Shared)
            check("it's the shared one", frame === p.of.frames[p.index]);
        }
      }
    }
  }

  const shared = Array.from({ length: 4 }, () => new Shared(24));
  const gpu = Array.from({ length: 4 }, () => new DeviceMemory(700));
  const programs = [new Program(new S.AddressSpace(pool))];
  const BASE = 0x7e0000000000;
  const ROOM = 4096;
  /** What was written to a program's own memory, by its page. */
  const tag = (n) => (n % 251) + 1;

  for (let round = 0; round < ROUNDS; round++) {
    const p = programs[random(programs.length)];
    const at = random(ROOM);
    const count = 1 + random(random(3) === 0 ? 600 : 12);
    const start = BASE + at * PAGE;
    const end = start + count * PAGE;
    const op = random(12);
    if (op < 4) {
      const kind = random(3);
      const of =
        kind === 0 ? null : kind === 1 ? shared[random(4)] : gpu[random(4)];
      const first = of === null ? 0 : random(of instanceof Shared ? 24 : 700);
      const limit = of instanceof Shared ? 24 - first : count;
      const n = Math.min(count, limit);
      const prot = [READ, READ | WRITE, READ | WRITE | EXEC, 0][random(4)];
      p.space.unmap(start, start + n * PAGE);
      p.space.add({
        start,
        end: start + n * PAGE,
        prot,
        shared: of !== null,
        source: of,
        offset: first * PAGE,
        stack: false,
        name: "",
      });
      for (let i = 0; i < n; i++)
        p.pages.set(BASE / PAGE + at + i, { prot, of, index: first + i });
    } else if (op === 4) {
      p.space.unmap(start, end);
      for (let i = 0; i < count; i++) p.pages.delete(BASE / PAGE + at + i);
    } else if (op === 5) {
      const prot = [READ, READ | WRITE, 0][random(3)];
      let whole = true;
      for (let i = 0; i < count; i++) {
        const q = p.pages.get(BASE / PAGE + at + i);
        if (q === undefined) {
          whole = false;
          break;
        }
        p.pages.set(BASE / PAGE + at + i, { ...q, prot });
      }
      check(
        "mprotect says what's mapped",
        p.space.protect(start, end, prot) === whole,
      );
    } else if (op === 6 && programs.length < 6) {
      try {
        programs.push(new Program(p.space.fork(), new Map(p.pages)));
      } catch (e) {
        check("only memory runs out", e instanceof S.OutOfMemory, String(e));
      }
    } else if (op === 7 && programs.length > 1) {
      p.space.destroy();
      programs.splice(programs.indexOf(p), 1);
      continue;
    } else {
      // Pages are touched, by the program and by the kernel for it.
      for (let i = 0; i < 24; i++) {
        const n = BASE / PAGE + at + random(count);
        const q = p.pages.get(n);
        const access = [READ, WRITE, EXEC][random(3)];
        const got = p.space.fault(n * PAGE + random(PAGE), access);
        const past =
          q?.of instanceof DeviceMemory && q.of.devicePage(q.index) === 0;
        const wanted =
          q === undefined
            ? -1
            : (q.prot & access) === 0
              ? -2
              : q.of instanceof DeviceMemory && access === EXEC
                ? -2
                : past
                  ? -3
                  : 0;
        if (got === -4) continue; // (There's no memory left.)
        check(
          "a fault is what it should be",
          got === wanted,
          `${got} for ${wanted}`,
        );
        const e = p.walk(n * PAGE);
        if (wanted === 0)
          check("then it can be done", e !== null && (e.can & access) !== 0);
        const b = new Uint8Array(16).fill(tag(n));
        const read = p.space.read(n * PAGE, b);
        const readable = q !== undefined && (q.prot & READ) !== 0;
        if (q?.of instanceof DeviceMemory) {
          check("the kernel doesn't read a device's memory", !read);
          check("nor write it", !p.space.write(n * PAGE, b));
          check("nor zero it", !p.space.zero(n * PAGE, 8));
          check(
            "nor look for a string",
            p.space.readString(n * PAGE, 99) === null,
          );
        } else if (read) check("what's read may be", readable);
      }
    }
    if (random(8) === 0) for (const q of programs) q.verify();
    else p.verify();
  }
  programs.forEach((p, i) => {
    if (i % 2 === 0) {
      p.space.unmap(BASE, BASE + 2 * ROOM * PAGE);
      check("nothing's resident any more", p.space.resident === 0);
    }
    p.space.destroy();
  });
  check(
    "no mapping is left",
    [...shared, ...gpu].every((s) => s.users === 0),
  );
  for (const s of shared) s.end();
  check(
    "every frame was given back",
    pool.available === whole,
    `${whole - pool.available} are missing`,
  );
}
fs.rmSync(dir, { recursive: true });
console.log(
  failures === 0
    ? `ok (${checks} checks)`
    : `${failures} of ${checks} checks failed`,
);
process.exit(failures === 0 ? 0 : 1);
