// ACPI resource templates (ACPI 6.5, 6.4): the buffers _CRS returns, decoded
// into Resources. Small descriptors (IRQ, DMA, I/O, fixed I/O, fixed DMA)
// and large ones (24- and 32-bit memory, fixed memory, Word/DWord/QWord/
// Extended address spaces, Extended Interrupt). GPIO and serial bus
// connections are Connections, which decodeConnections() decodes; generic
// registers and vendor data are skipped. A _PRS's dependent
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

/** A GPIO pin's bias: as ACPI names it, or a vendor's value (0x80 and up). */
export type Pull = "default" | "up" | "down" | "none" | number;

/**
 * A connection to another device (ACPI 6.5, 6.4.3.8): GPIO pins of a GPIO
 * controller, or a device on a serial bus, I2C, SPI or a UART. Each names
 * its `controller` (a GPIO or bus controller's path, as the template has
 * it: maybe relative to the device). Times are in milliseconds, currents
 * in milliamperes, speeds in Hz (a UART's in bits a second). `shared`: the
 * pins or the connection are shared with other devices.
 */
export type Connection =
  | {
      kind: "gpio-int";
      controller: string;
      pins: number[];
      trigger: Trigger;
      polarity: Polarity | "both";
      shared: boolean;
      /** The interrupt can wake the system. */
      wake: boolean;
      pull: Pull;
      debounce: number;
    }
  | {
      kind: "gpio-io";
      controller: string;
      pins: number[];
      /** What the pins may be used as: "preserve" is as "none", kept as it is across a reset. */
      restriction: "none" | "input" | "output" | "preserve";
      shared: boolean;
      pull: Pull;
      driveStrength: number;
      debounce: number;
    }
  | {
      kind: "i2c";
      controller: string;
      address: number;
      tenBit: boolean;
      speed: number;
      shared: boolean;
    }
  | {
      kind: "spi";
      controller: string;
      /** Its chip select. */
      device: number;
      speed: number;
      dataBits: number;
      clockPolarity: "low" | "high";
      clockPhase: "first" | "second";
      /** Its chip select is active high (else low). */
      selectHigh: boolean;
      threeWire: boolean;
      shared: boolean;
    }
  | {
      kind: "uart";
      controller: string;
      baud: number;
      dataBits: number;
      /** 0, 1, 1.5 or 2. */
      stopBits: number;
      parity: "none" | "even" | "odd" | "mark" | "space";
      flowControl: "none" | "hardware" | "xon-xoff";
      bigEndian: boolean;
      rxFifo: number;
      txFifo: number;
      /** The lines it uses besides data: bits of UART_* (RTS, CTS, ...). */
      lines: number;
      shared: boolean;
    }
  | {
      kind: "csi2";
      controller: string;
      /** The PHY: C-PHY or D-PHY (another type's number). */
      phy: "c-phy" | "d-phy" | number;
      /** Its port on the controller. */
      localPort: number;
      /** The device starts transfers (else the controller does). */
      deviceInitiated: boolean;
      shared: boolean;
    }
  | {
      kind: "pin-function";
      controller: string;
      pins: number[];
      /** The function (the pin controller's number) the pins are muxed to. */
      function: number;
      pull: Pull;
      shared: boolean;
    }
  | {
      kind: "pin-config";
      controller: string;
      pins: number[];
      config: PinConfigType;
      /** The setting's value (in the type's units: ohms of a bias, microamperes of a drive strength, ...). */
      value: number;
      shared: boolean;
      /** The descriptor's ResourceConsumer bit (else it's the pin controller's own). */
      consumer: boolean;
    }
  | {
      kind: "pin-group";
      /** The group's label, which PinGroupFunction and PinGroupConfig name it by. */
      label: string;
      pins: number[];
      consumer: boolean;
    }
  | {
      kind: "pin-group-function";
      controller: string;
      /** The label of the pin controller's PinGroup. */
      group: string;
      function: number;
      shared: boolean;
      consumer: boolean;
    }
  | {
      kind: "pin-group-config";
      controller: string;
      group: string;
      config: PinConfigType;
      value: number;
      shared: boolean;
      consumer: boolean;
    }
  | {
      kind: "clock-input";
      /** The clock's provider, if the template names one. */
      controller: string | null;
      /** Its rate may change (else it's fixed). */
      variable: boolean;
      /**
       * Its rate: numerator / divisor of `scale` (the reserved scale is its
       * number, 3), and that in Hz (null where the divisor is 0, or the
       * scale is reserved).
       */
      numerator: number;
      divisor: number;
      scale: "Hz" | "kHz" | "MHz" | number;
      frequency: number | null;
    };

/**
 * A PinConfig's or PinGroupConfig's type, as ACPI's types are named (in
 * Linux's pinconf words); a vendor's type (0x80 and up), or a reserved
 * one, is its number.
 */
export type PinConfigType =
  | "default"
  | "bias-pull-up"
  | "bias-pull-down"
  | "bias-default"
  | "bias-disable"
  | "bias-high-impedance"
  | "bias-bus-hold"
  | "drive-open-drain"
  | "drive-open-source"
  | "drive-push-pull"
  | "drive-strength"
  | "slew-rate"
  | "input-debounce"
  | "input-schmitt-trigger"
  | number;

/** UartSerialBus's lines (Connection's `lines`). */
export const UART_DCD = 1 << 2;
export const UART_RI = 1 << 3;
export const UART_DSR = 1 << 4;
export const UART_DTR = 1 << 5;
export const UART_CTS = 1 << 6;
export const UART_RTS = 1 << 7;

const PULLS: Pull[] = ["default", "up", "down", "none"];
const POLARITIES: (Polarity | "both")[] = ["high", "low", "both", "high"];
const RESTRICTIONS = ["none", "input", "output", "preserve"] as const;
const PARITIES = ["none", "even", "odd", "mark", "space"] as const;
const FLOW = ["none", "hardware", "xon-xoff", "none"] as const;
const STOP_BITS = [0, 1, 1.5, 2];
// ACPICA's names (AcpiGbl_PtypDecode), in Linux's pinconf words.
const PIN_CONFIG: PinConfigType[] = [
  "default",
  "bias-pull-up",
  "bias-pull-down",
  "bias-default",
  "bias-disable",
  "bias-high-impedance",
  "bias-bus-hold",
  "drive-open-drain",
  "drive-open-source",
  "drive-push-pull",
  "drive-strength",
  "slew-rate",
  "input-debounce",
  "input-schmitt-trigger",
];
const pinConfig = (t: number): PinConfigType => PIN_CONFIG[t] ?? t;
const CLOCK_SCALE = ["Hz", "kHz", "MHz"] as const;

function malformed(what: string): never {
  throw new Error(`resource template: ${what}`);
}

/** A resource source: a name's text from `from`, up to a 0 or `to`. */
function sourceText(b: Uint8Array, from: number, to: number): string {
  let s = "";
  for (let i = from; i < to && b[i] !== 0; i++) s += String.fromCharCode(b[i]);
  return s;
}

/**
 * The connections in a template (_CRS's bytes): its GPIO, serial bus (I2C,
 * SPI, UART, CSI-2; vendors' are skipped), pin (PinFunction, PinConfig,
 * PinGroup, PinGroupFunction, PinGroupConfig) and ClockInput descriptors,
 * which decodeResources() doesn't give. Throws if a descriptor runs past the end
 * or is too short for its type, or its offsets are past its end.
 */
export function decodeConnections(b: Uint8Array): Connection[] {
  const out: Connection[] = [];
  const end = b.length;
  let i = 0;
  while (i < end) {
    const tag = b[i];
    if ((tag & 0x80) === 0) {
      if (((tag >>> 3) & 0x0f) === 0x0f) break; // end tag
      i += 1 + (tag & 7);
      continue;
    }
    if (i + 3 > end) malformed("a descriptor runs past the end");
    const len = u16(b, i + 1);
    const next = i + 3 + len;
    if (next > end) malformed("a descriptor runs past the end");
    const type = tag & 0x7f;
    if (type === 0x0c) gpio(b, i, next, out);
    else if (type === 0x0e) serialBus(b, i, next, out);
    else if (type >= 0x0d && type <= 0x12 && type !== 0x0e)
      pin(b, i, next, out);
    else if (type === 0x13) clockInput(b, i, next, out);
    i = next;
  }
  return out;
}

/** A GPIO connection descriptor at `at`, which ends at `end`. */
function gpio(b: Uint8Array, at: number, end: number, out: Connection[]): void {
  if (end - at < 23) tooShort("large", 0x0c, end - at - 3);
  const flags = u16(b, at + 7);
  const pullByte = b[at + 9];
  const pull = pullByte < 4 ? PULLS[pullByte] : pullByte;
  const pinsAt = at + u16(b, at + 14);
  const sourceAt = at + u16(b, at + 17);
  const vendorAt = u16(b, at + 19);
  const sourceEnd = vendorAt !== 0 ? at + vendorAt : end;
  if (pinsAt > sourceAt || sourceAt > end || sourceEnd > end) {
    malformed("a GPIO descriptor's offsets are past its end");
  }
  const pins: number[] = [];
  for (let p = pinsAt; p + 2 <= sourceAt; p += 2) pins.push(u16(b, p));
  const controller = sourceText(b, sourceAt, sourceEnd);
  const shared = (flags & 8) !== 0;
  const debounce = u16(b, at + 12) / 100;
  if (b[at + 4] === 0) {
    out.push({
      kind: "gpio-int",
      controller,
      pins,
      trigger: flags & 1 ? "edge" : "level",
      polarity: POLARITIES[(flags >>> 1) & 3],
      shared,
      wake: (flags & 0x10) !== 0,
      pull,
      debounce,
    });
  } else if (b[at + 4] === 1) {
    out.push({
      kind: "gpio-io",
      controller,
      pins,
      restriction: RESTRICTIONS[flags & 3],
      shared,
      pull,
      driveStrength: u16(b, at + 10) / 100,
      debounce,
    });
  }
}

/**
 * The pins (16-bit) from `pinsAt` up to `stringsAt[0]`, and the strings at
 * `stringsAt` (each to a 0, or the next's offset, or the vendor data's),
 * all offsets from the descriptor's start at `at`; malformed if one is
 * out of order or past `end`.
 */
function pinParts(
  b: Uint8Array,
  at: number,
  end: number,
  pinsAt: number | null,
  stringsAt: number[],
  vendorAt: number,
): { pins: number[]; strings: string[] } {
  const offsets = [...(pinsAt === null ? [] : [pinsAt]), ...stringsAt];
  const stop = vendorAt !== 0 ? at + vendorAt : end;
  for (let k = 0; k < offsets.length; k++) {
    const here = at + offsets[k];
    const next = k + 1 < offsets.length ? at + offsets[k + 1] : stop;
    if (offsets[k] < 3 || here > next || next > end)
      malformed("a pin descriptor's offsets are past its end");
  }
  const pins: number[] = [];
  if (pinsAt !== null) {
    for (let p = at + pinsAt; p + 2 <= at + stringsAt[0]; p += 2)
      pins.push(u16(b, p));
  }
  const strings = stringsAt.map((s, k) =>
    sourceText(
      b,
      at + s,
      k + 1 < stringsAt.length ? at + stringsAt[k + 1] : stop,
    ),
  );
  return { pins, strings };
}

/** PinFunction, PinConfig, PinGroup, PinGroupFunction or PinGroupConfig at `at`, which ends at `end`. */
function pin(b: Uint8Array, at: number, end: number, out: Connection[]): void {
  const type = b[at] & 0x7f;
  // Each one's fixed fields, after its 3 bytes of header.
  const least = { 0x0d: 15, 0x0f: 17, 0x10: 11, 0x11: 14, 0x12: 17 }[type]!;
  if (end - at - 3 < least) tooShort("large", type, end - at - 3);
  const flags = u16(b, at + 4);
  const shared = (flags & 1) !== 0;
  const consumer = (flags & 2) !== 0;
  if (type === 0x0d) {
    const p = pinParts(
      b,
      at,
      end,
      u16(b, at + 9),
      [u16(b, at + 12)],
      u16(b, at + 14),
    );
    const pull = b[at + 6];
    out.push({
      kind: "pin-function",
      controller: p.strings[0],
      pins: p.pins,
      function: u16(b, at + 7),
      pull: pull < 4 ? PULLS[pull] : pull,
      shared,
    });
  } else if (type === 0x0f) {
    const p = pinParts(
      b,
      at,
      end,
      u16(b, at + 11),
      [u16(b, at + 14)],
      u16(b, at + 16),
    );
    out.push({
      kind: "pin-config",
      controller: p.strings[0],
      pins: p.pins,
      config: pinConfig(b[at + 6]),
      value: u32(b, at + 7),
      shared,
      consumer,
    });
  } else if (type === 0x10) {
    const p = pinParts(
      b,
      at,
      end,
      u16(b, at + 6),
      [u16(b, at + 8)],
      u16(b, at + 10),
    );
    out.push({
      kind: "pin-group",
      label: p.strings[0],
      pins: p.pins,
      consumer: (flags & 1) !== 0,
    });
  } else if (type === 0x11) {
    const p = pinParts(
      b,
      at,
      end,
      null,
      [u16(b, at + 9), u16(b, at + 11)],
      u16(b, at + 13),
    );
    out.push({
      kind: "pin-group-function",
      controller: p.strings[0],
      group: p.strings[1],
      function: u16(b, at + 6),
      shared,
      consumer,
    });
  } else {
    const p = pinParts(
      b,
      at,
      end,
      null,
      [u16(b, at + 12), u16(b, at + 14)],
      u16(b, at + 16),
    );
    out.push({
      kind: "pin-group-config",
      controller: p.strings[0],
      group: p.strings[1],
      config: pinConfig(b[at + 6]),
      value: u32(b, at + 7),
      shared,
      consumer,
    });
  }
}

/** A ClockInput descriptor at `at`, which ends at `end`. */
function clockInput(
  b: Uint8Array,
  at: number,
  end: number,
  out: Connection[],
): void {
  if (end - at - 3 < 10) tooShort("large", 0x13, end - at - 3);
  const flags = u16(b, at + 4);
  const divisor = u16(b, at + 6);
  const numerator = u32(b, at + 8);
  const k = (flags >>> 1) & 3;
  const scale = CLOCK_SCALE[k] ?? k;
  const unit = [1, 1e3, 1e6][k];
  // Its source index, then its source, if it has them.
  const controller = end - at > 13 ? sourceText(b, at + 13, end) : "";
  out.push({
    kind: "clock-input",
    controller: controller === "" ? null : controller,
    variable: (flags & 1) !== 0,
    numerator,
    divisor,
    scale,
    frequency:
      divisor === 0 || unit === undefined ? null : (numerator / divisor) * unit,
  });
}

/** A serial bus connection descriptor at `at`, which ends at `end`. */
function serialBus(
  b: Uint8Array,
  at: number,
  end: number,
  out: Connection[],
): void {
  if (end - at < 12) tooShort("large", 0x0e, end - at - 3);
  const bus = b[at + 5];
  const shared = (b[at + 6] & 4) !== 0;
  const flags = u16(b, at + 7);
  const typeLength = u16(b, at + 10);
  const d = at + 12;
  const sourceAt = d + typeLength;
  if (sourceAt > end)
    malformed("a serial bus descriptor's data runs past its end");
  // Each type's data, at least: what uACPI refuses a descriptor without.
  const least = bus === 1 ? 6 : bus === 2 ? 9 : bus === 3 ? 10 : 0;
  if (typeLength < least) {
    malformed(
      `a serial bus descriptor of type ${bus} has ${typeLength} bytes of data, too few`,
    );
  }
  const controller = sourceText(b, sourceAt, end);
  if (bus === 1) {
    out.push({
      kind: "i2c",
      controller,
      address: u16(b, d + 4),
      tenBit: (flags & 1) !== 0,
      speed: u32(b, d),
      shared,
    });
  } else if (bus === 2) {
    out.push({
      kind: "spi",
      controller,
      device: u16(b, d + 7),
      speed: u32(b, d),
      dataBits: b[d + 4],
      clockPolarity: b[d + 6] ? "high" : "low",
      clockPhase: b[d + 5] ? "second" : "first",
      selectHigh: (flags & 2) !== 0,
      threeWire: (flags & 1) !== 0,
      shared,
    });
  } else if (bus === 3) {
    out.push({
      kind: "uart",
      controller,
      baud: u32(b, d),
      dataBits: 5 + ((flags >>> 4) & 7),
      stopBits: STOP_BITS[(flags >>> 2) & 3],
      parity: PARITIES[b[d + 8]] ?? "none",
      flowControl: FLOW[flags & 3],
      bigEndian: (flags & 0x80) !== 0,
      rxFifo: u16(b, d + 4),
      txFifo: u16(b, d + 6),
      lines: b[d + 9],
      shared,
    });
  } else if (bus === 4) {
    const phy = flags & 3;
    out.push({
      kind: "csi2",
      controller,
      phy: phy === 0 ? "c-phy" : phy === 1 ? "d-phy" : phy,
      localPort: (flags >>> 2) & 0x3f,
      deviceInitiated: (b[at + 6] & 1) !== 0,
      shared,
    });
  }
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
