// The state's own functions (src/gfx/xe2/state/) against Mesa's, built for the
// host (golden.c, mesa.mjs): how textures lie in memory (which tiles, too, is
// isl's to choose) and what says so, copies between them, depth buffers,
// buffers, scratch memory, null surfaces and the URB have to come out the
// same, word for word; and so has every command and state there is, with
// numbers made up in all of its fields, as genxml's own generator packs it.
// The tests' own idea of tiles (tiles.mjs) is held against Mesa's here, too.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { KERNEL, counting, load, random } from "../load.mjs";
import { FACTS } from "./gpu.mjs";
import { MESA, program, there } from "./mesa.mjs";
import { placesOf, sizeOf } from "./tiles.mjs";

if (!there) {
  console.log("golden: skipped, Mesa's tools aren't built (YARDSTICK.md)");
  process.exit(0);
}
const s = await load(`
  export * from "./src/gfx/xe2/state/surfaces";
  export * from "./src/gfx/xe2/state/copies";
  export * from "./src/gfx/xe2/state/limits";
  export * from "./src/gfx/xe2/state/pack";
  export * as packets from "./src/gfx/xe2/state/packets";`);
const { ok, done } = counting("golden");
const next = random(Number(process.argv[2] ?? 1));
const below = (n) => Math.floor(next() * n);
const hex = (w) => [...w].map((x) => (x >>> 0).toString(16)).join(" ");
const ask = (tool, lines) =>
  execFileSync(tool, {
    input: lines.join("\n"),
    encoding: "utf8",
    maxBuffer: 1 << 28,
  })
    .trimEnd()
    .split("\n");

// ---------------------------------------------------------------- surfaces

{
  const DUMMY = 0x7000;
  const cases = [];
  const say = (line, mine, what) => cases.push({ line, mine, what });
  const sizes = [
    ...[
      [1, 1],
      [1920, 1080],
      [16384, 16384],
      [64, 64],
      [65, 65],
      [128, 32],
    ],
    ...Array.from({ length: 60 }, () => [1 + below(4096), 1 + below(4096)]),
  ];
  /** What tiles isl is to take: golden.c's numbers. */
  const [ANY, LINEAR, SMALL] = [0, 1, 2];
  const somewhere = () => 2 ** 32 * (1 + below(4000)) + 65536 * below(65536);
  const chosen = new Map();
  const bytesOf = (format) => s.FORMATS[format].bytes;
  for (const [w, h] of sizes)
    for (const [format, { number }] of Object.entries(s.FORMATS))
      for (const [samples, tiling] of [
        [1, ANY],
        [1, LINEAR],
        [4, ANY],
      ]) {
        const address = somewhere();
        const depth = format === "depth32float";
        const linear = tiling === LINEAR;
        const of = `${number} ${w} ${h} ${samples} ${tiling}`;
        if (depth && linear) continue;
        const lay = linear
          ? s.linearOf(w, h, format)
          : s.layOf(w, h, format, samples);
        const kind = `${lay.tiling}, ${samples}`;
        chosen.set(kind, (chosen.get(kind) ?? 0) + 1);
        // (isl's linear textures end with their last texel, ours with its row.)
        const rest = linear ? lay.pitch - w * bytesOf(format) : 0;
        // (What a linear one's texels have to be multiples of; 4 or 64 KiB.)
        const align = { LINEAR: bytesOf(format), TILE4: 4096, TILE64: 65536 };
        const head = `${lay.pitch} ${lay.size - rest} ${align[lay.tiling]} `;
        for (const use of depth ? [2] : [0, 1])
          say(
            `surface ${of} ${use} ${address.toString(16)}`,
            head +
              hex(
                depth
                  ? s.depthCommands(lay, address)
                  : s.textureState(
                      lay,
                      address,
                      use === 1 ? "target" : "texture",
                    ),
              ),
            `${format} ${of} ${use}`,
          );
        // The tests' own idea of it.
        const size = sizeOf({
          ...{ ...lay, bytes: bytesOf(format), address, between: depth },
        });
        ok(size === lay.size, `${format} ${of}: ${size}, not ${lay.size}`);
      }
  for (const kind of ["LINEAR, 1", "TILE4, 1", "TILE64, 1", "TILE64, 4"])
    ok(chosen.get(kind) > 20, `${kind}: ${chosen.get(kind)} times only`);
  // What the hardware hasn't: linear depth, and samples in no big tiles.
  for (const [format, { number }] of Object.entries(s.FORMATS))
    for (const [samples, tiling] of [
      [1, LINEAR],
      [4, LINEAR],
      [4, SMALL],
    ])
      if (samples === 4 || format === "depth32float")
        say(
          `surface ${number} 640 480 ${samples} ${tiling} ${format === "depth32float" ? 2 : 1} 100000000`,
          "no",
          `${format} of ${samples} samples, ${tiling}`,
        );

  // Where texels are in tiles: numbered bytes, and a sum of what's in memory.
  const places = new Set();
  for (const [format, { number, bytes }] of Object.entries(s.FORMATS))
    for (let i = 0; i < 12; i++) {
      // (Of tiles of 64 KiB if it fills some: 256 bytes and rows, or more.)
      const some = (of) => of * (1 + below(2)) - below(of / 32);
      const [w, h] =
        i < 6
          ? [some(1024 / Math.min(bytes, 4)), some(256)]
          : [1 + below(i < 9 ? 100 : 700), 1 + below(300)];
      const lay = s.layOf(w, h, format, 1);
      places.add(`${bytes} ${lay.tiling}`);
      const memory = new Uint8Array(lay.size);
      const { across, down } = placesOf({ ...lay, bytes });
      const row = across.length;
      for (let y = 0; y < h; y++)
        for (let x = 0; x < row; x++) {
          const n = y * row + x;
          memory[across[x] + down[y]] = n * 167 + (n >>> 8);
        }
      let sum = 0;
      for (const b of memory) sum = Math.imul(sum ^ b, 0x01000193);
      say(
        `picture ${number} ${w} ${h}`,
        hex([sum]),
        `where ${format} ${w} by ${h} is (${lay.tiling})`,
      );
    }

  for (const bytes of [1, 4, 8, 16])
    for (const tiling of ["TILE4", "TILE64"])
      ok(places.has(`${bytes} ${tiling}`), `${bytes} bytes: no ${tiling}`);

  // Copies: from memory of the CPU's to a texture, and back.
  for (const [format, { number }] of Object.entries(s.FORMATS))
    for (let i = 0; i < 40; i++) {
      const [w, h] = [1 + below(4096), 1 + below(4096)];
      const [x, y] = [below(w), below(h)];
      const [wide, high] = [1 + below(w - x), 1 + below(h - y)];
      // (A copy between two textures, or two of the CPU's, as well.)
      const sides = [
        i % 4 < 2 ? s.layOf(w, h, format, 1) : s.linearOf(w, h, format),
        i % 4 === 0 || i % 4 === 3
          ? s.linearOf(wide, high, format)
          : s.layOf(wide, high, format, 1),
      ].map((lay) => ({
        lay,
        address: somewhere(),
        where: next() < 0.5 ? "vram" : "system",
      }));
      const [there, here] = [
        [x, y],
        [0, 0],
      ];
      const back = next() < 0.5;
      const [to, from] = back ? [...sides].reverse() : sides;
      const [at, of] = back ? [here, there] : [there, here];
      const b = new s.Words(64);
      s.copyTexels(b, from, of, to, at, wide, high);
      const side = ({ lay, address, where }, [u, v]) =>
        `${lay.width} ${lay.height} ${lay.tiling === "LINEAR" ? LINEAR : ANY} ${u} ${v} ${address.toString(16)} ${where === "vram" ? 1 : 0}`;
      say(
        `copy ${number} ${wide} ${high} ${side(to, at)} ${side(from, of)}`,
        hex(b.view()),
        `a copy of ${wide} by ${high} of ${format}, ${from.lay.tiling} to ${to.lay.tiling}`,
      );
    }
  say("nodepth", hex(s.depthCommands(null, 0)), "no depth");
  for (let i = 0; i < 200; i++) {
    const address = 4096 * below(2 ** 34);
    const size = 4 * (1 + below(i < 100 ? 1000 : 2 ** 26));
    say(
      `buffer ${address.toString(16)} ${size} 1 0`,
      hex(s.bufferState(address, size, DUMMY)),
      `a buffer of ${size}`,
    );
    const [w, h] = [1 + below(16384), 1 + below(16384)];
    say(`null ${w} ${h}`, hex(s.nullState(w, h)), `nothing of ${w} by ${h}`);
  }
  for (let k = 11; k < 19; k++)
    say(
      `buffer 123450000 ${2 ** k * 2560} ${2 ** k} 1`,
      hex(s.scratchState(0x123450000, 2 ** k, 2560, DUMMY)),
      `scratch memory of ${2 ** k}`,
    );
  for (let size = 1; size <= 16; size++) {
    const limits = s.limitsOf(FACTS);
    const u = s.divideUrb(limits, size);
    // (The other stages have nothing, and begin where vertices may first be.)
    const none = `${u.start} 0`;
    say(
      `urb ${size} ${limits.urb.kib} ${limits.urb.max}`,
      `${u.start} ${u.entries} ${none} ${none} ${none} ${u.few ? 1 : 0}`,
      `the URB for ${size}`,
    );
  }
  const golden = program(
    fs.readFileSync(path.join(KERNEL, "tests/xe2/state/golden.c"), "utf8"),
  );
  const said = ask(
    golden,
    cases.map((c) => c.line),
  );
  ok(said.length === cases.length, `${said.length} answers of ${cases.length}`);
  cases.forEach(({ mine, what }, i) =>
    ok(mine === said[i], () => `${what}:\n  ${mine}, not\n  ${said[i]}`),
  );
}

// ---------------------------------------------------------------- commands

{
  /** A field as Mesa's C has it: those of groups of structures are in arrays. */
  const inC = (l, name) => {
    let m;
    if ((m = /^Attribute(\d+)(\w+)$/.exec(name)))
      return `Attribute[${m[1]}].${m[2]}`;
    if (
      /^3DSTATE_(SBE|SBE_SWIZ|PRIMITIVE_REPLICATION)$/.test(l.name) &&
      (m = /^(\w*?[a-z])(\d+)$/i.exec(name))
    )
      return `${m[1]}[${m[2]}]`;
    return name;
  };
  const { UINT, INT, BOOL, FLOAT, ADDRESS, UFIXED, SFIXED } = {
    ...{ UINT: 0, INT: 1, BOOL: 2, FLOAT: 3, ADDRESS: 4, UFIXED: 5, SFIXED: 6 },
  };
  const body = [];
  const mine = [];
  const float = (bits) => {
    const v = new DataView(new ArrayBuffer(4));
    v.setUint32(0, bits);
    return v.getFloat32(0);
  };
  for (const l of Object.values(s.packets))
    for (let round = 0; round < 12; round++) {
      const given = {};
      const taken = new Set();
      const c = [];
      const fields = Object.entries(l.fields).sort(() => next() - 0.5);
      for (const [
        name,
        [first, last, kind, scale = 0, values, nonzero],
      ] of fields) {
        // (Where two addresses are in the same words, Mesa's packs one only.)
        if (name === "DWordLength" || name === "AppendCounterAddress") continue;
        // Some are two names of the same bits: one of them. (An address and
        // what's in its lowest bits aren't.)
        let free = true;
        for (let b = first; b <= last; b++) if (taken.has(b)) free = false;
        if (!free || (!nonzero && next() < 0.2)) continue;
        for (let b = first; b <= last; b++) taken.add(b);
        const size = last - first + 1;
        const most = 2 ** Math.min(size, 47);
        let value;
        let text;
        if (kind === BOOL) text = String((value = next() < 0.5));
        else if (kind === FLOAT) {
          value = float((below(2 ** 31) & 0x3fffffff) >>> 0);
          text = `${value.toExponential(12)}f`;
        } else if (kind === UFIXED || kind === SFIXED) {
          const whole =
            below(2 ** size) - (kind === SFIXED ? 2 ** (size - 1) : 0);
          value = whole / 2 ** scale;
          text = `${value.toExponential(12)}f`;
        } else if (kind === INT)
          text = String((value = below(2 ** size) - 2 ** (size - 1)));
        else if (kind === ADDRESS) {
          // (Addresses have 47 bits here, from the lowest of their words on.)
          const low = first % 32;
          value = below(2 ** Math.min(size, 47 - low)) * 2 ** low;
          text = `${value}ull`;
        } else if (kind === UINT) {
          const named = Object.values(values ?? {});
          value = nonzero ? 1 + below(most - 1) : below(most);
          // (Where some mustn't be, one that has a name.)
          if (nonzero && named.length > 0) value = named[below(named.length)];
          text = `${value}ull`;
        } else throw new Error(`${l.name} ${name}: ${kind}`);
        given[name] = value;
        c.push(`p.${inC(l, name)} = ${text};`);
      }
      const n = l.first.length;
      mine.push({ words: hex(s.pack(l, given)), l, given });
      const type = `GFX20_${l.name.replace(/\W/g, "")}`;
      const command = l.first[0] !== 0 || l.bias !== undefined;
      // (Their constants have 32 bits: one that isn't as long always says how long it is.)
      const header = command ? `${type}_header,` : "0";
      const length =
        l.bias !== undefined ? `p.DWordLength = ${l.first[0] & 0xff};` : "";
      body.push(`{ struct ${type} p = { ${header} }; ${length} ${c.join(" ")}
        uint32_t w[64] = { 0 }; ${type}_pack(NULL, w, &p); words(w, ${n}); }`);
    }
  // (In functions of their own: one of all of them takes gcc minutes.)
  const parts = [];
  for (let i = 0; i < body.length; i += 60)
    parts.push(
      `static void part${parts.length}(void) { ${body.slice(i, i + 60).join("\n")} }`,
    );
  const source = `
    #include <stdint.h>
    #include <stdio.h>
    #include <string.h>
    #include "util/macros.h"
    #define __gen_address_type uint64_t
    #define __gen_user_data void
    static inline uint64_t
    __gen_combine_address(void *data, void *loc, uint64_t addr, uint32_t delta)
    { return addr + delta; }
    #include "genxml/xe2_pack.h"
    static void words(const uint32_t *w, unsigned n)
    { for (unsigned i = 0; i < n; i++) printf(i ? " %x" : "%x", w[i]); printf("\\n"); }
    ${parts.join("\n")}
    int main(void) { ${parts.map((_, i) => `part${i}();`).join(" ")} return 0; }`;
  const said = ask(program(source), []);
  ok(said.length === mine.length, `${said.length} commands of ${mine.length}`);
  mine.forEach(({ words, l, given }, i) =>
    ok(
      words === said[i],
      () =>
        `${l.name}:\n  ${words}, not\n  ${said[i]}: ${JSON.stringify(given)}`,
    ),
  );
}

// ---------------------------------------------------------------- the generator

{
  const { status, stdout, stderr } = spawnSync(
    "node",
    [path.join(KERNEL, "tools/genxml.mjs"), "--check", path.join(MESA, "src")],
    { encoding: "utf8" },
  );
  ok(status === 0, `tools/genxml.mjs --check: ${stdout}${stderr}`);
}

// ---------------------------------------------------------------- what can't be

{
  const no = (what, f) => {
    let threw = false;
    try {
      f();
    } catch {
      threw = true;
    }
    ok(threw, `${what} is taken`);
  };
  const P = s.packets;
  no("a number that's too big", () =>
    s.pack(P._3DSTATE_VS, { VertexURBEntryReadLength: 64 }),
  );
  no("one below 0", () =>
    s.pack(P._3DSTATE_VS, { BindingTableEntryCount: -1 }),
  );
  no("half of one", () =>
    s.pack(P._3DSTATE_VS, { BindingTableEntryCount: 0.5 }),
  );
  no("a field that isn't there", () => s.pack(P._3DSTATE_VS, { Nothing: 1 }));
  no("a name that isn't there", () =>
    s.pack(P._3DSTATE_CLIP, { ClipMode: "NONE" }),
  );
  no("an address between", () =>
    s.pack(P._3DSTATE_VS, { KernelStartPointer: 32 }),
  );
  no("no MOCS", () => s.pack(P._3DSTATE_INDEX_BUFFER, {}));
  no("not a number", () => s.pack(P.CC_VIEWPORT, { MinimumDepth: NaN }));
  {
    const at = (w, h, format = "bgra8unorm", samples = 1) => ({
      lay: s.layOf(w, h, format, samples),
      ...{ address: 2 ** 33, where: "vram" },
    });
    const copy = (from, a, to, b, w, h) => () =>
      s.copyTexels(new s.Words(64), from, a, to, b, w, h);
    const [small, large] = [at(20, 10), at(100, 100)];
    copy(small, [0, 0], large, [80, 90], 20, 10)();
    no("a copy beyond the end", copy(small, [0, 0], large, [81, 90], 20, 10));
    no("one from there", copy(small, [1, 0], large, [0, 0], 20, 10));
    no("one from before", copy(small, [0, -1], large, [0, 0], 5, 5));
    no("one of nothing", copy(small, [0, 0], large, [0, 0], 0, 5));
    no(
      "one of other texels",
      copy(small, [0, 0], at(100, 100, "r8unorm"), [0, 0], 5, 5),
    );
    no(
      "one of samples",
      copy(small, [0, 0], at(100, 100, "bgra8unorm", 4), [0, 0], 5, 5),
    );
  }
  no("a table without numbers", () =>
    s.limitsOf({ ...FACTS, table: new Uint8Array(96) }),
  );
  no("a table that's cut off", () =>
    s.limitsOf({ ...FACTS, table: FACTS.table.subarray(0, 40) }),
  );
}
done();
