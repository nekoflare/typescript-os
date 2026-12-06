// decodeResources against descriptors laid out as ACPI 6.5's section 6.4
// (and ACPICA's amlresrc.h) has them, each built here byte by byte.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Buffer,
  UART_CTS,
  UART_RTS,
  decodeConnections,
  decodeResourceChoices,
  decodeResources,
  evaluate,
  irqTemplate,
  u64ToNumber,
} from "../dist/index.js";
import {
  arg,
  device,
  int,
  loadedWith,
  method,
  name,
  op,
  path,
  store,
  PIN_TEMPLATE,
} from "./aml.js";

const END = [0x79, 0x00];
const ascii = (s) => [...s].map((c) => c.charCodeAt(0));

function le(n, bytes) {
  const out = [];
  for (let i = 0; i < bytes; i++) {
    out.push(Number((BigInt(n) >> BigInt(8 * i)) & 0xffn));
  }
  return out;
}

// A large descriptor: its tag, then its length (of what follows) as a word.
const large = (tag, body) => [tag, ...le(body.length, 2), ...body];

// Word, DWord, QWord (w = 2, 4, 8) and Extended address spaces: resource
// type, general flags, type-specific flags, then granularity, minimum,
// maximum, translation and length. Extended has a revision and a reserved
// byte before them, and a type-specific attribute after.
function addressSpace(
  tag,
  w,
  { type, consumer, specific = 0, min, length, translation = 0, source = [] },
) {
  const head = [type, consumer ? 1 : 0, specific];
  const fields = [
    ...le(0, w),
    ...le(min, w),
    ...le(min + length - 1, w),
    ...le(translation, w),
    ...le(length, w),
  ];
  if (tag === 0x8b) return large(tag, [...head, 1, 0, ...fields, ...le(0, 8)]);
  return large(tag, [...head, ...fields, ...source]);
}

const decode = (...descriptors) =>
  decodeResources(new Uint8Array([...descriptors.flat(), ...END]));

test("IRQ, with and without flags", () => {
  assert.deepEqual(decode([0x22, 0x02, 0x00]), [
    {
      kind: "irq",
      type: "isa",
      irq: 1,
      trigger: "edge",
      polarity: "high",
      shared: false,
    },
  ]);
  // Level, active low, shared: flags 0x18.
  assert.deepEqual(decode([0x23, 0x00, 0x04, 0x18]), [
    {
      kind: "irq",
      type: "isa",
      irq: 10,
      trigger: "level",
      polarity: "low",
      shared: true,
    },
  ]);
  // A mask of several: each, lowest first, bit 15 too.
  assert.deepEqual(
    decode([0x22, 0x09, 0x81]).map((r) => r.irq),
    [0, 3, 8, 15],
  );
});

test("DMA and fixed DMA", () => {
  assert.deepEqual(decode([0x2a, 0x12, 0x00]), [
    { kind: "dma", channel: 1 },
    { kind: "dma", channel: 4 },
  ]);
  // Request line 0x20, channel 3, 32-bit.
  assert.deepEqual(decode([0x55, ...le(0x20, 2), ...le(3, 2), 2]), [
    { kind: "dma", channel: 3 },
  ]);
});

test("I/O and fixed I/O", () => {
  assert.deepEqual(
    decode([0x47, 0x01, ...le(0x3f8, 2), ...le(0x3f8, 2), 1, 8]),
    [{ kind: "io", base: 0x3f8, size: 8, window: false }],
  );
  assert.deepEqual(decode([0x4b, ...le(0x60, 2), 1]), [
    { kind: "io", base: 0x60, size: 1, window: false },
  ]);
});

test("24-bit, 32-bit and fixed memory", () => {
  const mem = (base, size) => ({
    kind: "mem",
    base,
    size,
    prefetchable: false,
    window: false,
  });
  assert.deepEqual(
    decode(
      large(0x81, [
        1,
        ...le(0xd0, 2),
        ...le(0xd0, 2),
        ...le(1, 2),
        ...le(0x10, 2),
      ]),
    ),
    [mem(0xd000, 0x1000)],
  );
  assert.deepEqual(
    decode(
      large(0x85, [
        1,
        ...le(0xfed00000, 4),
        ...le(0xfed00000, 4),
        ...le(1, 4),
        ...le(0x400, 4),
      ]),
    ),
    [mem(0xfed00000, 0x400)],
  );
  assert.deepEqual(
    decode(large(0x86, [1, ...le(0xfee00000, 4), ...le(0x1000, 4)])),
    [mem(0xfee00000, 0x1000)],
  );
});

test("Word, DWord, QWord and Extended address spaces", () => {
  // A bridge's bus numbers, its I/O window, a device's prefetchable memory (MEM_ 3: bits 1-2).
  assert.deepEqual(
    decode(
      addressSpace(0x88, 2, {
        type: 2,
        consumer: false,
        min: 0,
        length: 0x100,
      }),
    ),
    [{ kind: "bus", base: 0, size: 0x100 }],
  );
  assert.deepEqual(
    decode(
      addressSpace(0x87, 4, {
        type: 1,
        consumer: false,
        min: 0xd00,
        length: 0xf300,
      }),
    ),
    [{ kind: "io", base: 0xd00, size: 0xf300, window: true }],
  );
  assert.deepEqual(
    decode(
      addressSpace(0x8a, 8, {
        type: 0,
        consumer: true,
        specific: 6,
        min: 0x80_0000_0000,
        length: 0x1000_0000,
        translation: 0x1000,
      }),
    ),
    [
      {
        kind: "mem",
        base: 0x80_0000_1000,
        size: 0x1000_0000,
        prefetchable: true,
        window: false,
      },
    ],
  );
  assert.deepEqual(
    decode(
      addressSpace(0x8b, 8, {
        type: 0,
        consumer: true,
        min: 0x1000_0000,
        length: 0x1000,
      }),
    ),
    [
      {
        kind: "mem",
        base: 0x1000_0000,
        size: 0x1000,
        prefetchable: false,
        window: false,
      },
    ],
  );
});

test("Extended Interrupt", () => {
  // Consumer, edge, active low, shared; two GSIs.
  assert.deepEqual(decode(large(0x89, [0x0f, 2, ...le(40, 4), ...le(41, 4)])), [
    {
      kind: "irq",
      type: "gsi",
      gsi: 40,
      trigger: "edge",
      polarity: "low",
      shared: true,
    },
    {
      kind: "irq",
      type: "gsi",
      gsi: 41,
      trigger: "edge",
      polarity: "low",
      shared: true,
    },
  ]);
});

test("empty ranges and unknown descriptors are left out", () => {
  assert.deepEqual(
    decode(
      [0x47, 0x01, ...le(0x80, 2), ...le(0x80, 2), 1, 0],
      large(0x84, [0x01, 0x02]),
    ),
    [],
  );
});

test("a descriptor past the end of the template throws", () => {
  assert.throws(
    () => decodeResources(new Uint8Array([0x47, 0x01, 0x60])),
    /runs past the end/,
  );
  assert.throws(
    () => decodeResources(new Uint8Array([0x86, 0x09, 0x00, 0x01])),
    /runs past the end/,
  );
});

test("a descriptor too short for its type throws", () => {
  // An I/O descriptor of 3 bytes (7 is its size), a DWord address space of 4 (23).
  assert.throws(
    () => decode([0x43, 0x01, 0x60, 0x00]),
    /type 0x8 has 3 bytes, too few/,
  );
  assert.throws(
    () => decode(large(0x87, [1, 0, 0, 0])),
    /type 0x7 has 4 bytes, too few/,
  );
  // Longer than the shortest is fine: an IRQ without flags, an address space with a resource source.
  assert.equal(decode([0x22, 0x01, 0x00]).length, 1);
  assert.equal(
    decode(
      addressSpace(0x88, 2, {
        type: 2,
        consumer: false,
        min: 0,
        length: 1,
        source: [0, ...ascii("^PCI0"), 0],
      }),
    ).length,
    1,
  );
});

test("dependent functions' resources come out in one list", () => {
  // StartDependentFn (with a priority byte), an I/O port; StartDependentFnNoPri, another; EndDependentFn.
  const io = (base) => [0x47, 0x01, ...le(base, 2), ...le(base, 2), 1, 8];
  assert.deepEqual(decode([0x31, 0x00], io(0x3f8), [0x30], io(0x2f8), [0x38]), [
    { kind: "io", base: 0x3f8, size: 8, window: false },
    { kind: "io", base: 0x2f8, size: 8, window: false },
  ]);
});

test("decodeResourceChoices tells a _PRS's alternatives apart", () => {
  const io = (base) => [0x47, 0x01, ...le(base, 2), ...le(base, 2), 1, 8];
  const port = (base) => ({ kind: "io", base, size: 8, window: false });
  const prs = new Uint8Array([
    // DMA channel 2 in every choice, then StartDependentFn (0, 2): good
    // compatibility, suboptimal performance; StartDependentFnNoPri:
    // acceptable both; EndDependentFn; then I/O 0x60, in every choice too.
    ...[0x2a, 0x04, 0x00],
    ...[0x31, 0x08],
    ...io(0x3f8),
    ...[0x30],
    ...io(0x2f8),
    ...io(0x3e8),
    ...[0x38],
    ...io(0x60),
    ...END,
  ]);
  assert.deepEqual(decodeResourceChoices(prs), {
    common: [{ kind: "dma", channel: 2 }, port(0x60)],
    alternatives: [
      {
        compatibility: "good",
        performance: "suboptimal",
        resources: [port(0x3f8)],
      },
      {
        compatibility: "acceptable",
        performance: "acceptable",
        resources: [port(0x2f8), port(0x3e8)],
      },
    ],
  });
  // A template without dependent functions has no alternatives.
  assert.deepEqual(
    decodeResourceChoices(new Uint8Array([...io(0x60), ...END])),
    {
      common: [port(0x60)],
      alternatives: [],
    },
  );
});

test("each decodeResources() gives a list of its own, after one that threw too", () => {
  const io = (base) => [0x47, 0x01, ...le(base, 2), ...le(base, 2), 1, 8];
  const first = decodeResources(
    new Uint8Array([...io(0x60), ...io(0x64), ...END]),
  );
  // One that throws after a resource, then a shorter one.
  assert.throws(() =>
    decodeResources(new Uint8Array([...io(0x70), 0x47, 0x01, 0x60])),
  );
  const second = decodeResources(new Uint8Array([...io(0x80), ...END]));
  assert.deepEqual(
    first.map((r) => r.base),
    [0x60, 0x64],
  );
  assert.deepEqual(
    second.map((r) => r.base),
    [0x80],
  );
});

test("irqTemplate writes an interrupt as iasl compiles it, and decodes back", () => {
  const isa = (irq, trigger, polarity, shared) => ({
    kind: "irq",
    type: "isa",
    irq,
    trigger,
    polarity,
    shared,
  });
  const gsi = (n, trigger, polarity, shared) => ({
    kind: "irq",
    type: "gsi",
    gsi: n,
    trigger,
    polarity,
    shared,
  });
  // The bytes are iasl's (20251212) of the ASL in each comment.
  const cases = [
    // IRQ (Level, ActiveLow, Shared) {11}
    [isa(11, "level", "low", true), [0x23, 0x00, 0x08, 0x18, ...END]],
    // IRQ (Edge, ActiveHigh, Exclusive) {5}
    [isa(5, "edge", "high", false), [0x23, 0x20, 0x00, 0x01, ...END]],
    // Interrupt (ResourceConsumer, Level, ActiveLow, Shared) {16}
    [
      gsi(16, "level", "low", true),
      [0x89, 0x06, 0x00, 0x0d, 0x01, 0x10, 0x00, 0x00, 0x00, ...END],
    ],
    // Interrupt (ResourceConsumer, Edge, ActiveHigh, Exclusive) {0x12345678}
    [
      gsi(0x12345678, "edge", "high", false),
      [0x89, 0x06, 0x00, 0x03, 0x01, 0x78, 0x56, 0x34, 0x12, ...END],
    ],
    [
      gsi(0xffffffff, "edge", "low", false),
      [0x89, 0x06, 0x00, 0x07, 0x01, 0xff, 0xff, 0xff, 0xff, ...END],
    ],
  ];
  for (const [irq, bytes] of cases) {
    assert.deepEqual([...irqTemplate(irq)], bytes);
    assert.deepEqual(decodeResources(irqTemplate(irq)), [irq]);
  }
  assert.throws(() => irqTemplate(isa(16, "edge", "high", false)), RangeError);
  assert.throws(() => irqTemplate(isa(-1, "edge", "high", false)), RangeError);
  assert.throws(
    () => irqTemplate(gsi(2 ** 32, "edge", "high", false)),
    RangeError,
  );
});

test("irqTemplate is what an interrupt link's _SRS reads its IRQ from", () => {
  // Device (LNKA) { Name (_HID, EisaId ("PNP0C0F")) Name (CUR, 0)
  //   Method (_SRS, 1) { CreateWordField (Arg0, 1, IRQ0) CUR = IRQ0 } }
  const { aml } = loadedWith([
    ...device("LNKA", [
      ...name("CUR_", int(0)),
      ...method("_SRS", 1, [
        ...op(0x8b, arg(0), int(1), path("IRQ0")),
        ...store(path("IRQ0"), path("CUR_")),
      ]),
    ]),
  ]);
  const t = irqTemplate({
    kind: "irq",
    type: "isa",
    irq: 11,
    trigger: "level",
    polarity: "low",
    shared: true,
  });
  assert.notEqual(evaluate(aml, "\\LNKA._SRS", [new Buffer(t)]), null);
  assert.equal(u64ToNumber(evaluate(aml, "\\LNKA.CUR_").v), 1 << 11);
});

// Each template is iasl's (20251212) of the ASL above it.
const CONNECTIONS = [
  [
    // GpioInt (Level, ActiveLow, ExclusiveAndWake, PullUp, 0x01F4,
    //   "\\_SB.GPI0", 0x00, ResourceConsumer, ) { 0x0012 }
    [
      140,
      32,
      0,
      1,
      0,
      1,
      0,
      18,
      0,
      1,
      0,
      0,
      244,
      1,
      23,
      0,
      0,
      25,
      0,
      35,
      0,
      0,
      0,
      18,
      0,
      ...ascii("\\_SB.GPI0"),
      0,
      ...END,
    ],
    {
      kind: "gpio-int",
      controller: "\\_SB.GPI0",
      pins: [0x12],
      trigger: "level",
      polarity: "low",
      shared: false,
      wake: true,
      pull: "up",
      debounce: 5,
    },
  ],
  [
    // GpioIo (Shared, PullNone, 0x0000, 0x00C8, IoRestrictionOutputOnly,
    //   "\\_SB.GPI0", 0x00, ResourceConsumer, ) { 0x0003, 0x0004 }
    [
      140,
      34,
      0,
      1,
      1,
      1,
      0,
      10,
      0,
      3,
      200,
      0,
      0,
      0,
      23,
      0,
      0,
      27,
      0,
      37,
      0,
      0,
      0,
      3,
      0,
      4,
      0,
      ...ascii("\\_SB.GPI0"),
      0,
      ...END,
    ],
    {
      kind: "gpio-io",
      controller: "\\_SB.GPI0",
      pins: [3, 4],
      restriction: "output",
      shared: true,
      pull: "none",
      driveStrength: 2,
      debounce: 0,
    },
  ],
  [
    // I2cSerialBusV2 (0x002C, ControllerInitiated, 0x00061A80,
    //   AddressingMode7Bit, "\\_SB.PCI0.I2C1", 0x00, ResourceConsumer, ,
    //   Exclusive, )
    [
      142,
      30,
      0,
      2,
      0,
      1,
      2,
      0,
      0,
      1,
      6,
      0,
      128,
      26,
      6,
      0,
      44,
      0,
      ...ascii("\\_SB.PCI0.I2C1"),
      0,
      ...END,
    ],
    {
      kind: "i2c",
      controller: "\\_SB.PCI0.I2C1",
      address: 0x2c,
      tenBit: false,
      speed: 400000,
      shared: false,
    },
  ],
  [
    // SpiSerialBusV2 (0x0001, PolarityHigh, ThreeWireMode, 0x10,
    //   ControllerInitiated, 0x00F42400, ClockPolarityHigh, ClockPhaseSecond,
    //   "\\_SB.PCI0.SPI1", 0x00, ResourceConsumer, , Shared, )
    [
      142,
      33,
      0,
      2,
      0,
      2,
      6,
      3,
      0,
      1,
      9,
      0,
      0,
      36,
      244,
      0,
      16,
      1,
      1,
      1,
      0,
      ...ascii("\\_SB.PCI0.SPI1"),
      0,
      ...END,
    ],
    {
      kind: "spi",
      controller: "\\_SB.PCI0.SPI1",
      device: 1,
      speed: 16000000,
      dataBits: 16,
      clockPolarity: "high",
      clockPhase: "second",
      selectHigh: true,
      threeWire: true,
      shared: true,
    },
  ],
  [
    // UartSerialBusV2 (0x0001C200, DataBitsEight, StopBitsOne, 0xC0,
    //   LittleEndian, ParityTypeNone, FlowControlHardware, 0x0040, 0x0080,
    //   "\\_SB.URT0", 0x00, ResourceConsumer, , Exclusive, )
    [
      142,
      29,
      0,
      2,
      0,
      3,
      2,
      53,
      0,
      1,
      10,
      0,
      0,
      194,
      1,
      0,
      64,
      0,
      128,
      0,
      0,
      192,
      ...ascii("\\_SB.URT0"),
      0,
      ...END,
    ],
    {
      kind: "uart",
      controller: "\\_SB.URT0",
      baud: 115200,
      dataBits: 8,
      stopBits: 1,
      parity: "none",
      flowControl: "hardware",
      bigEndian: false,
      rxFifo: 64,
      txFifo: 128,
      lines: UART_RTS | UART_CTS,
      shared: false,
    },
  ],
  [
    // I2cSerialBusV2 (0x0015, ControllerInitiated, 0x000186A0,
    //   AddressingMode10Bit, "I2C2", 0x00, ResourceConsumer, , Exclusive,
    //   RawDataBuffer () {0x01, 0x02}): vendor data before the source.
    [
      142,
      22,
      0,
      2,
      0,
      1,
      2,
      1,
      0,
      1,
      8,
      0,
      160,
      134,
      1,
      0,
      21,
      0,
      1,
      2,
      ...ascii("I2C2"),
      0,
      ...END,
    ],
    {
      kind: "i2c",
      controller: "I2C2",
      address: 0x15,
      tenBit: true,
      speed: 100000,
      shared: false,
    },
  ],
];

test("decodeConnections decodes GPIO, I2C, SPI and UART descriptors", () => {
  for (const [bytes, want] of CONNECTIONS) {
    assert.deepEqual(decodeConnections(new Uint8Array(bytes)), [want]);
    // They aren't Resources.
    assert.deepEqual(decodeResources(new Uint8Array(bytes)), []);
  }
  // All in one template, with an IRQ among them, in their order.
  const all = [
    0x22,
    0x00,
    0x04,
    ...CONNECTIONS.flatMap(([b]) => b.slice(0, -2)),
    ...END,
  ];
  assert.deepEqual(
    decodeConnections(new Uint8Array(all)),
    CONNECTIONS.map(([, c]) => c),
  );
});

test("decodeConnections decodes pin, ClockInput and CSI-2 descriptors (iasl's bytes)", () => {
  const gpi0 = "\\_SB.GPI0";
  assert.deepEqual(decodeConnections(new Uint8Array(PIN_TEMPLATE)), [
    {
      kind: "pin-function",
      controller: gpi0,
      pins: [2, 3],
      function: 0x1234,
      pull: "up",
      shared: false,
    },
    {
      kind: "pin-function",
      controller: gpi0,
      pins: [16],
      function: 5,
      pull: "default",
      shared: true,
    },
    {
      kind: "pin-config",
      controller: gpi0,
      pins: [2, 3],
      config: "bias-pull-up",
      value: 10000,
      shared: false,
      consumer: true,
    },
    {
      kind: "pin-config",
      controller: gpi0,
      pins: [7],
      config: 0x80,
      value: 0x12345678,
      shared: true,
      consumer: false,
    },
    { kind: "pin-group", label: "group1", pins: [2, 3], consumer: false },
    { kind: "pin-group", label: "g2", pins: [9], consumer: false },
    {
      kind: "pin-group-function",
      controller: gpi0,
      group: "group1",
      function: 4,
      shared: false,
      consumer: true,
    },
    {
      kind: "pin-group-function",
      controller: gpi0,
      group: "g2",
      function: 6,
      shared: true,
      consumer: true,
    },
    {
      kind: "pin-group-config",
      controller: gpi0,
      group: "group1",
      config: "slew-rate",
      value: 1,
      shared: false,
      consumer: true,
    },
    {
      kind: "pin-group-config",
      controller: gpi0,
      group: "g2",
      config: "bias-high-impedance",
      value: 0x1000,
      shared: true,
      consumer: true,
    },
    {
      kind: "clock-input",
      controller: gpi0,
      variable: false,
      numerator: 10000000,
      divisor: 1,
      scale: "Hz",
      frequency: 10000000,
    },
    {
      kind: "clock-input",
      controller: null,
      variable: true,
      numerator: 50,
      divisor: 3,
      scale: "MHz",
      frequency: (50 / 3) * 1e6,
    },
    {
      kind: "csi2",
      controller: gpi0,
      phy: "d-phy",
      localPort: 2,
      deviceInitiated: false,
      shared: false,
    },
    {
      kind: "csi2",
      controller: gpi0,
      phy: 3,
      localPort: 5,
      deviceInitiated: true,
      shared: false,
    },
  ]);
  const END = [0x79, 0];
  const pinFunction = PIN_TEMPLATE.slice(0, 32);
  // Its source's offset past its end, or before its pins'.
  for (const [i, v] of [
    [12, 40],
    [12, 0x10],
  ]) {
    const b = [...pinFunction, ...END];
    b[i] = v;
    assert.throws(() => decodeConnections(new Uint8Array(b)), /offsets/);
  }
  // A ClockInput with a reserved scale, or a divisor of 0, has no frequency.
  const clock = [...PIN_TEMPLATE.slice(337, 350), ...END];
  clock[4] = 7;
  assert.equal(decodeConnections(new Uint8Array(clock))[0].frequency, null);
  assert.equal(decodeConnections(new Uint8Array(clock))[0].scale, 3);
  clock[4] = 1;
  clock[6] = 0;
  assert.equal(decodeConnections(new Uint8Array(clock))[0].frequency, null);
  // Too short for a ClockInput, or a PinGroup.
  for (const b of [
    [0x93, 9, 0, 1, 0, 0, 1, 0, 1, 0, 0, 0, ...END],
    [0x90, 10, 0, ...new Array(10).fill(0), ...END],
  ]) {
    assert.throws(() => decodeConnections(new Uint8Array(b)), /too few/);
  }
});

test("decodeConnections refuses descriptors that don't fit", () => {
  const gpio = CONNECTIONS[0][0];
  const i2c = CONNECTIONS[2][0];
  // The source past the descriptor's end.
  const far = [...gpio];
  far[17] = 200;
  assert.throws(() => decodeConnections(new Uint8Array(far)), /offsets/);
  // Too short for a GPIO descriptor.
  assert.throws(
    () => decodeConnections(new Uint8Array([0x8c, 3, 0, 1, 0, 1, ...END])),
    /too few/,
  );
  // I2C data of 5 bytes, fewer than its 6.
  const short = [...i2c];
  short[10] = 5;
  assert.throws(() => decodeConnections(new Uint8Array(short)), /too few/);
  // Data past the descriptor's end.
  const long = [...i2c];
  long[10] = 100;
  assert.throws(() => decodeConnections(new Uint8Array(long)), /past its end/);
  // Running past the template's end.
  assert.throws(
    () => decodeConnections(new Uint8Array(i2c.slice(0, 20))),
    /past the end/,
  );
});
