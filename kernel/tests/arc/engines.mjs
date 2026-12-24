// The simulated card's engines: they load contexts as GuC tells them, read
// their rings and batches, and carry out what's in them, as far as the
// driver's own jobs go: MI commands, flushes, the copy engines' copies and
// fills. Render's state commands are only looked at (their lengths, and
// which there were); drawing and computing aren't there, and fail. After
// Linux's xe (v7.3): xe_lrc.c, xe_ring_ops.c, xe_migrate.c, xe_wa.c's
// lrc_was, instructions/.
import { carry, copyOf, isCopy } from "../xe2/state/tiles.mjs";
import { hex, whole } from "./machine.mjs";
import { ENGINES, field } from "./card.mjs";

const bit = (n) => 2 ** n;
const PAGE = 4096;
const TWO_32 = 2 ** 32;
/** What a command takes, ms, and what a copy moves in one: guesses. */
const COMMAND_MS = 0.0002;
const BYTES_A_MS = 2e7;
/** How far an engine reads on past what it does: xe/xe_bb.c:17. */
const PREFETCH = 1024;

/** The registers of a context's image (xe/xe_lrc.c:527-590): [word of the LRI, the LRI, offsets from the engine's base]. */
const COMMON = [
  [
    0x01,
    0x1108101d,
    [
      0x244, 0x34, 0x30, 0x38, 0x3c, 0x168, 0x140, 0x110, 0x1c0, 0x1c4, 0x1c8,
      0x180, 0x2b4, 0x120, 0x124,
    ],
  ],
  [
    0x21,
    0x11081011,
    [0x3a8, 0x3ac, 0x108, 0x284, 0x280, 0x27c, 0x278, 0x274, 0x270],
  ],
];
const IMAGE = {
  0: [
    ...COMMON,
    [0x36, 0x11081003, [0x5a8, 0x5ac]],
    [0x41, 0x11080001, [0xc8]],
  ],
  3: [...COMMON, [0x41, 0x11081003, [0x200, 0x204]]],
  4: COMMON,
};
const STATE_PAGES = { 0: 3, 3: 1, 4: 2 };
/** Where an engine's own state is kept in an image (nobody says how: a guess): after the ring's 96 words. */
const OWN = 0x80;
const OWN_MAGIC = 0x5353e000;

/** xe/xe_wa.c's lrc_was and xe/xe_tuning.c's lrc_tunings for 20.01: what a render context has once it was begun as Linux does. [offset, bits]; all set. */
export const CONTEXT_SETUP = [
  [0x5588, bit(10)],
  [0x6204, bit(6)],
  [0x6208, bit(5)],
  [0x62a8, bit(9) + bit(6)],
  [0x7010, bit(14)],
  [0x7044, bit(5) + bit(10)],
  [0x7300, bit(12)],
  [0x83a8, bit(13)],
  [0x6210, bit(15) + bit(16) + 0x3f * bit(20)],
];
/** Those a context of the driver's may write by its absolute address, and whether they're masked. 0x7304: COMMON_SLICE_CHICKEN3, by DRM's flag (xe_lrc.c:1622). */
const WRITABLE = new Map([
  ...CONTEXT_SETUP.map(([at]) => [at, at !== 0x6210]),
  [0x7304, true],
]);

/** xe/xe_lrc.c:2390, xe_hpg_svg_state, with DRAWING_RECTANGLE as the "fast" one (:2495): command and length. */
export const STATE_COMMANDS = new Map([
  [0x7815, 11],
  [0x7819, 11],
  [0x781a, 11],
  [0x7816, 11],
  [0x7809, 69],
  [0x7855, 5],
  [0x784a, 2],
  [0x7856, 3],
  [0x7810, 9],
  [0x7826, 2],
  [0x782b, 2],
  [0x7858, 3],
  [0x781e, 5],
  [0x7860, 8],
  [0x7861, 8],
  [0x7862, 8],
  [0x7863, 8],
  [0x7812, 4],
  [0x786c, 6],
  [0x7881, 2],
  [0x7813, 4],
  [0x780f, 2],
  [0x7821, 2],
  [0x7850, 5],
  [0x786e, 4],
  [0x7852, 6],
  [0x780d, 2],
  [0x781b, 9],
  [0x7827, 2],
  [0x782c, 2],
  [0x7859, 3],
  [0x787c, 3],
  [0x787d, 7],
  [0x787e, 10],
  [0x7880, 3],
  [0x781c, 5],
  [0x7879, 2],
  [0x781d, 11],
  [0x7828, 2],
  [0x782d, 2],
  [0x785a, 3],
  [0x7811, 10],
  [0x7829, 2],
  [0x782e, 2],
  [0x785b, 3],
  [0x7877, 3],
  [0x787b, 10],
  [0x787f, 3],
  [0x787a, 8],
  [0x7800, 4],
]);
/** PIPE_CONTROL_3D_ENGINE_FLAGS (xe/xe_ring_ops.c:27): 12, 0, 28, 13, 1, 17, 25, 4, 19. */
const ONLY_3D = [12, 0, 28, 13, 1, 17, 25, 4, 19].reduce(
  (v, n) => v + bit(n),
  0,
);

export class Engines {
  constructor(card) {
    this.card = card;
    this.m = card.m;
    this.all = {};
    for (const [name, info] of Object.entries(ENGINES))
      this.all[name] = {
        name,
        info,
        loaded: null,
        running: null,
        letGo: null,
        generation: 0,
        looked: false,
        jobs: 0,
      };
    /** How many commands were done, for cases: by an MI command's opcode, others' upper 16 bits. */
    this.done = new Map();
    /** Drawing isn't simulated, and its commands aren't known. A case that has something else to try sets this: they're passed over then, and it's told of each 3DPRIMITIVE_EXTENDED, with the space it draws in. */
    this.draws = null;
  }
  get memory() {
    return this.card.memory;
  }
  /** All of the GT was reset: nothing's in them. */
  reset() {
    this.stopAll();
    for (const e of Object.values(this.all)) e.looked = false;
  }
  stopAll() {
    for (const e of Object.values(this.all)) {
      e.generation++;
      e.loaded = e.running = e.letGo = null;
    }
  }
  later(e, ms, f) {
    const g = e.generation;
    this.m.later(ms, () => {
      if (g === e.generation && !this.card.isGone) f();
    });
  }

  // -------------------------------------------------------------- contexts

  image(c, e) {
    return this.memory.ggttWords(
      c.at + PAGE,
      (STATE_PAGES[e.info.gucClass] * PAGE) / 4,
      `${e.name} (context ${c.id})`,
    );
  }
  /** The top of its page tables, as its image has it now. */
  rootOf(c) {
    const w = this.memory.ggttWords(c.at + PAGE, 0x40, `context ${c.id}`);
    return whole(w[0x33] - (w[0x33] % PAGE), w[0x31]);
  }
  /** GuC gives `c` the engine. */
  run(e, c) {
    const { m } = this;
    if (!e.looked) {
      const left = this.card.notSetUp(e.name);
      if (left.length > 0)
        m.fail(
          `${e.name} runs, and isn't set up as Linux has it: ${left.join("; ")}`,
        );
      e.looked = true;
    }
    e.running = c;
    if (e.loaded !== c) {
      if (e.loaded !== null) this.save(e.loaded);
      this.load(e, c);
      e.loaded = c;
    } else {
      c.hw.loadedAt ??= m.now;
      this.moreFor(e);
    }
    this.later(e, 0.004, () => this.step(e));
  }
  /** Its tail, as its image has it now. */
  moreFor(e) {
    const c = e.running;
    c.ready = false;
    const [tail] = this.memory.ggttWords(
      c.at + PAGE + 0x07 * 4,
      1,
      `${e.name} (context ${c.id})`,
    );
    if (tail % 8 !== 0 || tail >= c.hw.ring.size)
      this.m.fail(`context ${c.id}'s tail is ${hex(tail)}`);
    c.hw.tail = tail;
  }
  load(e, c) {
    const who = `${e.name}, context ${c.id}`;
    const wrong = (why) => this.m.fail(`${who}: its image: ${why}`);
    const w = this.image(c, e);
    const { base } = e.info;
    for (const [at, lri, offsets] of IMAGE[e.info.gucClass]) {
      if (w[at] !== lri)
        wrong(`${hex(w[at], 8)} at ${hex(at)}, not ${hex(lri, 8)}`);
      offsets.forEach((o, i) => {
        const is = w[at + 1 + i * 2];
        // (By the engine's own base, whichever is written: one image is for all of a class.)
        const bases = Object.values(ENGINES).filter(
          (x) => x.gucClass === e.info.gucClass,
        );
        if (!bases.some((x) => is === x.base + o))
          wrong(
            `register ${hex(is)} at ${hex(at + 1 + i * 2)}, not ${hex(base + o)}`,
          );
      });
    }
    const v = (i) => w[i];
    // CTX_CONTEXT_CONTROL, masked: 3 no switch at a wait, 0 nothing to restore.
    const control = v(0x03);
    if (((control >>> 16) & control & 8) === 0)
      wrong(`its control is ${hex(control)}: bit 3 isn't set`);
    const first = (control & (control >>> 16) & 1) === 1;
    const size = field(v(0x0b), 20, 12) * PAGE + PAGE;
    if ((v(0x0b) & 1) === 0 || (v(0x0b) & 0xffe) !== 0)
      wrong(`its ring's control is ${hex(v(0x0b))}`);
    if (v(0x09) % PAGE !== 0) wrong(`its ring is at ${hex(v(0x09))}`);
    if (v(0x15) !== 0 || v(0x17) !== 0) wrong("it has an indirect context");
    const old = c.hw;
    c.hw = {
      ring: { at: v(0x09), size },
      head: v(0x05) & 0x1ffffc,
      tail: v(0x07),
      batch: old?.batch ?? null,
      returnTo: null,
      arbitrates: old?.arbitrates ?? false,
      regs: old?.regs ?? new Map(),
      states: old?.states ?? new Set(),
      stuck: false,
      loadedAt: this.m.now,
      clock: whole(v(0x23), v(0x25)),
    };
    if (old === null) {
      if (first) c.hw.first = true;
      else if (v(OWN) >>> 12 !== OWN_MAGIC >>> 12)
        wrong("there's an engine's state to restore, and none was ever saved");
      else {
        // It began as another did.
        const n = v(OWN) & 0xfff;
        for (let i = 0; i < n; i++) {
          const at = v(OWN + 1 + i * 2);
          if (at >= TWO_32 / 2) c.hw.states.add(at - TWO_32 / 2);
          else c.hw.regs.set(at, v(OWN + 2 + i * 2));
        }
      }
    }
    if (c.space) {
      const root = whole(v(0x33), v(0x31));
      if (v(0x33) % PAGE !== 0x1b)
        wrong(`its top table is ${hex(root)}: 01b in its lower 12 bits`);
      c.hw.space = { root: root - (root % PAGE), asid: v(0x2f) };
      c.hw.root = c.hw.space.root;
    } else {
      c.hw.space = null;
      c.hw.root = undefined;
      if (v(0x33) !== 0 || v(0x31) !== 0)
        wrong("it has page tables, and its descriptor says it hasn't");
    }
    this.show(e, c);
    if (v(0x13) !== 0) {
      if ((v(0x13) & 1) === 0) wrong(`BB_PER_CTX_PTR is ${hex(v(0x13))}`);
      c.hw.returnTo = c.hw.batch;
      c.hw.batch = { at: v(0x13) - 1, space: null, privileged: true };
    }
  }
  /** What the engine's registers say of it. */
  show(e, c) {
    const { base } = e.info;
    const set = (off, v) => this.card.poke(base + off, v);
    const { hw } = c;
    set(0x30, hw.tail);
    set(0x34, hw.head);
    set(0x38, hw.ring.at);
    set(0x3c, hw.ring.size - PAGE + 1);
    set(0x240, c.at);
    set(0x234, c.at + 1);
    set(0x238, c.id);
    const at = hw.batch?.at ?? hw.ring.at + hw.head;
    set(0x74, at % TWO_32);
    set(0x5c, Math.floor(at / TWO_32));
    set(0x140, (hw.batch?.at ?? 0) % TWO_32);
    set(0x168, Math.floor((hw.batch?.at ?? 0) / TWO_32));
  }
  /** It ticks only while the engine has something to do for it (xe/xe_lrc.c:1092). */
  clock(c) {
    const { clock, loadedAt } = c.hw;
    return loadedAt === null
      ? clock
      : clock + Math.floor((this.m.now - loadedAt) * 19200);
  }
  /** Its clock stands, and its image says so. */
  stands(c) {
    c.hw.clock = this.clock(c);
    c.hw.loadedAt = null;
    for (const [i, v] of [
      [0x23, c.hw.clock % TWO_32],
      [0x25, Math.floor(c.hw.clock / TWO_32)],
    ])
      this.memory.ggttWriteWords(c.at + PAGE + i * 4, [v], `context ${c.id}`);
  }
  /** What's in the engine is written to its image: when another comes, or it's stopped. */
  save(c) {
    const e = Object.values(this.all).find((e) => e.loaded === c);
    if (e === undefined || c.hw === null) return;
    e.loaded = null;
    const who = `${e.name}, context ${c.id}`;
    const put = (i, words) =>
      this.memory.ggttWriteWords(c.at + PAGE + i * 4, words, who);
    this.stands(c);
    // (Bit 0 was for the first time only.)
    put(0x03, [0x00090008]);
    put(0x05, [c.hw.head]);
    const own = [...c.hw.regs].concat(
      [...c.hw.states].map((s) => [s + TWO_32 / 2, 1]),
    );
    put(OWN, [OWN_MAGIC + own.length, ...own.flat()]);
  }
  /** GuC forgot it. */
  forget(c) {
    this.save(c);
    c.hw = null;
  }
  /** It's to let go of the engine; `done` once it has. */
  letGo(e, done) {
    e.letGo = done;
    const c = e.running;
    if (c.hw.waits) {
      c.hw.waits = false;
      this.yields(e);
    }
  }
  yields(e) {
    const c = e.running;
    const { letGo } = e;
    this.save(c);
    e.running = e.letGo = null;
    letGo();
  }
  /** GuC resets it: what isn't in GuC's list is as it was at first. */
  resetEngine(e, kept) {
    e.generation++;
    if (e.running !== null) e.running.hw.stuck = true;
    e.loaded = e.running = e.letGo = null;
    e.looked = false;
    const { base, needs } = e.info;
    for (const r of this.card.regs.values()) {
      // Its own, and what a render or compute engine's reset takes with it.
      const mine =
        (r.at >= base && r.at < base + 0x1000) ||
        (needs === "render" &&
          (r.steered === "core" || r.at === 0x14800 || r.at === 0x14804));
      if (!mine || r.bits === 0 || kept.includes(r.at)) continue;
      r.value = r.reset;
      r.copies?.clear();
    }
  }

  // ------------------------------------------------------------- commands

  /** As many commands as come before something takes time. */
  step(e) {
    const c = e.running;
    if (c === null) return;
    const { hw } = c;
    let ms = 0;
    for (let n = 0; n < 256; n++) {
      if (hw.stuck) return;
      if (e.letGo !== null && hw.arbitrates) return this.yields(e);
      if (hw.batch === null && hw.head === hw.tail) {
        e.running = null;
        this.show(e, c);
        this.stands(c);
        const { letGo } = e;
        e.letGo = null;
        if (letGo !== null) {
          this.save(c);
          return letGo();
        }
        return this.card.guc.idle(c);
      }
      const r = this.command(e, c);
      if (r === null) return;
      if (r === "again") {
        this.show(e, c);
        hw.waits = hw.arbitrates;
        if (e.letGo !== null && hw.waits) return this.yields(e);
        return this.later(e, 0.05, () => {
          hw.waits = false;
          if (e.running === c) this.step(e);
        });
      }
      ms += r;
      if (ms > 0.02) break;
    }
    this.show(e, c);
    this.later(e, Math.max(ms, COMMAND_MS), () => this.step(e));
  }
  /** Something it can't go on from: an address that leads nowhere. */
  lost(e, c, what, at) {
    c.hw.stuck = true;
    c.hw.lostAt = at;
    this.show(e, c);
    this.addressLost = { engine: e.name, context: c.id, what, at };
    this.card.guc.badAddress(c);
    return null;
  }
  /** `n` words from where it reads, from `off` words on; null if they aren't there. */
  words(e, c, off, n) {
    const { hw, id } = c;
    const who = `${e.name}, context ${id}`;
    if (hw.batch === null) {
      const out = new Uint32Array(n);
      for (let i = 0; i < n; i++)
        out[i] = this.memory.ggttWords(
          hw.ring.at + ((hw.head + (off + i) * 4) % hw.ring.size),
          1,
          who,
        )[0];
      return out;
    }
    const at = hw.batch.at + off * 4;
    if (hw.batch.space === null) return this.memory.ggttWords(at, n, who);
    const r = this.memory.spaceRead(hw.batch.space, at, n * 4, who);
    if (r.bad !== undefined) return void this.lost(e, c, "its batch", r.bad);
    return new Uint32Array(r.bytes.buffer);
  }

  command(e, c) {
    const { hw } = c;
    const f = this.card.faults;
    const head = this.words(e, c, 0, 1);
    if (!head) return null;
    const first = head[0];
    const type = first >>> 29;
    const op = field(first, 28, 23);
    let n = 1;
    if (type === 0)
      n = op < 0x10 ? 1 : (first & (op === 0x20 ? 0x3ff : 0xff)) + 2;
    else if (type === 2 || type === 3)
      n = type === 3 && field(first, 28, 27) === 1 ? 1 : (first & 0xff) + 2;
    else return this.unknown(e, c, first);
    const w = this.words(e, c, 0, n);
    if (!w) return null;
    if (hw.batch === null) {
      const left = (hw.tail - hw.head + hw.ring.size) % hw.ring.size;
      if (n * 4 > left)
        return this.unknown(e, c, first, "which goes past the ring's tail");
      hw.head = (hw.head + n * 4) % hw.ring.size;
    } else hw.batch.at += n * 4;
    this.card.poke(e.info.base + 0x68, first);
    const kind = type === 0 ? op : first >>> 16;
    this.done.set(kind, (this.done.get(kind) ?? 0) + 1);
    const cost =
      (type === 0
        ? this.mi(e, c, op, w)
        : type === 2
          ? this.blit(e, c, w)
          : this.pipe(e, c, w)) ?? null;
    if (type === 0 && op === 0x31 && f.hang > 0) {
      f.hang--;
      hw.stuck = true;
      return null;
    }
    return cost;
  }
  unknown(e, c, first, why = "which isn't known here") {
    this.m.fail(
      `${e.name}, context ${c.id}: command ${hex(first, 8)} ${c.hw.batch ? `of the batch at ${hex(c.hw.batch.at)}` : `at ${hex(c.hw.head)} of the ring`}, ${why}`,
    );
    c.hw.stuck = true;
    return null;
  }

  /** Bytes to an address of the GGTT's or the context's own; false: it's lost. */
  store(e, c, ggtt, at, bytes) {
    const who = `${e.name}, context ${c.id}`;
    if (
      this.card.faults.dmaLost &&
      ggtt &&
      this.memory.ggtt(Math.floor(at / PAGE), who)?.system
    )
      return true;
    if (ggtt) {
      if (c.hw.batch !== null && !c.hw.batch.privileged) {
        this.m.fail(
          `${who}: a batch in its own space writes to the GGTT, at ${hex(at)}`,
        );
        return false;
      }
      this.memory.ggttWrite(at, bytes, who);
      return true;
    }
    if (c.hw.space === null) {
      this.m.fail(
        `${who} writes ${hex(at)} of its own addresses, and has none`,
      );
      return false;
    }
    const r = this.memory.spaceWrite(c.hw.space, at, bytes, who);
    if (r.bad === undefined) return true;
    this.lost(e, c, "a write", r.bad);
    return false;
  }
  fetch(e, c, ggtt, at, n) {
    const who = `${e.name}, context ${c.id}`;
    if (ggtt) return this.memory.ggttRead(at, n, who);
    if (c.hw.space === null)
      return void this.m.fail(
        `${who} reads ${hex(at)} of its own addresses, and has none`,
      );
    const r = this.memory.spaceRead(c.hw.space, at, n, who);
    if (r.bad === undefined) return r.bytes;
    return void this.lost(e, c, "a read", r.bad);
  }
  static bytes(...words) {
    return new Uint8Array(Uint32Array.from(words).buffer);
  }

  // ------------------------------------------------- registers, by commands

  /** Whether a program's batch may write that one: RING_FORCE_TO_NONPRIV, its general registers, its predicate. */
  allowed(e, at) {
    const { base } = e.info;
    if (at >= base + 0x600 && at < base + 0x680) return true;
    for (let i = 0; i < 12; i++) {
      const v = this.card.peek(base + 0x4d0 + i * 4);
      if (v !== 0 && at === (v & 0x3fffffc)) return field(v, 29, 28) !== 1;
    }
    return false;
  }
  readRegister(e, c, at) {
    const { base } = e.info;
    const off = at - base;
    if (off === 0x3a8) return this.clock(c) % TWO_32;
    if (off === 0x3ac) return Math.floor(this.clock(c) / TWO_32);
    if (off === 0x358) return this.card.timestamp() % TWO_32;
    if (off === 0x35c) return Math.floor(this.card.timestamp() / TWO_32);
    if (at === 0x6210) {
      // Steered (:133 of xe_gt_regs.h): the engine has a selector of its own for reads.
      const s = c.hw.regs.get(base + 0xcc) ?? 0;
      const to = `${field(s, 29, 23)},${field(s, 22, 16)}`;
      if (
        (s & bit(30)) === 0 ||
        !this.card.copies({ steered: "core" }).includes(to)
      )
        this.m.fail(
          `${e.name}, context ${c.id}: FF_MODE is read from copy ${to} (${hex(s)}), which isn't there`,
        );
      return c.hw.regs.get(at) ?? 0x02010003;
    }
    if (WRITABLE.has(at) || (off >= 0x600 && off < 0x680) || off === 0x580)
      return c.hw.regs.get(at) ?? 0;
    this.m.fail(
      `${e.name}, context ${c.id}: a command reads register ${hex(at)}, which isn't known here`,
    );
    return 0;
  }
  writeRegister(e, c, at, v) {
    const { base, gucClass } = e.info;
    const off = at - base;
    const who = `${e.name}, context ${c.id}`;
    if (c.hw.batch !== null && !c.hw.batch.privileged && !this.allowed(e, at))
      return this.m.fail(
        `${who}: a program's batch writes register ${hex(at)}, which it may not`,
      );
    const own = (off >= 0x600 && off < 0x680) || off === 0xcc || off === 0x580;
    if (!own && !(WRITABLE.has(at) && gucClass === 0))
      return this.m.fail(
        `${who}: ${hex(v)} is written to register ${hex(at)}, which Linux doesn't`,
      );
    if (off === 0x580 || WRITABLE.get(at)) {
      if (v >>> 16 === 0)
        return this.m.fail(
          `${who}: ${hex(v)} to ${hex(at)}, which is masked: nothing changes`,
        );
      const old = c.hw.regs.get(at) ?? 0;
      v = ((old & ~(v >>> 16)) | (v & (v >>> 16))) & 0xffff;
    }
    if (v === 0 && own) c.hw.regs.delete(at);
    else c.hw.regs.set(at, v >>> 0);
  }
  /** What a render context hasn't got of Linux's workarounds and first state. */
  notBegun(c) {
    const out = [];
    for (const [at, bits] of CONTEXT_SETUP)
      if (((c.hw.regs.get(at) ?? 0) & bits) >>> 0 !== bits)
        out.push(`${hex(at)} is ${hex(c.hw.regs.get(at) ?? 0)}`);
    for (const s of STATE_COMMANDS.keys())
      if (!c.hw.states.has(s)) out.push(`no ${hex(s)}`);
    return out;
  }

  // ------------------------------------------------------------- MI commands

  /** instructions/xe_mi_commands.h. What it took, ms; "again": it waits; null: it ends there. */
  mi(e, c, op, w) {
    const { hw } = c;
    const { base, gucClass } = e.info;
    const at = (lo, hi) => whole(lo - (lo % 4), hi);
    const own = (i) => ((w[0] & bit(i)) !== 0 ? base : 0);
    switch (op) {
      case 0x00: // NOOP
      case 0x05: // ARB_CHECK
        return COMMAND_MS;
      case 0x02:
        this.card.raise(e.name, 1);
        return COMMAND_MS;
      case 0x08:
        hw.arbitrates = (w[0] & 1) !== 0;
        return COMMAND_MS;
      case 0x0a: {
        const b = hw.batch;
        if (b === null)
          return this.unknown(e, c, w[0], "which ends a batch in the ring");
        // It has read on.
        for (let a = b.at; a < b.at + PREFETCH; a += PREFETCH / 2)
          if (b.space === null) {
            if (
              this.memory.ggtt(
                Math.floor((a + PREFETCH / 2 - 1) / PAGE),
                e.name,
              ) === null
            )
              this.m.fail(
                `${e.name}, context ${c.id}: less than ${PREFETCH} bytes are mapped after its batch's end`,
              );
          } else if (
            this.memory.translate(b.space, a + PREFETCH / 2 - 1, e.name) ===
            null
          )
            this.m.fail(
              `${e.name}, context ${c.id}: less than ${PREFETCH} bytes are mapped after its batch's end`,
            );
        hw.batch = hw.returnTo;
        hw.returnTo = null;
        return COMMAND_MS;
      }
      case 0x31: {
        if (w.length !== 3)
          return this.unknown(e, c, w[0], `with ${w.length} words`);
        const mine = (w[0] & bit(8)) !== 0;
        if (hw.batch !== null && !hw.batch.privileged && !mine)
          return this.unknown(
            e,
            c,
            w[0],
            "with which a program's batch goes to the GGTT",
          );
        if (mine && hw.space === null)
          return this.unknown(e, c, w[0], "and it has no space of its own");
        // Bit 47 goes on to the top, as Mesa has it, and so Linux.
        if (w[2] >>> 16 !== ((w[2] >>> 15) & 1 ? 0xffff : 0))
          return this.unknown(e, c, w[0], `to ${hex(w[2])}:${hex(w[1])}`);
        // (A batch that starts another doesn't come back: no second level here.)
        hw.batch = {
          at: at(w[1], w[2] & 0xffff),
          space: mine ? hw.space : null,
          privileged: !mine,
        };
        e.jobs++;
        if (mine && gucClass === 0 && !hw.begunRight) {
          const left = this.notBegun(c);
          if (left.length > 0)
            this.m.fail(
              `${e.name}, context ${c.id} runs a program's batch, and didn't begin as Linux's do: ${left.slice(0, 5).join(", ")}`,
            );
          hw.begunRight = true;
        }
        return COMMAND_MS;
      }
      case 0x20: {
        // SDI: 21 pairs of words, 22 the GGTT.
        const ok = this.store(
          e,
          c,
          (w[0] & bit(22)) !== 0,
          at(w[1], w[2]),
          Engines.bytes(...w.slice(3)),
        );
        return ok ? COMMAND_MS : null;
      }
      case 0x22:
        if (w.length % 2 !== 1)
          return this.unknown(e, c, w[0], `with ${w.length} words`);
        for (let i = 1; i < w.length; i += 2)
          this.writeRegister(e, c, w[i] + own(19), w[i + 1]);
        return COMMAND_MS;
      case 0x24: {
        const v = this.readRegister(e, c, w[1] + own(19));
        return this.store(
          e,
          c,
          (w[0] & bit(22)) !== 0,
          at(w[2], w[3]),
          Engines.bytes(v),
        )
          ? COMMAND_MS
          : null;
      }
      case 0x29: {
        const b = this.fetch(e, c, (w[0] & bit(22)) !== 0, at(w[2], w[3]), 4);
        if (!b) return null;
        this.writeRegister(e, c, w[1] + own(19), new Uint32Array(b.buffer)[0]);
        return COMMAND_MS;
      }
      case 0x2a:
        // LRR: 18 the source, 19 the destination is the engine's.
        this.writeRegister(
          e,
          c,
          w[2] + own(19),
          this.readRegister(e, c, w[1] + own(18)),
        );
        return COMMAND_MS;
      case 0x2e: {
        const b = this.fetch(e, c, (w[0] & bit(22)) !== 0, at(w[3], w[4]), 4);
        return b && this.store(e, c, (w[0] & bit(21)) !== 0, at(w[1], w[2]), b)
          ? COMMAND_MS
          : null;
      }
      case 0x26: {
        if (gucClass !== 3)
          return this.unknown(e, c, w[0], "a copy engine's (MI_FLUSH_DW)");
        if (w[0] & bit(18) && hw.space !== null)
          this.memory.forget(hw.space.asid);
        this.memory.writeBack();
        if (w[0] & bit(14)) {
          const index = (w[0] & bit(21)) !== 0;
          const to = index ? c.at + (w[1] & 0xff8) : at(w[1] & ~7, w[2]);
          if (
            !this.store(
              e,
              c,
              index || (w[1] & 4) !== 0,
              to,
              Engines.bytes(...w.slice(3)),
            )
          )
            return null;
        }
        return COMMAND_MS;
      }
      case 0x1c: {
        // SEMAPHORE_WAIT: the memory's word against the command's.
        const b = this.fetch(e, c, (w[0] & bit(22)) !== 0, at(w[2], w[3]), 4);
        if (!b) return null;
        const is = new Uint32Array(b.buffer)[0];
        const [s] = [w[1]];
        const met = [is > s, is >= s, is < s, is <= s, is === s, is !== s][
          field(w[0], 14, 12)
        ];
        if (met) return COMMAND_MS;
        // It's looked at again: the command isn't done.
        if (hw.batch === null)
          hw.head = (hw.head - w.length * 4 + hw.ring.size) % hw.ring.size;
        else hw.batch.at -= w.length * 4;
        return "again";
      }
      case 0x1a:
        return this.math(e, c, w.slice(1));
      default:
        return this.unknown(e, c, w[0]);
    }
  }
  /** instructions/xe_alu_commands.h: 64-bit arithmetic on the 16 general registers. */
  math(e, c, list) {
    const { base } = e.info;
    const { regs } = c.hw;
    const u64 = (v) => BigInt.asUintN(64, v);
    const get = (r) =>
      BigInt(regs.get(base + 0x600 + r * 8) ?? 0) +
      (BigInt(regs.get(base + 0x604 + r * 8) ?? 0) << 32n);
    let [a, b, accumulator, carry] = [0n, 0n, 0n, 0n];
    for (const i of list) {
      const [op, one, two] = [
        field(i, 31, 20),
        field(i, 19, 10),
        field(i, 9, 0),
      ];
      const load = (v) => {
        if (one === 0x20) a = u64(v);
        else if (one === 0x21) b = u64(v);
        else this.m.fail(`${e.name}: MI_MATH loads into ${hex(one)}`);
      };
      const result = (v) => {
        accumulator = u64(v);
        carry = v >> 64n !== 0n ? ~0n : 0n;
      };
      if (op === 0x080) load(get(two));
      else if (op === 0x480) load(~get(two));
      else if (op === 0x081) load(0n);
      else if (op === 0x481) load(~0n);
      else if (op === 0x100) result(a + b);
      else if (op === 0x101) result(a - b);
      else if (op === 0x102) result(a & b);
      else if (op === 0x103) result(a | b);
      else if (op === 0x104) result(a ^ b);
      else if (op === 0x180 || op === 0x580) {
        const from = {
          0x31: accumulator,
          0x32: accumulator === 0n ? ~0n : 0n,
          0x33: carry,
        }[two];
        if (from === undefined || one > 15)
          this.m.fail(`${e.name}: MI_MATH stores ${hex(two)} in ${hex(one)}`);
        const v = u64(op === 0x580 ? ~(from ?? 0n) : (from ?? 0n));
        regs.set(base + 0x600 + one * 8, Number(v & 0xffffffffn));
        regs.set(base + 0x604 + one * 8, Number(v >> 32n));
      } else if (op !== 0) this.m.fail(`${e.name}: MI_MATH has ${hex(i, 8)}`);
    }
    return COMMAND_MS;
  }

  // ------------------------------------------------------------ PIPE_CONTROL, states

  pipe(e, c, w) {
    const { gucClass } = e.info;
    const what = w[0] >>> 16;
    // (Where memory's fences are: Mesa's drivers tell the copy engine, too.)
    if (gucClass === 3 && what === 0x6109 && w.length === 3)
      return this.fetch(e, c, false, whole(w[1], w[2]), PAGE)
        ? COMMAND_MS
        : null;
    if (gucClass === 3)
      return this.unknown(e, c, w[0], "which a copy engine hasn't got");
    if (what === 0x7a00) {
      if (w.length !== 6)
        return this.unknown(e, c, w[0], `with ${w.length} words`);
      const flags = w[1];
      if (gucClass === 4 && (flags & ONLY_3D) !== 0)
        this.m.fail(
          `${e.name}, context ${c.id}: PIPE_CONTROL ${hex(flags)} has flags that need a 3D pipeline (${hex(flags & ONLY_3D)})`,
        );
      // (What a program draws may only invalidate what's read: Mesa's do.)
      const reads = [2, 3, 4, 10, 11, 18].reduce((v, n) => v + bit(n), 0);
      const only = this.draws !== null && c.hw.batch !== null;
      if ((flags & bit(20)) === 0 && !(only && (flags & ~reads) === 0))
        this.m.fail(
          `${e.name}, context ${c.id}: PIPE_CONTROL ${hex(flags)} without a CS stall`,
        );
      if (flags & bit(18) && c.hw.space !== null)
        this.memory.forget(c.hw.space.asid);
      // (12, 0, 5 and 28: what was drawn, and written, goes out.)
      if ((flags & (bit(12) + bit(5) + bit(28) + bit(7))) !== 0)
        this.memory.writeBack();
      const post = field(flags, 15, 14);
      if (post === 1) {
        const index = (flags & bit(21)) !== 0;
        const to = index ? c.at + (w[2] & 0xff8) : whole(w[2], w[3]);
        if (to % 8 !== 0)
          this.m.fail(
            `${e.name}, context ${c.id}: PIPE_CONTROL writes to ${hex(to)}`,
          );
        if (
          !this.store(
            e,
            c,
            index || (flags & bit(24)) !== 0,
            to,
            Engines.bytes(w[4], w[5]),
          )
        )
          return null;
      } else if (post === 3) {
        // (The timestamp.)
        const now = this.card.timestamp();
        const words = Engines.bytes(now % 2 ** 32, Math.floor(now / 2 ** 32));
        const own = (flags & bit(24)) === 0;
        if (!this.store(e, c, !own, whole(w[2], w[3]), words)) return null;
      } else if (post !== 0)
        return this.unknown(e, c, w[0], `with a post-sync operation ${post}`);
      return COMMAND_MS;
    }
    if (this.draws !== null && gucClass === 0 && c.hw.batch !== null) {
      // ("hang": it never ends.)
      if (what !== 0x7b00 || this.draws(c.hw.space, w) !== "hang")
        return COMMAND_MS;
      c.hw.stuck = true;
      return null;
    }
    const length = STATE_COMMANDS.get(what);
    if (length === undefined || gucClass !== 0)
      return this.unknown(e, c, w[0], "drawing and computing aren't simulated");
    if (w.length !== length)
      return this.unknown(e, c, w[0], `with ${w.length} words: ${length}`);
    c.hw.states.add(what);
    return COMMAND_MS;
  }

  // -------------------------------------------------------------- copies

  /** MEM_COPY and MEM_SET: xe/xe_migrate.c:778 and :1493, instructions/xe_gpu_commands.h. */
  blit(e, c, w) {
    if (e.info.gucClass !== 3)
      return this.unknown(e, c, w[0], "a copy engine's");
    const op = field(w[0], 28, 22);
    const pages = (w[0] & bit(19)) !== 0;
    const rows = (w[0] & bit(17)) !== 0;
    if (op === 0x5a) {
      if (
        w.length !== 10 ||
        (w[0] & 0x3fff00) - (pages ? bit(19) : 0) - (rows ? bit(17) : 0) !== 0
      )
        return this.unknown(e, c, w[0], `a MEM_COPY with ${w.length} words`);
      if (w[9] !== 0x30000018)
        this.m.fail(
          `${e.name}, context ${c.id}: MEM_COPY's MOCS is ${hex(w[9])}: Linux's is uncached, 3 and 3`,
        );
      for (const v of w.slice(1, 5))
        if (v > 0xffff)
          return this.unknown(e, c, w[0], `a MEM_COPY with a field of ${v}`);
      const [from, to] = [whole(w[5], w[6]), whole(w[7], w[8])];
      const width = (w[1] + 1) * (pages ? 256 : 1);
      if (pages && (from % 256 !== 0 || to % 256 !== 0))
        return this.unknown(
          e,
          c,
          w[0],
          "by pages of 256 bytes, and not from one",
        );
      const height = rows ? w[2] + 1 : 1;
      // (Linux has equal ones only, so whose is whose is a guess: Card's option swapStrides.)
      const strides = [w[3] + 1, w[4] + 1];
      if (this.card.swapStrides) strides.reverse();
      if (rows && (width > strides[0] || width > strides[1]))
        return this.unknown(e, c, w[0], "whose rows overlap");
      return this.move(
        e,
        c,
        width,
        height,
        (y) => from + y * strides[0],
        (y) => to + y * strides[1],
      );
    }
    if (op === 0x5b) {
      if (w.length !== 7 || pages)
        return this.unknown(e, c, w[0], `a MEM_SET with ${w.length} words`);
      if ((w[6] & 0xffffff) !== 0x18)
        this.m.fail(
          `${e.name}, context ${c.id}: MEM_SET's MOCS is ${hex(w[6] & 0xffffff)}: 3 is uncached`,
        );
      const [width, height, stride] = [w[1] + 1, rows ? w[2] + 1 : 1, w[3] + 1];
      const to = whole(w[4], w[5]);
      if (width > 0x40000 || height > 0x10000 || (rows && width > stride))
        return this.unknown(e, c, w[0], "whose size makes no sense");
      const row = new Uint8Array(width).fill(w[6] >>> 24);
      return this.move(
        e,
        c,
        width,
        height,
        () => row,
        (y) => to + y * stride,
      );
    }
    if (isCopy(w[0])) return this.copyTexels(e, c, w);
    return this.unknown(e, c, w[0]);
  }
  /** XY_BLOCK_COPY_BLT, which programs' batches have: between tiles and rows, as Mesa has it (../xe2/state/tiles.mjs). */
  copyTexels(e, c, w) {
    let copy;
    try {
      copy = copyOf(w);
    } catch (error) {
      return this.unknown(e, c, w[0], error.message);
    }
    const { from, to, wide, high, bytes } = copy;
    const all = [from, to].map((p) =>
      this.fetch(e, c, false, p.address, p.size),
    );
    if (!all[0] || !all[1]) return null;
    const is = Uint8Array.from(all[1]);
    carry(copy, all[0], is);
    // (Of the other pages nothing is written.)
    for (let at = 0; at < is.length; at += PAGE) {
      const [a, b] = [all[1], is].map((x) => x.subarray(at, at + PAGE));
      if (
        Buffer.compare(a, b) !== 0 &&
        !this.store(e, c, false, to.address + at, b)
      )
        return null;
    }
    return COMMAND_MS + (wide * high * bytes) / BYTES_A_MS;
  }
  move(e, c, width, height, from, to) {
    const size = width * height;
    if (size > 64 * 1024 * 1024)
      this.m.fail(`${e.name}, context ${c.id}: one command for ${size} bytes`);
    for (let y = 0; y < height; y++) {
      const source = from(y);
      let bytes =
        source instanceof Uint8Array
          ? source
          : this.fetch(e, c, false, source, width);
      if (!bytes) return null;
      if (this.card.faults.badCopy && y === height - 1) {
        bytes = bytes.slice();
        bytes[width - 1] ^= 1;
      }
      if (!this.store(e, c, false, to(y), bytes)) return null;
    }
    return COMMAND_MS + size / BYTES_A_MS;
  }
}
