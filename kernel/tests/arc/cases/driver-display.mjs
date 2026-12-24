// `arc=display`, against the simulated card: the takeover, the pointer, the
// monitor, other modes, and the way back. And what of it is only arithmetic:
// clocks, watermarks, timings.
import { edid as makeEdid, timing } from "../monitor.mjs";
import { boot, load, test } from "../rig.mjs";
import { Machine } from "../machine.mjs";

/** The modules alone, for arithmetic. */
const modules = () => load(new Machine());

/** A boot of the whole driver, as far as `ready`. */
async function run(options, o = {}) {
  const rig = await boot({ ...o, options: { arc: "display", ...options } });
  o.before?.(rig);
  const inst = rig.arc.arc.arcDriver.probe(rig.dev);
  await rig.m.run(inst.ready);
  return {
    ...rig,
    inst,
    said: (like) => rig.m.log.some((l) => like.test(l)),
    /** What agent 0 draws to, and with. */
    get now() {
      return rig.m.adapters.at(-1);
    },
  };
}
/** What fb.c does: `color` everywhere, in mode `w` x `h` at `fb`; and it's got there (what's written combined does so by itself, sooner or later). */
function draw({ m, card }, fb, w, h, color) {
  const size = Math.ceil((fb.pitch * h) / 4096) * 4096;
  const u8 = m.deviceMemory(fb.address, size);
  const words = new Uint32Array(u8.buffer, u8.byteOffset, size / 4);
  for (let y = 0; y < h; y++)
    words.fill(color, (y * fb.pitch) / 4, (y * fb.pitch) / 4 + w);
  m.fence();
  card.memory.post();
}
const all = (picture, color) =>
  picture !== null && picture.pixels.every((p) => p === color);
const mode = (width, height) => ({ width, height, bpp: 32 });
const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

// ------------------------------------------------------------- arithmetic

/** intel_c20_compute_hdmi_tmds_pll (intel_cx0_phy.c:2378), in Linux's own 64 bits. */
function linuxPll(port_clock) {
  const log2 = (v) => BigInt(v.toString(2).length - 1);
  const datarate = BigInt(port_clock) * 1000n * 10n;
  const div = log2(9999999999n / datarate);
  const shift = log2((4999999999n * 256n) / datarate);
  const vco = (datarate << shift) >> 8n;
  const multiplier = (vco << 28n) / (38400000n >> 4n);
  const by = ((vco * 16n + (datarate >> 1n)) / datarate) & 0xffn;
  const range =
    vco <= 3000000000n
      ? 3n
      : vco <= 3500000000n
        ? 2n
        : vco <= 4000000000n
          ? 1n
          : 0n;
  return [
    (div << 13n) | (2n * (multiplier >> 32n)),
    (31n << 10n) | (1n << 8n) | by,
    (range << 14n) | (20n << 7n) | 6n,
    0x8f1cn,
    0n,
    0n,
    0x2200n,
    0xffffn,
    (multiplier >> 16n) & 0xffffn,
    multiplier & 0xffffn,
    1n,
  ].map(Number);
}

test("display: a PHY's words, as Linux works them out", async (t) => {
  const { pllFor, computed, clockOf } = (await modules())["display/pll"];
  t.same(
    "148.5 MHz is the table's",
    pllFor(148500).mpllb,
    [0x409a, 0x7d20, 0xca06, 0xbe40, 0, 0, 0x2200, 1, 0x5800, 0, 1],
  );
  t.same(
    "232.75 MHz",
    pllFor(232750).mpllb,
    [0x40f2, 0x7d20, 0x0a06, 0x8f1c, 0, 0, 0x2200, 0xffff, 0x3955, 0x5555, 1],
  );
  t.same("its transmitter's", pllFor(232750).tx, [0xbe88, 0x5800, 0]);
  // What the real card's PLL has under Linux 7.3 (1920x1080 at 100 Hz, 10 bits a color).
  t.same("290.938 MHz, as on the real card", pllFor(290938), {
    tx: [0xbe88, 0x5800, 0],
    cmn: [0x0500, 0x0005, 0, 0],
    mpllb: [
      0x2096, 0x7d10, 0xca06, 0x8f1c, 0, 0, 0x2200, 0xffff, 0xc3dd, 0xdddd, 1,
    ],
  });
  let wrong = 0;
  let off = 0;
  for (let kHz = 25175; kHz <= 340000; kHz += 7) {
    if (!same(computed(kHz).mpllb, linuxPll(kHz))) wrong++;
    if (Math.abs(clockOf(pllFor(kHz)) - kHz) > 2) off++;
  }
  t.same("others than Linux's", wrong, 0);
  t.same("clocks that aren't what was asked for", off, 0);
  for (const kHz of [25000, 340001, 148500.5])
    await t.throws(`${kHz} kHz`, () => pllFor(kHz), /can't do/);
});

test("display: timings", async (t) => {
  const arc = await modules();
  const { modeRefusal, aviInfoframe, signalFor, offers } = arc["display/mode"];
  const { knownTimings, rateOf, vicOf } = arc["display/timings"];
  const known = knownTimings();
  for (const s of known) {
    const hz = rateOf(s);
    t.check(
      `${s.width}x${s.height} at ${hz}`,
      modeRefusal(s) === null && hz > 23.9 && hz < 121,
      modeRefusal(s),
    );
  }
  const t1080 = timing("1920x1080");
  t.check(
    "it's among them",
    known.some((s) => JSON.stringify(s) === JSON.stringify(t1080)),
  );
  const fast = timing("1920x1080@100");
  t.same("rates", [t1080, fast].map(rateOf), [60, 100]);
  const cta = (hz) =>
    known.find(
      (s) => s.width === 1920 && s.height === 1080 && rateOf(s) === hz,
    );
  t.same(
    "CTA's codes",
    [t1080, cta(50), cta(100), cta(120), fast].map(vicOf),
    [16, 31, 64, 63, 0],
  );
  const bytes = aviInfoframe(t1080, 16, true).flatMap((w) =>
    [0, 8, 16, 24].map((s) => (w >>> s) & 0xff),
  );
  t.same("AVI adds up", bytes.reduce((a, v) => a + v, 0) % 256, 0);
  t.same(
    "AVI",
    [bytes.length, ...bytes.slice(0, 4), ...bytes.slice(5, 9)],
    [32, 0x82, 2, 13, 0, 0x12, 0x28, 8, 16],
  );
  t.same(
    "DVI where the range can't be chosen",
    signalFor(t1080, { hdmi: true }).hdmi,
    false,
  );
  t.same(
    "HDMI above what DVI does",
    signalFor({ ...t1080, clock: 232750 }, { hdmi: true }).hdmi,
    true,
  );
  const selectable = { hdmi: true, selectableRange: true };
  const vicSaid = (x, m) => (signalFor(x, m).avi[2] ?? 0) & 0xff;
  t.same(
    "what the monitor's told of the mode",
    [
      vicSaid(t1080, selectable),
      vicSaid(cta(100), selectable),
      vicSaid(fast, selectable),
      vicSaid(cta(100), { hdmi: true }),
    ],
    [16, 64, 0, 0],
  );
  t.same("no EDID, one mode", offers(undefined, t1080).length, 1);
  t.check("300 MHz", modeRefusal({ ...t1080, clock: 300000 }) !== null);
  t.check("4K at 60", modeRefusal({ ...t1080, clock: 594000 }) !== null);
});

test("display: an EDID's timings", async (t) => {
  const { parseEdid } = (await modules())["kernel/edid"];
  const m = parseEdid(makeEdid());
  t.same(
    "how many",
    m.timings.map((x) => [x.width, x.height, x.clock]),
    [
      [1920, 1080, 148500],
      [1280, 720, 74250],
      [2560, 1440, 241500],
    ],
  );
  t.same("one of them", m.timings[0], {
    clock: 148500,
    width: 1920,
    hsyncStart: 2008,
    hsyncEnd: 2052,
    htotal: 2200,
    height: 1080,
    vsyncStart: 1084,
    vsyncEnd: 1089,
    vtotal: 1125,
    hsyncPositive: true,
    vsyncPositive: true,
  });
  t.same("HDMI", [m.hdmi, m.selectableRange], [true, false]);
  t.same("DVI", parseEdid(makeEdid({ hdmi: false })).hdmi, false);
});

/** A monitor with three rates at its own size, whole, and others it only names: 1680x1050 at 60, 1280x1024 at 75, 1366x768 as they say it; 1080p at 50 and 120. */
const FAST = {
  modes: ["1920x1080", "1920x1080@85", "1920x1080@100", "1280x720"],
  vics: [0x90, 0x1f, 0x3f],
  standard: [0xb3, 0x00, 0x81, 0x8f, 0x8b, 0xc0],
  range: true,
};

test("display: the rates of a monitor", async (t) => {
  const arc = await modules();
  const { parseEdid } = arc["kernel/edid"];
  const { offers } = arc["display/mode"];
  const now = timing("1920x1080");
  const said = (o, firmware) =>
    offers(parseEdid(makeEdid(o)), now, firmware).map(
      ({ mode: m }) => `${m.width}x${m.height}@${Math.round(m.rate)}`,
    );
  t.same("which", said(FAST), [
    "640x480@60",
    "800x600@60",
    "1024x768@60",
    "1280x720@60",
    "1366x768@60",
    "1280x1024@75",
    "1680x1050@60",
    "1920x1080@50",
    "1920x1080@60",
    "1920x1080@85",
    "1920x1080@100",
    "1920x1080@120",
  ]);
  const at1080 = (o, firmware) =>
    said(o, firmware)
      .filter((s) => s.startsWith("1920x1080"))
      .map((s) => Number(s.split("@")[1]));
  t.same(
    "no faster than it takes",
    at1080({ ...FAST, most: 225 }),
    [50, 60, 85],
  );
  t.same("nor than DVI does", at1080({ ...FAST, hdmi: false }), [50, 60]);
  t.same(
    "and the firmware's, whichever that is",
    at1080({ modes: ["1920x1080"] }, { ...now, clock: 173250 }),
    [60, 70],
  );
  const own = offers(parseEdid(makeEdid(FAST)), now).filter(
    (o) => o.mode.width === 1920,
  );
  t.same(
    "their timings are the monitor's own",
    own.slice(2, 4).map((o) => o.timing),
    [timing("1920x1080@85"), timing("1920x1080@100")],
  );
});

test("display: watermarks", async (t) => {
  const arc = await modules();
  const { adjusted, allocate, allocateWhole, lineTime } =
    arc["display/watermarks"];
  t.same("latencies", adjusted([0, 10, 8, 0, 50]), [6, 16, 16, 0, 0, 0, 0, 0]);
  t.same(
    "latencies, level 0 said",
    adjusted([5, 18, 34, 45, 60, 72]),
    [5, 18, 34, 45, 60, 72, 0, 0],
  );
  const { knownTimings } = arc["display/timings"];
  const t1080 = timing("1920x1080");
  t.same("a line's time", lineTime(t1080), 119);
  const l = { levels: [5, 18, 34, 45, 60, 72, 0, 0], sagv: 20, ipc: false };
  for (const s of knownTimings()) {
    const { plane, pointer } = allocate(s, s.width, l, 0, 2048);
    t.check(
      `${s.width}, ${s.clock} kHz: next to each other`,
      plane.first === 0 &&
        plane.end === pointer.first &&
        pointer.end === 2048 &&
        pointer.end - pointer.first >= 32,
    );
    for (const a of [plane, pointer])
      t.check(
        `${s.width}, ${s.clock} kHz: level 0 is on, and fits`,
        a.levels[0] >= 2 ** 31 && (a.levels[0] & 0xfff) < a.end - a.first,
      );
  }
  // The real card's, and how Linux 7.3 shares its buffer out there.
  const real = {
    levels: adjusted([10, 40, 130, 130, 250, 250]),
    sagv: 200,
    ipc: true,
  };
  const at100 = {
    ...t1080,
    clock: 232750,
    hsyncStart: 1968,
    hsyncEnd: 2000,
    htotal: 2080,
    vsyncStart: 1083,
    vsyncEnd: 1088,
    vtotal: 1119,
  };
  const linux = allocate(at100, 1920, real, 0, 4096);
  t.same(
    "as Linux on the real card",
    [linux.plane.end, linux.pointer.end - linux.pointer.first],
    [4001, 95],
  );
  // Little room: the highest levels go first.
  const small = allocate(t1080, 1920, l, 0, 100).plane.levels;
  t.check(
    "with little room",
    small[0] !== 0 && small[5] === 0,
    small.map((v) => v.toString(16)).join(" "),
  );
  await t.throws(
    "with none",
    () => allocate(t1080, 1920, l, 0, 40),
    /too small/,
  );
  await t.throws(
    "with none, alone",
    () => allocateWhole(t1080, 1920, l, 0, 10),
    /too small/,
  );
});

// ------------------------------------------------------------ the takeover

test("display: taken over", async (t) => {
  const r = await run({});
  const { m, card, inst, said } = r;
  t.check(
    "status",
    /1920x1080 at 60 Hz/.test(inst.status()) && !/stopped/.test(inst.status()),
    inst.status(),
  );
  t.check(
    "nothing stopped",
    !said(/STOP/),
    m.log.filter((l) => /STOP/.test(l)).join("; "),
  );
  const { adapter, now, fb } = r.now;
  t.same(
    "the mode",
    // (As it was measured, until the EDID said it.)
    [{ ...now, rate: Math.round(now.rate) }, adapter.modes],
    [
      { width: 1920, height: 1080, bpp: 32, rate: 60 },
      [{ width: 1920, height: 1080, bpp: 32, rate: 60 }],
    ],
  );
  t.same("no preferred mode", adapter.preferred, undefined);
  t.same("no flush at display", adapter.flush, undefined);
  t.same(
    "the monitor",
    [adapter.monitor?.name, r.dev.children.length],
    ["SIM 27", 1],
  );
  t.same("another framebuffer", fb.address !== r.screen.address, true);
  // The boot's picture, but for the number in the corner.
  const p = card.display.picture();
  const want = card.display.bootPixels;
  let other = 0;
  let corner = 0;
  p.pixels.forEach((v, i) => {
    if (v === want[i]) return;
    if (i % 1920 >= 1920 - 13 * 8 && i < 72 * 1920) corner++;
    else other++;
  });
  t.same("pixels that are others", other, 0);
  t.check("a number in the corner", corner > 1000, corner);
  draw(r, fb, 1920, 1080, 0x336699);
  t.check("what's drawn is shown", all(card.display.picture(), 0x336699));
  t.same("underruns", card.display.underrunsSeen, 0);
});

test("display: the pointer", async (t) => {
  const r = await run({});
  const { m, card } = r;
  const { cursor } = r.now.adapter;
  t.same("its size", cursor.size, 256);
  const image = (w, h, v) => new Uint32Array(w * h).fill(v);
  t.same("none yet", card.display.picture().pointer, null);
  cursor.image(image(20, 30, 0x80ff8000), 20, 30, 3, 4);
  await m.pass(40);
  t.same("not before it's somewhere", card.display.picture().pointer, null);
  cursor.move(100, 200);
  await m.pass(40);
  let p = card.display.picture().pointer;
  t.same("where", [p.x, p.y], [97, 196]);
  t.same("premultiplied", p.pixels[0], 0x80804000);
  t.same("clear beside it", [p.pixels[20], p.pixels[30 * 256]], [0, 0]);
  cursor.move(0, 1);
  await m.pass(40);
  p = card.display.picture().pointer;
  t.same("over the edge", [p.x, p.y], [-3, -3]);
  // Smaller, twice in a frame: nothing of the ones before is left.
  cursor.image(image(256, 256, 0xff112233), 256, 256, 0, 0);
  cursor.image(image(8, 8, 0xffffffff), 8, 8, 0, 0);
  await m.pass(40);
  cursor.image(image(4, 4, 0xff00ff00), 4, 4, 0, 0);
  await m.pass(40);
  p = card.display.picture().pointer;
  t.same(
    "the last one alone",
    [p.pixels.filter((v) => v !== 0).length, p.pixels[0]],
    [16, 0xff00ff00],
  );
  cursor.move();
  await m.pass(40);
  t.same("hidden", card.display.picture().pointer, null);
  t.same("underruns", card.display.underrunsSeen, 0);
});

test("display: arc.until=flip goes back by itself", async (t) => {
  const r = await boot({ options: { arc: "display", "arc.until": "flip" } });
  const inst = r.arc.arc.arcDriver.probe(r.dev);
  let done = false;
  void inst.ready.then(() => (done = true));
  await r.m.pass(3000);
  t.check(
    "ours",
    !done && !same(r.card.display.picture().pixels, r.card.display.bootPixels),
  );
  await r.m.pass(12000);
  t.check(
    "the firmware's",
    done && same(r.card.display.picture().pixels, r.card.display.bootPixels),
  );
  t.same("nobody was told", r.m.adapters.length, 0);
});

test("display: what stops it leaves the firmware's picture", async (t) => {
  for (const [what, faults, like] of [
    ["flips that don't happen", { flipStuck: true }, /STOP: PLANE_SURFLIVE/],
    [
      "flips that happen, though PLANE_SURFLIVE says otherwise",
      { surfLiveOdd: true },
      /STOP: PLANE_SURFLIVE/,
    ],
    [
      "underruns",
      { underruns: true },
      /STOP: with a surface of ours: an underrun/,
    ],
  ]) {
    const r = await run({}, { card: { faults } });
    t.check(
      what,
      r.said(like),
      r.m.log.filter((l) => /STOP/.test(l)).join("; "),
    );
    r.card.faults.flipStuck = false;
    await r.m.pass(100);
    t.check(
      `${what}: the picture`,
      same(r.card.display.picture().pixels, r.card.display.bootPixels),
    );
    t.same(`${what}: nobody was told`, r.m.adapters.length, 0);
  }
});

test("display: what it doesn't take over", async (t) => {
  for (const [what, before, like] of [
    [
      "DisplayPort",
      ({ card }) => card.poke(0x60400, card.peek(0x60400) + 0x02000000),
      /DisplayPort/,
    ],
    ["tiles", ({ card }) => card.poke(0x70180, 0x84001400), /tiled/],
    ["a scaler", ({ card }) => card.poke(0x68180, 0x80000000), /scaled/],
    [
      "another plane",
      ({ card }) => card.poke(0x70280, 0x84000000),
      /more than one plane/,
    ],
    ["another clock", ({ card }) => card.poke(0x46008, 0x8f00fffe), /612 MHz/],
    [
      "10 bits",
      ({ card }) => card.poke(0x60400, card.peek(0x60400) + 0x00100000),
      /deeper/,
    ],
  ]) {
    const r = await run({}, { before });
    t.check(
      what,
      r.said(like),
      r.m.log.filter((l) => /STOP/.test(l)).join("; "),
    );
    t.same(`${what}: writes`, r.card.writes.length, 0);
  }
});

test("display: no monitor's word", async (t) => {
  const none = await run(
    {},
    {
      before: ({ card, m }) => {
        card.faults.noMonitor = true;
        m.firmwareEdid = makeEdid({ name: "FW" });
      },
    },
  );
  t.check("nobody answers", none.said(/nobody answers/));
  t.same("the firmware's is taken", none.now.adapter.monitor?.name, "FW");
  t.check("the rest goes on", /1920x1080/.test(none.inst.status()));
  const bad = await run({}, { card: { faults: { badEdid: true } } });
  t.check("a wrong sum", bad.said(/STOP: TC3's EDID: it doesn't add up/));
  const stuck = await run({}, { card: { faults: { gmbusStuck: true } } });
  t.check("a bus that's stuck", stuck.said(/STOP: TC3's EDID/));
});

// ------------------------------------------------------------ and given back

/** Pipe A's plane and pointer, and what the port's told: what has to be again as it was. */
const PLANE = [
  0x70180, 0x70188, 0x7018c, 0x70190, 0x70194, 0x70198, 0x7019c, 0x701a0,
  0x701a4, 0x701c8, 0x701cc, 0x70240, 0x70244, 0x70248, 0x7024c, 0x70250,
  0x70254, 0x70258, 0x7025c, 0x70268, 0x7027c, 0x70080, 0x70084, 0x7017c,
  0x70140, 0x60400, 0x70008,
];

test("display: given back", async (t) => {
  for (const how of ["remove", "powerDown"]) {
    let was;
    const r = await run(
      {},
      { before: ({ card }) => (was = PLANE.map((at) => card.peek(at))) },
    );
    const { m, card } = r;
    const theirs = r.now.adapter;
    theirs.cursor.image(new Uint32Array(16).fill(0xffffffff), 4, 4, 0, 0);
    theirs.cursor.move(5, 5);
    await m.pass(50);
    m.atOnce(() => r.inst[how]());
    await m.pass(50);
    const p = card.display.picture();
    t.check(
      `${how}: the firmware's picture`,
      same(p.pixels, card.display.bootPixels),
    );
    t.same(`${how}: no pointer`, p.pointer, null);
    t.same(
      `${how}: the registers`,
      PLANE.map((at) => card.peek(at)),
      was,
    );
    t.same(
      `${how}: agent 0 draws there`,
      [r.now.fb, r.now.adapter.cursor],
      [{ address: r.screen.address, pitch: 1920 * 4 }, undefined],
    );
    t.same(`${how}: no writes for a panic`, m.panicWrites.length, 0);
    // A message that was on its way.
    const n = card.writes.length;
    theirs.cursor.move(9, 9);
    theirs.cursor.image(new Uint32Array(16), 4, 4, 0, 0);
    await m.pass(5000);
    t.same(`${how}: nothing's written after`, card.writes.length, n);
  }
});

test("display: let go of in the middle of a mode", async (t) => {
  for (const ms of [0, 5, 20, 40, 60, 80, 120, 200, 300]) {
    const r = await run({ "arc.modes": "on" });
    const { m, card } = r;
    const set = r.now.adapter.set(mode(1280, 720));
    await m.pass(ms);
    m.atOnce(() => r.inst.remove());
    const n = card.writes.length;
    await m.run(set);
    await m.pass(5000);
    t.same(`${ms} ms: nothing's written after`, card.writes.length, n);
  }
});

/** As much of GuC's file as is looked at before it's loaded (xe/abi/uc_fw_abi.h). */
function gucFile() {
  const f = new Uint8Array(128 + 0x1000 + 96 * 4);
  const w = new Uint32Array(f.buffer);
  Object.assign(w, { 0: 6, 1: 193, 6: 193 + 0x400, 7: 96, 8: 64, 9: 1 });
  Object.assign(w, { 16: 0x464801, 17: 0x12601, 30: 0x901000 });
  return f;
}
test("display: once the L2 is in between", async (t) => {
  const r = await run(
    { arc: "gpu", "arc.until": "l2", log: "1" },
    { files: { "bmg_guc_70.bin": gucFile() } },
  );
  const { m, card } = r;
  t.check("it's on", card.memory.l2, m.log.at(-1));
  const { adapter, fb } = r.now;
  const paint = (color) => {
    const size = 1920 * 4 * 1080;
    const u8 = m.deviceMemory(fb.address, Math.ceil(size / 4096) * 4096);
    new Uint32Array(u8.buffer, u8.byteOffset, size / 4).fill(color);
    m.fence();
  };
  paint(0x123456);
  adapter.flush(0, 0, 1920, 1080);
  adapter.cursor.image(new Uint32Array(16).fill(0xffabcdef), 4, 4, 0, 0);
  adapter.cursor.move(7, 7);
  await m.pass(50);
  t.same("what's shown is what was drawn", card.display.behind(), 0);
  t.check("all of it", all(card.display.picture(), 0x123456));
  // For a while it takes too long: that's told once, and it isn't given up.
  card.faults.flushStuck = true;
  for (let i = 0; i < 5; i++) {
    paint(0x111111 * i);
    adapter.flush(0, 0, 1920, 1080);
    await m.pass(5);
  }
  card.faults.flushStuck = false;
  t.same(
    "told once",
    m.log.filter((l) => /the L2 wasn't written back in time/.test(l)).length,
    1,
  );
  paint(0x654321);
  adapter.flush(0, 0, 1920, 1080);
  await m.pass(5);
  t.same("nothing old stays", card.display.behind(), 0);
  t.check("all of what's new", all(card.display.picture(), 0x654321));
  m.panic(() => paint(0xaa));
  await m.pass(50);
  t.same("the panic screen, too", card.display.behind(), 0);
  t.check("all of that", all(card.display.picture(), 0xaa));
});

test("display: the panic screen", async (t) => {
  const r = await run({});
  const { m, card } = r;
  const { adapter, fb } = r.now;
  adapter.cursor.image(new Uint32Array(16).fill(0xffffffff), 4, 4, 0, 0);
  adapter.cursor.move(50, 50);
  await m.pass(50);
  m.panic(() => draw(r, fb, 1920, 1080, 0x0000aa));
  await m.pass(50);
  const p = card.display.picture();
  t.check("it's shown", all(p, 0x0000aa));
  t.same("without the pointer", p.pointer, null);
});

test("display: the panic screen before agent 0 draws into our surface", async (t) => {
  const r = await boot({ options: { arc: "display", "arc.until": "flip" } });
  const { m, card, screen } = r;
  const inst = r.arc.arc.arcDriver.probe(r.dev);
  await m.pass(3000);
  // The log goes on in the firmware's picture, and is seen in ours.
  const theirs = { address: screen.address, pitch: 1920 * 4 };
  draw(r, theirs, 1920, 1080, 0x111111);
  await m.pass(1500);
  const p = card.display.picture();
  t.check("what's drawn meanwhile is seen", p.pixels[1080 * 960] === 0x111111);
  m.panic(() => draw(r, theirs, 1920, 1080, 0x0000aa));
  await m.pass(50);
  t.check("a panic, too", all(card.display.picture(), 0x0000aa));
  m.atOnce(() => inst.remove());
  await m.pass(100);
  t.same("no writes for one after", m.panicWrites.length, 0);
});

// ------------------------------------------------------------------- modes

test("display: other modes", async (t) => {
  const r = await run({ "arc.modes": "on" });
  const { m, card } = r;
  const { adapter } = r.now;
  t.same(
    "which",
    adapter.modes.map((x) => `${x.width}x${x.height}`),
    ["640x480", "800x600", "1024x768", "1280x720", "1920x1080", "2560x1440"],
  );
  adapter.cursor.image(new Uint32Array(16).fill(0xffffffff), 4, 4, 0, 0);
  adapter.cursor.move(50, 60);
  let color = 0x101010;
  for (const [w, h, clock] of [
    [1280, 720, 74250],
    [2560, 1440, 241500],
    [640, 480, 25175],
    [1920, 1080, 148500],
    [1024, 768, 65000],
  ]) {
    const fb = await m.run(adapter.set(mode(w, h)));
    t.check(`${w}x${h}`, fb !== null, m.log.slice(-3).join("; "));
    if (fb === null) return;
    color += 0x050607;
    draw(r, fb, w, h, color);
    await m.pass(50);
    const p = card.display.picture();
    t.check(
      `${w}x${h} is shown`,
      p?.width === w && p.height === h && all(p, color),
      `${p?.width}x${p?.height}`,
    );
    t.same(`${w}x${h}: the pointer`, [p?.pointer?.x, p?.pointer?.y], [50, 60]);
    const port = card.display.ports[2];
    t.check(
      `${w}x${h}: its clock`,
      Math.abs(port.clock - clock) <= 2,
      port.clock,
    );
    t.check(
      `${w}x${h}: status`,
      r.inst.status().includes(`${w}x${h}`),
      r.inst.status(),
    );
  }
  t.same("one there isn't", await m.run(adapter.set(mode(1600, 1200))), null);
  t.same("underruns", card.display.underrunsSeen, 0);
  // Back, in the mode it's in, without a wait.
  m.atOnce(() => r.inst.remove());
  await m.pass(50);
  const p = card.display.picture();
  t.same(
    "given back",
    [p?.width, p?.height, r.now.now.width, r.now.now.height],
    [1024, 768, 1024, 768],
  );
  t.check(
    "the firmware's picture's corner",
    p.pixels.every(
      (v, i) =>
        v === card.display.bootPixels[Math.floor(i / 1024) * 1920 + (i % 1024)],
    ),
  );
});

test("display: another rate of the same size", async (t) => {
  const r = await run({ "arc.modes": "on" }, { card: { monitor: FAST } });
  const { m, card } = r;
  const { adapter, now, fb } = r.now;
  const rates = adapter.modes.filter((x) => x.width === 1920);
  t.same(
    "which",
    rates.map((x) => Math.round(x.rate)),
    [50, 60, 85, 100, 120],
  );
  t.same("it's in the firmware's", Math.round(now.rate), 60);
  adapter.cursor.image(new Uint32Array(16).fill(0xffffffff), 4, 4, 0, 0);
  adapter.cursor.move(50, 60);
  const port = card.display.ports[2];
  let color = 0x203040;
  for (const [rate, clock] of [
    [100, 237440],
    [85, 200380],
    [120, 297000],
    [60, 148500],
    [50, 148500],
    [100, 237440],
  ]) {
    const to = rates.find((x) => Math.round(x.rate) === rate);
    const at = await m.run(adapter.set(to));
    t.same(`${rate}: drawn where it was`, at, fb);
    if (at === null) return;
    color += 0x030507;
    draw(r, at, 1920, 1080, color);
    await m.pass(50);
    const p = card.display.picture();
    t.check(`${rate}: it's shown`, p?.width === 1920 && all(p, color));
    t.same(`${rate}: the pointer`, [p?.pointer?.x, p?.pointer?.y], [50, 60]);
    t.check(
      `${rate}: its clock`,
      Math.abs(port.clock - clock) <= 2,
      port.clock,
    );
    t.check(
      `${rate}: status`,
      r.inst.status().includes(`1920x1080 at ${rate} Hz`),
      r.inst.status(),
    );
    const writes = card.writes.length;
    t.same(`${rate}: once more`, await m.run(adapter.set(to)), fb);
    t.same(`${rate}: is nothing to do`, card.writes.length, writes);
  }
  t.same("underruns", card.display.underrunsSeen, 0);
  // One that doesn't take: the rate before is there again.
  card.faults.pllStuck = true;
  const set = adapter.set(rates[2]);
  let ended = false;
  void set.then(() => (ended = true));
  while (!ended && !m.log.some((l) => /Going back to/.test(l))) await m.pass(1);
  card.faults.pllStuck = false;
  t.same("refused", await m.run(set), null);
  draw(r, fb, 1920, 1080, 0x112233);
  await m.pass(50);
  t.check("what was is there", all(card.display.picture(), 0x112233));
  t.check("at its rate", Math.abs(port.clock - 237440) <= 2, port.clock);
});

test("display: a mode that doesn't take", async (t) => {
  for (const [what, fault, first] of [
    ["the PLL", "pllStuck", false],
    ["the pipe", "pipeStuck", false],
    ["the power controller", "demandStuck", false],
    ["the PHY", "phyDeaf", false],
    ["the PLL, after another mode", "pllStuck", true],
  ]) {
    const r = await run({ "arc.modes": "on" });
    const { m, card } = r;
    const { adapter } = r.now;
    let [fb, w, h] = [r.now.fb, 1920, 1080];
    if (first)
      [fb, w, h] = [await m.run(adapter.set(mode(1280, 720))), 1280, 720];
    card.faults[fault] = true;
    // (Linux turns the port on without looking, too.)
    if (fault === "pipeStuck")
      m.expect(/its buffer goes on, and no transcoder runs for it/, true);
    const set = adapter.set(mode(2560, 1440));
    let ended = false;
    void set.then(() => (ended = true));
    // It gets well when the mode before is to be set again.
    while (!ended && !m.log.some((l) => /Going back to/.test(l)))
      await m.pass(1);
    card.faults[fault] = false;
    t.same(`${what}: refused`, await m.run(set), null);
    draw(r, fb, w, h, 0x445566);
    await m.pass(50);
    const p = card.display.picture();
    t.check(
      `${what}: what was is there`,
      p?.width === w && all(p, 0x445566),
      `${p?.width}x${p?.height}; ${m.log.slice(-4).join("; ")}`,
    );
  }
});

test("display: a bit that never comes", async (t) => {
  // Linux only warns of it, and there's a picture; here the mode is given up,
  // and on the way back, at the latest, it's done as Linux does.
  const r = await run({ "arc.modes": "on" });
  const { m, card } = r;
  card.faults.linkQuiet = true;
  m.expect(/the link to the pipes \(D2D\) isn't up/, true);
  t.same("refused", await m.run(r.now.adapter.set(mode(1280, 720))), null);
  t.check("and passed over", r.said(/On, all the same/));
  draw(r, r.now.fb, 1920, 1080, 0x445566);
  await m.pass(50);
  t.check("what was is there", all(card.display.picture(), 0x445566));
});

test("display: a firmware that gave its plane little of the buffer", async (t) => {
  // Enough for a smaller mode, and by Linux's sums too little for its own.
  const before = ({ card }) => {
    card.poke(0x7027c, 149 * 65536);
    card.poke(0x70240, 0x80000000 + 3 * 16384 + 40);
  };
  const first = await run({ "arc.modes": "on" }, { before });
  t.check("no pointer", first.said(/STOP: the display's buffer is too small/));
  for (const fails of [true, false]) {
    const r = fails ? await run({ "arc.modes": "on" }, { before }) : first;
    const { m, card } = r;
    const { adapter } = r.now;
    card.faults.pllStuck = fails;
    const set = adapter.set(mode(1024, 768));
    let ended = false;
    void set.then(() => (ended = true));
    while (!ended && !m.log.some((l) => /Going back to/.test(l)))
      await m.pass(1);
    card.faults.pllStuck = false;
    const fb = await m.run(set);
    t.same(`${fails}: whether it's refused`, fb === null, fails);
    const back = fails ? r.now.fb : await m.run(adapter.set(mode(1920, 1080)));
    t.check(`${fails}: its own mode again`, back !== null, m.log.at(-1));
    if (back === null) continue;
    draw(r, back, 1920, 1080, 0x778899);
    await m.pass(50);
    t.check(`${fails}: and it's seen`, all(card.display.picture(), 0x778899));
  }
});

test("display: a firmware's colors for a TV", async (t) => {
  const r = await run(
    { "arc.modes": "on" },
    { before: ({ card }) => card.poke(0x49028, 0x40000000) },
  );
  const { m, card } = r;
  await m.run(r.now.adapter.set(mode(1280, 720)));
  t.same("not in a mode of ours", card.peek(0x49028), 0);
});

test("display: a PHY that isn't understood", async (t) => {
  const r = await run(
    { "arc.modes": "on" },
    { card: { faults: { phyDeaf: true } } },
  );
  t.check(
    "it says so",
    r.said(/STOP: TC3's PHY, lane 0: reading d00 failed three times/),
    r.m.log.filter((l) => /STOP/.test(l)).join("; "),
  );
  const n = r.card.writes.length;
  t.same(
    "no other mode",
    await r.m.run(r.now.adapter.set(mode(1280, 720))),
    null,
  );
  t.same("and nothing's written for it", r.card.writes.length, n);
});

// ------------------------------------------------------------- the monitor

test("display: the monitor goes and comes", async (t) => {
  const r = await run({});
  const { m, card } = r;
  card.faults.noMonitor = true;
  await m.pass(5000);
  t.check("gone", /no monitor/.test(r.inst.status()), r.inst.status());
  card.faults.noMonitor = false;
  card.display.ddc.edid = makeEdid({ name: "OTHER" });
  const told = m.told.length;
  await m.pass(5000);
  t.check("there again", !/no monitor/.test(r.inst.status()));
  t.same(
    "another",
    [r.now.adapter.monitor.name, m.told.length > told, r.dev.children.length],
    ["OTHER", true, 1],
  );
  card.faults.underruns = true;
  r.now.adapter.cursor.move(1, 1);
  await m.pass(3000);
  t.check(
    "trouble is told",
    /trouble 1 times/.test(r.inst.status()),
    r.inst.status(),
  );
});

test("display: the card goes", async (t) => {
  const r = await run({});
  const { m, card } = r;
  card.faults.goneAt = m.now + 100;
  await m.pass(5000);
  r.now.adapter.cursor.move(1, 1);
  await m.pass(5000);
  m.atOnce(() => r.inst.remove());
  await m.pass(5000);
  t.check("nobody threw", true);
});
