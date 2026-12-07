// Resource descriptors for compile(): a ResourceTemplate's macros (IO,
// Interrupt, I2cSerialBusV2, GpioInt, PinFunction, ClockInput, ...) as
// the bytes iasl makes of them (its aslrestype*.c): what aslres.ts
// writes, the other way.
import { type Pos, type Term, fail } from "./aslparse.js";
import { type U64, ZERO } from "./u64.js";

type Bytes = number[];

/** What the compiler gives the macros: constants' values. */
export type ResourceContext = {
  number(
    t: Term | null,
    what: string,
    max: number,
    limit?: [number, string],
  ): number;
  constant(t: Term): U64 | null;
  /** Whether to make iasl's checks of descriptors' values. */
  check?: boolean;
  /** Gives iasl's warning. */
  warning?(at: Pos, id: number, reason: string): void;
};

const lower = (s: string): string => s.toLowerCase();

/** Appends `more` to `out` (not by push's spread, which a large table overflows the stack with). */
function append(out: number[], more: ArrayLike<number>): void {
  for (let i = 0; i < more.length; i++) out.push(more[i]);
}

// ASL's keywords, by their bits' value.
const CONSUME = ["resourceproducer", "resourceconsumer"];
const DEC = ["posdecode", "subdecode"];
const MIN = ["minnotfixed", "minfixed"];
const MAX = ["maxnotfixed", "maxfixed"];
const HE = ["level", "edge"];
const LL = ["activehigh", "activelow", "activeboth"];
const SHR = ["exclusive", "shared", "exclusiveandwake", "sharedandwake"];
const IO_DECODE = ["decode10", "decode16"];
const RW = ["readonly", "readwrite"];
const MEM = ["noncacheable", "cacheable", "writecombining", "prefetchable"];
const MTP = [
  "addressrangememory",
  "addressrangereserved",
  "addressrangeacpi",
  "addressrangenvs",
];
const RNG = ["", "nonisaonlyranges", "isaonlyranges", "entirerange"];
const TTP = ["typestatic", "typetranslation"];
const TRS = ["densetranslation", "sparsetranslation"];
const TYP = ["compatibility", "typea", "typeb", "typef"];
const BM = ["notbusmaster", "busmaster"];
const SIZ = ["transfer8", "transfer8_16", "transfer16"];
const PPC = ["pulldefault", "pullup", "pulldown", "pullnone"];
const IOR = [
  "iorestrictionnone",
  "iorestrictioninputonly",
  "iorestrictionoutputonly",
  "iorestrictionnoneandpreserve",
];
const DTS = [
  "width8bit",
  "width16bit",
  "width32bit",
  "width64bit",
  "width128bit",
  "width256bit",
];
const AM = ["addressingmode7bit", "addressingmode10bit"];
const SM = ["controllerinitiated", "deviceinitiated"];
const WM = ["fourwiremode", "threewiremode"];
const CPH = ["clockphasefirst", "clockphasesecond"];
const CPO = ["clockpolaritylow", "clockpolarityhigh"];
const DP = ["polaritylow", "polarityhigh"];
const ED = ["littleendian", "bigendian"];
const BPB = [
  "databitsfive",
  "databitssix",
  "databitsseven",
  "databitseight",
  "databitsnine",
];
const SB = [
  "stopbitszero",
  "stopbitsone",
  "stopbitsoneplushalf",
  "stopbitstwo",
];
const FC = ["flowcontrolnone", "flowcontrolhardware", "flowcontrolxon"];
const PT = [
  "paritytypenone",
  "paritytypeeven",
  "paritytypeodd",
  "paritytypemark",
  "paritytypespace",
];
const CLOCK_MODE = ["fixed", "variable"];
const CLOCK_SCALE = ["hz", "khz", "mhz"];
const SPACE: Record<string, number> = {
  systemmemory: 0x00,
  systemio: 0x01,
  pci_config: 0x02,
  embeddedcontrol: 0x03,
  smbus: 0x04,
  systemcmos: 0x05,
  pcibartarget: 0x06,
  ipmi: 0x07,
  generalpurposeio: 0x08,
  genericserialbus: 0x09,
  pcc: 0x0a,
  ffixedhw: 0x7f,
};

/** Little-endian bytes, as iasl lays them out. */
class Out {
  readonly b: Bytes = [];
  u8(v: number): this {
    this.b.push(v & 0xff);
    return this;
  }
  u16(v: number): this {
    return this.u8(v).u8(v >>> 8);
  }
  u32(v: number): this {
    return this.u16(v & 0xffff).u16(v >>> 16);
  }
  u64(v: U64): this {
    return this.u32(v.lo).u32(v.hi);
  }
  bytes(v: ArrayLike<number>): this {
    for (let i = 0; i < v.length; i++) this.b.push(v[i]);
    return this;
  }
}

/** A large descriptor's length, set now that its bytes are all there. */
function sized(b: Bytes): Bytes {
  b[1] = (b.length - 3) & 0xff;
  b[2] = (b.length - 3) >> 8;
  return b;
}

/** One macro's arguments, read in order. */
class Args {
  constructor(
    private readonly t: Extract<Term, { k: "call" }>,
    private readonly ctx: ResourceContext,
  ) {}

  private get a(): (Term | null)[] {
    return this.t.args ?? [];
  }

  get at(): Pos {
    return this.t.at;
  }

  /** Whether iasl's checks are made. */
  get checking(): boolean {
    return this.ctx.check === true;
  }

  arg(i: number): Term | null {
    return this.a[i] ?? null;
  }

  /** A keyword of `words`, as its index; `fallback` if it's left out (-1: it can't be). */
  key(i: number, words: string[], fallback: number, what: string): number {
    const x = this.arg(i);
    if (x === null) {
      if (fallback < 0) return fail(this.at, `${this.t.name} needs ${what}`);
      return fallback;
    }
    const k = x.k === "id" ? words.indexOf(lower(x.name)) : -1;
    if (k < 0 || words[k] === "") return fail(x.at, `${what} expected`);
    return k;
  }

  /** An integer of at most `max` (and `limit`'s, if given); `fallback` if it's left out (-1: it can't be). */
  num(
    i: number,
    max: number,
    fallback: number,
    what: string,
    limit?: [number, string],
  ): number {
    const x = this.arg(i);
    if (x === null) {
      if (fallback < 0) return fail(this.at, `${this.t.name} needs ${what}`);
      return fallback;
    }
    return this.ctx.number(x, what, max, limit);
  }

  /** A QWord. */
  wide(i: number, what: string): U64 {
    const x = this.arg(i);
    if (x === null) return fail(this.at, `${this.t.name} needs ${what}`);
    const v = this.ctx.constant(x);
    if (v === null) return fail(x.at, `${what}: a constant expected`);
    return v;
  }

  /** A string's bytes; null if it's left out and may be. */
  str(i: number, optional: boolean, what: string): Bytes | null {
    const x = this.arg(i);
    if (x === null) {
      if (optional) return null;
      return fail(this.at, `${this.t.name} needs ${what}`);
    }
    if (x.k !== "str") return fail(x.at, `${what}: a string expected`);
    return x.v;
  }

  /** The vendor data: RawDataBuffer (n) {...} or Buffer () {...}; nothing if left out. */
  vendor(i: number): Bytes {
    const x = this.arg(i);
    if (x === null) return [];
    if (x.k !== "call" || !["rawdatabuffer", "buffer"].includes(lower(x.name)))
      return fail(x.at, "vendor data: a RawDataBuffer expected");
    return this.byteList(x.body ?? [], 0xff);
  }

  /** The list in braces: integers of at most `max` (and `limit`'s, if given). */
  byteList(
    list: (Term | null)[],
    max: number,
    limit?: [number, string],
  ): Bytes {
    return list.map((x) => {
      if (x === null) return fail(this.at, "an empty item in a list");
      return this.ctx.number(x, "a list's item", max, limit);
    });
  }

  list(max: number, limit?: [number, string]): number[] {
    return this.byteList(this.t.body ?? [], max, limit);
  }

  /** A pin list: a DWordList, of which iasl keeps 16 bits, with no pin twice, and one at least. */
  pins(): number[] {
    const xs = this.distinct(0xffffffff);
    if (xs.length === 0) fail(this.at, TOO_FEW_INTERRUPTS);
    return xs.map((x) => x & 0xffff);
  }

  /** A list that may not have a value twice (iasl's RsCheckListForDuplicates: the later is the error). */
  distinct(max: number, limit?: [number, string]): number[] {
    const xs = this.list(max, limit);
    const body = (this.t.body ?? []).filter((x): x is Term => x !== null);
    if (this.ctx.check === true)
      for (let i = 1; i < xs.length; i++)
        if (xs.indexOf(xs[i]) < i) fail(body[i].at, "Duplicate value in list");
    return xs;
  }
}

const IRQ_NUMBER: [number, string] = [
  15,
  "Invalid interrupt number (must be 0-15)",
];
const TOO_FEW_INTERRUPTS = "Too few interrupts (1 minimum required)";

/** A string and its NUL. */
const cstr = (s: Bytes): Bytes => [...s, 0];

function mask(items: number[], bits: number, at: Pos): number {
  let m = 0;
  for (const i of items) {
    if (i >= bits) fail(at, `${i} is past the mask's ${bits} bits`);
    m |= 1 << i;
  }
  return m >>> 0;
}

/** An optional ResourceSourceIndex and ResourceSource (address descriptors and Interrupt). */
function source(
  a: Args,
  indexAt: number,
  sourceAt: number,
  interrupt = false,
): Bytes {
  const index = a.arg(indexAt);
  const s = a.str(sourceAt, true, "the resource source");
  // A source needs its index: an empty one too, Interrupt's.
  if (a.checking && index === null && s !== null && (interrupt || s.length > 0))
    fail(a.arg(sourceAt)!.at, "Missing ResourceSourceIndex (required)");
  const out: Bytes = [];
  if (index !== null || s !== null)
    out.push(a.num(indexAt, 0xff, 0, "the source index"));
  if (s !== null) append(out, cstr(s));
  return out;
}

/** Word, DWord, QWord and Extended address descriptors. */
function address(n: string, a: Args): Bytes | null {
  const m = /^(word|dword|qword|extended)(io|memory|busnumber|space)$/.exec(n);
  if (m === null) return null;
  const width = m[1];
  const kind = m[2];
  const extended = width === "extended";
  const size = width === "word" ? 2 : width === "dword" ? 4 : 8;
  if (
    (width === "word" && kind === "memory") ||
    (extended && kind === "busnumber")
  )
    return null;
  const tag = { word: 0x88, dword: 0x87, qword: 0x8a, extended: 0x8b }[width]!;
  let rtype: number;
  let consumer: number;
  let dec: number;
  let min: number;
  let max: number;
  let specific: number;
  let at: number;
  let tail: number[] = [];
  if (kind === "memory") {
    rtype = 0;
    consumer = a.key(0, CONSUME, 1, "a resource type");
    dec = a.key(1, DEC, 0, "a decode");
    min = a.key(2, MIN, 0, "MinFixed or MinNotFixed");
    max = a.key(3, MAX, 0, "MaxFixed or MaxNotFixed");
    const mem = a.key(4, MEM, 0, "a cacheability");
    const rw = a.key(5, RW, 1, "ReadWrite or ReadOnly");
    at = 6;
    tail = [extended ? 13 : 14, extended ? 14 : 15];
    const mtp = a.key(tail[0], MTP, 0, "an address range type");
    const ttp = a.key(tail[1], TTP, 0, "a translation type");
    specific = rw | (mem << 1) | (mtp << 3) | (ttp << 5);
  } else if (kind === "io") {
    rtype = 1;
    consumer = a.key(0, CONSUME, 1, "a resource type");
    min = a.key(1, MIN, 0, "MinFixed or MinNotFixed");
    max = a.key(2, MAX, 0, "MaxFixed or MaxNotFixed");
    dec = a.key(3, DEC, 0, "a decode");
    const rng = a.key(4, RNG, 3, "a range type");
    at = 5;
    const ttp = a.key(extended ? 12 : 13, TTP, 0, "a translation type");
    const trs = a.key(extended ? 13 : 14, TRS, 0, "a translation sparsity");
    specific = rng | (ttp << 4) | (trs << 5);
  } else if (kind === "busnumber") {
    rtype = 2;
    consumer = a.key(0, CONSUME, 1, "a resource type");
    min = a.key(1, MIN, 0, "MinFixed or MinNotFixed");
    max = a.key(2, MAX, 0, "MaxFixed or MaxNotFixed");
    dec = a.key(3, DEC, 0, "a decode");
    at = 4;
    specific = 0;
  } else {
    rtype = a.num(0, 0xff, -1, "the resource type");
    consumer = a.key(1, CONSUME, 1, "a resource type");
    dec = a.key(2, DEC, 0, "a decode");
    min = a.key(3, MIN, 0, "MinFixed or MinNotFixed");
    max = a.key(4, MAX, 0, "MaxFixed or MaxNotFixed");
    specific = a.num(5, 0xff, -1, "the type-specific flags");
    at = 6;
  }
  const out = new Out().u8(tag).u16(0).u8(rtype);
  out.u8(consumer | (dec << 1) | (min << 2) | (max << 3)).u8(specific);
  if (extended) out.u8(1).u8(0);
  const names = ["granularity", "minimum", "maximum", "translation", "length"];
  for (let i = 0; i < 5; i++) {
    if (size === 8) out.u64(a.wide(at + i, `the ${names[i]}`));
    else {
      const v = a.num(
        at + i,
        size === 2 ? 0xffff : 0xffffffff,
        -1,
        `the ${names[i]}`,
      );
      if (size === 2) out.u16(v);
      else out.u32(v);
    }
  }
  if (extended) {
    const attr = a.arg(at + 5);
    out.u64(
      attr === null ? ZERO : a.wide(at + 5, "the type-specific attributes"),
    );
  } else {
    out.bytes(source(a, at + 5, at + 6));
  }
  return sized(out.b);
}

function serialBus(n: string, a: Args): Bytes | null {
  const m = /^(i2c|spi|uart)serialbus(v2)?$|^(csi2bus)$/.exec(n);
  if (m === null) return null;
  const v2 = m[2] !== undefined;
  const kind = m[1] ?? "csi2";
  let type: number;
  let slave = 0;
  let specific: number;
  const data = new Out();
  let i: number;
  if (kind === "i2c") {
    type = 1;
    const address = a.num(0, 0xffff, -1, "the address");
    slave = a.key(1, SM, 0, "a mode");
    const speed = a.num(2, 0xffffffff, -1, "the speed");
    specific = a.key(3, AM, 0, "an addressing mode");
    data.u32(speed).u16(address);
    i = 4;
  } else if (kind === "spi") {
    type = 2;
    const select = a.num(0, 0xffff, -1, "the device selection");
    const dp = a.key(1, DP, 0, "a polarity");
    const wm = a.key(2, WM, 0, "a wire mode");
    const bits = a.num(3, 0xff, -1, "the data bit length");
    slave = a.key(4, SM, 0, "a mode");
    const speed = a.num(5, 0xffffffff, -1, "the speed");
    const polarity = a.key(6, CPO, -1, "a clock polarity");
    const phase = a.key(7, CPH, -1, "a clock phase");
    specific = wm | (dp << 1);
    data.u32(speed).u8(bits).u8(phase).u8(polarity).u16(select);
    i = 8;
  } else if (kind === "uart") {
    type = 3;
    const baud = a.num(0, 0xffffffff, -1, "the speed");
    const bpb = a.key(1, BPB, 3, "the bits per byte");
    const sb = a.key(2, SB, 1, "the stop bits");
    const lines = a.num(3, 0xff, -1, "the lines in use");
    const ed = a.key(4, ED, 0, "an endianness");
    const parity = a.key(5, PT, 0, "a parity");
    const fc = a.key(6, FC, 0, "a flow control");
    const rx = a.num(7, 0xffff, -1, "the receive buffer's size");
    const tx = a.num(8, 0xffff, -1, "the transmit buffer's size");
    specific = fc | (sb << 2) | (bpb << 4) | (ed << 7);
    data.u32(baud).u16(rx).u16(tx).u8(parity).u8(lines);
    i = 9;
  } else {
    type = 4;
    slave = a.key(0, SM, 0, "a mode");
    const phy = a.num(1, 3, -1, "the PHY type");
    const port = a.num(2, 0x3f, -1, "the local port");
    specific = phy | (port << 2);
    i = 3;
  }
  const src = a.str(i, false, "the resource source")!;
  const index = a.num(i + 1, 0xff, 0, "the source index");
  const consumer = a.key(i + 2, CONSUME, 1, "a resource type");
  // i + 3: the descriptor's name.
  const shared = v2
    ? a.key(i + 4, ["exclusive", "shared"], 0, "Shared or Exclusive")
    : 0;
  const vendor = a.vendor(v2 ? i + 5 : i + 4);
  const out = new Out()
    .u8(0x8e)
    .u16(0)
    .u8(v2 ? 2 : 1)
    .u8(index)
    .u8(type)
    .u8(slave | (consumer << 1) | (shared << 2))
    .u16(specific)
    .u8(1)
    .u16(data.b.length + vendor.length);
  out.bytes(data.b).bytes(vendor).bytes(cstr(src));
  return sized(out.b);
}

function gpio(n: string, a: Args): Bytes {
  const int = n === "gpioint";
  let intFlags: number;
  let config: number;
  let debounce: number;
  let drive = 0;
  let i: number;
  const pull = (k: number): number => {
    const x = a.arg(k);
    if (x !== null && x.k === "id")
      return a.key(k, PPC, -1, "a pull configuration");
    return a.num(k, 0xff, -1, "a pin configuration");
  };
  if (int) {
    const he = a.key(0, HE, -1, "Edge or Level");
    const ll = a.key(1, LL, -1, "a polarity");
    const shr = a.key(2, SHR, 0, "a sharing");
    config = pull(3);
    debounce = a.num(4, 0xffff, 0, "the debounce timeout");
    intFlags = he | (ll << 1) | (shr << 3);
    i = 5;
  } else {
    const shr = a.key(0, SHR, 0, "a sharing");
    config = pull(1);
    debounce = a.num(2, 0xffff, 0, "the debounce timeout");
    drive = a.num(3, 0xffff, 0, "the drive strength");
    const ior = a.key(4, IOR, 0, "an I/O restriction");
    intFlags = ior | (shr << 3);
    i = 5;
  }
  const src = a.str(i, false, "the resource source")!;
  const index = a.num(i + 1, 0xff, 0, "the source index");
  const consumer = a.key(i + 2, CONSUME, 1, "a resource type");
  const vendor = a.vendor(i + 4);
  const pins = a.pins();
  if (int && pins.length !== 1) fail(a.at, "GpioInt has one pin");
  const sourceAt = 23 + pins.length * 2;
  const vendorAt = sourceAt + src.length + 1;
  const out = new Out()
    .u8(0x8c)
    .u16(0)
    .u8(1)
    .u8(int ? 0 : 1)
    .u16(consumer)
    .u16(intFlags)
    .u8(config)
    .u16(drive)
    .u16(debounce)
    .u16(23)
    .u8(index)
    .u16(sourceAt)
    .u16(vendorAt)
    .u16(vendor.length);
  for (const p of pins) out.u16(p);
  out.bytes(cstr(src)).bytes(vendor);
  return sized(out.b);
}

function pinDescriptor(n: string, a: Args): Bytes | null {
  const out = new Out();
  switch (n) {
    case "pinfunction": {
      const shared = a.key(
        0,
        ["exclusive", "shared"],
        0,
        "Shared or Exclusive",
      );
      const x = a.arg(1);
      const config =
        x !== null && x.k === "id"
          ? a.key(1, PPC, -1, "a pull configuration")
          : a.num(1, 0xff, -1, "a pin configuration");
      const fn = a.num(2, 0xffff, -1, "the function number");
      const src = a.str(3, false, "the resource source")!;
      const index = a.num(4, 0xff, 0, "the source index");
      a.key(5, CONSUME, 1, "a resource type");
      const vendor = a.vendor(7);
      const pins = a.pins();
      const at = 18 + pins.length * 2;
      out
        .u8(0x8d)
        .u16(0)
        .u8(1)
        .u16(shared)
        .u8(config)
        .u16(fn)
        .u16(18)
        .u8(index);
      out
        .u16(at)
        .u16(at + src.length + 1)
        .u16(vendor.length);
      for (const p of pins) out.u16(p);
      out.bytes(cstr(src)).bytes(vendor);
      return sized(out.b);
    }
    case "pinconfig": {
      const shared = a.key(
        0,
        ["exclusive", "shared"],
        0,
        "Shared or Exclusive",
      );
      const type = a.num(1, 0xff, -1, "the configuration type");
      const value = a.num(2, 0xffffffff, -1, "the configuration value");
      const src = a.str(3, false, "the resource source")!;
      const index = a.num(4, 0xff, 0, "the source index");
      const consumer = a.key(5, CONSUME, 1, "a resource type");
      const vendor = a.vendor(7);
      const pins = a.pins();
      const at = 20 + pins.length * 2;
      out
        .u8(0x8f)
        .u16(0)
        .u8(1)
        .u16(shared | (consumer << 1))
        .u8(type)
        .u32(value)
        .u16(20)
        .u8(index);
      out
        .u16(at)
        .u16(at + src.length + 1)
        .u16(vendor.length);
      for (const p of pins) out.u16(p);
      out.bytes(cstr(src)).bytes(vendor);
      return sized(out.b);
    }
    case "pingroup": {
      const label = a.str(0, false, "the label")!;
      const consumer = a.key(1, CONSUME, 0, "a resource type");
      const vendor = a.vendor(3);
      const pins = a.pins();
      const at = 14 + pins.length * 2;
      out
        .u8(0x90)
        .u16(0)
        .u8(1)
        .u16(consumer)
        .u16(14)
        .u16(at)
        .u16(at + label.length + 1)
        .u16(vendor.length);
      for (const p of pins) out.u16(p);
      out.bytes(cstr(label)).bytes(vendor);
      return sized(out.b);
    }
    case "pingroupfunction":
    case "pingroupconfig": {
      const config = n === "pingroupconfig";
      const shared = a.key(
        0,
        ["exclusive", "shared"],
        0,
        "Shared or Exclusive",
      );
      const head = new Out();
      let i: number;
      if (config) {
        head
          .u8(a.num(1, 0xff, -1, "the configuration type"))
          .u32(a.num(2, 0xffffffff, -1, "the configuration value"));
        i = 3;
      } else {
        head.u16(a.num(1, 0xffff, -1, "the function number"));
        i = 2;
      }
      const src = a.str(i, false, "the resource source")!;
      const index = a.num(i + 1, 0xff, 0, "the source index");
      const label = a.str(i + 2, false, "the group's label")!;
      const consumer = a.key(i + 3, CONSUME, 1, "a resource type");
      const vendor = a.vendor(i + 5);
      const start = config ? 20 : 17;
      const labelAt = start + src.length + 1;
      out
        .u8(config ? 0x92 : 0x91)
        .u16(0)
        .u8(1)
        .u16(shared | (consumer << 1))
        .bytes(head.b)
        .u8(index);
      out
        .u16(start)
        .u16(labelAt)
        .u16(labelAt + label.length + 1)
        .u16(vendor.length);
      out.bytes(cstr(src)).bytes(cstr(label)).bytes(vendor);
      return sized(out.b);
    }
  }
  return null;
}

/** One resource macro's bytes. */
export function resourceDescriptor(t: Term, ctx: ResourceContext): Bytes {
  if (t.k !== "call") return fail(t.at, "a resource descriptor expected");
  const n = lower(t.name);
  const a = new Args(t, ctx);
  switch (n) {
    case "irqnoflags":
      return new Out()
        .u8(0x22)
        .u16(mask(a.distinct(0xff, IRQ_NUMBER), 16, t.at)).b;
    case "irq": {
      const he = a.key(0, HE, -1, "Edge or Level");
      const ll = a.key(
        1,
        ["activehigh", "activelow"],
        -1,
        "ActiveHigh or ActiveLow",
      );
      const shr = a.key(2, SHR, 0, "a sharing");
      return new Out()
        .u8(0x23)
        .u16(mask(a.distinct(0xff, IRQ_NUMBER), 16, t.at))
        .u8(he | (ll << 3) | (shr << 4)).b;
    }
    case "dma": {
      const typ = a.key(0, TYP, -1, "a DMA type");
      const bm = a.key(1, BM, 1, "BusMaster or NotBusMaster");
      const siz = a.key(2, SIZ, -1, "a transfer size");
      return new Out()
        .u8(0x2a)
        .u8(
          mask(
            a.distinct(0xff, [7, "Invalid DMA channel (must be 0-7)"]),
            8,
            t.at,
          ),
        )
        .u8(siz | (bm << 2) | (typ << 5)).b;
    }
    case "io":
      return new Out()
        .u8(0x47)
        .u8(a.key(0, IO_DECODE, -1, "Decode16 or Decode10"))
        .u16(a.num(1, 0xffff, -1, "the minimum"))
        .u16(a.num(2, 0xffff, -1, "the maximum"))
        .u8(a.num(3, 0xff, -1, "the alignment"))
        .u8(a.num(4, 0xff, -1, "the length")).b;
    case "fixedio":
      return new Out()
        .u8(0x4b)
        .u16(a.num(0, 0xffff, -1, "the address"))
        .u8(a.num(1, 0xff, -1, "the length")).b;
    case "fixeddma":
      return new Out()
        .u8(0x55)
        .u16(a.num(0, 0xffff, -1, "the request line"))
        .u16(a.num(1, 0xffff, -1, "the channel"))
        .u8(a.key(2, DTS, 2, "a transfer width")).b;
    case "vendorshort": {
      const data = a.list(0xff);
      if (data.length > 7) fail(t.at, "Too many vendor data bytes (7 max)");
      return new Out().u8(0x70 | data.length).bytes(data).b;
    }
    case "vendorlong": {
      const data = a.list(0xff);
      return new Out().u8(0x84).u16(data.length).bytes(data).b;
    }
    case "memory24": {
      const out = new Out()
        .u8(0x81)
        .u16(9)
        .u8(a.key(0, RW, 1, "ReadWrite or ReadOnly"));
      for (let i = 1; i <= 4; i++) out.u16(a.num(i, 0xffff, -1, "a value"));
      return out.b;
    }
    case "memory32": {
      const out = new Out()
        .u8(0x85)
        .u16(17)
        .u8(a.key(0, RW, 1, "ReadWrite or ReadOnly"));
      for (let i = 1; i <= 4; i++) out.u32(a.num(i, 0xffffffff, -1, "a value"));
      return out.b;
    }
    case "memory32fixed":
      return new Out()
        .u8(0x86)
        .u16(9)
        .u8(a.key(0, RW, 1, "ReadWrite or ReadOnly"))
        .u32(a.num(1, 0xffffffff, -1, "the base"))
        .u32(a.num(2, 0xffffffff, -1, "the length")).b;
    case "register": {
      const s = a.arg(0);
      const space =
        s !== null && s.k === "id" && SPACE[lower(s.name)] !== undefined
          ? SPACE[lower(s.name)]
          : a.num(0, 0xff, -1, "an address space");
      return new Out()
        .u8(0x82)
        .u16(12)
        .u8(space)
        .u8(a.num(1, 0xff, -1, "the bit width"))
        .u8(a.num(2, 0xff, -1, "the bit offset"))
        .u8(
          a.num(4, 0xff, 0, "the access size", [
            4,
            "Invalid AccessSize (Maximum is 4 - QWord access)",
          ]),
        )
        .u64(a.wide(3, "the address")).b;
    }
    case "interrupt": {
      const consumer = a.key(0, CONSUME, 1, "a resource type");
      const he = a.key(1, HE, -1, "Edge or Level");
      const ll = a.key(
        2,
        ["activehigh", "activelow"],
        -1,
        "ActiveHigh or ActiveLow",
      );
      const shr = a.key(3, SHR, 0, "a sharing");
      const list = a.distinct(0xffffffff);
      if (list.length === 0) fail(t.at, TOO_FEW_INTERRUPTS);
      if (list.length > 255) fail(t.at, "Too many interrupts (255 max)");
      const out = new Out()
        .u8(0x89)
        .u16(0)
        .u8(consumer | (he << 1) | (ll << 2) | (shr << 3))
        .u8(list.length);
      for (const v of list) out.u32(v);
      out.bytes(source(a, 4, 5, true));
      return sized(out.b);
    }
    case "gpioint":
    case "gpioio":
      return gpio(n, a);
    case "clockinput": {
      const numerator = a.num(0, 0xffffffff, -1, "the frequency's numerator");
      const divisor = a.num(1, 0xffff, -1, "the frequency's divisor");
      const scale = a.key(2, CLOCK_SCALE, -1, "Hz, KHz or MHz");
      const mode = a.key(3, CLOCK_MODE, -1, "Fixed or Variable");
      const src = a.str(4, true, "the resource source");
      const index = a.num(5, 0xff, 0, "the source index");
      const out = new Out()
        .u8(0x93)
        .u16(0)
        .u8(1)
        .u16(mode | (scale << 1))
        .u16(divisor)
        .u32(numerator)
        .u8(index);
      if (src !== null) out.bytes(cstr(src));
      return sized(out.b);
    }
  }
  const bytes = address(n, a) ?? serialBus(n, a) ?? pinDescriptor(n, a);
  if (bytes === null)
    return fail(t.at, `${t.name} isn't a resource descriptor`);
  return bytes;
}

/** A resource tag: its offset in its template, in bits, and its width. */
export type Tag = { bit: number; bits: number };

/** Where each macro's DescriptorName argument is. */
const NAME_ARG: Record<string, number> = {
  irqnoflags: 0,
  irq: 3,
  dma: 3,
  io: 5,
  fixedio: 2,
  fixeddma: 3,
  vendorshort: 0,
  vendorlong: 0,
  memory24: 5,
  memory32: 5,
  memory32fixed: 3,
  register: 5,
  interrupt: 6,
  wordio: 12,
  dwordio: 12,
  qwordio: 12,
  dwordmemory: 13,
  qwordmemory: 13,
  wordbusnumber: 11,
  wordspace: 13,
  dwordspace: 13,
  qwordspace: 13,
  extendedio: 11,
  extendedmemory: 12,
  extendedspace: 12,
  gpioint: 8,
  gpioio: 8,
  i2cserialbus: 7,
  i2cserialbusv2: 7,
  spiserialbus: 11,
  spiserialbusv2: 11,
  uartserialbus: 12,
  uartserialbusv2: 12,
  csi2bus: 6,
  pinfunction: 6,
  pinconfig: 6,
  pingroup: 2,
  pingroupfunction: 6,
  pingroupconfig: 7,
};

/**
 * iasl's checks of an address descriptor's values (RsSmallAddressCheck,
 * RsLargeAddressCheck), on its bytes `b`, as iasl makes them on its
 * descriptor: the first error by line, as its log is sorted.
 */
export function checkDescriptor(t: Term, b: Bytes): void {
  if (t.k !== "call") return;
  const n = lower(t.name);
  const args = t.args ?? [];
  const at = (i: number): Pos => args[i]?.at ?? t.at;
  const tagged = descriptorName(t) !== null;
  const errors: [Pos, string][] = [];
  const error = (p: Pos, m: string) => errors.push([p, m]);
  const u16 = (o: number) => b[o] | (b[o + 1] << 8);
  const u32 = (o: number) => (u16(o) + u16(o + 2) * 0x10000) >>> 0;
  if (n === "io" || n === "memory24" || n === "memory32") {
    const io = n === "io";
    const w = n === "memory32" ? 4 : 2;
    const o = io ? 2 : 4;
    const get = (i: number) =>
      io
        ? i < 2
          ? u16(o + 2 * i)
          : b[4 + i]
        : w === 2
          ? u16(o + 2 * i)
          : u32(o + 4 * i);
    // IO: min, max, alignment, length; Memory: min, max, alignment, length.
    let min = get(0);
    let max = get(1);
    let align = get(2);
    const length = get(3);
    if (min === 0 && max === 0 && length === 0) {
      if (!tagged) error(t.at, NULL_DESCRIPTOR);
    } else {
      if (!io) {
        if (min > max) error(at(1), "Address Min is greater than Address Max");
        else if (length > (max - min + 1) >>> 0)
          error(at(4), "Length is larger than Min/Max window");
        if (n === "memory24") {
          if (align === 0) align = 0x10000;
          min *= 256;
          max *= 256;
        }
      }
      if (align === 0) align = 1;
      if (min % align !== 0) error(at(1), ALIGNMENT);
      if (max % align !== 0) error(at(2), ALIGNMENT);
    }
  } else {
    const m = /^(word|dword|qword|extended)(io|memory|busnumber|space)$/.exec(
      n,
    );
    if (m === null) return;
    const size = m[1] === "word" ? 2 : m[1] === "dword" ? 4 : 8;
    const first =
      m[2] === "memory" || m[2] === "space" ? 6 : m[2] === "io" ? 5 : 4;
    const o = m[1] === "extended" ? 8 : 6;
    // Values as doubles; QWords' differences and masks by halves.
    type W = { lo: number; hi: number };
    const get = (i: number): W =>
      size === 8
        ? { lo: u32(o + 8 * i), hi: u32(o + 8 * i + 4) }
        : { lo: size === 2 ? u16(o + 2 * i) : u32(o + 4 * i), hi: 0 };
    const [gran, min, max, , length] = [0, 1, 2, 3, 4].map(get);
    const flags = b[4] & 0x0c;
    const zero = (v: W) => v.lo === 0 && v.hi === 0;
    const gt = (x: W, y: W) => x.hi > y.hi || (x.hi === y.hi && x.lo > y.lo);
    const and = (x: W, y: W) =>
      !zero({ lo: (x.lo & y.lo) >>> 0, hi: (x.hi & y.hi) >>> 0 });
    const add = (x: W, y: number): W => {
      const lo = x.lo + y;
      return { lo: lo >>> 0, hi: (x.hi + (lo > 0xffffffff ? 1 : 0)) >>> 0 };
    };
    const sub = (x: W, y: W): W => {
      const borrow = x.lo < y.lo ? 1 : 0;
      return { lo: (x.lo - y.lo) >>> 0, hi: (x.hi - y.hi - borrow) >>> 0 };
    };
    const window = add(sub(max, min), 1);
    const g = first;
    if (zero(min) && zero(max) && zero(length) && zero(gran)) {
      if (!tagged) error(t.at, NULL_DESCRIPTOR);
    } else if (gt(min, max))
      error(at(g + 1), "Address Min is greater than Address Max");
    else if (gt(length, window))
      error(at(g + 4), "Length is larger than Min/Max window");
    else if (!zero(gran) && and(add(gran, 1), gran))
      error(at(g), "Granularity must be zero or a power of two minus one");
    else if (!zero(length)) {
      if (flags === 0) {
        if (and(gran, length)) error(at(g + 4), ALIGNMENT);
      } else if (flags === 0x0c) {
        if (!zero(gran))
          error(at(g), "Granularity must be zero for fixed Min/Max");
        if (gt(length, window) || gt(window, length))
          error(at(g + 4), "Length is not equal to fixed Min/Max window");
      } else error(at(g + 4), ADDR_FLAGS);
    } else if (flags === 0x04) {
      if (and(gran, min)) error(at(g + 1), ALIGNMENT);
    } else if (flags === 0x08) {
      if (and(gran, add(max, 1))) error(at(g + 2), ALIGNMENT + " (-1)");
    } else if (flags === 0x0c) error(at(g + 4), ADDR_FLAGS);
  }
  if (errors.length === 0) return;
  let e = errors[0];
  for (const x of errors) if (x[0].line < e[0].line) e = x;
  fail(e[0], e[1]);
}

const NULL_DESCRIPTOR = "Min/Max/Length/Gran are all zero, but no resource tag";
const ALIGNMENT = "Must be a multiple of alignment/granularity value";
const ADDR_FLAGS = "Invalid combination of Length and Min/Max fixed flags";

/** A descriptor's DescriptorName, if it has one. */
export function descriptorName(t: Term): Extract<Term, { k: "id" }> | null {
  if (t.k !== "call") return null;
  const i = NAME_ARG[lower(t.name)];
  if (i === undefined) return null;
  const x = (t.args ?? [])[i] ?? null;
  return x !== null && x.k === "id" ? x : null;
}

/** A descriptor's resource tags (iasl's RsCreate*Field), by name, from its start; its bytes say where its pins are. */
export function descriptorTags(t: Term, b: Bytes): Map<string, Tag> {
  const tags = new Map<string, Tag>();
  if (t.k !== "call") return tags;
  const n = lower(t.name);
  const byte = (name: string, at: number, bits = 8) =>
    tags.set(name, { bit: at * 8, bits });
  const bit = (name: string, at: number, k: number, bits = 1) =>
    tags.set(name, { bit: at * 8 + k, bits });
  const u16 = (o: number) => b[o] | (b[o + 1] << 8);
  switch (n) {
    case "irq":
      bit("_HE_", 3, 0);
      bit("_LL_", 3, 3);
      bit("_SHR", 3, 4);
      byte("_INT", 1, 16);
      return tags;
    case "irqnoflags":
      byte("_INT", 1, 16);
      return tags;
    case "dma":
      bit("_TYP", 2, 5, 2);
      bit("_BM_", 2, 2);
      bit("_SIZ", 2, 0, 2);
      byte("_DMA", 1);
      return tags;
    case "fixeddma":
      byte("_DMA", 1, 16);
      byte("_TYP", 3, 16);
      byte("_SIZ", 5);
      return tags;
    case "fixedio":
      byte("_BAS", 1, 16);
      byte("_LEN", 3);
      return tags;
    case "io":
      bit("_DEC", 1, 0);
      byte("_MIN", 2, 16);
      byte("_MAX", 4, 16);
      byte("_ALN", 6);
      byte("_LEN", 7);
      return tags;
    case "memory24":
      bit("_RW_", 3, 0);
      byte("_MIN", 4, 16);
      byte("_MAX", 6, 16);
      byte("_ALN", 8, 16);
      byte("_LEN", 10, 16);
      return tags;
    case "memory32":
      bit("_RW_", 3, 0);
      byte("_MIN", 4, 32);
      byte("_MAX", 8, 32);
      byte("_ALN", 12, 32);
      byte("_LEN", 16, 32);
      return tags;
    case "memory32fixed":
      bit("_RW_", 3, 0);
      byte("_BAS", 4, 32);
      byte("_LEN", 8, 32);
      return tags;
    case "register":
      byte("_ASI", 3);
      byte("_RBW", 4);
      byte("_RBO", 5);
      byte("_ASZ", 6);
      byte("_ADR", 7, 64);
      return tags;
    case "interrupt":
      bit("_HE_", 3, 1);
      bit("_LL_", 3, 2);
      bit("_SHR", 3, 3);
      byte("_INT", 5, 32);
      return tags;
    case "gpioint":
      bit("_MOD", 7, 0);
      bit("_POL", 7, 1, 2);
      bit("_SHR", 7, 3, 2);
      byte("_PPI", 9);
      byte("_DBT", 12, 16);
      byte("_PIN", u16(14), 16);
      return tags;
    case "gpioio":
      bit("_SHR", 7, 3);
      byte("_PPI", 9);
      byte("_DBT", 12, 16);
      byte("_DRS", 10, 16);
      bit("_IOR", 7, 0, 2);
      byte("_PIN", u16(14), 16);
      return tags;
    case "pinfunction":
      bit("_SHR", 4, 0);
      byte("_PPI", 6);
      byte("_FUN", 7, 16);
      byte("_PIN", u16(9), 16);
      return tags;
    case "pinconfig":
      bit("_SHR", 4, 0);
      byte("_TYP", 6);
      byte("_VAL", 7, 32);
      byte("_PIN", u16(11), 16);
      return tags;
    case "pingroup":
      byte("_PIN", u16(6), 16);
      return tags;
    case "pingroupfunction":
      bit("_SHR", 4, 0);
      byte("_FUN", 6, 16);
      return tags;
    case "pingroupconfig":
      bit("_SHR", 4, 0);
      byte("_TYP", 6);
      byte("_VAL", 7, 32);
      return tags;
    case "clockinput":
      byte("_FQN", 8, 32);
      byte("_FQD", 6, 16);
      return tags;
  }
  const serial = /^(i2c|spi|uart)serialbus(v2)?$|^csi2bus$/.exec(n);
  if (serial !== null) {
    const kind = serial[1] ?? "csi2";
    if (kind === "i2c") {
      byte("_ADR", 16, 16);
      bit("_SLV", 6, 0);
      byte("_SPE", 12, 32);
      bit("_MOD", 7, 0);
      bit("_SHR", 6, 2);
    } else if (kind === "spi") {
      byte("_ADR", 19, 16);
      bit("_DPL", 7, 1);
      bit("_MOD", 7, 0);
      byte("_LEN", 16);
      bit("_SLV", 6, 0);
      byte("_SPE", 12, 32);
      byte("_POL", 18);
      byte("_PHA", 17);
      bit("_SHR", 6, 2);
    } else if (kind === "uart") {
      byte("_SPE", 12, 32);
      bit("_LEN", 7, 4, 3);
      bit("_STB", 7, 2, 2);
      byte("_LIN", 21);
      bit("_END", 7, 7);
      byte("_PAR", 20);
      bit("_FLC", 7, 0, 2);
      byte("_RXL", 16, 16);
      byte("_TXL", 18, 16);
      bit("_SLV", 6, 0);
      bit("_SHR", 6, 2);
    } else {
      bit("_SLV", 6, 0);
      bit("_PHY", 7, 0, 2);
      bit("_PRT", 7, 2, 6);
    }
    return tags;
  }
  const m = /^(word|dword|qword|extended)(io|memory|busnumber|space)$/.exec(n);
  if (m !== null) {
    const extended = m[1] === "extended";
    const size = m[1] === "word" ? 2 : m[1] === "dword" ? 4 : 8;
    const at = extended ? 8 : 6;
    bit("_DEC", 4, 1);
    bit("_MIF", 4, 2);
    bit("_MAF", 4, 3);
    if (m[2] === "io") {
      bit("_RNG", 5, 0, 2);
      bit("_TTP", 5, 4);
      bit("_TRS", 5, 5);
    } else if (m[2] === "memory") {
      bit("_MEM", 5, 1, 2);
      bit("_RW_", 5, 0);
      bit("_MTP", 5, 3, 2);
      bit("_TTP", 5, 5);
    }
    ["_GRA", "_MIN", "_MAX", "_TRA", "_LEN"].forEach((name, i) =>
      byte(name, at + i * size, size * 8),
    );
    if (extended) byte("_ATT", at + 5 * 8, 64);
  }
  return tags;
}
