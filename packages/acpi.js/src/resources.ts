// ACPI resource templates (ACPI 6.5, 6.4): the buffers _CRS returns, decoded
// into Resources. Small descriptors (IRQ, DMA, I/O, fixed I/O, fixed DMA)
// and large ones (24- and 32-bit memory, fixed memory, Word/DWord/QWord/
// Extended address spaces, Extended Interrupt). Generic registers, GPIO and
// serial bus connections and vendor data are skipped. A _PRS's dependent
// functions (its alternatives) are told apart by decodeResourceChoices();
// decodeResources() puts what's in them in one list.

export type Trigger = "edge" | "level";
export type Polarity = "high" | "low";

/**
 * An interrupt resource: an ISA IRQ (an IRQ descriptor; the MADT's
 * overrides may move it to another GSI), or a global system interrupt
 * (Extended Interrupt). Its fields are the resource's own, not an object's
 * in it: an object fewer each.
 */
export type Irq =
  | {
      kind: "irq";
      type: "isa";
      irq: number;
      trigger: Trigger;
      polarity: Polarity;
      shared: boolean;
    }
  | {
      kind: "irq";
      type: "gsi";
      gsi: number;
      trigger: Trigger;
      polarity: Polarity;
      shared: boolean;
    };

/**
 * One resource. Addresses and sizes are numbers (exact below 2^53). A
 * `window` range is a bridge's: what it forwards to the devices behind it,
 * not registers of its own.
 */
export type Resource =
  | {
      kind: "mem";
      base: number;
      size: number;
      prefetchable: boolean;
      window: boolean;
    }
  | { kind: "io"; base: number; size: number; window: boolean }
  | { kind: "bus"; base: number; size: number }
  | Irq
  | { kind: "dma"; channel: number };

const TWO_32 = 4294967296;

function u16(b: Uint8Array, o: number): number {
  return b[o] | (b[o + 1] << 8);
}
function u32(b: Uint8Array, o: number): number {
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}
/** A 2, 4 or 8 byte field (8: exact below 2^53, which addresses are). */
function uN(b: Uint8Array, o: number, n: number): number {
  if (n === 2) return u16(b, o);
  if (n === 4) return u32(b, o);
  return u32(b, o + 4) * TWO_32 + u32(b, o);
}

/**
 * An address space descriptor (Word, DWord, QWord: field width `w`;
 * Extended: 8, after a revision byte and a reserved byte). `d` is where the
 * resource type byte is.
 */
function addressSpace(
  b: Uint8Array,
  d: number,
  w: number,
  extended: boolean,
  sink: Sink,
): void {
  const type = b[d];
  const general = b[d + 1];
  const specific = b[d + 2];
  let f = d + 3;
  if (extended) f += 2;
  const min = uN(b, f + w, w);
  const translation = uN(b, f + 3 * w, w);
  const length = uN(b, f + 4 * w, w);
  if (length === 0) return;
  // Bit 0 of the general flags: 1 if the device consumes the range, 0 if it
  // produces it (a bridge's window). Firmware sets it inconsistently; for
  // memory and I/O ranges it's what we have.
  const window = (general & 1) === 0;
  if (type === 0) {
    sink.push({
      kind: "mem",
      base: min + translation,
      size: length,
      prefetchable: ((specific >>> 1) & 3) === 3,
      window,
    });
  } else if (type === 1) {
    sink.push({ kind: "io", base: min + translation, size: length, window });
  } else if (type === 2) {
    sink.push({ kind: "bus", base: min, size: length });
  }
}

// The shortest each descriptor that's decoded can be (what follows its tag
// and length), by its type; 0 for the types that aren't decoded. Longer
// ones are allowed: later revisions add fields at the end (an IRQ's flags,
// an address space's resource source). Arrays, not Maps: a Map's lookup
// was half of what decoding a template took.
function minLengths(entries: [number, number][], types: number): Uint8Array {
  const t = new Uint8Array(types);
  for (const [type, min] of entries) t[type] = min;
  return t;
}
const SMALL_MIN = minLengths(
  [
    [0x04, 2], // IRQ
    [0x05, 2], // DMA
    [0x08, 7], // I/O
    [0x09, 3], // fixed I/O
    [0x0a, 5], // fixed DMA
  ],
  16,
);
const LARGE_MIN = minLengths(
  [
    [0x01, 9], // 24-bit memory
    [0x05, 17], // 32-bit memory
    [0x06, 9], // 32-bit fixed memory
    [0x07, 23], // DWord address space
    [0x08, 13], // Word address space
    [0x09, 2], // Extended Interrupt
    [0x0a, 43], // QWord address space
    [0x0b, 53], // Extended address space
  ],
  128,
);

function tooShort(kind: string, type: number, len: number): never {
  throw new Error(
    `resource template: a ${kind} descriptor of type 0x${type.toString(16)} has ${len} bytes, too few`,
  );
}

/** Where walk() puts what it decodes. */
type Sink = {
  push(r: Resource): void;
  /** A dependent function starts: its priority byte, if it has one. */
  start(priority: number | null): void;
  /** The dependent functions end. */
  end(): void;
};

/**
 * The resources in a template (what _CRS returned, as bytes). Throws if a
 * descriptor runs past the end, or is too short for its type. A _PRS's
 * alternatives come out in one list: decodeResourceChoices() tells them
 * apart.
 */
export function decodeResources(b: Uint8Array): Resource[] {
  const sink = LIST;
  sink.n = 0;
  walk(b, sink);
  // A copy of their number: an array that grew as they were pushed would
  // have room for 17, at least.
  const n = sink.n;
  const out = sink.out;
  const r: Resource[] = new Array(n);
  for (let i = 0; i < n; i++) r[i] = out[i];
  return r;
}

/**
 * decodeResources()'s sink, one for all its calls (walk() calls nothing
 * else). What it holds stays until the next call overwrites it: at most a
 * template's resources (the largest yet).
 */
class ListSink implements Sink {
  readonly out: Resource[] = [];
  n = 0;
  push(r: Resource): void {
    this.out[this.n++] = r;
  }
  start(): void {}
  end(): void {}
}
const LIST = new ListSink();

/** How well a dependent function suits, by compatibility or by performance. */
export type Priority = "good" | "acceptable" | "suboptimal";

/** One of a _PRS's alternatives (a dependent function). */
export type ResourceChoice = {
  compatibility: Priority;
  performance: Priority;
  resources: Resource[];
};

/** What a _PRS offers: what every choice has, and the alternatives, one of which _SRS sets. */
export type ResourceChoices = {
  /** What's outside the dependent functions, which every choice has. */
  common: Resource[];
  /** The dependent functions, in their order: none if there are none. */
  alternatives: ResourceChoice[];
};

const PRIORITIES: Priority[] = [
  "good",
  "acceptable",
  "suboptimal",
  "acceptable",
];

/**
 * The resources in a template that may have dependent functions (what _PRS
 * returned, as bytes), each alternative apart. Throws as decodeResources()
 * does.
 */
export function decodeResourceChoices(b: Uint8Array): ResourceChoices {
  const common: Resource[] = [];
  const alternatives: ResourceChoice[] = [];
  let into = common;
  walk(b, {
    push: (r) => into.push(r),
    start(priority) {
      // Without the priority byte, both are acceptable (bits 0-1: compatibility, 2-3: performance).
      const p = priority ?? 0x05;
      const choice: ResourceChoice = {
        compatibility: PRIORITIES[p & 3],
        performance: PRIORITIES[(p >>> 2) & 3],
        resources: [],
      };
      alternatives.push(choice);
      into = choice.resources;
    },
    end() {
      into = common;
    },
  });
  return { common, alternatives };
}

/**
 * Where a template's end tag is: what ConcatenateResTemplate keeps of it.
 * An empty template has none (0). Throws if a descriptor runs past the end,
 * is of a reserved small type (0 to 3), or there's no end tag, as uACPI and
 * ACPICA refuse such a template there.
 * @internal
 */
export function resourceEnd(b: Uint8Array): number {
  // Read once: a typed array's length is slow to read.
  const end = b.length;
  let i = 0;
  while (i < end) {
    const tag = b[i];
    let next: number;
    if ((tag & 0x80) === 0) {
      const type = (tag >>> 3) & 0x0f;
      if (type === 0x0f) return i;
      if (type < 0x04) {
        throw new Error(
          `resource template: a descriptor of reserved type ${type}`,
        );
      }
      next = i + 1 + (tag & 7);
    } else {
      if (i + 3 > end) break;
      next = i + 3 + u16(b, i + 1);
    }
    if (next > end) break;
    i = next;
  }
  if (end === 0) return 0;
  throw new Error(
    i < end
      ? "resource template: a descriptor runs past the end"
      : "resource template: no end tag",
  );
}

/**
 * A template of one interrupt and an end tag: what _SRS of a PCI interrupt
 * link (PNP0C0F) is given, once one of the interrupts its _PRS offers is
 * chosen. An `isa` one is an IRQ descriptor, a `gsi` one an Extended
 * Interrupt (a consumer's), as decoded: a link is set with the kind of
 * descriptor its _PRS has. An IRQ descriptor has its flags byte always,
 * as iasl's IRQ () writes it. Neither says it can wake the system. Throws
 * a RangeError for an IRQ past 15 or a GSI past 32 bits.
 */
export function irqTemplate(irq: Irq): Uint8Array {
  const edge = irq.trigger === "edge";
  const low = irq.polarity === "low";
  if (irq.type === "isa") {
    const n = irq.irq;
    if (!Number.isInteger(n) || n < 0 || n > 15) {
      throw new RangeError(`an ISA IRQ is 0 to 15, not ${n}`);
    }
    const flags = (edge ? 1 : 0) | (low ? 8 : 0) | (irq.shared ? 0x10 : 0);
    const mask = 1 << n;
    return new Uint8Array([0x23, mask & 0xff, mask >>> 8, flags, 0x79, 0]);
  }
  const g = irq.gsi;
  if (!Number.isInteger(g) || g < 0 || g >= TWO_32) {
    throw new RangeError(`a GSI is 32 bits, not ${g}`);
  }
  const flags = 1 | (edge ? 2 : 0) | (low ? 4 : 0) | (irq.shared ? 8 : 0);
  return new Uint8Array([
    0x89,
    6,
    0,
    flags,
    1,
    g & 0xff,
    (g >>> 8) & 0xff,
    (g >>> 16) & 0xff,
    g >>> 24,
    0x79,
    0,
  ]);
}

/** Decodes a template's descriptors into `sink`, up to its end tag. */
function walk(b: Uint8Array, sink: Sink): void {
  // Read once: a typed array's length is slow to read.
  const end = b.length;
  let i = 0;
  while (i < end) {
    const tag = b[i];
    if ((tag & 0x80) === 0) {
      // Small: type in bits 3-6, length in bits 0-2.
      const type = (tag >>> 3) & 0x0f;
      const len = tag & 7;
      const d = i + 1;
      if (d + len > end) {
        throw new Error("resource template: a descriptor runs past the end");
      }
      if (len < SMALL_MIN[type]) tooShort("small", type, len);
      switch (type) {
        case 0x04: {
          // IRQ: a mask of ISA IRQs, then (optional) flags. Without them:
          // edge-triggered, active high, exclusive.
          const mask = u16(b, d);
          const flags = len >= 3 ? b[d + 2] : 1;
          // Its set bits only, lowest first: there's usually one.
          for (let m = mask; m !== 0; m &= m - 1) {
            const n = 31 - Math.clz32(m & -m);
            sink.push({
              kind: "irq",
              type: "isa",
              irq: n,
              trigger: flags & 1 ? "edge" : "level",
              polarity: flags & 8 ? "low" : "high",
              shared: (flags & 0x10) !== 0,
            });
          }
          break;
        }
        case 0x05:
          for (let n = 0; n < 8; n++) {
            if (b[d] & (1 << n)) sink.push({ kind: "dma", channel: n });
          }
          break;
        case 0x08: {
          // I/O: decode, min, max, alignment, length. A _CRS has min = max.
          const length = b[d + 6];
          if (length) {
            sink.push({
              kind: "io",
              base: u16(b, d + 1),
              size: length,
              window: false,
            });
          }
          break;
        }
        case 0x09: {
          // Fixed I/O: a 10-bit address and a length.
          const length = b[d + 2];
          if (length) {
            sink.push({
              kind: "io",
              base: u16(b, d) & 0x3ff,
              size: length,
              window: false,
            });
          }
          break;
        }
        case 0x0a:
          sink.push({ kind: "dma", channel: u16(b, d + 2) });
          break;
        case 0x06:
          // Start of a dependent function, with an optional priority byte.
          sink.start(len >= 1 ? b[d] : null);
          break;
        case 0x07:
          sink.end(); // end of the dependent functions
          break;
        case 0x0f:
          return; // end tag
        default:
          break; // vendor data
      }
      i = d + len;
      continue;
    }
    // Large: type in bits 0-6, then a 16-bit length.
    if (i + 3 > end) {
      throw new Error("resource template: a descriptor runs past the end");
    }
    const type = tag & 0x7f;
    const len = u16(b, i + 1);
    const d = i + 3;
    if (d + len > end) {
      throw new Error("resource template: a descriptor runs past the end");
    }
    if (len < LARGE_MIN[type]) tooShort("large", type, len);
    switch (type) {
      case 0x01: {
        // 24-bit memory: info, min, max, alignment, length, in 256-byte units.
        const length = u16(b, d + 7) * 256;
        if (length) {
          sink.push({
            kind: "mem",
            base: u16(b, d + 1) * 256,
            size: length,
            prefetchable: false,
            window: false,
          });
        }
        break;
      }
      case 0x05: {
        // 32-bit memory: info, min, max, alignment, length.
        const length = u32(b, d + 13);
        if (length) {
          sink.push({
            kind: "mem",
            base: u32(b, d + 1),
            size: length,
            prefetchable: false,
            window: false,
          });
        }
        break;
      }
      case 0x06: {
        // 32-bit fixed memory: info, base, length.
        const length = u32(b, d + 5);
        if (length) {
          sink.push({
            kind: "mem",
            base: u32(b, d + 1),
            size: length,
            prefetchable: false,
            window: false,
          });
        }
        break;
      }
      case 0x07:
        addressSpace(b, d, 4, false, sink);
        break;
      case 0x08:
        addressSpace(b, d, 2, false, sink);
        break;
      case 0x0a:
        addressSpace(b, d, 8, false, sink);
        break;
      case 0x0b:
        addressSpace(b, d, 8, true, sink);
        break;
      case 0x09: {
        // Extended Interrupt: flags (consumer, edge, active low, shared, wake), a count, GSIs.
        const flags = b[d];
        const count = b[d + 1];
        for (let n = 0; n < count && d + 2 + n * 4 + 4 <= d + len; n++) {
          sink.push({
            kind: "irq",
            type: "gsi",
            gsi: u32(b, d + 2 + n * 4),
            trigger: flags & 2 ? "edge" : "level",
            polarity: flags & 4 ? "low" : "high",
            shared: (flags & 8) !== 0,
          });
        }
        break;
      }
      default:
        break; // generic register, GPIO, serial bus, vendor data, ...
    }
    i = d + len;
  }
}
