// The static tables' parsers, against tables built here byte by byte.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  parseBgrt,
  parseDbg2,
  parseDmar,
  parseEcdt,
  parseFacs,
  parseFadt,
  parseHpet,
  parseIvrs,
  parseLpit,
  parseMadt,
  parseMcfg,
  parseRsdp,
  parseSlit,
  parseSpcr,
  parseSrat,
  rootTables,
  tableHeader,
} from "../dist/index.js";

const le = (v, n) => {
  const out = [];
  let x = BigInt(v);
  for (let i = 0; i < n; i++) {
    out.push(Number(x & 0xffn));
    x >>= 8n;
  }
  return out;
};
const ascii = (s, n) => [...s.padEnd(n, "\0")].map((c) => c.charCodeAt(0));
/** A Generic Address Structure. */
const gas = (space, width, offset, access, address) => [
  space,
  width,
  offset,
  access,
  ...le(address, 8),
];

/** A table: its header (with its length and checksum), then `body`, at least `size` bytes. */
function table(sig, revision, body, size = 0) {
  const b = new Uint8Array(Math.max(36 + body.length, size));
  b.set(ascii(sig, 4), 0);
  b.set(le(b.length, 4), 4);
  b[8] = revision;
  b.set(ascii("OEMID", 6), 10);
  b.set(ascii("TABLE", 8), 16);
  b.set(le(7, 4), 24);
  b.set(ascii("INTL", 4), 28);
  b.set(le(0x20240101, 4), 32);
  b.set(body, 36);
  let sum = 0;
  for (const x of b) sum += x;
  b[9] = -sum & 0xff;
  return b;
}

/** Puts `bytes` at offset `o` of `b`, then sets its checksum again. */
function put(b, o, bytes) {
  b.set(bytes, o);
  b[9] = 0;
  let sum = 0;
  for (const x of b) sum += x;
  b[9] = -sum & 0xff;
}

test("tableHeader reads the header and checks the sum", () => {
  const t = table("SSDT", 2, [1, 2, 3]);
  assert.deepEqual(tableHeader(t), {
    signature: "SSDT",
    length: 39,
    revision: 2,
    checksumOk: true,
    oemId: "OEMID",
    oemTableId: "TABLE",
    oemRevision: 7,
    creatorId: "INTL",
    creatorRevision: 0x20240101,
  });
  t[37]++;
  assert.equal(tableHeader(t).checksumOk, false);
  // Fewer bytes than the header says: not ok.
  assert.equal(
    tableHeader(table("SSDT", 2, [0, 0]).subarray(0, 37)).checksumOk,
    false,
  );
  assert.throws(() => tableHeader(new Uint8Array(35)), RangeError);
});

test("parseRsdp and rootTables", () => {
  const r = new Uint8Array(36);
  r.set(ascii("RSD PTR ", 8), 0);
  r.set(ascii("OEMID", 6), 9);
  r[15] = 2;
  r.set(le(0x7fff0000, 4), 16);
  r.set(le(36, 4), 20);
  r.set(le(0x1_0000_0000, 8), 24);
  let s = 0;
  for (let i = 0; i < 20; i++) s += r[i];
  r[8] = -s & 0xff;
  s = 0;
  for (const x of r) s += x;
  r[32] = -s & 0xff;
  assert.deepEqual(parseRsdp(r), {
    revision: 2,
    oemId: "OEMID",
    rsdt: 0x7fff0000,
    xsdt: 0x1_0000_0000,
    checksumOk: true,
  });
  assert.equal(parseRsdp(new Uint8Array(20)), null);
  const xsdt = table("XSDT", 1, [
    ...le(0x1000, 8),
    ...le(0, 8),
    ...le(0x2_0000_3000, 8),
  ]);
  assert.deepEqual(rootTables(xsdt), [0x1000, 0x2_0000_3000]);
  const rsdt = table("RSDT", 1, [...le(0x1000, 4), ...le(0x2000, 4)]);
  assert.deepEqual(rootTables(rsdt), [0x1000, 0x2000]);
});

test("parseFadt takes X_ registers, else the ports, as uACPI does", () => {
  // Revision 6's 276 bytes, which say 5.
  const f = table("FACP", 5, [], 276);
  put(f, 36, le(0x8000, 4)); // FIRMWARE_CTRL
  put(f, 40, le(0x9000, 4)); // DSDT
  put(f, 45, [2]); // mobile
  put(f, 46, le(9, 2));
  put(f, 56, le(0x1800, 4)); // PM1a_EVT_BLK
  put(f, 64, le(0x1804, 4)); // PM1a_CNT_BLK
  put(f, 76, le(0x1808, 4)); // PM_TMR_BLK
  put(f, 80, le(0x1820, 4)); // GPE0_BLK
  put(f, 88, [4, 2, 0, 4, 32, 0]); // the lengths
  put(f, 109, le(0b10011, 2)); // legacy devices, 8042, ASPM controls
  put(f, 112, le((1 << 4) | (1 << 8) | (1 << 10) | (1 << 21), 4));
  put(f, 116, gas(1, 8, 0, 1, 0xcf9));
  put(f, 128, [6]);
  put(f, 132, le(0xdead0000, 8)); // X_FIRMWARE_CTRL: not taken
  put(f, 140, le(0x1_0000_9000, 8)); // X_DSDT: taken
  put(f, 172, gas(1, 16, 0, 2, 0x1904)); // X_PM1a_CNT_BLK: taken
  const x = parseFadt(f);
  assert.equal(x.revision, 6);
  assert.equal(x.facs, 0x8000);
  assert.equal(x.dsdt, 0x1_0000_9000);
  assert.equal(x.preferredPmProfile, 2);
  assert.equal(x.sciInterrupt, 9);
  assert.deepEqual(x.pm1aEvent, {
    space: 1,
    bitWidth: 32,
    bitOffset: 0,
    accessSize: 0,
    address: 0x1800,
  });
  assert.deepEqual(x.pm1aControl, {
    space: 1,
    bitWidth: 16,
    bitOffset: 0,
    accessSize: 2,
    address: 0x1904,
  });
  assert.equal(x.pmTimer.address, 0x1808);
  assert.equal(x.gpe0.bitWidth, 255); // 32 bytes: as wide as a GAS can say
  assert.equal(x.pm1bEvent, null);
  assert.equal(x.gpe1, null);
  assert.equal(x.legacyDevices && x.has8042 && x.pcieAspmControls, true);
  assert.equal(x.vgaNotPresent, false);
  assert.equal(x.powerButtonDevice && x.timer32 && x.lowPowerS0Idle, true);
  assert.equal(x.hardwareReduced, false);
  assert.deepEqual(x.resetRegister, {
    space: 1,
    bitWidth: 8,
    bitOffset: 0,
    accessSize: 1,
    address: 0xcf9,
  });
  assert.equal(x.resetValue, 6);

  // Without RESET_REG_SUP there's no reset register.
  put(f, 112, le(0, 4));
  assert.equal(parseFadt(f).resetRegister, null);
  // Hardware-reduced: no ports for X_ fields that aren't there.
  put(f, 112, le(1 << 20, 4));
  put(f, 244, gas(0, 8, 0, 1, 0xfe000000));
  const hw = parseFadt(f);
  assert.equal(hw.hardwareReduced, true);
  assert.equal(hw.pm1aEvent, null);
  assert.equal(hw.pm1aControl.address, 0x1904);
  assert.equal(hw.sleepControl.address, 0xfe000000);

  // ACPI 1.0's 116 bytes: revision 1, IAPC_BOOT_ARCH and the profile reserved.
  const old = table("FACP", 1, [], 116);
  put(old, 40, le(0x9000, 4));
  put(old, 45, [7]);
  put(old, 109, le(3, 2));
  const o = parseFadt(old);
  assert.equal(o.revision, 1);
  assert.equal(o.dsdt, 0x9000);
  assert.equal(o.preferredPmProfile, 0);
  assert.equal(o.legacyDevices, false);
  assert.equal(o.sleepControl, null);
});

test("parseFacs", () => {
  const f = new Uint8Array(64);
  f.set(ascii("FACS", 4), 0);
  f.set(le(64, 4), 4);
  f.set(le(0x1234, 4), 8);
  f.set(le(0x9a000, 4), 12);
  f.set(le(3, 4), 20);
  f.set(le(0x1_0000_0000, 8), 24);
  f[32] = 2;
  assert.deepEqual(parseFacs(f), {
    length: 64,
    hardwareSignature: 0x1234,
    wakingVector: 0x9a000,
    xWakingVector: 0x1_0000_0000,
    globalLockOffset: 16,
    s4bios: true,
    wake64: true,
    version: 2,
  });
  assert.equal(parseFacs(new Uint8Array(64)), null);
});

test("parseMadt reads APICs, overrides, NMIs and the GIC's entries", () => {
  const gicc = [
    11,
    80,
    0,
    0,
    ...le(3, 4),
    ...le(4, 4),
    ...le(1 | 8, 4),
    ...le(0, 4),
    ...le(23, 4),
    ...le(0, 8),
    ...le(0x2c000000, 8),
    ...le(0, 8),
    ...le(0, 8),
    ...le(25, 4),
    ...le(0, 8),
    ...le(0x81000100, 8),
    1,
    0,
    0,
    0,
  ];
  const t = table("APIC", 5, [
    ...le(0xfee00000, 4),
    ...le(1, 4),
    0,
    8,
    1,
    0,
    ...le(1, 4), // CPU uid 1, APIC 0, enabled
    0,
    8,
    2,
    1,
    ...le(2, 4), // CPU uid 2, APIC 1, online capable
    1,
    12,
    2,
    0,
    ...le(0xfec00000, 4),
    ...le(0, 4),
    2,
    10,
    0,
    0,
    ...le(2, 4),
    ...le(0, 2), // IRQ 0 on GSI 2
    2,
    10,
    0,
    9,
    ...le(9, 4),
    ...le(0b1101, 2), // IRQ 9 level, high
    3,
    8,
    ...le(0b0111, 2),
    ...le(16, 4),
    4,
    6,
    0xff,
    ...le(5, 2),
    1,
    5,
    12,
    0,
    0,
    ...le(0xfee00000, 8),
    9,
    16,
    0,
    0,
    ...le(300, 4),
    ...le(1, 4),
    ...le(300, 4),
    10,
    12,
    ...le(0, 2),
    ...le(0xffffffff, 4),
    1,
    0,
    0,
    0,
    ...gicc,
    12,
    24,
    0,
    0,
    ...le(0, 4),
    ...le(0x2f000000, 8),
    ...le(0, 4),
    3,
    0,
    0,
    0,
    14,
    16,
    0,
    0,
    ...le(0x2f100000, 8),
    ...le(0x100000, 4),
    15,
    20,
    0,
    0,
    ...le(1, 4),
    ...le(0x2f020000, 8),
    0,
    0,
    0,
    0,
    127,
    4,
    0,
    0, // an OEM's: other
    1,
    12,
    3,
    0,
    ...le(0xfec01000, 4), // cut short: ends the list
  ]);
  const m = parseMadt(t);
  assert.equal(m.localApicAddress, 0xfee00000);
  assert.equal(m.pcatCompat, true);
  assert.deepEqual(m.cpus, [
    { uid: 1, id: 0, enabled: true, onlineCapable: false },
    { uid: 2, id: 1, enabled: false, onlineCapable: true },
    { uid: 300, id: 300, enabled: true, onlineCapable: false },
  ]);
  assert.deepEqual(m.ioApics, [{ id: 2, address: 0xfec00000, gsiBase: 0 }]);
  assert.deepEqual(m.overrides, [
    { bus: 0, source: 0, gsi: 2, polarity: "bus", trigger: "bus" },
    { bus: 0, source: 9, gsi: 9, polarity: "high", trigger: "level" },
  ]);
  assert.deepEqual(m.nmiSources, [
    { gsi: 16, polarity: "low", trigger: "edge" },
  ]);
  assert.deepEqual(m.localNmis, [
    { uid: 0xff, lint: 1, polarity: "high", trigger: "edge" },
    { uid: 0xffffffff, lint: 1, polarity: "bus", trigger: "bus" },
  ]);
  assert.equal(m.gicc.length, 1);
  assert.equal(m.gicc[0].uid, 4);
  assert.equal(m.gicc[0].id, 0x81000100);
  assert.equal(m.gicc[0].onlineCapable, true);
  assert.equal(m.gicc[0].performanceInterrupt, 23);
  assert.equal(m.gicc[0].vgicMaintenanceInterrupt, 25);
  assert.equal(m.gicc[0].physicalBase, 0x2c000000);
  assert.equal(m.gicc[0].efficiencyClass, 1);
  assert.deepEqual(m.gicd, [
    { id: 0, base: 0x2f000000, systemVectorBase: 0, version: 3 },
  ]);
  assert.deepEqual(m.gicr, [{ base: 0x2f100000, length: 0x100000 }]);
  assert.deepEqual(m.gicIts, [{ id: 1, base: 0x2f020000 }]);
  assert.deepEqual(m.other, [127]);
});

test("parseMcfg, parseHpet and parseEcdt", () => {
  const mcfg = table("MCFG", 1, [
    ...le(0, 8),
    ...le(0xe0000000, 8),
    ...le(0, 2),
    0,
    255,
    0,
    0,
    0,
    0,
    ...le(0x4_0000_0000, 8),
    ...le(1, 2),
    0,
    63,
    0,
    0,
    0,
    0,
  ]);
  assert.deepEqual(parseMcfg(mcfg), [
    { base: 0xe0000000, segment: 0, startBus: 0, endBus: 255 },
    { base: 0x4_0000_0000, segment: 1, startBus: 0, endBus: 63 },
  ]);
  // Intel's HPET: revision 1, 8 comparators, 64 bits, legacy routing.
  const hpet = table("HPET", 1, [
    ...le(0x8086a701, 4),
    ...gas(0, 64, 0, 0, 0xfed00000),
    0,
    ...le(0x37ee, 2),
    0,
  ]);
  assert.deepEqual(parseHpet(hpet), {
    base: {
      space: 0,
      bitWidth: 64,
      bitOffset: 0,
      accessSize: 0,
      address: 0xfed00000,
    },
    number: 0,
    hardwareRevision: 1,
    comparators: 8,
    counter64: true,
    legacyReplacement: true,
    vendorId: 0x8086,
    minimumTick: 0x37ee,
    pageProtection: 0,
  });
  const ecdt = table("ECDT", 1, [
    ...gas(1, 8, 0, 1, 0x66),
    ...gas(1, 8, 0, 1, 0x62),
    ...le(0, 4),
    0x16,
    ...ascii("\\_SB.PCI0.LPCB.EC0", 19),
  ]);
  assert.deepEqual(parseEcdt(ecdt), {
    control: {
      space: 1,
      bitWidth: 8,
      bitOffset: 0,
      accessSize: 1,
      address: 0x66,
    },
    data: { space: 1, bitWidth: 8, bitOffset: 0, accessSize: 1, address: 0x62 },
    uid: 0,
    gpe: 0x16,
    path: "\\_SB.PCI0.LPCB.EC0",
  });
});

test("parseBgrt, parseSrat and parseSlit", () => {
  const bgrt = table("BGRT", 1, [
    ...le(1, 2),
    0b011,
    0,
    ...le(0x8a000000, 8),
    ...le(576, 4),
    ...le(196, 4),
  ]);
  assert.deepEqual(parseBgrt(bgrt), {
    version: 1,
    displayed: true,
    orientation: 90,
    imageType: 0,
    imageAddress: 0x8a000000,
    x: 576,
    y: 196,
  });
  const srat = table("SRAT", 3, [
    ...le(1, 4),
    ...le(0, 8),
    0,
    16,
    1,
    4,
    ...le(1, 4),
    0,
    2,
    0,
    0,
    ...le(7, 4), // APIC 4 in domain 0x201
    0,
    16,
    0,
    5,
    ...le(0, 4),
    0,
    0,
    0,
    0,
    ...le(0, 4), // disabled: left out
    1,
    40,
    ...le(1, 4),
    0,
    0,
    ...le(0x1_0000_0000, 8),
    ...le(0x4000_0000, 8),
    ...le(0, 4),
    ...le(0b011, 4),
    ...le(0, 8),
    2,
    24,
    0,
    0,
    ...le(2, 4),
    ...le(300, 4),
    ...le(1, 4),
    ...le(0, 4),
    ...le(0, 4),
    3,
    18,
    ...le(3, 4),
    ...le(9, 4),
    ...le(1, 4),
    ...le(0, 4),
    4,
    12,
    ...le(3, 4),
    0,
    0,
    ...le(1, 4),
    5,
    32,
    ...new Array(30).fill(0), // a generic initiator's: other
  ]);
  assert.deepEqual(parseSrat(srat), {
    processors: [
      { kind: "apic", id: 4, domain: 0x201, clockDomain: 7 },
      { kind: "x2apic", id: 300, domain: 2, clockDomain: 0 },
      { kind: "gicc", id: 9, domain: 3, clockDomain: 0 },
    ],
    memory: [
      {
        base: 0x1_0000_0000,
        length: 0x4000_0000,
        domain: 1,
        hotPluggable: true,
        nonVolatile: false,
      },
    ],
    its: [{ id: 1, domain: 3 }],
    other: [5],
  });
  const slit = table("SLIT", 1, [...le(2, 8), 10, 21, 21, 10]);
  assert.deepEqual(parseSlit(slit), [
    [10, 21],
    [21, 10],
  ]);
  // Too short for its second row.
  assert.deepEqual(parseSlit(table("SLIT", 1, [...le(2, 8), 10, 21, 21])), [
    [10, 21],
  ]);
});

test("parseSpcr, parseDbg2 and parseLpit", () => {
  const spcr = table("SPCR", 2, [
    0,
    0,
    0,
    0,
    ...gas(1, 8, 0, 1, 0x3f8),
    0b11,
    4,
    ...le(4, 4),
    7,
    0,
    1,
    0b010,
    2,
    0,
    ...le(0xffff, 2),
    ...le(0xffff, 2),
    0,
    0,
    0,
    ...le(0, 4),
    0,
    ...le(0, 4),
  ]);
  const s = parseSpcr(spcr);
  assert.equal(s.base.address, 0x3f8);
  assert.equal(s.interruptType, 3);
  assert.equal(s.irq, 4);
  assert.equal(s.gsi, 4);
  assert.equal(s.baudRate, 115200);
  assert.equal(s.rtsCts && !s.dcd && !s.xonXoff, true);
  assert.equal(s.terminalType, 2);
  assert.equal(s.pci.vendor, 0xffff);
  assert.equal(s.uartClock, 0); // revision 2 has none
  // A port: its header, a register, its size, its path.
  const port = [
    0,
    ...le(22 + 12 + 4 + 2, 2),
    1,
    ...le(2, 2),
    ...le(38, 2),
    ...le(0, 2),
    ...le(0, 2),
    ...le(0x8000, 2),
    ...le(0, 2),
    0,
    0,
    ...le(22, 2),
    ...le(34, 2),
    ...gas(1, 8, 0, 0, 0x3f8),
    ...le(8, 4),
    ...ascii(".", 2),
  ];
  const dbg2 = table("DBG2", 0, [
    ...le(44, 4),
    ...le(2, 4),
    ...port,
    ...port.slice(0, 10),
  ]);
  assert.deepEqual(parseDbg2(dbg2), [
    {
      type: 0x8000,
      subtype: 0,
      registers: [
        { space: 1, bitWidth: 8, bitOffset: 0, accessSize: 0, address: 0x3f8 },
      ],
      sizes: [8],
      path: ".",
    },
  ]);
  const state = (id, flags) => [
    ...le(0, 4),
    ...le(56, 4),
    ...le(id, 2),
    0,
    0,
    ...le(flags, 4),
    ...gas(0x7f, 1, 2, 0, 0x60),
    ...le(30000, 4),
    ...le(3000, 4),
    ...gas(0x7f, 64, 0, 0, 0x632),
    ...le(0, 8),
  ];
  const lpit = parseLpit(
    table("LPIT", 1, [...state(0, 0), ...state(1, 1), ...state(2, 2)]),
  );
  assert.deepEqual(
    lpit.map((x) => [x.id, x.counterUnavailable]),
    [
      [0, false],
      [2, true],
    ],
  );
  assert.equal(lpit[0].trigger.address, 0x60);
  assert.equal(lpit[0].minimumResidency, 30000);
  assert.equal(lpit[0].residencyCounter.address, 0x632);
});

test("parseDmar reads the remapping units, reserved memory and scopes", () => {
  const scope = (type, id, bus, ...path) => [
    type,
    6 + 2 * path.length,
    0,
    0,
    id,
    bus,
    ...path.flat(),
  ];
  const drhd = (flags, base, ...scopes) => {
    const s = scopes.flat();
    return [
      ...le(0, 2),
      ...le(16 + s.length, 2),
      flags,
      0,
      ...le(0, 2),
      ...le(base, 8),
      ...s,
    ];
  };
  const rmrr = [
    ...le(1, 2),
    ...le(24 + 8, 2),
    0,
    0,
    ...le(0, 2),
    ...le(0x8c000000, 8),
    ...le(0x8c01ffff, 8),
    ...scope(1, 0, 0, [20, 0]),
  ];
  const t = table("DMAR", 1, [
    38,
    0b011,
    ...new Array(10).fill(0),
    ...drhd(0, 0xfed90000, scope(1, 0, 0, [2, 0])),
    ...drhd(
      1,
      0xfed91000,
      scope(3, 2, 0xf0, [31, 0]),
      scope(4, 0, 0, [31, 0]),
      scope(2, 0, 0, [28, 0], [0, 0]),
    ),
    ...rmrr,
    ...le(3, 2),
    ...le(20, 2),
    ...le(0, 4),
    ...le(0xfed91000, 8),
    ...le(1, 4),
    ...le(4, 2),
    ...le(8 + 10, 2),
    0,
    0,
    0,
    1,
    ...ascii("\\_SB.I2C0", 10),
    ...le(7, 2),
    ...le(8, 2),
    0,
    0,
    0,
    0, // a type it doesn't know: other
  ]);
  const d = parseDmar(t);
  assert.equal(d.hostAddressWidth, 39);
  assert.equal(
    d.interruptRemapping && d.x2apicOptOut && !d.dmaControlOptIn,
    true,
  );
  assert.deepEqual(d.units, [
    {
      segment: 0,
      base: 0xfed90000,
      includeAll: false,
      scopes: [{ type: "endpoint", enumerationId: 0, bus: 0, path: [[2, 0]] }],
    },
    {
      segment: 0,
      base: 0xfed91000,
      includeAll: true,
      scopes: [
        { type: "ioapic", enumerationId: 2, bus: 0xf0, path: [[31, 0]] },
        { type: "hpet", enumerationId: 0, bus: 0, path: [[31, 0]] },
        {
          type: "bridge",
          enumerationId: 0,
          bus: 0,
          path: [
            [28, 0],
            [0, 0],
          ],
        },
      ],
    },
  ]);
  assert.deepEqual(d.reserved, [
    {
      segment: 0,
      base: 0x8c000000,
      limit: 0x8c01ffff,
      scopes: [{ type: "endpoint", enumerationId: 0, bus: 0, path: [[20, 0]] }],
    },
  ]);
  assert.deepEqual(d.affinity, [{ base: 0xfed91000, domain: 1 }]);
  assert.deepEqual(d.namespaceDevices, [{ number: 1, path: "\\_SB.I2C0" }]);
  assert.deepEqual(d.other, [7]);
});

test("parseIvrs reads the IOMMUs' devices and the IVMDs", () => {
  const entries = [
    3,
    ...le(0x0008, 2),
    0, // range start
    4,
    ...le(0xfffe, 2),
    0, // range end
    0x43,
    ...le(0xff00, 2),
    0,
    0,
    ...le(0x00a5, 2),
    0, // aliased range start
    4,
    ...le(0xffff, 2),
    0,
    0x48,
    ...le(0, 2),
    0xd7,
    0x21,
    ...le(0x00a0, 2),
    1, // an I/O APIC
    0x48,
    ...le(0, 2),
    0,
    0,
    ...le(0x00a0, 2),
    2, // an HPET
    0xf0,
    ...le(0x00a0, 2),
    0x40,
    ...ascii("AMDI0020", 8),
    ...le(0, 8),
    1,
    3,
    ...ascii("ID0", 3),
    0x46,
    ...le(0x10, 2),
    0,
    ...le(0x80000000, 4), // extended select
    0x81,
    0,
    0,
    0, // a variable one it can't size: ends the list
    2,
    ...le(0x20, 2),
    0,
  ];
  const ivhd = [
    0x11,
    0xb0,
    ...le(40 + entries.length, 2),
    ...le(0x0002, 2),
    ...le(0x40, 2),
    ...le(0xfd200000, 8),
    ...le(0, 2),
    ...le(0, 2),
    ...le(0, 4),
    ...le(0x246577efa2254afan, 8),
    ...le(0, 8),
    ...entries,
  ];
  const ivmd = [
    0x21,
    0b0111,
    ...le(32, 2),
    ...le(0x00a0, 2),
    ...le(0, 2),
    ...le(0, 8),
    ...le(0x9d000000, 8),
    ...le(0x10000, 8),
  ];
  const t = table("IVRS", 2, [
    ...le((64 << 15) | (48 << 8) | (2 << 5) | 1, 4),
    ...le(0, 8),
    ...ivhd,
    ...ivmd,
    0x51,
    0,
    ...le(8, 2),
    0,
    0,
    0,
    0,
  ]);
  const v = parseIvrs(t);
  assert.equal(v.efrSupported, true);
  assert.equal(v.virtualAddressSize, 64);
  assert.equal(v.physicalAddressSize, 48);
  assert.equal(v.guestVirtualAddressSize, 2);
  assert.equal(v.iommus.length, 1);
  const h = v.iommus[0];
  assert.equal(h.type, 0x11);
  assert.equal(h.deviceId, 2);
  assert.equal(h.base, 0xfd200000);
  assert.equal(h.capabilityOffset, 0x40);
  assert.deepEqual(h.efr, { lo: 0xa2254afa, hi: 0x246577ef });
  assert.deepEqual(h.devices, [
    {
      kind: "devices",
      first: 8,
      last: 0xfffe,
      settings: 0,
      alias: null,
      extended: null,
    },
    {
      kind: "devices",
      first: 0xff00,
      last: 0xffff,
      settings: 0,
      alias: 0xa5,
      extended: null,
    },
    { kind: "ioapic", handle: 0x21, device: 0xa0, settings: 0xd7 },
    { kind: "hpet", handle: 0, device: 0xa0, settings: 0 },
    {
      kind: "acpi",
      device: 0xa0,
      settings: 0x40,
      hid: "AMDI0020",
      cid: "",
      uid: "ID0",
    },
    {
      kind: "devices",
      first: 0x10,
      last: 0x10,
      settings: 0,
      alias: null,
      extended: 0x80000000,
    },
  ]);
  assert.deepEqual(v.memory, [
    {
      kind: "devices",
      first: 0xa0,
      last: 0xa0,
      unity: true,
      read: true,
      write: true,
      exclusion: false,
      start: 0x9d000000,
      length: 0x10000,
    },
  ]);
  assert.deepEqual(v.other, [0x51]);
});
