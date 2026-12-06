// Resource templates for the disassembler: a Buffer that's a list of
// resource descriptors, written as ASL's ResourceTemplate and its macros
// (IO, Interrupt, I2cSerialBusV2, PinFunction, ClockInput, ...) in
// ACPICA's disassembler's words.
// Each descriptor is decoded, then encoded again as iasl encodes its
// macro; a template is written as one only if every descriptor comes back
// byte for byte (reserved bits clear, lengths and offsets where iasl puts
// them, the end tag's checksum zero), so what's written compiles to the
// same bytes. Anything else stays a Buffer.

const hex = (n: number, digits: number): string =>
  "0x" + n.toString(16).toUpperCase().padStart(digits, "0");
const h2 = (n: number): string => hex(n, 2);
const h4 = (n: number): string => hex(n, 4);
const h8 = (n: number): string => hex(n, 8);

/** A string's ASL: quoted, with the escapes iasl takes. */
function quote(s: string): string {
  let out = '"';
  for (const ch of s) {
    const c = ch.charCodeAt(0);
    if (ch === '"' || ch === "\\") out += "\\" + ch;
    else if (c < 0x20 || c > 0x7e)
      out += "\\x" + c.toString(16).toUpperCase().padStart(2, "0");
    else out += ch;
  }
  return out + '"';
}

// ACPICA's keywords (utresdecode.c), by the bits' value.
const CONSUME = ["ResourceProducer", "ResourceConsumer"];
const DEC = ["PosDecode", "SubDecode"];
const MIN = ["MinNotFixed", "MinFixed"];
const MAX = ["MaxNotFixed", "MaxFixed"];
const HE = ["Level", "Edge"];
const LL = ["ActiveHigh", "ActiveLow", "ActiveBoth"];
const SHR = ["Exclusive", "Shared", "ExclusiveAndWake", "SharedAndWake"];
const IO_DECODE = ["Decode10", "Decode16"];
const RW = ["ReadOnly", "ReadWrite"];
const MEM = ["NonCacheable", "Cacheable", "WriteCombining", "Prefetchable"];
const MTP = [
  "AddressRangeMemory",
  "AddressRangeReserved",
  "AddressRangeACPI",
  "AddressRangeNVS",
];
const RNG = ["", "NonISAOnlyRanges", "ISAOnlyRanges", "EntireRange"];
const TTP = ["TypeStatic", "TypeTranslation"];
const TRS = ["DenseTranslation", "SparseTranslation"];
const TYP = ["Compatibility", "TypeA", "TypeB", "TypeF"];
const BM = ["NotBusMaster", "BusMaster"];
const SIZ = ["Transfer8", "Transfer8_16", "Transfer16"];
const PPC = ["PullDefault", "PullUp", "PullDown", "PullNone"];
const IOR = [
  "IoRestrictionNone",
  "IoRestrictionInputOnly",
  "IoRestrictionOutputOnly",
  "IoRestrictionNoneAndPreserve",
];
const DTS = [
  "Width8bit",
  "Width16bit",
  "Width32bit",
  "Width64bit",
  "Width128bit",
  "Width256bit",
];
const AM = ["AddressingMode7Bit", "AddressingMode10Bit"];
const SM = ["ControllerInitiated", "DeviceInitiated"];
const WM = ["FourWireMode", "ThreeWireMode"];
const CPH = ["ClockPhaseFirst", "ClockPhaseSecond"];
const CPO = ["ClockPolarityLow", "ClockPolarityHigh"];
const DP = ["PolarityLow", "PolarityHigh"];
const ED = ["LittleEndian", "BigEndian"];
const BPB = [
  "DataBitsFive",
  "DataBitsSix",
  "DataBitsSeven",
  "DataBitsEight",
  "DataBitsNine",
];
const SB = [
  "StopBitsZero",
  "StopBitsOne",
  "StopBitsOnePlusHalf",
  "StopBitsTwo",
];
const FC = ["FlowControlNone", "FlowControlHardware", "FlowControlXON"];
const PT = [
  "ParityTypeNone",
  "ParityTypeEven",
  "ParityTypeOdd",
  "ParityTypeMark",
  "ParityTypeSpace",
];
const CLOCK_MODE = ["Fixed", "Variable"];
const CLOCK_SCALE = ["Hz", "KHz", "MHz"];
/** Register's address spaces, as ASL names them. */
const SPACE: Record<number, string> = {
  0x00: "SystemMemory",
  0x01: "SystemIO",
  0x02: "PCI_Config",
  0x03: "EmbeddedControl",
  0x04: "SMBus",
  0x05: "SystemCMOS",
  0x06: "PCIBARTarget",
  0x07: "IPMI",
  0x08: "GeneralPurposeIo",
  0x09: "GenericSerialBus",
  0x0a: "PCC",
  0x7f: "FFixedHW",
};

/** Bytes as iasl lays them out, little-endian. */
class Out {
  readonly b: number[] = [];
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
  bytes(v: ArrayLike<number>): this {
    for (let i = 0; i < v.length; i++) this.b.push(v[i]);
    return this;
  }
  /** A string and its NUL. */
  str(s: string): this {
    for (let i = 0; i < s.length; i++) this.b.push(s.charCodeAt(i));
    return this.u8(0);
  }
}

/** A decoded descriptor: its ASL lines (the first is the macro), and the bytes iasl makes of them. */
type Decoded = { lines: string[]; bytes: number[] };

const u16 = (b: Uint8Array, o: number): number => b[o] | (b[o + 1] << 8);
const u32 = (b: Uint8Array, o: number): number =>
  (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
/** A QWord's ASL, exact: its halves. */
const h16 = (b: Uint8Array, o: number): string =>
  "0x" +
  u32(b, o + 4)
    .toString(16)
    .toUpperCase()
    .padStart(8, "0") +
  u32(b, o).toString(16).toUpperCase().padStart(8, "0");

/**
 * A NUL-terminated string at `o`, before `end`; null if there's no NUL
 * there, or it has a byte past ASCII, which no ASL string literal makes
 * (iasl takes no escape of one).
 */
function cstr(b: Uint8Array, o: number, end: number): string | null {
  let s = "";
  for (let i = o; i < end; i++) {
    if (b[i] === 0) return s;
    if (b[i] > 0x7f) return null;
    s += String.fromCharCode(b[i]);
  }
  return null;
}

/** Bit numbers set in `mask`, as `{1,8}` (IRQ's and DMA's lists). */
function bitList(mask: number, bits: number): string {
  const set: number[] = [];
  for (let i = 0; i < bits; i++) if (mask & (1 << i)) set.push(i);
  return `{${set.join(",")}}`;
}

/** Vendor data's argument: a RawDataBuffer, or nothing. */
const rawData = (v: Uint8Array): string =>
  v.length === 0 ? "" : `RawDataBuffer (${h2(v.length)}) {${byteList(v)}}`;

/** Bytes as a list of `0xNN`s. */
const byteList = (b: ArrayLike<number>): string =>
  Array.from(b, (x) => h2(x)).join(", ");

/** The optional ResourceSourceIndex and ResourceSource after an address or Interrupt descriptor: their arguments (either may be empty), and their bytes; null if they aren't as iasl makes them. */
function optionalSource(
  b: Uint8Array,
  o: number,
  end: number,
): { args: string[]; bytes: number[] } | null {
  if (o === end) return { args: ["", ""], bytes: [] };
  const index = b[o];
  if (o + 1 === end) return { args: [h2(index), ""], bytes: [index] };
  const s = cstr(b, o + 1, end);
  if (s === null || s === "" || o + 1 + s.length + 1 !== end) return null;
  return {
    args: [h2(index), quote(s)],
    bytes: new Out().u8(index).str(s).b,
  };
}

/**
 * GpioInt's, GpioIo's and PinFunction's pull configuration: a keyword, or
 * a constant of 0x80 to 0xFF (iasl's PinConfigByte); null for the
 * reserved values between, which no ASL makes.
 */
const pull = (config: number): string | null =>
  config <= 3 ? PPC[config] : config >= 0x80 ? h2(config) : null;

/** PinConfig's and PinGroupConfig's type: 0x00 to 0x0D, or 0x80 to 0xFF, as iasl takes them; null otherwise. */
const configType = (type: number): string | null =>
  type <= 0x0d || type >= 0x80 ? h2(type) : null;

/** A macro's line: its name and arguments (empty ones too). */
const macro = (name: string, args: string[]): string =>
  `${name} (${args.join(", ")})`;

/** Sets a large descriptor's length, now that its bytes are all there. */
function sized(bytes: number[]): number[] {
  bytes[1] = (bytes.length - 3) & 0xff;
  bytes[2] = (bytes.length - 3) >> 8;
  return bytes;
}

// Small descriptors: the tag's bits 3-6 are the type, bits 0-2 the length.

function small(
  type: number,
  b: Uint8Array,
  o: number,
  len: number,
): Decoded | null {
  const d = o + 1;
  switch (type) {
    case 0x04: {
      // IRQ
      const mask = u16(b, d);
      if (len === 2) {
        return {
          lines: [`IRQNoFlags () ${bitList(mask, 16)}`],
          bytes: new Out().u8(0x22).u16(mask).b,
        };
      }
      if (len !== 3) return null;
      const f = b[d + 2];
      const he = f & 1;
      const ll = (f >> 3) & 1;
      const shr = (f >> 4) & 3;
      return {
        lines: [
          `IRQ (${HE[he]}, ${LL[ll]}, ${SHR[shr]}, ) ${bitList(mask, 16)}`,
        ],
        bytes: new Out()
          .u8(0x23)
          .u16(mask)
          .u8(he | (ll << 3) | (shr << 4)).b,
      };
    }
    case 0x05: {
      // DMA
      if (len !== 2) return null;
      const mask = b[d];
      const f = b[d + 1];
      const siz = f & 3;
      const bm = (f >> 2) & 1;
      const typ = (f >> 5) & 3;
      if (siz > 2) return null;
      return {
        lines: [
          `DMA (${TYP[typ]}, ${BM[bm]}, ${SIZ[siz]}, ) ${bitList(mask, 8)}`,
        ],
        bytes: new Out()
          .u8(0x2a)
          .u8(mask)
          .u8(siz | (bm << 2) | (typ << 5)).b,
      };
    }
    case 0x08: {
      // IO
      if (len !== 7) return null;
      const info = b[d] & 1;
      const min = u16(b, d + 1);
      const max = u16(b, d + 3);
      const align = b[d + 5];
      const length = b[d + 6];
      return {
        lines: [
          `IO (${IO_DECODE[info]}, ${h4(min)}, ${h4(max)}, ${h2(align)}, ${h2(length)}, )`,
        ],
        bytes: new Out()
          .u8(0x47)
          .u8(info)
          .u16(min)
          .u16(max)
          .u8(align)
          .u8(length).b,
      };
    }
    case 0x09: {
      // FixedIO
      if (len !== 3) return null;
      const address = u16(b, d);
      const length = b[d + 2];
      return {
        lines: [`FixedIO (${h4(address)}, ${h2(length)}, )`],
        bytes: new Out().u8(0x4b).u16(address).u8(length).b,
      };
    }
    case 0x0a: {
      // FixedDMA
      if (len !== 5) return null;
      const lines = u16(b, d);
      const channel = u16(b, d + 2);
      const width = b[d + 4];
      if (width >= DTS.length) return null;
      return {
        lines: [`FixedDMA (${h4(lines)}, ${h4(channel)}, ${DTS[width]}, )`],
        bytes: new Out().u8(0x55).u16(lines).u16(channel).u8(width).b,
      };
    }
    case 0x0e: {
      // VendorShort
      if (len === 0) return null;
      const data = b.subarray(d, d + len);
      return {
        lines: [`VendorShort () {${byteList(data)}}`],
        bytes: new Out().u8(0x70 | len).bytes(data).b,
      };
    }
  }
  return null;
}

// Large descriptors: the tag, then a 16-bit length.

/** An address descriptor (Word, DWord, QWord: `size` bytes a field) or an Extended one. */
function address(
  tag: number,
  b: Uint8Array,
  o: number,
  len: number,
  size: 2 | 4 | 8,
): Decoded | null {
  const d = o + 3;
  const extended = tag === 0x8b;
  const fixed = 3 + (extended ? 2 : 0) + 5 * size + (extended ? 8 : 0);
  if (len < fixed) return null;
  const rtype = b[d];
  const flags = b[d + 1];
  const specific = b[d + 2];
  if (extended && (b[d + 3] !== 1 || b[d + 4] !== 0)) return null;
  const at = d + (extended ? 5 : 3);
  const fields: string[] = [];
  for (let i = 0; i < 5; i++) {
    const f = at + i * size;
    fields.push(
      size === 2 ? h4(u16(b, f)) : size === 4 ? h8(u32(b, f)) : h16(b, f),
    );
  }
  const prefix = {
    0x88: "Word",
    0x87: "DWord",
    0x8a: "QWord",
    0x8b: "Extended",
  }[tag];
  const consumer = flags & 1;
  const dec = (flags >> 1) & 1;
  const min = (flags >> 2) & 1;
  const max = (flags >> 3) & 1;
  const out = new Out().u8(tag).u16(0).u8(rtype);
  let kind: string;
  let head: string[];
  let tail: string[] = [];
  let encodedSpecific: number;
  if (rtype === 0) {
    // Memory (there's no WordMemory in ASL)
    if (size === 2) return null;
    const rw = specific & 1;
    const mem = (specific >> 1) & 3;
    const mtp = (specific >> 3) & 3;
    const ttp = (specific >> 5) & 1;
    kind = "Memory";
    head = [CONSUME[consumer], DEC[dec], MIN[min], MAX[max], MEM[mem], RW[rw]];
    tail = [MTP[mtp], TTP[ttp]];
    encodedSpecific = rw | (mem << 1) | (mtp << 3) | (ttp << 5);
  } else if (rtype === 1) {
    const rng = specific & 3;
    const ttp = (specific >> 4) & 1;
    const trs = (specific >> 5) & 1;
    if (rng === 0) return null;
    kind = "IO";
    head = [CONSUME[consumer], MIN[min], MAX[max], DEC[dec], RNG[rng]];
    tail = [TTP[ttp], TRS[trs]];
    encodedSpecific = rng | (ttp << 4) | (trs << 5);
  } else if (rtype === 2) {
    // There's no ExtendedBusNumber.
    if (extended) return null;
    kind = "BusNumber";
    head = [CONSUME[consumer], MIN[min], MAX[max], DEC[dec]];
    encodedSpecific = 0;
  } else if (rtype >= 0xc0) {
    kind = "Space";
    head = [
      h2(rtype),
      CONSUME[consumer],
      DEC[dec],
      MIN[min],
      MAX[max],
      h2(specific),
    ];
    encodedSpecific = specific;
  } else {
    return null;
  }
  out.u8(consumer | (dec << 1) | (min << 2) | (max << 3)).u8(encodedSpecific);
  if (extended) out.u8(1).u8(0);
  out.bytes(b.subarray(at, at + 5 * size + (extended ? 8 : 0)));
  let source: string[];
  if (extended) {
    if (len !== fixed) return null;
    source = [h16(b, at + 5 * size)];
  } else {
    const s = optionalSource(b, d + fixed, d + len);
    if (s === null) return null;
    out.bytes(s.bytes);
    source = s.args;
  }
  return {
    lines: [macro(prefix + kind, [...head, ...fields, ...source, "", ...tail])],
    bytes: sized(out.b),
  };
}

/** GpioInt and GpioIo. */
function gpio(b: Uint8Array, o: number, len: number): Decoded | null {
  const d = o + 3;
  if (len < 20 || b[d] !== 1) return null;
  const type = b[d + 1];
  if (type > 1) return null;
  const flags = u16(b, d + 2);
  const intFlags = u16(b, d + 4);
  const pinConfig = b[d + 6];
  const drive = u16(b, d + 7);
  const debounce = u16(b, d + 9);
  const pinTable = u16(b, d + 11);
  const sourceIndex = b[d + 13];
  const sourceOffset = u16(b, d + 14);
  const vendorOffset = u16(b, d + 16);
  const vendorLength = u16(b, d + 18);
  const end = o + 3 + len;
  if (
    pinTable !== 23 ||
    sourceOffset < pinTable ||
    (sourceOffset - pinTable) & 1
  )
    return null;
  const pins: number[] = [];
  for (let p = pinTable; p < sourceOffset; p += 2) pins.push(u16(b, o + p));
  // The ResourceSource, its NUL, up to the vendor data (or none).
  let source: string | null = null;
  if (vendorOffset > sourceOffset) {
    source = cstr(b, o + sourceOffset, o + vendorOffset);
    if (source === null) return null;
  }
  if (o + vendorOffset + vendorLength > end) return null;
  const vendor = b.subarray(o + vendorOffset, o + vendorOffset + vendorLength);
  const consumer = flags & 1;
  const shr = (intFlags >> 3) & 3;
  const ppc = pull(pinConfig);
  if (ppc === null) return null;
  let head: string[];
  let encodedInt: number;
  if (type === 0) {
    const he = intFlags & 1;
    const ll = (intFlags >> 1) & 3;
    if (ll > 2) return null;
    head = [HE[he], LL[ll], SHR[shr], ppc, h4(debounce)];
    encodedInt = he | (ll << 1) | (shr << 3);
  } else {
    const ior = intFlags & 3;
    head = [SHR[shr], ppc, h4(debounce), h4(drive), IOR[ior]];
    encodedInt = ior | (shr << 3);
  }
  const out = new Out()
    .u8(0x8c)
    .u16(0)
    .u8(1)
    .u8(type)
    .u16(consumer)
    .u16(encodedInt)
    .u8(pinConfig)
    .u16(type === 0 ? 0 : drive)
    .u16(debounce)
    .u16(23)
    .u8(sourceIndex);
  const sourceAt = 23 + pins.length * 2;
  const vendorAt = sourceAt + (source === null ? 0 : source.length + 1);
  out.u16(sourceAt).u16(vendorAt).u16(vendor.length);
  for (const p of pins) out.u16(p);
  if (source !== null) out.str(source);
  out.bytes(vendor);
  return {
    lines: [
      macro(type === 0 ? "GpioInt" : "GpioIo", [
        ...head,
        source === null ? "" : quote(source),
        h2(sourceIndex),
        CONSUME[consumer],
        "",
        rawData(vendor),
      ]),
      `{${pins.map((p) => h4(p)).join(", ")}}`,
    ],
    bytes: sized(out.b),
  };
}

/**
 * The pieces after a pin descriptor's fixed fields, each at the offset
 * the descriptor gives (from its start), in iasl's order and each right
 * after the last: a pin list (`pins` at `pinsAt`), strings (each with its
 * NUL; the first at `stringsAt`), then the vendor data to the end. Null
 * if they aren't laid out so, or a string is empty.
 */
function pinParts(
  b: Uint8Array,
  o: number,
  end: number,
  stringsAt: number[],
  vendorAt: number,
  vendorLength: number,
  pinsAt: number | null,
): { pins: number[]; strings: string[]; vendor: Uint8Array } | null {
  const pins: number[] = [];
  if (pinsAt !== null) {
    if (stringsAt[0] < pinsAt || (stringsAt[0] - pinsAt) & 1) return null;
    for (let p = pinsAt; p < stringsAt[0]; p += 2) pins.push(u16(b, o + p));
    if (pins.length === 0) return null;
  }
  const strings: string[] = [];
  for (let i = 0; i < stringsAt.length; i++) {
    const next = i + 1 < stringsAt.length ? stringsAt[i + 1] : vendorAt;
    const str = cstr(b, o + stringsAt[i], o + next);
    if (str === null || str === "" || stringsAt[i] + str.length + 1 !== next)
      return null;
    strings.push(str);
  }
  if (o + vendorAt + vendorLength !== end) return null;
  return { pins, strings, vendor: b.subarray(o + vendorAt, end) };
}

/** PinFunction, PinConfig, PinGroup, PinGroupFunction and PinGroupConfig. */
function pin(
  tag: number,
  b: Uint8Array,
  o: number,
  len: number,
): Decoded | null {
  const d = o + 3;
  const end = o + 3 + len;
  if (len < 11 || b[d] !== 1) return null;
  const flags = u16(b, d + 1);
  const shared = flags & 1;
  const consumer = (flags >> 1) & 1;
  const pins = (p: number[]) => `{${p.map((x) => h4(x)).join(", ")}}`;
  const out = new Out().u8(tag).u16(0).u8(1);
  switch (tag) {
    case 0x8d: {
      // PinFunction: its flags have the sharing alone.
      if (len < 15) return null;
      const config = b[d + 3];
      const fn = u16(b, d + 4);
      const index = b[d + 8];
      const p = pinParts(
        b,
        o,
        end,
        [u16(b, d + 9)],
        u16(b, d + 11),
        u16(b, d + 13),
        u16(b, d + 6),
      );
      const ppc = pull(config);
      if (p === null || ppc === null || u16(b, d + 6) !== 18) return null;
      const [source] = p.strings;
      out.u16(shared).u8(config).u16(fn).u16(18).u8(index);
      const at = 18 + p.pins.length * 2;
      out
        .u16(at)
        .u16(at + source.length + 1)
        .u16(p.vendor.length);
      for (const x of p.pins) out.u16(x);
      out.str(source).bytes(p.vendor);
      return {
        lines: [
          macro("PinFunction", [
            SHR[shared],
            ppc,
            h4(fn),
            quote(source),
            h2(index),
            CONSUME[1],
            "",
            rawData(p.vendor),
          ]),
          pins(p.pins),
        ],
        bytes: sized(out.b),
      };
    }
    case 0x8f: {
      // PinConfig
      if (len < 17) return null;
      const type = b[d + 3];
      const value = u32(b, d + 4);
      const index = b[d + 10];
      const p = pinParts(
        b,
        o,
        end,
        [u16(b, d + 11)],
        u16(b, d + 13),
        u16(b, d + 15),
        u16(b, d + 8),
      );
      const typeText = configType(type);
      if (p === null || typeText === null || u16(b, d + 8) !== 20) return null;
      const [source] = p.strings;
      out
        .u16(shared | (consumer << 1))
        .u8(type)
        .u32(value)
        .u16(20)
        .u8(index);
      const at = 20 + p.pins.length * 2;
      out
        .u16(at)
        .u16(at + source.length + 1)
        .u16(p.vendor.length);
      for (const x of p.pins) out.u16(x);
      out.str(source).bytes(p.vendor);
      return {
        lines: [
          macro("PinConfig", [
            SHR[shared],
            typeText,
            h8(value),
            quote(source),
            h2(index),
            CONSUME[consumer],
            "",
            rawData(p.vendor),
          ]),
          pins(p.pins),
        ],
        bytes: sized(out.b),
      };
    }
    case 0x90: {
      // PinGroup: its flags have whether it's consumed alone.
      const p = pinParts(
        b,
        o,
        end,
        [u16(b, d + 5)],
        u16(b, d + 7),
        u16(b, d + 9),
        u16(b, d + 3),
      );
      if (p === null || u16(b, d + 3) !== 14) return null;
      const [label] = p.strings;
      const at = 14 + p.pins.length * 2;
      out
        .u16(flags & 1)
        .u16(14)
        .u16(at)
        .u16(at + label.length + 1)
        .u16(p.vendor.length);
      for (const x of p.pins) out.u16(x);
      out.str(label).bytes(p.vendor);
      return {
        lines: [
          macro("PinGroup", [
            quote(label),
            CONSUME[flags & 1],
            "",
            rawData(p.vendor),
          ]),
          pins(p.pins),
        ],
        bytes: sized(out.b),
      };
    }
    case 0x91:
    case 0x92: {
      // PinGroupFunction, PinGroupConfig: a source, then its group's label.
      const config = tag === 0x92;
      const at = config ? d + 9 : d + 6;
      if (len < (config ? 17 : 14)) return null;
      const index = b[at - 1];
      const head = config ? 20 : 17;
      const p = pinParts(
        b,
        o,
        end,
        [u16(b, at), u16(b, at + 2)],
        u16(b, at + 4),
        u16(b, at + 6),
        null,
      );
      if (p === null || u16(b, at) !== head) return null;
      const [source, label] = p.strings;
      out.u16(shared | (consumer << 1));
      let args: string[];
      if (config) {
        const type = b[d + 3];
        const value = u32(b, d + 4);
        const typeText = configType(type);
        if (typeText === null) return null;
        out.u8(type).u32(value);
        args = [SHR[shared], typeText, h8(value)];
      } else {
        const fn = u16(b, d + 3);
        out.u16(fn);
        args = [SHR[shared], h4(fn)];
      }
      const labelAt = head + source.length + 1;
      out
        .u8(index)
        .u16(head)
        .u16(labelAt)
        .u16(labelAt + label.length + 1)
        .u16(p.vendor.length);
      out.str(source).str(label).bytes(p.vendor);
      return {
        lines: [
          macro(config ? "PinGroupConfig" : "PinGroupFunction", [
            ...args,
            quote(source),
            h2(index),
            quote(label),
            CONSUME[consumer],
            "",
            rawData(p.vendor),
          ]),
        ],
        bytes: sized(out.b),
      };
    }
  }
  return null;
}

/** ClockInput: its source index is there whether or not its source is. */
function clockInput(b: Uint8Array, o: number, len: number): Decoded | null {
  const d = o + 3;
  if (len < 10 || b[d] !== 1) return null;
  const flags = u16(b, d + 1);
  const mode = flags & 1;
  const scale = (flags >> 1) & 3;
  if (scale >= CLOCK_SCALE.length) return null;
  const divisor = u16(b, d + 3);
  const numerator = u32(b, d + 5);
  const index = b[d + 9];
  let source: string | null = null;
  if (len > 10) {
    source = cstr(b, d + 10, d + len);
    if (source === null || source === "" || 10 + source.length + 1 !== len)
      return null;
  } else if (index !== 0) return null;
  const out = new Out()
    .u8(0x93)
    .u16(0)
    .u8(1)
    .u16(mode | (scale << 1));
  out.u16(divisor).u32(numerator).u8(index);
  if (source !== null) out.str(source);
  const args = [
    h8(numerator),
    h4(divisor),
    CLOCK_SCALE[scale],
    CLOCK_MODE[mode],
  ];
  if (source === null) args.push("");
  else args.push(quote(source), h2(index));
  return { lines: [macro("ClockInput", args)], bytes: sized(out.b) };
}

/** I2C, SPI and UART buses, V1 or V2, and CSI-2's. */
function serialBus(b: Uint8Array, o: number, len: number): Decoded | null {
  const d = o + 3;
  if (len < 9) return null;
  const revision = b[d];
  const sourceIndex = b[d + 1];
  const type = b[d + 2];
  const flags = b[d + 3];
  const specific = u16(b, d + 4);
  const typeRevision = b[d + 6];
  const dataLength = u16(b, d + 7);
  const minData = { 1: 6, 2: 9, 3: 10, 4: 0 }[type];
  if (
    minData === undefined ||
    (revision !== 1 && revision !== 2) ||
    typeRevision !== 1
  ) {
    return null;
  }
  if (dataLength < minData || 12 + dataLength > 3 + len) return null;
  const v2 = revision === 2;
  const slave = flags & 1;
  const consumer = (flags >> 1) & 1;
  const shared = (flags >> 2) & 1;
  if (!v2 && shared) return null;
  // CSI-2's has no V2.
  if (type === 4 && v2) return null;
  const t = o + 12;
  const vendor = b.subarray(t + minData, t + dataLength);
  const source = cstr(b, o + 12 + dataLength, o + 3 + len);
  if (
    source === null ||
    o + 12 + dataLength + source.length + 1 !== o + 3 + len
  )
    return null;
  const out = new Out().u8(0x8e).u16(0).u8(revision).u8(sourceIndex).u8(type);
  let name: string;
  let head: string[];
  let encodedFlags = (consumer << 1) | (shared << 2);
  let encodedSpecific: number;
  const typeData = new Out();
  if (type === 1) {
    const speed = u32(b, t);
    const address = u16(b, t + 4);
    const am = specific & 1;
    name = "I2cSerialBus";
    head = [h4(address), SM[slave], h8(speed), AM[am]];
    encodedFlags |= slave;
    encodedSpecific = am;
    typeData.u32(speed).u16(address);
  } else if (type === 2) {
    const speed = u32(b, t);
    const bits = b[t + 4];
    const phase = b[t + 5];
    const polarity = b[t + 6];
    const select = u16(b, t + 7);
    if (phase > 1 || polarity > 1) return null;
    const wm = specific & 1;
    const dp = (specific >> 1) & 1;
    name = "SpiSerialBus";
    head = [
      h4(select),
      DP[dp],
      WM[wm],
      h2(bits),
      SM[slave],
      h8(speed),
      CPO[polarity],
      CPH[phase],
    ];
    encodedFlags |= slave;
    encodedSpecific = wm | (dp << 1);
    typeData.u32(speed).u8(bits).u8(phase).u8(polarity).u16(select);
  } else if (type === 4) {
    const phy = specific & 3;
    const port = (specific >> 2) & 0x3f;
    name = "Csi2Bus";
    head = [SM[slave], h2(phy), h2(port)];
    encodedFlags |= slave;
    encodedSpecific = phy | (port << 2);
  } else {
    const baud = u32(b, t);
    const rx = u16(b, t + 4);
    const tx = u16(b, t + 6);
    const parity = b[t + 8];
    const lines = b[t + 9];
    const fc = specific & 3;
    const sb = (specific >> 2) & 3;
    const bpb = (specific >> 4) & 7;
    const ed = (specific >> 7) & 1;
    if (fc >= FC.length || bpb >= BPB.length || parity >= PT.length)
      return null;
    name = "UartSerialBus";
    head = [
      h8(baud),
      BPB[bpb],
      SB[sb],
      h2(lines),
      ED[ed],
      PT[parity],
      FC[fc],
      h4(rx),
      h4(tx),
    ];
    encodedSpecific = fc | (sb << 2) | (bpb << 4) | (ed << 7);
    typeData.u32(baud).u16(rx).u16(tx).u8(parity).u8(lines);
  }
  out
    .u8(encodedFlags)
    .u16(encodedSpecific)
    .u8(1)
    .u16(minData + vendor.length);
  out.bytes(typeData.b).bytes(vendor).str(source);
  const args = [...head, quote(source), h2(sourceIndex), CONSUME[consumer], ""];
  if (v2) args.push(SHR[shared]);
  args.push(rawData(vendor));
  return {
    lines: [macro(name + (v2 ? "V2" : ""), args)],
    bytes: sized(out.b),
  };
}

function large(
  tag: number,
  b: Uint8Array,
  o: number,
  len: number,
): Decoded | null {
  const d = o + 3;
  switch (tag) {
    case 0x81:
    case 0x85: {
      // Memory24, Memory32
      const wide = tag === 0x85;
      if (len !== (wide ? 17 : 9)) return null;
      const rw = b[d] & 1;
      const f: string[] = [];
      const out = new Out().u8(tag).u16(len).u8(rw);
      for (let i = 0; i < 4; i++) {
        const v = wide ? u32(b, d + 1 + i * 4) : u16(b, d + 1 + i * 2);
        f.push(wide ? h8(v) : h4(v));
        if (wide) out.u32(v);
        else out.u16(v);
      }
      return {
        lines: [`Memory${wide ? 32 : 24} (${RW[rw]}, ${f.join(", ")}, )`],
        bytes: out.b,
      };
    }
    case 0x86: {
      // Memory32Fixed
      if (len !== 9) return null;
      const rw = b[d] & 1;
      const base = u32(b, d + 1);
      const length = u32(b, d + 5);
      return {
        lines: [`Memory32Fixed (${RW[rw]}, ${h8(base)}, ${h8(length)}, )`],
        bytes: new Out().u8(0x86).u16(9).u8(rw).u32(base).u32(length).b,
      };
    }
    case 0x82: {
      // Register
      if (len !== 12) return null;
      const space = b[d];
      const width = b[d + 1];
      const offset = b[d + 2];
      const access = b[d + 3];
      const name = SPACE[space] ?? h2(space);
      return {
        lines: [
          `Register (${name}, ${h2(width)}, ${h2(offset)}, ${h16(b, d + 4)}, ${access === 0 ? "" : h2(access)}, )`,
        ],
        bytes: new Out()
          .u8(0x82)
          .u16(12)
          .u8(space)
          .u8(width)
          .u8(offset)
          .u8(access)
          .bytes(b.subarray(d + 4, d + 12)).b,
      };
    }
    case 0x84: {
      // VendorLong
      if (len === 0) return null;
      const data = b.subarray(d, d + len);
      return {
        lines: [`VendorLong () {${byteList(data)}}`],
        bytes: new Out().u8(0x84).u16(len).bytes(data).b,
      };
    }
    case 0x87:
      return address(tag, b, o, len, 4);
    case 0x88:
      return address(tag, b, o, len, 2);
    case 0x8a:
    case 0x8b:
      return address(tag, b, o, len, 8);
    case 0x89: {
      // Interrupt
      if (len < 6) return null;
      const f = b[d];
      const count = b[d + 1];
      if (count === 0 || 2 + count * 4 > len) return null;
      const consumer = f & 1;
      const he = (f >> 1) & 1;
      const ll = (f >> 2) & 1;
      const shr = (f >> 3) & 3;
      const list: string[] = [];
      const out = new Out()
        .u8(0x89)
        .u16(0)
        .u8(consumer | (he << 1) | (ll << 2) | (shr << 3))
        .u8(count);
      for (let i = 0; i < count; i++) {
        const v = u32(b, d + 2 + i * 4);
        list.push(h8(v));
        out.u32(v);
      }
      const s = optionalSource(b, d + 2 + count * 4, d + len);
      if (s === null) return null;
      out.bytes(s.bytes);
      return {
        lines: [
          macro("Interrupt", [
            CONSUME[consumer],
            HE[he],
            LL[ll],
            SHR[shr],
            ...s.args,
            "",
          ]),
          `{${list.join(", ")}}`,
        ],
        bytes: sized(out.b),
      };
    }
    case 0x8c:
      return gpio(b, o, len);
    case 0x8e:
      return serialBus(b, o, len);
    case 0x8d:
    case 0x8f:
    case 0x90:
    case 0x91:
    case 0x92:
      return pin(tag, b, o, len);
    case 0x93:
      return clockInput(b, o, len);
  }
  return null;
}

/**
 * A Buffer's bytes as a ResourceTemplate's lines (the first
 * `ResourceTemplate ()`, its descriptors indented a level, its braces),
 * or null if they aren't a template, or one iasl would compile to the
 * same bytes.
 */
export function resourceTemplate(b: Uint8Array): string[] | null {
  if (b.length <= 2) return null;
  const body: string[] = [];
  let depth = 0;
  let dependent = false;
  let o = 0;
  for (;;) {
    if (o >= b.length) return null;
    const tag = b[o];
    let decoded: Decoded | null;
    let length: number;
    if (tag & 0x80) {
      if (o + 3 > b.length) return null;
      length = u16(b, o + 1);
      if (o + 3 + length > b.length) return null;
      decoded = large(tag, b, o, length);
      length += 3;
    } else {
      const type = (tag >> 3) & 0x0f;
      const len = tag & 7;
      length = 1 + len;
      if (o + length > b.length) return null;
      if (type === 0x0f) {
        // The end tag, its checksum zero, last.
        if (len !== 1 || b[o + 1] !== 0 || o + 2 !== b.length) return null;
        if (dependent) return null;
        break;
      }
      if (type === 0x06) {
        // StartDependentFn: its descriptors to the next one or EndDependentFn.
        if (len > 1) return null;
        if (dependent) body.push("}");
        if (len === 0) body.push("StartDependentFnNoPri ()");
        else {
          const p = b[o + 1];
          if (p & 0xf0) return null;
          body.push(`StartDependentFn (${h2(p & 3)}, ${h2((p >> 2) & 3)})`);
        }
        body.push("{");
        dependent = true;
        depth = 1;
        o += length;
        continue;
      }
      if (type === 0x07) {
        if (len !== 0 || !dependent) return null;
        body.push("}", "EndDependentFn ()");
        dependent = false;
        depth = 0;
        o += length;
        continue;
      }
      decoded = small(type, b, o, len);
    }
    if (decoded === null) return null;
    const original = b.subarray(o, o + length);
    if (decoded.bytes.length !== original.length) return null;
    for (let i = 0; i < original.length; i++) {
      if (decoded.bytes[i] !== original[i]) return null;
    }
    for (const l of decoded.lines) body.push("    ".repeat(depth) + l);
    o += length;
  }
  const lines = ["ResourceTemplate ()", "{"];
  for (const l of body) lines.push("    " + l);
  lines.push("}");
  return lines;
}

/**
 * A field's Connection's Buffer (one descriptor, without an end tag) as
 * its macro, or null if it isn't one iasl would compile to the same bytes.
 */
export function resourceMacro(b: Uint8Array): string | null {
  const t = new Uint8Array(b.length + 2);
  t.set(b);
  t[b.length] = 0x79;
  const lines = resourceTemplate(t);
  if (lines === null) return null;
  const inner = lines.slice(2, -1).map((l) => l.trimStart());
  if (
    inner.length === 0 ||
    inner[0].startsWith("StartDependentFn") ||
    inner.filter((l) => !l.startsWith("{")).length !== 1
  ) {
    return null;
  }
  return inner.join(" ");
}
