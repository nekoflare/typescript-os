// The machine around the simulated card (card.mjs): its clock, its memory,
// what of the kernel is below the driver, and the event loop of the driver's
// agent. Time is virtual, in milliseconds: every access of a register takes
// some, so a driver that spins gets on; the rest passes in pass(), when
// nothing is left to do.

export const PAGE = 4096;
const TWO_32 = 4294967296;
/** Where the machine's memory that devices are given is. */
export const RAM = 0x140000000;
const RAM_SIZE = 1024 * 1024 * 1024;
/** What an access of a register takes, in ms: a read goes there and back, a write is only sent. */
const READ_MS = 0.001;
const WRITE_MS = 0.0001;

const settle = () => new Promise((r) => setImmediate(r));
export const hex = (v, n = 0) => v.toString(16).padStart(n, "0");

export class Machine {
  constructor(o = {}) {
    this.verbose = o.verbose ?? false;
    /** Boot options (bootOption). */
    this.options = o.options ?? {};
    /** What drivers asked for by firmware(): name to bytes. */
    this.files = o.files ?? {};
    /** Whether the log gets to the disk: driverLog's kept(). */
    this.keeps = o.keeps ?? true;
    this.now = 1000;
    this.card = null;
    /** What went wrong, for people. */
    this.wrong = [];
    this.expected = [];
    /** What went wrong and was expected to. */
    this.caught = [];
    this.printed = [];
    /** Lines of the driver's log, and how many of them were on the disk when kept() last said so. */
    this.log = [];
    this.kept = 0;
    this.events = [];
    this.order = 0;
    this.sleepers = [];
    this.timers = new Map();
    this.nextTimer = 1;
    this.ram = new Uint8Array(new ArrayBuffer(RAM_SIZE));
    this.dma = [];
    this.shared = [];
    /** Time passes while the driver has nothing to do, and not in the middle of what it does. */
    this.idle = false;
    this.nextPhys = RAM;
    /** Ranges mapPhys and deviceMemory mapped: { at, size, how }. */
    this.mapped = [];
    this.interrupts = true;
    this.offSince = 0;
    /** The longest the CPU's interrupts were off, ms. */
    this.longestOff = 0;
    /** While true, whoever sleeps does wrong (remove(), powerDown()). */
    this.mustNotWait = false;
    /** The interrupt handler, and messages that came. */
    this.handler = null;
    this.messages = 0;
    /** What the firmware read of the monitor (fbEdid), and the bootloader's screen. */
    this.firmwareEdid = o.firmwareEdid;
    this.screen = null;
    this.adapters = [];
    this.panicWrites = [];
    this.handlers = new Map();
    this.told = [];
  }

  // ------------------------------------------------------------- what's wrong

  /** Something the driver mustn't do, or the simulator can't go on with: kept, and shown at once. Whoever wanted it says so before, by expect(). */
  fail(what) {
    const i = this.expected.findIndex((e) => !e.seen && e.what.test(what));
    if (i >= 0) {
      this.expected[i].seen = true;
      this.caught.push(what);
      return;
    }
    if (this.expected.some((e) => e.any && e.what.test(what)))
      return void this.caught.push(what);
    this.wrong.push(what);
    if (this.wrong.length > 20) return;
    const from = (new Error().stack ?? "")
      .split("\n")
      .slice(2)
      .filter((l) => !/tests\/arc\/|node:internal/.test(l))
      .slice(0, 4)
      .map((l) =>
        l
          .trim()
          .replace(/file:\/\/\S*\//, "")
          .replace(/\?\d+/, ""),
      )
      .join(" < ");
    console.log(`WRONG: ${what}${from ? `\n         ${from}` : ""}`);
  }
  /** The next fail() that matches is what the case wants; with `any`, all of them (none may come, too). */
  expect(what, any = false) {
    this.expected.push({ what, any, seen: any });
  }
  /** Those that were expected and didn't come. */
  missing() {
    return this.expected.filter((e) => !e.seen).map((e) => String(e.what));
  }

  // ------------------------------------------------------------------- time

  /** `f` once `ms` went by: something of the hardware's, which may be in the middle of whatever the driver does. */
  later(ms, f) {
    const e = { at: this.now + Math.max(0, ms), n: this.order++, f };
    let i = this.events.length;
    while (i > 0 && this.events[i - 1].at > e.at) i--;
    this.events.splice(i, 0, e);
    return e;
  }
  cancel(e) {
    const i = this.events.indexOf(e);
    if (i >= 0) this.events.splice(i, 1);
  }
  advance(ms) {
    const end = this.now + ms;
    while (this.events.length > 0 && this.events[0].at <= end) {
      const e = this.events.shift();
      this.now = Math.max(this.now, e.at);
      e.f();
    }
    this.now = Math.max(this.now, end);
  }
  sleep(ms) {
    if (this.mustNotWait) this.fail("it sleeps where nobody waits for it");
    if (!this.interrupts) this.fail("it sleeps with interrupts off");
    return new Promise((done) =>
      this.sleepers.push({ at: this.now + Math.max(0, ms), done }),
    );
  }
  every(f, ms, again = true) {
    const id = this.nextTimer++;
    this.timers.set(id, {
      at: this.now + ms,
      ms: Math.max(ms, 0.01),
      f,
      again,
    });
    return id;
  }

  /** Runs what's due: interrupts, sleeps and timers. Whether there was any. */
  runDue() {
    let any = false;
    if (this.messages > 0 && this.handler !== null) {
      this.messages = 0;
      this.handler(0);
      any = true;
    }
    const due = this.sleepers.filter((s) => s.at <= this.now);
    if (due.length > 0) {
      this.sleepers = this.sleepers.filter((s) => s.at > this.now);
      for (const s of due) s.done();
      any = true;
    }
    for (const [id, t] of [...this.timers]) {
      if (t.at > this.now || !this.timers.has(id)) continue;
      if (t.again) t.at = this.now + t.ms;
      else this.timers.delete(id);
      t.f();
      any = true;
    }
    return any;
  }
  /** Lets `ms` go by, or less if `until()` holds: whether it did. */
  async pass(ms, until = () => false) {
    const end = this.now + ms;
    for (;;) {
      await settle();
      if (until()) return true;
      if (this.runDue()) continue;
      let next = this.events[0]?.at ?? Infinity;
      for (const s of this.sleepers) next = Math.min(next, s.at);
      for (const t of this.timers.values()) next = Math.min(next, t.at);
      this.idle = true;
      this.advance(Math.max(0, Math.min(next, end) - this.now));
      this.idle = false;
      if (next > end) return false;
    }
  }
  /** What `p` comes to, within `ms` (else it throws). */
  async run(p, ms = 60000) {
    let state = null;
    Promise.resolve(p).then(
      (value) => void (state = { value }),
      (error) => void (state = { error }),
    );
    if (!(await this.pass(ms, () => state !== null)))
      throw new Error(`nothing came of it in ${ms} ms`);
    if ("error" in state) throw state.error;
    return state.value;
  }
  /** `f`, which may not wait for anything but by spinning. */
  atOnce(f) {
    this.mustNotWait = true;
    try {
      return f();
    } finally {
      this.mustNotWait = false;
    }
  }

  // ----------------------------------------------------------------- memory

  /** (`shared`: a SharedArrayBuffer of its own, which other agents may have, too.) */
  dmaAlloc(bytes, below4G, shared = false) {
    const size = Math.ceil(bytes / PAGE) * PAGE;
    if (below4G) return undefined;
    // (A page between any two: what goes past its end is seen.)
    if (this.nextPhys + size + PAGE > RAM + RAM_SIZE) return undefined;
    const phys = this.nextPhys;
    this.nextPhys += size + PAGE;
    if (shared) {
      const own = new SharedArrayBuffer(size);
      this.dma.push({ phys, size, own: new Uint8Array(own) });
      return { bytes: own, phys };
    }
    this.dma.push({ phys, size });
    const at = phys - RAM;
    return { bytes: this.ram.subarray(at, at + size), phys };
  }
  /** [phys, phys + n) of what drivers were given, or null. */
  memory(phys, n) {
    const b = this.dma.find(
      (b) => phys >= b.phys && phys + n <= b.phys + b.size,
    );
    if (b === undefined) return null;
    if (b.own !== undefined)
      return b.own.subarray(phys - b.phys, phys - b.phys + n);
    return this.ram.subarray(phys - RAM, phys - RAM + n);
  }
  /** SharedArrayBuffers go from agent to agent by numbers. */
  sharedHandle(b) {
    let n = this.shared.indexOf(b);
    if (n < 0) n = this.shared.push(b) - 1;
    return n;
  }
  sharedAdopt(n) {
    return this.shared[n];
  }
  mapPhys(at, size, uncached) {
    const card = this.card;
    if (
      card !== null &&
      at < card.bar2 + card.bar2Size &&
      at + size > card.bar2
    )
      this.fail(
        `BAR 2 is mapped ${uncached ? "uncached" : "cached"} (${hex(at)}, ${size} bytes): only deviceMemory() may, a piece at a time`,
      );
    if (
      card !== null &&
      at >= card.bar0 &&
      at < card.bar0 + card.bar0Size &&
      !uncached
    )
      this.fail("BAR 0 is mapped cached");
    this.mapped.push({ at, size, how: uncached ? "uncached" : "cached" });
  }
  isMapped(at, n) {
    return this.mapped.some((m) => at >= m.at && at + n <= m.at + m.size);
  }
  /** The part of the card at that address: [bar, offset]. */
  where(at, n) {
    if (at % n !== 0) this.fail(`${hex(at)} isn't a multiple of ${n}`);
    const c = this.card;
    if (!this.isMapped(at, n)) this.fail(`${hex(at)} isn't mapped`);
    if (c !== null && at >= c.bar0 && at < c.bar0 + c.bar0Size)
      return [0, at - c.bar0];
    if (c !== null && at >= c.bar2 && at < c.bar2 + c.bar2Size)
      return [2, at - c.bar2];
    this.fail(`${hex(at)} isn't the card's`);
    return [-1, 0];
  }
  physRead(at, width) {
    this.advance(READ_MS);
    const [bar, off] = this.where(at, width / 8);
    if (bar === 0) return this.card.read(off, width);
    if (bar === 2) return this.card.memory.cpuRead(off, width);
    return 0xffffffff;
  }
  physWrite(at, width, v) {
    this.advance(WRITE_MS);
    if (!Number.isInteger(v) || v < 0 || v > 0xffffffff)
      this.fail(`${v} is written to ${hex(at)}: not an unsigned number`);
    const [bar, off] = this.where(at, width / 8);
    if (bar === 0) this.card.write(off, width, v >>> 0);
    else if (bar === 2) this.card.memory.cpuWrite(off, width, v >>> 0);
  }
  physWrite64(at, lo, hi) {
    this.advance(WRITE_MS);
    for (const v of [lo, hi])
      if (!Number.isInteger(v) || v < 0 || v > 0xffffffff)
        this.fail(
          `${v} is half of what's written to ${hex(at)}: not an unsigned number`,
        );
    const [bar, off] = this.where(at, 8);
    if (bar === 0) this.card.write64(off, lo >>> 0, hi >>> 0);
    else if (bar === 2) {
      this.card.memory.cpuWrite(off, 32, lo >>> 0);
      this.card.memory.cpuWrite(off + 4, 32, hi >>> 0);
    }
  }
  deviceMemory(at, bytes) {
    const c = this.card;
    if (at % PAGE !== 0 || bytes % PAGE !== 0 || bytes <= 0) {
      this.fail(`deviceMemory(${hex(at)}, ${bytes}): not whole pages`);
      return undefined;
    }
    if (at < c.bar2 || at + bytes > c.bar2 + c.bar2Size) {
      this.fail(`deviceMemory(${hex(at)}, ${bytes}): not in BAR 2`);
      return undefined;
    }
    if (
      !this.mapped.some(
        (m) => m.at === at && m.size >= bytes && m.how === "combined",
      )
    )
      this.mapped.push({ at, size: bytes, how: "combined" });
    return c.memory.window(at - c.bar2, bytes);
  }
  /** A fence: what was written to write-combined memory is on its way. */
  fence() {
    this.card?.memory.fence();
  }

  // --------------------------------------------------------- the CPU's own

  timeNow() {
    // (Asking takes time as well: so whoever waits by it alone gets on.)
    this.advance(0.0001);
    return this.now;
  }
  irqEnable(on) {
    if (on && !this.interrupts)
      this.longestOff = Math.max(this.longestOff, this.now - this.offSince);
    if (!on && this.interrupts) this.offSince = this.now;
    this.interrupts = on;
  }
  print(s) {
    this.printed.push(String(s));
    if (this.verbose) console.log(`${this.now.toFixed(3).padStart(10)}  ${s}`);
  }
  line(s) {
    this.log.push(s);
    this.print(s);
  }

  // ------------------------------------------------------- the panic screen

  fbPanicScreen(writes) {
    const w = writes === undefined ? [] : [...writes];
    if (w.length % 3 !== 0 || w.length > 96) {
      this.fail(
        `fbPanicScreen with ${w.length} numbers: threes, 32 of them at most`,
      );
      return false;
    }
    this.panicWrites = [];
    for (let i = 0; i < w.length; i += 3) {
      const [kind, at, v] = w.slice(i, i + 3);
      if (kind !== 0 && kind !== 1) this.fail(`fbPanicScreen: what's ${kind}?`);
      this.panicWrites.push({ kind, at, v });
    }
    return true;
  }
  /** What the kernel does when it panics: it draws (`draw`), and then those writes. */
  panic(draw = () => {}) {
    draw();
    this.fence();
    for (const { kind, at, v } of this.panicWrites) {
      if (kind === 0) this.physWrite(at, 32, v);
      else {
        const end = this.now + 10;
        while ((this.physRead(at, 32) & v) !== 0 && this.now < end);
      }
    }
  }
}

export const halves = (v) => [(v % TWO_32) >>> 0, Math.floor(v / TWO_32)];
export const whole = (lo, hi) => hi * TWO_32 + lo;
