// encode/ against Mesa's own assembler, disassembler and validator, both
// ways: with all code Mesa makes for the desktop's shaders, with thousands of
// instructions made at random for each operation, and with nested control
// flow. Without them (../yardstick/build.sh builds them) only what can be
// told alone is tried: that what's encoded comes out as it went in.
import { counting, load, random } from "../load.mjs";
import {
  assembled,
  corpus,
  disassembled,
  ofIntel,
  plain,
  there,
} from "./gentool.mjs";
import { generator, OPS } from "./random.mjs";

const { m, instruction, Emitter, x, toWords, ternary, strideIn } = await load(`
  export * as m from "./src/gfx/xe2/machine";
  export { instruction, Emitter } from "./src/gfx/xe2/emit";
  export * as x from "./src/gfx/xe2/encode";
  export { toWords, ternary, strideIn } from "./src/gfx/xe2/encode/words";`);
const { ok, done } = counting("encode");
if (!there)
  console.log("(Mesa's gentool isn't here: only half of it is tried)");

const hex = (words) =>
  [...words].map((w) => w.toString(16).padStart(8, "0")).join(" ");
const EACH = Number(process.env.EACH ?? 400);
const seed = Number(process.env.SEED ?? 1);

// ------------------------------------------------------------ what Mesa has made

/** Where a difference doesn't count: jay writes 16-bit immediates once, sync has no destination, and math no second source if it has only one. */
function counts(i) {
  const mask = [~0, ~0, ~0, ~0];
  if (i.src.some((s) => s.file === "imm" && m.SIZE[s.type] === 2))
    if (i.src.length < 3) mask[3] = 0xffff;
  if (i.op === "sync") mask[1] = 0xffff & ~0xf00;
  if (i.op === "sync" && i.src.length === 0) mask[2] = 0xf0000000 | 0;
  if (i.op === "math" && i.src.length === 1) {
    mask[2] = 0xf0ffffff | 0;
    mask[3] = 0;
  }
  return mask;
}
if (there) {
  let [total, ends] = [0, 0];
  for (const { name, words, compacted } of corpus()) {
    const { insts, at } = x.decode(words);
    const its = disassembled(words);
    const fine = ok(insts.length === its.length, `${name}: ${insts.length}`);
    if (!fine) continue;
    total += insts.length;
    for (const [n, i] of insts.entries()) {
      const where = () => `${name}, ${at[n]}: ${its[n].text}`;
      const theirs = its[n].text
        .replace(/\bcompacted,?/, "")
        .replace(" {}", "")
        .replace(/bfn\.\(.*?\) \(/, "bfn (");
      const ours = plain(x.shown(i)).replace(/bfn\.0x../, "bfn");
      ok(ours === theirs, () => `${where()}\n   is read as ${ours}`);
      if (i.op !== "illegal") {
        const why = x.refuses(i);
        ok(why === null, () => `${where()}\n   is refused: ${why}`);
      }
      if ((words[at[n] / 4] >>> 29) & 1) continue;
      const again = new Uint32Array(4);
      toWords(i, again);
      const mask = counts(i);
      const right = again.every(
        (w, k) => ((w ^ words[at[n] / 4 + k]) & mask[k]) === 0,
      );
      ok(right, () => `${where()}\n   is written as ${hex(again)}`);
    }
    // Where control flow goes: as Mesa has it.
    if (compacted) continue;
    const before = insts.map((i) => [i.jip, i.uip]);
    if (insts.some((i) => i.op === "illegal")) continue;
    for (const i of insts) if (i.op !== "while") i.jip = i.uip = 0;
    if (insts.some((i) => i.op === "halt")) continue;
    x.encode(insts);
    ends += insts.filter((i) => i.op === "endif" || i.op === "while").length;
    insts.forEach((i, n) =>
      ok(
        i.jip === before[n][0] && i.uip === before[n][1],
        () => `${name}, ${n}: ${i.op} goes to ${i.jip}, not ${before[n][0]}`,
      ),
    );
  }
  console.log(
    `${total} instructions of Mesa's, with ${ends} ifs and loops where it's told anew where they go`,
  );
}

// ------------------------------------------------------------ at random

/** As it has to come out again. */
function normal(i) {
  const source = (s, n) => {
    if (s.file === "imm") return { ...m.imm(s.type, s.bits), high: s.high };
    if (i.send !== null)
      return { ...m.nothing(), nr: s.nr, file: s.file, hstride: 0 };
    let { vstride, width } = s;
    let hstride = strideIn(s);
    if (i.src.length === 3) {
      const [v, h] = ternary(s, n === 2);
      if (n === 2) [vstride, width, hstride] = [h, 1, 0];
      else
        [vstride, width, hstride] = [v, v === 0 ? 1 : h === 0 ? v : v / h, h];
    }
    return { ...s, vstride, width, hstride };
  };
  const send = i.send && { ...i.send, what: "", pure: false };
  if (send) {
    for (const k of ["descFrom", "exFrom"])
      if (send[k]) send[k] = [send[k].nr, send[k].byte];
    if (send.descFrom) send.lengths = [0, send.lengths[1], 0];
  }
  return JSON.stringify({
    ...i,
    dst: i.dst && { ...i.dst, vstride: 0, width: 0 },
    src: i.src.map(source),
    send,
    flag: i.condition === "" ? 0 : i.flag,
    line: 0,
  });
}
/** Where each lane's value is, from the first one's: written otherwise, a region has to stay the same. */
const lanesOf = (i) =>
  i.src
    .filter((s) => s.file !== "imm" && s.vstride >= 0 && i.send === null)
    .map((s) =>
      Array.from({ length: i.exec }, (_, n) => {
        const row = Math.floor(n / s.width);
        return row * s.vstride + (n % s.width) * strideIn(s);
      }),
    )
    .join(";");
const wordsOf = (insts) => {
  const all = new Uint32Array(insts.length * 4);
  insts.forEach((i, n) => toWords(i, all.subarray(n * 4, n * 4 + 4)));
  return all;
};
const comesOut = (i) => {
  try {
    const { insts } = x.decode(wordsOf([i]));
    return normal(insts[0]) === normal(i);
  } catch {
    return false;
  }
};

const any = generator(m, instruction, random(seed));
/** Those with an address in a0: Mesa has a few, of the simplest kind, and we none. All can be read. */
const byAddress = [];
const good = [];
const bad = [];
for (const op of OPS) {
  let [yes, no] = [0, 0];
  for (let n = 0; n < EACH * 2000 && yes < EACH; n++) {
    const i = any(op);
    const why = x.refuses(i);
    if (/by address/.test(why)) {
      // (Its text has no way to say half a value.)
      const whole = !/\.\d+\.\d/.test(x.shown(i));
      if (byAddress.length < EACH * 4 && whole && comesOut(i))
        byAddress.push(i);
    } else if (why === null) {
      yes++;
      good.push(i);
    } else if (no < EACH && comesOut(i)) {
      // (What has no place in words is nobody else's to judge.)
      no++;
      bad.push([i, why]);
    }
  }
  ok(yes === EACH, `${op}: only ${yes} were found`);
}
good.push(...byAddress);
for (const i of good) {
  const { insts } = x.decode(wordsOf([i]));
  ok(
    normal(insts[0]) === normal(i),
    () => `${x.shown(i)}\n   comes out as ${x.shown(insts[0])}`,
  );
  ok(
    lanesOf(insts[0]) === lanesOf(i),
    () => `${x.shown(i)}\n   is ${lanesOf(insts[0])}, not ${lanesOf(i)}`,
  );
}
if (there) {
  // Our words, read by Mesa: the same text, and nothing against them.
  const words = wordsOf(good);
  const text = good.map(x.shown);
  const few = good.length - byAddress.length;
  disassembled(words).forEach(({ text: its, errors }, n) => {
    // (Of sync it doesn't read the stride, but misses it. And of what's by
    // address it takes a0's word for a byte of a register.)
    if (good[n].op !== "sync" && n < few)
      ok(errors.length === 0, () => `${text[n]}\n   Mesa: ${errors.join(" ")}`);
    // (It writes the accumulator's bytes as if they were words, but doesn't read them so.)
    let ours = plain(text[n])
      .replace(/acc(\d)\.(\d+)/g, (_, a, b) => `acc${a}.${b >> 1}`)
      .replace(/bfn\.0x../, "bfn");
    // (One bit is ExBSO, or bit 15 of an extended descriptor: it takes it for both.)
    if (good[n].send !== null && good[n].send.sfid !== m.SFID.UGM)
      [ours, its] = [ours, its].map((t) =>
        t
          .replace(/0x00008000:|exbso,?/g, "")
          .replace(/ ?,?\}$/, "}")
          .replace(/ ?\{\}$/, ""),
      );
    its = its.replace(/bfn\.\(.*?\) \(/, "bfn (");
    ok(ours === its, () => `${ours}\n   is to Mesa ${its}`);
  });
  // Our text, assembled by Mesa: the same words, but for immediates of 16 bits, which it writes once.
  // (It doesn't take what its validator is wrong about.)
  const theirs = assembled(text.slice(0, few).join("\n"));
  good.slice(0, few).forEach((i, n) => {
    const [a, b] = [words, theirs].map((w) => w.subarray(n * 4, n * 4 + 4));
    const short =
      i.src.length < 3 &&
      i.src.some((s) => s.file === "imm" && m.SIZE[s.type] === 2);
    const right = a.every((w, k) =>
      short && k === 3 ? (w ^ b[k]) << 16 === 0 : w === b[k],
    );
    ok(right, () => `${text[n]}\n   ${hex(a)}, Mesa: ${hex(b)}`);
  });

  // Intel's own disassembler finds nothing wrong with it either.
  const theirs2 = ofIntel(words.subarray(0, few * 4));
  for (const { at, error } of theirs2)
    ok(false, () => `${text[at]}\n   Intel: ${error}`);

  // What we refuse, Mesa does too, but for what it leaves to others: what
  // IGA knows, what we don't have, and what isn't right though it's written.
  const OURS =
    /there are only|only a message|has no condition|doesn't saturate|has no - or abs|goes by nothing|sync has no predicate|macl is for|macros for|2D blocks|the first lane|can't be null|can't begin at (byte|an odd)|32 take the accumulator|a0, where nobody/;
  let agreed = 0;
  disassembled(wordsOf(bad.map(([i]) => i))).forEach(({ errors }, n) => {
    const [i, why] = bad[n];
    // (By address Mesa's decoder forgets what file the second source is of.)
    if (i.src.some((s) => s.address >= 0)) return;
    if (errors.length > 0) agreed++;
    else ok(OURS.test(why), () => `${x.shown(i)}\n   only we say: ${why}`);
  });
  console.log(
    `${good.length} instructions at random, and ${bad.length} refused (${agreed} by Mesa, too)`,
  );
}

// ------------------------------------------------------------ control flow

/**
 * Ifs and loops in each other, as our compiler has them, and where each has to
 * go: what's told while they're made, from the first to the last. (Mesa's
 * assembler doesn't find that out.)
 */
function nest(rand) {
  const e = new Emitter();
  const real = [];
  /** Instruction, and the places it goes to: each has its number in `at` once it's there. */
  const goes = [];
  const on = { predicate: { flag: 0, inverse: false, how: "normal" } };
  const one = (op, more = {}) => {
    const i = e.emit(op, null, [], more);
    if (op !== "do") real.push(i);
    return real.length - 1;
  };
  const place = () => ({ at: -1 });
  /** `end`: of what we're in; null: of nothing. */
  const some = (depth, end, loop) => {
    for (let n = Math.floor(rand() * 4); n >= 0; n--) {
      const what = rand();
      if (depth < 6 && what < 0.3) {
        const begin = one("if", on);
        const last = place();
        if (rand() < 0.5) {
          const other = place();
          some(depth + 1, other, loop);
          other.at = one("else");
          goes.push([begin, { at: other.at + 1 }, last]);
          goes.push([other.at, last, last]);
        } else goes.push([begin, last, last]);
        some(depth + 1, last, loop);
        last.at = one("endif");
        goes.push([last.at, end ?? { at: last.at + 1 }, null]);
      } else if (depth < 6 && what < 0.5) {
        one("do");
        const begin = { at: real.length };
        const last = place();
        some(depth + 1, last, last);
        last.at = one("while", on);
        goes.push([last.at, begin, null]);
      } else if (loop !== null && what < 0.65) {
        goes.push([one(rand() < 0.6 ? "break" : "cont", on), end, loop]);
      } else real.push(e.emit("mov", m.to(m.grf(9, "f")), [m.grf(1, "f")]));
    }
  };
  some(0, null, null);
  return { insts: e.insts, real, goes };
}
{
  const rand = random(seed + 1);
  for (let n = 0; n < 60; n++) {
    const { insts, real, goes } = nest(rand);
    const words = x.encode(insts);
    for (const [from, jip, uip] of goes) {
      const [a, b] = [jip, uip].map((p) => p && (p.at - from) * 16);
      const i = real[from];
      ok(
        i.jip === a && i.uip === (b ?? 0),
        () => `nested ${n}, ${from}: ${x.shown(i)}, not to ${a}, ${b}`,
      );
    }
    const back = x.decode(words);
    back.insts.forEach((i, at) =>
      ok(
        normal(i) === normal(real[at]),
        () => `nested ${n}, ${at}: ${x.shown(real[at])}, not ${x.shown(i)}`,
      ),
    );
    // Without "do", as decoded, it's the same again.
    ok(hex(x.encode(back.insts)) === hex(words), `nested ${n}, decoded`);
    // All of the text at once, with its labels, is taken by Mesa too.
    if (!there) continue;
    for (const of of [insts, back.insts])
      ok(
        hex(assembled(x.text(of, words))) === hex(words),
        () => `nested ${n}, as text:\n${x.text(of, words)}`,
      );
  }
}

// ------------------------------------------------------------ by hand

const e = new Emitter();
const [v, p] = [e.lanes("v", 4), e.packed("p", 8)];
const wide = e.packed("wide", 32, 64);
const f = (o) => m.as(o, "f");
const add = (dst, a, b, more = {}) => instruction("add", dst, [a, b], more);
const LANES = m.lanes(v, "f", 1);
/** Some of Mesa's, for those who don't have it: bytes, and what it says they are. */
const known = `
31 60 03 80 00 00 0c 02 8d 21 00 fa 00 00 34 04 | (W) send.ugm (1|M0) r2 r33 null:0 0x01000000 0x6210D500 {ExBSO,I@3,$0}
31 21 12 00 00 00 24 07 0c 25 04 20 0c 26 e0 00 | send.smpl (16|M0) r7 r37 r38:1 0x00000040 0x02438002 {F@1,$1}
5b 11 10 00 a8 1a 00 20 01 20 82 02 a4 08 04 03 | mad (16|M0) acc0.0<1>:f (abs)acc0.0<8;1>:f -r8.10<0;0>:f r3.0<0>:f {F@1}
40 1a 14 80 10 81 05 00 06 53 56 04 00 01 00 01 | (W) add (32|M0) r0.0<1>:uw r83.0<16;8,2>:uw 0x01000100:v {I@2}
70 41 33 80 a0 8a 05 4c 74 36 00 1a 00 00 80 3f | (W) cmp (16|M0) (eq)f0.1 r76.0<1>:f r54.7<0;1,0>:f 0x3f800000:f {A@2,$1.dst}
62 0a 10 14 20 82 05 7c 05 7b 46 02 cc bc 8c 2b | (~f0.0) sel (16|M0) r124.0<1>:ud r123.0<8;8,1>:ud 0x2b8cbccc:ud {A@2}
22 00 10 14 00 c0 00 00 f0 01 00 00 a0 01 00 00 | (~f0.0) if (16|M0) jip:0x1a0 uip:0x1f0
6c 1d 10 00 60 b6 05 28 05 27 46 05 1f 00 1f 00 | asr (16|M0) r40.0<1>:d -(abs)r39.0<8;8,1>:d 31:w {I@5}
01 83 00 80 00 00 01 00 00 00 00 00 00 00 00 00 | (W) sync.nop (1|M0) null {$3.dst}
61 09 00 80 20 02 05 64 00 01 01 00 00 00 00 00 | (W) mov (1|M0) r100.0<1>:ud r[a0.0 + 128]<0;1,0>:ud {A@1}
5b 00 40 20 3a 21 1c 0d | mad (16|M0) r58.0<1>:f acc1.0<1;0>:f r13.0<1;0>:f r28.0<1>:f
41 29 2c 6c 23 22 00 70 | mul.sat (16|M0) acc3.0<1>:f acc2.0<1;1,0>:f r112.0<1;1,0>:f {M@1}
62 00 14 e4 15 21 80 3f | sel (16|M0) (ge)f0.0 r21.0<1>:f acc1.0<1;1,0>:f 0x3f800000:f
40 00 80 75 21 1e 80 3f | add (16|M0) acc1.0<1>:f -r30.0<1;1,0>:f 0x3f800000:f`;
for (const line of known.trim().split("\n")) {
  const [bytes, text] = line.split(" | ");
  const its = Uint8Array.from(bytes.split(" "), (b) => parseInt(b, 16));
  const words = new Uint32Array(its.buffer);
  const [i] = x.decode(words).insts;
  ok(plain(x.shown(i)) === plain(text), () => `${text}: ${x.shown(i)}`);
  const why = x.refuses(i);
  ok(why === null, () => `${text}: ${why}`);
  // (What of sync's nothing is said about isn't as Mesa has it.)
  if (its.length < 16 || i.op === "sync") continue;
  ok(hex(wordsOf([i])) === hex(words), () => `${text}: ${hex(wordsOf([i]))}`);
}
const says = (what, i, right) => {
  const got = x.refuses(i);
  ok(
    right === null ? got === null : got !== null && right.test(got),
    () => `${what}: ${got}`,
  );
};
says("lanes", add(m.to(LANES), LANES, m.packed(p, "f", 3)), null);
says(
  "packed",
  add(m.to(f(m.packed(p, "f", 5))), m.packed(p, "f"), m.packed(p, "f", 1), {
    exec: 1,
    noMask: true,
  }),
  null,
);
says(
  "16 lanes to a packed one",
  add(m.to(m.packed(p, "f")), LANES, LANES),
  /more than p has/,
);
says(
  "beyond a vector",
  add(m.to(LANES), m.lanes(v, "f", 4), LANES),
  /more than v has/,
);
says("f to d", instruction("mov", m.to(m.lanes(v, "d")), [LANES]), null);
says(
  "two d",
  instruction("mul", m.to(m.lanes(v, "d")), [
    m.lanes(v, "d"),
    m.lanes(v, "d", 1),
  ]),
  /macl/,
);
says(
  "a float's lanes from the middle",
  add(m.to(LANES), { ...m.lanes(wide, "f"), byte: 4 }, LANES),
  /same byte/,
);
says(
  "not known yet",
  instruction(
    "mov",
    m.to(m.as({ ...m.packed(p, "f"), byte: 4 }, "uw")),
    [m.imm("uv", 0x3210)],
    { exec: 4 },
  ),
  null,
);
says(
  "known to be wrong",
  instruction(
    "mov",
    m.to(m.as({ ...m.packed(wide, "f"), byte: 4 }, "uw")),
    [m.imm("uv", 0x3210)],
    { exec: 4 },
  ),
  /multiple of 16/,
);
says(
  "one lane of lanes",
  add(m.to(LANES), LANES, LANES, { exec: 1 }),
  /one lane reads/,
);
v.at = 64 * 126;
says("at the end", add(m.to(LANES), m.lanes(v, "f"), LANES), null);
says("beyond it", add(m.to(m.lanes(v, "f", 2)), LANES, LANES), /only 128/);
v.at = 640;
p.at = 128;
ok(
  plain(x.shown(add(m.to(LANES), LANES, m.negated(m.packed(p, "f", 3))))) ===
    "add (16|m0) r11.0<1>:f r11.0<1;1,0>:f -r2.3<0;1,0>:f",
  "a virtual register's place",
);
const wrong = add(m.to(LANES), LANES, m.imm("d", 1), { line: 17 });
let said = "";
try {
  x.encode([wrong]);
} catch (error) {
  said = `${error.name} ${error.message}`;
}
ok(/^CompilerError .*line 17: add .*can't be added/.test(said), said);
done();
