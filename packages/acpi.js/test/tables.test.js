// The static tables' parsers, against tables built here byte by byte.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  mapId,
  parseBert,
  parseBgrt,
  parseBoot,
  parseCedt,
  parseDbg2,
  parseDbgp,
  parseDmar,
  parseEcdt,
  parseEinj,
  parseErst,
  parseErrorStatus,
  parseFacs,
  parseFadt,
  parseFbpt,
  parseFpdt,
  parseGtdt,
  parseHest,
  parseHmat,
  parseHpet,
  parseIort,
  parseIvrs,
  parseLpit,
  parseMadt,
  parseMadtEntries,
  parseNhlt,
  parseVfct,
  parseCrat,
  parsePhat,
  parseCsrt,
  parseWpbt,
  parseAspt,
  parseSdev,
  parseMsct,
  parsePrmt,
  parseFidt,
  parseAsf,
  parseRhct,
  parseWdrt,
  parseWddt,
  parseRimt,
  rimtMapId,
  parseRasf,
  parseBdat,
  parseWaet,
  parseDtpr,
  parseCdit,
  parseGsci,
  parseMsdm,
  parseSlic,
  parseIgdOpRegion,
  parsePtdt,
  parseRtma,
  parseMcfg,
  parsePcct,
  parsePptt,
  parseRsdp,
  parseS3pt,
  parseSbst,
  parseSlit,
  parseSpcr,
  parseSpmi,
  parseSrat,
  parseTcpa,
  parseTpm2,
  parseUefi,
  parseWsmt,
  performanceTableLength,
  rootTables,
  tableHeader,
  uuid,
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
  // Revision 2 cut at the first 20 bytes (their checksum right): the
  // extended checksum's 36 bytes aren't there.
  assert.equal(parseRsdp(r.slice(0, 20)).checksumOk, false);
  // A wrong length (0) changes nothing: the checksum is over 36 bytes.
  const wrong = r.slice();
  wrong.set(le(0, 4), 20);
  wrong[32] = (wrong[32] + 36) & 0xff;
  assert.equal(parseRsdp(wrong).checksumOk, true);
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

test("parseMadt takes the Local APIC Address Override's address", () => {
  const t = table("APIC", 5, [
    ...le(0xfee00000, 4),
    ...le(0, 4),
    5,
    12,
    0,
    0,
    ...le(0x1_0000_0000, 8),
  ]);
  const m = parseMadt(t);
  assert.equal(m.localApicAddress, 0x1_0000_0000);
  assert.equal("localApicOverride" in m, false);
  assert.equal(
    parseMadtEntries(t.subarray(44)).localApicOverride,
    0x1_0000_0000,
  );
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

// iasl's (20251212) templates (iasl -T GTDT, PPTT, PCCT), compiled. The
// GTDT's has its addresses, interrupts and flags set to tell them apart,
// and its platform timers' offset made right (0x68: the template's 0x60
// is revision 2's, before the virtual EL2 timer's fields).
const GTDT_HEX =
  "47544454e800000003d14c494e41524f5254534d5645563801000000494e" +
  "544c121225200000812a00000000000000001d000000010000001e000000" +
  "070000001b000000000000001a000000010000000000802a000000000200" +
  "0000680000004300000021000000006400000000822a0000000002000000" +
  "14000000000000000000832a000000000000842a000000005b0000000300" +
  "000000000000010000000200000001000000000000000000000000000000" +
  "0000000000000000010000005c0000000100000001000000011c00000000" +
  "452a000000000000442a000000005d00000007000000" +
  "";
const PPTT_HEX =
  "505054547600000003b6494e54454c2054454d504c41544501000000494e" +
  "544c12122520001800000000000000000000000000000100000000000000" +
  "011c000080000000000000000000000000000000000000000d01000c021e" +
  "00000000000000000000000000000000000000000000000000000000" +
  "";
const PCCT_HEX =
  "50434354ae02000001eb494e54454c2054656d706c61746501000000494e" +
  "544c12122520010000000000000000000000003e00000000000011111111" +
  "111111112222222222222222013200033333333333333333444444444444" +
  "4444555555555555555566666666777777778888013e0100000001000000" +
  "000000000000000000000000000001320003444444444444444444444444" +
  "44444444555555555555555566666666777777778888025a010000000100" +
  "000000000000000000000000000000000132000344444444444444444444" +
  "444444444444555555555555555566666666777777778888013200033333" +
  "3333333333334444444444444444555555555555555503a4010000000100" +
  "000000000000000000000000013200033333333333333333444444444444" +
  "444455555555555555556666666677777777888888880132000333333333" +
  "333333339999999999999999000000000000000000000000000000000132" +
  "000333333333333333332222222222222222013200033333333333333333" +
  "333333333333333344444444444444440132000333333333333333335555" +
  "55555555555504a401000000010000000000000000000000000001320003" +
  "333333333333333344444444444444445555555555555555666666667777" +
  "777788888888013200033333333333333333999999999999999900000000" +
  "000000000000000000000000013200033333333333333333222222222222" +
  "222201320003333333333333333333333333333333334444444444444444" +
  "013200033333333333333333555555555555555505600100000000000000" +
  "000000000000000000000132000333333333333333333333333333333333" +
  "333333333333333301320003333333333333333344444444444444440132" +
  "0003333333333333333355555555555555550300000005000000" +
  "";
const hex = (s) => new Uint8Array(s.match(/../g).map((x) => parseInt(x, 16)));

test("parseGtdt reads the timers, GT blocks and watchdogs (iasl's)", () => {
  const g = parseGtdt(hex(GTDT_HEX));
  const edge = (gsiv, polarity = "high") => ({
    gsiv,
    trigger: "edge",
    polarity,
  });
  assert.equal(g.counterControlBase, 0x2a810000);
  assert.equal(g.counterReadBase, 0x2a800000);
  assert.deepEqual(g.secureEl1, edge(0x1d));
  assert.deepEqual(g.nonSecureEl1, edge(0x1e, "low"));
  assert.deepEqual(g.virtual, {
    gsiv: 0x1b,
    trigger: "level",
    polarity: "high",
  });
  assert.deepEqual(g.nonSecureEl2, edge(0x1a));
  assert.deepEqual(g.virtualEl2, edge(0x43));
  assert.equal(g.alwaysOn, true);
  assert.deepEqual(g.blocks, [
    {
      base: 0x2a820000,
      frames: [
        {
          number: 0,
          base: 0x2a830000,
          el0Base: 0x2a840000,
          physical: edge(0x5b, "low"),
          virtual: edge(0),
          secure: false,
          alwaysOn: true,
        },
        {
          number: 1,
          base: 0,
          el0Base: 0,
          physical: edge(0),
          virtual: edge(0x5c),
          secure: true,
          alwaysOn: false,
        },
      ],
    },
  ]);
  assert.deepEqual(g.watchdogs, [
    {
      refreshFrame: 0x2a450000,
      controlFrame: 0x2a440000,
      interrupt: edge(0x5d, "low"),
      secure: true,
    },
  ]);
  assert.deepEqual(g.other, []);
});

test("parsePptt reads nodes and caches (iasl's, and one with all of it)", () => {
  // The template: a node with nothing valid, a cache with only its ID, an ID structure (deprecated: other).
  const t = parsePptt(hex(PPTT_HEX));
  assert.deepEqual(t.nodes, [
    {
      offset: 36,
      parent: null,
      physicalPackage: false,
      processorId: null,
      thread: false,
      leaf: false,
      identical: false,
      caches: [0],
    },
  ]);
  assert.equal(t.caches.length, 1);
  assert.equal(t.caches[0].offset, 60);
  assert.equal(t.caches[0].id, 0x0c00010d);
  assert.equal(t.caches[0].size, null);
  assert.deepEqual(t.other, [2]);

  // A package (at 36) with an L2 (at 104), a core (at 60) with an L1 data cache (at 132, whose next level is the L2), a thread (at 84).
  const node = (flags, parent, id, ...caches) => [
    0,
    20 + 4 * caches.length,
    0,
    0,
    ...le(flags, 4),
    ...le(parent, 4),
    ...le(id, 4),
    ...le(caches.length, 4),
    ...caches.flatMap((c) => le(c, 4)),
  ];
  const cache = (next, size, sets, assoc, attr, line, id) => [
    1,
    28,
    0,
    0,
    ...le(0xff, 4),
    ...le(next, 4),
    ...le(size, 4),
    ...le(sets, 4),
    assoc,
    attr,
    ...le(line, 2),
    ...le(id, 4),
  ];
  const p = parsePptt(
    table("PPTT", 3, [
      ...node(0b10001, 0, 0, 104), // 36: package, identical
      ...node(0b00010, 36, 7, 132), // 60: core, ID 7
      ...node(0b01110, 60, 9), // 84: thread, leaf, ID 9
      ...cache(0, 0x100000, 1024, 16, 0b01010, 64, 2), // 104: L2, unified, read-write, write-back
      ...cache(104, 0x8000, 64, 8, 0b10001, 64, 1), // 132: L1 data, write, write-through
    ]),
  );
  assert.deepEqual(
    p.nodes.map((n) => [
      n.offset,
      n.parent,
      n.physicalPackage,
      n.processorId,
      n.thread,
      n.leaf,
      n.identical,
      n.caches,
    ]),
    [
      [36, null, true, null, false, false, true, [104]],
      [60, 36, false, 7, false, false, false, [132]],
      [84, 60, false, 9, true, true, false, []],
    ],
  );
  assert.deepEqual(p.caches, [
    {
      offset: 104,
      nextLevel: null,
      size: 0x100000,
      sets: 1024,
      associativity: 16,
      allocation: "read-write",
      type: "unified",
      writePolicy: "write-back",
      lineSize: 64,
      id: 2,
    },
    {
      offset: 132,
      nextLevel: 104,
      size: 0x8000,
      sets: 64,
      associativity: 8,
      allocation: "write",
      type: "data",
      writePolicy: "write-through",
      lineSize: 64,
      id: 1,
    },
  ]);
});

test("parsePcct reads each subspace type (iasl's)", () => {
  const p = parsePcct(hex(PCCT_HEX));
  assert.equal(p.sciDoorbell, true);
  assert.deepEqual(
    p.subspaces.map((s) => [s.index, s.type]),
    [
      [0, 0],
      [1, 1],
      [2, 2],
      [3, 3],
      [4, 4],
      [5, 5],
    ],
  );
  const half = (x) => ({ lo: x, hi: x });
  const [s0, s1, s2, s3] = p.subspaces;
  // 0x1111111111111111 is past 2^53: as near as a number gets.
  assert.equal(s0.base, 0x1111111111111111);
  assert.equal(s0.doorbell.register.space, 1);
  assert.equal(s0.doorbell.register.bitWidth, 0x32);
  assert.equal(s0.doorbell.register.accessSize, 3);
  assert.deepEqual(s0.doorbell.preserve, half(0x44444444));
  assert.deepEqual(s0.doorbell.set, half(0x55555555));
  assert.equal(s0.latency, 0x66666666);
  assert.equal(s0.maxRate, 0x77777777);
  assert.equal(s0.minTurnaround, 0x8888);
  assert.equal(s0.interrupt, null);
  assert.deepEqual(s1.interrupt, { gsi: 1, polarity: "low", trigger: "level" });
  assert.equal(s1.ack, null);
  assert.deepEqual(s2.ack.preserve, half(0x44444444));
  assert.equal(s3.minTurnaround, 0x88888888);
  assert.deepEqual(s3.ack.preserve, half(0x99999999));
  assert.deepEqual(s3.ack.set, half(0));
  assert.deepEqual(s3.commandComplete.mask, half(0x22222222));
  assert.deepEqual(s3.commandUpdate.preserve, half(0x33333333));
  assert.deepEqual(s3.commandUpdate.set, half(0x44444444));
  assert.deepEqual(s3.errorStatus.mask, half(0x55555555));
  // Type 5 isn't read: its index and type only.
  assert.equal(p.subspaces[5].doorbell, null);
});

test("parseIort reads its nodes, and mapId follows IDs to an SMMU or an ITS", () => {
  // Each node: type, length, revision, identifier, then its mappings at `mapAt` (from the node).
  const mapping = (input, count, output, ref, single) => [
    ...le(input, 4),
    ...le(count - 1, 4),
    ...le(output, 4),
    ...le(ref, 4),
    ...le(single ? 1 : 0, 4),
  ];
  const node = (type, revision, data, mappings) => {
    const n = 16 + data.length;
    return [
      type,
      ...le(n + 20 * mappings.length, 2),
      revision,
      ...le(0, 4),
      ...le(mappings.length, 4),
      ...le(mappings.length ? n : 0, 4),
      ...data,
      ...mappings.flat(),
    ];
  };
  // Offsets (after the table's 48 bytes): ITS group 48, named component 72, root complex 132, SMMUv3 188, then the PMCG and the RMR.
  const ITS = 48;
  const NC = 72;
  const RC = 132;
  const SMMU = 188;
  const its = node(0, 1, [...le(1, 4), ...le(3, 4)], []);
  const name = [...ascii("\\_SB.DMA0", 10), 0];
  const nc = node(
    1,
    4,
    [...le(0, 4), ...le(1, 4), 0, 0, 0, 0, 48, ...name],
    [mapping(0, 1, 0x77, SMMU, true)],
  );
  const rc = node(
    2,
    4,
    [...le(1, 4), 0, 0, 0, 1, ...le(1, 4), ...le(1, 4), 48, ...le(20, 2), 0],
    [mapping(0, 0x10000, 0x10000, SMMU, false)],
  );
  const smmu = node(
    4,
    4,
    [
      ...le(0x2b400000, 8),
      ...le(0b11000, 4),
      ...le(0, 4),
      ...le(0, 8),
      ...le(0, 4),
      ...le(0x5e, 4),
      ...le(0, 4),
      ...le(0x5f, 4),
      ...le(0x60, 4),
      ...le(1, 4),
      ...le(1, 4),
    ],
    [
      mapping(0x8000, 0x10000, 0x20000, ITS, false),
      mapping(0, 1, 0x40000, ITS, true),
    ],
  );
  const pmcg = node(
    5,
    2,
    [...le(0x2b500000, 8), ...le(0x61, 4), ...le(SMMU, 4), ...le(0, 8)],
    [],
  );
  const rmr = node(
    6,
    3,
    [
      ...le(1, 4),
      ...le(1, 4),
      ...le(28, 4),
      ...le(0x80000000, 8),
      ...le(0x10000, 8),
      ...le(0, 4),
    ],
    [],
  );
  const nodes = [its, nc, rc, smmu, pmcg, rmr];
  let at = 48;
  for (const [n, want] of [
    [its, ITS],
    [nc, NC],
    [rc, RC],
    [smmu, SMMU],
  ]) {
    assert.equal(at, want);
    at += n.length;
  }
  const PMCG = at;
  const RMR = at + pmcg.length;
  const t = parseIort(
    table("IORT", 5, [
      ...le(nodes.length, 4),
      ...le(48, 4),
      ...le(0, 4),
      ...nodes.flat(),
    ]),
  );
  assert.deepEqual(
    t.nodes.map((n) => [n.offset, n.kind]),
    [
      [ITS, "its-group"],
      [NC, "named-component"],
      [RC, "root-complex"],
      [SMMU, "smmu-v3"],
      [PMCG, "pmcg"],
      [RMR, "rmr"],
    ],
  );
  const [g, c, r, s, p, m] = t.nodes;
  assert.deepEqual(g.its, [3]);
  assert.equal(c.path, "\\_SB.DMA0");
  assert.deepEqual(c.memory, { coherent: true, hints: 0, flags: 0 });
  assert.equal(c.addressBits, 48);
  assert.deepEqual(c.mappings, [
    { inputBase: 0, count: 1, outputBase: 0x77, output: SMMU, single: true },
  ]);
  assert.equal(r.segment, 1);
  assert.equal(r.ats, true);
  assert.equal(r.memory.coherent, true);
  assert.equal(r.memory.flags, 1);
  assert.equal(r.addressBits, 48);
  assert.equal(r.pasidBits, 20);
  assert.equal(s.base, 0x2b400000);
  assert.deepEqual([s.event, s.pri, s.gerror, s.sync], [0x5e, 0, 0x5f, 0x60]);
  assert.equal(s.domain, 1);
  assert.equal(s.deviceIdMapping, 1);
  assert.deepEqual([p.page0, p.overflowGsiv, p.node], [0x2b500000, 0x61, SMMU]);
  assert.deepEqual(m.ranges, [{ base: 0x80000000, length: 0x10000 }]);

  // Requester ID 0x0100 of the root complex: stream ID 0x10100, then the ITS's device ID 0x20100 - 0x8000.
  assert.deepEqual(mapId(t, RC, 0x0100, ["smmu-v3"]), { node: s, id: 0x10100 });
  assert.deepEqual(mapId(t, RC, 0x0100), { node: g, id: 0x28100 });
  // The named component's single mapping: stream ID 0x77, which the SMMU maps on by its own single one.
  assert.deepEqual(mapId(t, NC, 0, ["smmu-v3"]), { node: s, id: 0x77 });
  assert.deepEqual(mapId(t, NC, 0), { node: g, id: 0x40000 });
  // Past the root complex's IDs: no mapping.
  assert.equal(mapId(t, RC, 0x10000), null);
});

// iasl -T CEDT, compiled: four host bridges, and six memory windows (two interleaved two ways).
const CEDT_HEX =
  "434544549c0100000188494e54454c2054454d504c41544500000000494e544c" +
  "1212252000002000005eba000000000000000000001000000000000000200000" +
  "0000000000002000015eba000000000000000000002000000000000000200000" +
  "0000000000002000025eba000000000000000000003000000000000000200000" +
  "0000000000002000035eba000000000000000000004000000000000000200000" +
  "0000000001002800000000000000000000010000000000000001000000000000" +
  "0300000006000100005eba000100280000000000000000000001000000000000" +
  "00010000000000000300000006000100015eba00010028000000000000000000" +
  "000100000000000000010000000000000300000006000100025eba0001002800" +
  "0000000000000000000100000000000000010000000000000300000006000100" +
  "035eba0001002c00000000000000000000030000000000000001000001000000" +
  "0300000006000100005eba00015eba0001002c00000000000000000000030000" +
  "000000000001000001000000030000000a000100025eba00035eba00";

test("parseCedt reads iasl's template: host bridges and memory windows", () => {
  const t = parseCedt(hex(CEDT_HEX));
  assert.equal(t.entries.length, 10);
  assert.deepEqual(t.entries[1], {
    kind: "host-bridge",
    uid: 0xba5e01,
    version: 0,
    base: 0x2000,
    length: 0x2000,
  });
  assert.deepEqual(t.entries[9], {
    kind: "memory-window",
    base: 0x30000000000,
    size: 0x10000000000,
    ways: 2,
    granularity: 2048,
    arithmetic: 0,
    restrictions: {
      deviceCoherent: false,
      hostOnlyCoherent: true,
      volatile: false,
      persistent: true,
      fixedConfig: false,
    },
    qtg: 1,
    targets: [0xba5e02, 0xba5e03],
  });
  assert.deepEqual(t.entries[4].targets, [0xba5e00]);
});

// iasl -T HMAT, compiled, with initiator 1 attached to memory 2, a bandwidth of 200 units of 100 MB/s
// from 1 to 2, and a 1 GiB memory side cache (one level, complex, write back, 64-byte lines).
const HMAT_HEX =
  "484d41549c0000000209494e54454c2054454d504c41544500000000494e544c" +
  "1212252000000000000000002800000001000000010000000200000000000000" +
  "00000000000000000000000000000000010000002a0000000003000001000000" +
  "010000000000000064000000000000000100000002000000c800020000002200" +
  "00000200000000000000000000400000000011124000000001004200";

test("parseHmat reads iasl's template: domains, locality and a memory side cache", () => {
  assert.deepEqual(parseHmat(hex(HMAT_HEX)), {
    revision: 2,
    entries: [
      { kind: "memory-domain", memory: 2, initiator: 1 },
      {
        kind: "locality",
        hierarchy: 0,
        measure: "bandwidth",
        access: "access",
        initiators: [1],
        targets: [2],
        values: [[20000]],
      },
      {
        kind: "cache",
        memory: 2,
        size: 0x40000000,
        levels: 1,
        level: 1,
        associativity: 2,
        writePolicy: 1,
        lineSize: 64,
        smbiosHandles: [0x42],
      },
    ],
  });
});

test("parseHmat: counts a locality structure hasn't the bytes for give no rows", () => {
  // 4096 initiators and 4096 targets claimed, each list there (32 KiB), but no entries.
  const n = 4096;
  const lists = [];
  for (let i = 0; i < 2 * n; i++) lists.push(...le(i, 4));
  const len = 32 + lists.length;
  const s = [
    ...le(1, 2),
    0,
    0,
    ...le(len, 4),
    0,
    3,
    0,
    0,
    ...le(n, 4),
    ...le(n, 4),
    0,
    0,
    0,
    0,
    ...le(1, 8),
    ...lists,
  ];
  const t0 = performance.now();
  const h = parseHmat(table("HMAT", 2, [0, 0, 0, 0, ...s]));
  assert.ok(performance.now() - t0 < 1000);
  assert.equal(h.entries[0].initiators.length, n);
  assert.equal(h.entries[0].targets.length, n);
  assert.deepEqual(h.entries[0].values, []);
});

// iasl's FPDT template (iasl -T FPDT), with its boot record's length 16
// (the template's is 0x30) and both addresses set.
const FPDT_HEX =
  "465044544400000001ed494e54454c2054454d504c41544501000000494e544c" +
  "12122520000010010000000000c0b07a00000000010010010000000000d0b07a" +
  "00000000";

/** A performance table: its signature, its length, then `records`. */
function perfTable(sig, records) {
  const b = [...ascii(sig, 4), ...le(8 + records.length, 4), ...records];
  return new Uint8Array(b);
}

test("parseFpdt, parseFbpt and parseS3pt", () => {
  assert.deepEqual(parseFpdt(hex(FPDT_HEX)), {
    fbpt: 0x7ab0c000,
    s3pt: 0x7ab0d000,
    other: [],
  });
  // A vendor's record, and one that runs past the end: left out.
  const vendor = [...le(0x3000, 2), 16, 1, ...le(0, 4), ...le(0x1234, 8)];
  const past = [...le(1, 2), 16, 1, ...le(0, 4)];
  assert.deepEqual(parseFpdt(table("FPDT", 1, [...vendor, ...past])), {
    fbpt: null,
    s3pt: null,
    other: [0x3000],
  });

  // A record of the firmware's own first (type 0x1000), then the boot one.
  const fbpt = perfTable("FBPT", [
    ...le(0x1000, 2),
    8,
    1,
    ...le(0, 4),
    ...le(2, 2),
    48,
    2,
    ...le(0, 4),
    ...le(1_000_000, 8),
    ...le(2_500_000_000, 8),
    ...le(2_600_000_000, 8),
    ...le(3_900_000_000, 8),
    ...le(3_900_050_000, 8),
  ]);
  assert.equal(performanceTableLength(fbpt.subarray(0, 8)), 64);
  assert.deepEqual(parseFbpt(fbpt), {
    resetEnd: 1_000_000,
    loaderLoadImage: 2_500_000_000,
    loaderStartImage: 2_600_000_000,
    exitBootServicesEntry: 3_900_000_000,
    exitBootServicesExit: 3_900_050_000,
  });
  // Its length cut short of the boot record: there's none.
  const short = fbpt.slice();
  short.set(le(40, 4), 4);
  assert.equal(parseFbpt(short), null);
  assert.equal(parseFbpt(perfTable("S3PT", [])), null);

  const s3pt = perfTable("S3PT", [
    ...le(0, 2),
    24,
    1,
    ...le(3, 4),
    ...le(450_000_000, 8),
    ...le(500_000_000, 8),
    ...le(1, 2),
    20,
    1,
    ...le(7_000_000_000, 8),
    ...le(7_200_000_000, 8),
  ]);
  assert.deepEqual(parseS3pt(s3pt), {
    resume: { count: 3, last: 450_000_000, average: 500_000_000 },
    suspend: { start: 7_000_000_000, end: 7_200_000_000 },
  });
  assert.deepEqual(parseS3pt(perfTable("S3PT", [])), {
    resume: null,
    suspend: null,
  });
  assert.equal(parseS3pt(fbpt), null);
});

test("parseWsmt and parseSbst read iasl's templates", () => {
  // iasl -T WSMT's, and iasl -T SBST's with its levels set.
  const wsmt = hex(
    "57534d542800000000f0494e54454c2054454d504c41544500000000494e544c" +
      "1212252005000000",
  );
  assert.deepEqual(parseWsmt(wsmt), {
    fixedCommBuffers: true,
    nestedPointerProtection: false,
    systemResourceProtection: true,
  });
  const sbst = hex(
    "53425354300000000115494e54454c2054454d504c41544501000000494e544c" +
      "1212252010270000b80b0000e8030000",
  );
  assert.deepEqual(parseSbst(sbst), {
    warning: 10000,
    low: 3000,
    critical: 1000,
  });
});

test("parseTpm2: iasl's template, Pluton's parameters, and no log area", () => {
  // iasl -T TPM2's (a server's CRB with its ACPI start method), with a
  // control area and a log address set.
  const crb = hex(
    "54504d324c000000045a494e54454c2054656d706c61746501000000494e544c" +
      "12122520010000004000d4fe00000000080000000102030405060708090a0b0c" +
      "ffff000000e0f87b00000000",
  );
  assert.deepEqual(parseTpm2(crb), {
    platformClass: 1,
    controlArea: 0xfed40040,
    startMethod: "crb-acpi",
    parameters: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]),
    pluton: null,
    log: { minimumLength: 0xffff, address: 0x7bf8e000 },
  });
  // Pluton's 16 bytes of parameters, and no room for a log area after them.
  const pluton = table("TPM2", 5, [
    ...le(0, 4),
    ...le(0xfd500040, 8),
    ...le(13, 4),
    ...le(0xfd508000, 8),
    ...le(0xfd508028, 8),
  ]);
  const p = parseTpm2(pluton);
  assert.equal(p.startMethod, "pluton");
  assert.deepEqual(p.pluton, { start: 0xfd508000, reply: 0xfd508028 });
  assert.equal(p.parameters.length, 16);
  assert.equal(p.log, null);
  // A TIS, in an old table that ends at its start method.
  const tis = table("TPM2", 3, [...le(0, 4), ...le(0, 8), ...le(6, 4)]);
  assert.deepEqual(parseTpm2(tis), {
    platformClass: 0,
    controlArea: null,
    startMethod: "tis",
    parameters: new Uint8Array(0),
    pluton: null,
    log: null,
  });
  // A start method Linux has no name for.
  const odd = table("TPM2", 4, [...le(0, 4), ...le(0, 8), ...le(9, 4)]);
  assert.equal(parseTpm2(odd).startMethod, 9);
});

test("parseBert, and parseErrorStatus of a Generic Error Status Block", () => {
  // iasl -T BERT's: no region.
  const empty = hex(
    "42455254300000000109494e54454c2054454d504c41544501000000494e544c" +
      "12122520000000000000000000000000",
  );
  assert.deepEqual(parseBert(empty), { region: null });
  assert.deepEqual(
    parseBert(table("BERT", 1, [...le(0x8000, 4), ...le(0x6c727018, 8)])),
    { region: { address: 0x6c727018, length: 0x8000 } },
  );

  const MEMORY = "a5bc1114-6f64-4ede-b863-3e83ed7c83b1";
  const PCIE = "d995e954-bbc1-430f-ad91-b44dcb3c6f35";
  const FRU = "11112222-3333-4444-5555-666677778888";
  // A memory error's section, revision 0x300 with its FRU and timestamp
  // (2024-03-09 13:45:07, precise), then a PCIe one's of revision 0x201,
  // with neither, then raw data.
  const memData = [1, 2, 3, 4, 5, 6, 7, 8];
  const mem = [
    ...uuid(MEMORY),
    ...le(2, 4), // corrected
    ...le(0x300, 2),
    7, // FRU ID, FRU text and timestamp valid
    0,
    ...le(memData.length, 4),
    ...uuid(FRU),
    ...ascii("DIMM_A1", 20),
    0x07,
    0x45,
    0x13,
    1,
    0x09,
    0x03,
    0x24,
    0x20,
    ...memData,
  ];
  const pcie = [
    ...uuid(PCIE),
    ...le(1, 4), // fatal
    ...le(0x201, 2),
    0,
    0,
    ...le(4, 4),
    ...new Array(16).fill(0xee), // a FRU ID that isn't valid
    ...ascii("", 20),
    9,
    9,
    9,
    9,
  ];
  const data = [...mem, ...pcie];
  const raw = [0xaa, 0xbb, 0xcc];
  const block = new Uint8Array([
    ...le(1 | 2 | 8 | (2 << 4), 4), // uncorrectable, correctable, more than one of those; 2 entries
    ...le(20 + data.length, 4),
    ...le(raw.length, 4),
    ...le(data.length, 4),
    ...le(1, 4),
    ...data,
    ...raw,
  ]);
  const status = parseErrorStatus(block);
  assert.deepEqual(status, {
    uncorrectable: true,
    correctable: true,
    multipleUncorrectable: false,
    multipleCorrectable: true,
    severity: "fatal",
    count: 2,
    entries: [
      {
        sectionType: MEMORY,
        severity: "corrected",
        revision: 0x300,
        fruId: FRU,
        fruText: "DIMM_A1",
        timestamp: {
          year: 2024,
          month: 3,
          day: 9,
          hour: 13,
          minute: 45,
          second: 7,
          precise: true,
        },
        data: new Uint8Array(memData),
      },
      {
        sectionType: PCIE,
        severity: "fatal",
        revision: 0x201,
        fruId: null,
        fruText: null,
        timestamp: null,
        data: new Uint8Array([9, 9, 9, 9]),
      },
    ],
    raw: new Uint8Array(raw),
  });

  // The block cut in the second section's header: only the first.
  const cut = parseErrorStatus(block.subarray(0, 20 + mem.length + 30));
  assert.equal(cut.entries.length, 1);
  assert.equal(cut.raw.length, 0);
  // A section whose length runs past the data: its bytes up to there.
  const long = block.slice(0, 20 + mem.length);
  long.set(le(mem.length, 4), 12);
  long.set(le(1000, 4), 20 + 24);
  assert.deepEqual(
    parseErrorStatus(long).entries[0].data,
    new Uint8Array(memData),
  );
  // No error.
  assert.equal(parseErrorStatus(new Uint8Array(20)), null);
});

// iasl -T HEST's (its count set to the 8 sources it has), with its GHESv2's
// error status address, NMI vector, read ack register and masks set.
const HEST_HEX =
  "484553547c0200000189494e54454c2054656d706c61746501000000494e544c" +
  "1212252008000000000000000000000101000000010000000000000000000000" +
  "0000000000000000020000000000000000000000000000000000000000000000" +
  "0000000000000000000000000100000000000000000000000000000000000000" +
  "000000000000000001000100000000010100000001000000001c000000000000" +
  "0000000000000000000000000000000000000000020000000000000000000000" +
  "0000000000000000000000000000000000000000010000000000000000000000" +
  "0000000000000000000000000000000007000000000000010100000001000000" +
  "0000000000000000000000000000000000000000000000000000000008000000" +
  "0000000101000000010000000000000000000000000000000000000000000000" +
  "000000000000000000000000000000000000000009000200ffff000101000000" +
  "0100000000100000004000040000000000000000031c00000000000000000000" +
  "0000000000000000000000000000000000100000090003000000000101000000" +
  "0100000000100000004000040000000000000000041c00000000000000000000" +
  "00000000000000000000000000000000001000000a0003000000000101000000" +
  "01000000001000000040000418c0b07a00000000041c00000000000002000000" +
  "0000000000000000000000000000000000100000004000041000d4fe00000000" +
  "feffffffffffffff01000000000000000b000100000000010100000001000000" +
  "001c000000000000000000000000000000000000000000000000000001000000" +
  "00000000000000000000000000000000000000000000000000000000";

test("parseHest reads iasl's template: every kind of source", () => {
  const h = parseHest(hex(HEST_HEX));
  assert.deepEqual(
    h.sources.map((s) => [s.kind, s.sourceId, s.banks?.length]),
    [
      ["ia32-mce", 0, 2],
      ["ia32-cmc", 1, 2],
      ["aer-endpoint", 0, undefined],
      ["aer-bridge", 0, undefined],
      ["ghes", 2, undefined],
      ["ghes", 3, undefined],
      ["ghes", 3, undefined],
      ["ia32-deferred", 1, 1],
    ],
  );
  assert.deepEqual(h.other, []);
  assert.equal(h.sources[4].relatedSourceId, null);
  assert.equal(h.sources[4].readAck, null);
  assert.deepEqual(h.sources[6], {
    sourceId: 3,
    enabled: true,
    records: 1,
    maxSections: 1,
    kind: "ghes",
    relatedSourceId: 0,
    maxRawDataLength: 4096,
    errorStatusAddress: {
      space: 0,
      bitWidth: 64,
      bitOffset: 0,
      accessSize: 4,
      address: 0x7ab0c018,
    },
    notify: {
      type: 4,
      configWriteEnable: 0,
      pollInterval: 0,
      vector: 2,
      pollingThreshold: { value: 0, window: 0 },
      errorThreshold: { value: 0, window: 0 },
    },
    errorBlockLength: 4096,
    readAck: {
      register: {
        space: 0,
        bitWidth: 64,
        bitOffset: 0,
        accessSize: 4,
        address: 0xfed40010,
      },
      preserve: { lo: 0xfffffffe, hi: 0xffffffff },
      write: { lo: 1, hi: 0 },
    },
  });
});

test("parseHest: AER's address, NMI, an unknown type, a source cut short", () => {
  // An AER root port's on segment 1, bus 0x80, firmware first and not
  // global; an NMI source; then a type 3 (not ACPI's), and what's after.
  const root = [
    ...le(6, 2),
    ...le(5, 2),
    0,
    0,
    1,
    1,
    ...le(4, 4),
    ...le(2, 4),
    ...le((1 << 8) | 0x80, 4),
    ...le(2, 2),
    ...le(1, 2),
    ...le(0x2f, 2),
    0,
    0,
    ...le(0x100000, 4),
    ...le(0x62030, 4),
    ...le(0x2000, 4),
    ...le(0xa0, 4),
    ...le(7, 4),
  ];
  const nmi = [
    ...le(2, 2),
    ...le(6, 2),
    ...le(0, 4),
    ...le(1, 4),
    ...le(1, 4),
    ...le(64, 4),
  ];
  const unknown = [...le(3, 2), ...le(7, 2), ...new Array(36).fill(0)];
  const h = parseHest(
    table("HEST", 1, [...le(4, 4), ...root, ...nmi, ...unknown, ...nmi]),
  );
  assert.deepEqual(h.sources, [
    {
      sourceId: 5,
      enabled: true,
      records: 4,
      maxSections: 2,
      kind: "aer-root",
      firmwareFirst: true,
      global: false,
      segment: 1,
      bus: 0x80,
      device: 2,
      fn: 1,
      deviceControl: 0x2f,
      uncorrectableMask: 0x100000,
      uncorrectableSeverity: 0x62030,
      correctableMask: 0x2000,
      advancedCapabilities: 0xa0,
      rootErrorCommand: 7,
      secondary: null,
    },
    {
      sourceId: 6,
      enabled: true,
      records: 1,
      maxSections: 1,
      kind: "nmi",
      maxRawDataLength: 64,
    },
  ]);
  assert.deepEqual(h.other, [3]);
  // The root port's last 4 bytes gone: nothing.
  const cut = parseHest(table("HEST", 1, [...le(1, 4), ...root.slice(0, 44)]));
  assert.deepEqual(cut, { sources: [], other: [] });
});

test("parseDbgp, parseTcpa and parseUefi", () => {
  // A 16550 subset's at port 0x3F8, as most machines' are.
  const dbgp = table("DBGP", 1, [1, 0, 0, 0, ...gas(1, 8, 0, 1, 0x3f8)]);
  assert.deepEqual(parseDbgp(dbgp), {
    interfaceType: 1,
    register: {
      space: 1,
      bitWidth: 8,
      bitOffset: 0,
      accessSize: 1,
      address: 0x3f8,
    },
  });

  // A client's: a 32-bit length after the class.
  const client = table("TCPA", 2, [
    ...le(0, 2),
    ...le(0x10000, 4),
    ...le(0x18fe0000, 8),
  ]);
  assert.deepEqual(parseTcpa(client), {
    platformClass: 0,
    log: { minimumLength: 0x10000, address: 0x18fe0000 },
    server: null,
  });
  // A length of 0 is no log, whatever the address.
  const none = table("TCPA", 2, [
    ...le(0, 2),
    ...le(0, 4),
    ...le(0x18fe0000, 8),
  ]);
  assert.equal(parseTcpa(none).log, null);
  // iasl -T TCPA's server table, with a log of 64 KiB at an address below
  // 2^53 (the template's is above).
  const server = hex(
    "544350416400000002ea494e54454c2054656d706c61746580310000494e544c" +
      "121225200100000000000100000000001100ffeedd0c0000020100000100000000" +
      "0000000120000301000000000000000000000001200003010000000000000001" +
      "010101",
  );
  assert.deepEqual(parseTcpa(server), {
    platformClass: 1,
    log: { minimumLength: 0x10000, address: 0xcddeeff0011 },
    server: {
      specRevision: 0x102,
      deviceFlags: 0,
      interruptFlags: 0,
      gpe: 1,
      gsi: 0,
      address: {
        space: 1,
        bitWidth: 32,
        bitOffset: 0,
        accessSize: 3,
        address: 1,
      },
      configAddress: {
        space: 1,
        bitWidth: 32,
        bitOffset: 0,
        accessSize: 3,
        address: 1,
      },
      pci: { segment: 1, bus: 1, device: 1, fn: 1 },
    },
  });

  // iasl -T UEFI's: its GUID as iasl shows it, and no data.
  const uefi = hex(
    "55454649360000000159494e54454c2054454d504c41544501000000494e544c" +
      "12122520000102030405060708090a0b0c0d0e0f3600",
  );
  assert.deepEqual(parseUefi(uefi), {
    identifier: "03020100-0504-0706-0809-0a0b0c0d0e0f",
    data: new Uint8Array(0),
  });
  const withData = table("UEFI", 1, [
    ...uuid("e2d88ec6-c69d-4cbd-9d94-db65acc5c332"),
    ...le(54, 2),
    1,
    2,
    3,
  ]);
  assert.deepEqual(parseUefi(withData), {
    identifier: "e2d88ec6-c69d-4cbd-9d94-db65acc5c332",
    data: new Uint8Array([1, 2, 3]),
  });
});

test("parseBoot and parseSpmi", () => {
  assert.deepEqual(parseBoot(table("BOOT", 1, [0x44, 0, 0, 0])), {
    cmosIndex: 0x44,
  });
  // KCS at I/O 0xca2, IPMI 2.0, by a GPE (5) and a GSI (0x20), not PCI: _UID 3.
  const spmi = [
    1,
    1,
    ...le(0x200, 2),
    3,
    5,
    0,
    0,
    ...le(0x20, 4),
    ...gas(1, 16, 0, 1, 0xca2),
    ...le(3, 4),
    0,
  ];
  assert.deepEqual(parseSpmi(table("SPMI", 5, spmi)), {
    interfaceType: 1,
    specVersion: 0x200,
    gpe: 5,
    gsi: 0x20,
    register: {
      space: 1,
      bitWidth: 16,
      bitOffset: 0,
      accessSize: 1,
      address: 0xca2,
    },
    pci: null,
    uid: 3,
  });
  // A PCI function (segment 1, bus 2, device 3, function 4), no interrupts.
  spmi[4] = 0;
  spmi[7] = 1;
  spmi.splice(24, 4, 1, 2, 3, 4);
  const pci = parseSpmi(table("SPMI", 5, spmi));
  assert.deepEqual([pci.gpe, pci.gsi, pci.uid], [null, null, null]);
  assert.deepEqual(pci.pci, { segment: 1, bus: 2, device: 3, fn: 4 });
});

test("parseErst and parseEinj read their instructions, 64-bit values as halves", () => {
  const entry = (action, ins, flags, register, value, mask) => [
    action,
    ins,
    flags,
    0,
    ...register,
    ...le(value, 8),
    ...le(mask, 8),
  ];
  const entries = [
    entry(0, 3, 0, gas(0, 8, 0, 1, 0xe8024), 1, 0xff),
    entry(
      1,
      0,
      1,
      gas(0, 64, 0, 4, 0xbfdd60c2),
      0x123456789n,
      0xffffffffffffffffn,
    ),
    // No register.
    entry(2, 4, 0, gas(0, 0, 0, 0, 0), 0, 0),
  ];
  const erst = table("ERST", 1, [
    ...le(48, 4),
    0,
    0,
    0,
    0,
    ...le(4, 4),
    ...entries.flat(),
  ]);
  const want = [
    {
      action: 0,
      instruction: 3,
      preserve: false,
      register: {
        space: 0,
        bitWidth: 8,
        bitOffset: 0,
        accessSize: 1,
        address: 0xe8024,
      },
      value: { lo: 1, hi: 0 },
      mask: { lo: 0xff, hi: 0 },
    },
    {
      action: 1,
      instruction: 0,
      preserve: true,
      register: {
        space: 0,
        bitWidth: 64,
        bitOffset: 0,
        accessSize: 4,
        address: 0xbfdd60c2,
      },
      value: { lo: 0x23456789, hi: 1 },
      mask: { lo: 0xffffffff, hi: 0xffffffff },
    },
    {
      action: 2,
      instruction: 4,
      preserve: false,
      register: null,
      value: { lo: 0, hi: 0 },
      mask: { lo: 0, hi: 0 },
    },
  ];
  // It says 4 entries; there are bytes for 3.
  assert.deepEqual(parseErst(erst), { instructions: want });
  const einj = table("EINJ", 1, [
    ...le(48, 4),
    0,
    0,
    0,
    0,
    ...le(3, 4),
    ...entries.flat(),
  ]);
  assert.deepEqual(parseEinj(einj), { flags: 0, instructions: want });
});

test("parseNhlt reads endpoints, formats, microphones and devices", () => {
  const s16 = (n) => le(n & 0xffff, 2);
  // A microphone: subcardioid, front, 33 mm left of the middle, 100 Hz to
  // 12 kHz, working -60 to 60 degrees vertically.
  const mic = (h) => [
    1,
    4,
    ...le(0, 2),
    ...s16(h),
    ...s16(0),
    20,
    24,
    ...s16(0),
    ...s16(0),
    ...s16(-60),
    ...s16(60),
    ...s16(-50),
    ...s16(50),
  ];
  const pcm = [
    1, 0, 0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71,
  ];
  const format = (channels, config) => [
    ...le(0xfffe, 2),
    ...le(channels, 2),
    ...le(48000, 4),
    ...le(48000 * 2 * channels, 4),
    ...le(2 * channels, 2),
    ...le(16, 2),
    ...le(22, 2),
    ...le(16, 2),
    ...le((1 << channels) - 1, 4),
    ...pcm,
    ...le(config.length, 4),
    ...config,
  ];
  const endpoint = (head, config, formats, devices) => {
    const rest = [
      ...le(config.length, 4),
      ...config,
      formats.length,
      ...formats.flat(),
      ...(devices === null ? [] : [devices.length, ...devices.flat()]),
    ];
    return [...le(4 + head.length + rest.length, 4), ...head, ...rest];
  };
  const dmic = endpoint(
    // PDM, Intel's, a DMIC, capture.
    [
      2,
      0,
      ...le(0x8086, 2),
      ...le(0xae20, 2),
      ...le(1, 2),
      ...le(1, 4),
      0,
      1,
      0,
    ],
    [0, 1, 0xf, 2, ...mic(-33), ...mic(33)],
    [format(2, [1, 2, 3]), format(4, [])],
    null,
  );
  const ssp = endpoint(
    // SSP, a codec, render, bus 2; one device.
    [
      3,
      0,
      ...le(0x8086, 2),
      ...le(0xae34, 2),
      ...le(1, 2),
      ...le(0, 4),
      4,
      0,
      2,
    ],
    [0, 0],
    [format(2, [])],
    [[...new Array(16).fill(0x11), 3, 5]],
  );
  const t = table("NHLT", 0, [2, ...dmic, ...ssp, ...le(2, 4), 0xaa, 0xbb]);
  const n = parseNhlt(t);
  assert.deepEqual(n.oedConfig, Uint8Array.from([0xaa, 0xbb]));
  const [d, c] = n.endpoints;
  assert.equal(d.linkType, 2);
  assert.equal(d.deviceId, 0xae20);
  assert.equal(d.direction, 1);
  assert.equal(d.micArrayType, 0xf);
  assert.equal(d.micCount, 2);
  assert.deepEqual(d.microphones[0], {
    type: 1,
    panel: 4,
    speakerPositionDistance: 0,
    horizontalOffset: -33,
    verticalOffset: 0,
    frequencyLowBand: 100,
    frequencyHighBand: 12000,
    directionAngle: 0,
    elevationAngle: 0,
    workVerticalAngleBegin: -60,
    workVerticalAngleEnd: 60,
    workHorizontalAngleBegin: -50,
    workHorizontalAngleEnd: 50,
  });
  assert.equal(d.microphones[1].horizontalOffset, 33);
  assert.deepEqual(
    d.formats.map((f) => [
      f.channels,
      f.sampleRate,
      f.bitsPerSample,
      f.channelMask,
      f.config.length,
    ]),
    [
      [2, 48000, 16, 3, 3],
      [4, 48000, 16, 15, 0],
    ],
  );
  assert.equal(d.formats[0].subformat, "00000001-0000-0010-8000-00aa00389b71");
  assert.deepEqual(d.devices, []);
  assert.equal(c.virtualBusId, 2);
  assert.equal(c.deviceType, 4);
  assert.equal(c.micArrayType, null);
  assert.equal(c.micCount, null); // not PDM
  assert.deepEqual(c.devices, [
    { id: "11111111-1111-1111-1111-111111111111", instanceId: 3, portId: 5 },
  ]);
  // A PDM endpoint that isn't an array counts its formats' channels; one
  // whose vendor array's length is wrong, none.
  const plain = endpoint(
    [
      2,
      0,
      ...le(0x8086, 2),
      ...le(0xae20, 2),
      ...le(1, 2),
      ...le(0, 4),
      0,
      1,
      0,
    ],
    [0, 0],
    [format(2, []), format(4, [])],
    null,
  );
  const bad = endpoint(
    [
      2,
      0,
      ...le(0x8086, 2),
      ...le(0xae20, 2),
      ...le(1, 2),
      ...le(0, 4),
      0,
      1,
      0,
    ],
    [0, 1, 0xf, 3, ...mic(0)],
    [],
    null,
  );
  const [p, b] = parseNhlt(table("NHLT", 0, [2, ...plain, ...bad])).endpoints;
  assert.equal(p.micCount, 4);
  assert.equal(b.micCount, null);
  assert.deepEqual(b.microphones, []);
  // An endpoint that runs past the table ends the list; no OED then.
  const cut = parseNhlt(table("NHLT", 0, [2, ...dmic, ...ssp.slice(0, 30)]));
  assert.equal(cut.endpoints.length, 1);
  assert.equal(cut.oedConfig, null);
  // A format that runs past its endpoint ends the formats.
  const long = endpoint(
    [
      2,
      0,
      ...le(0x8086, 2),
      ...le(0xae20, 2),
      ...le(1, 2),
      ...le(0, 4),
      0,
      1,
      0,
    ],
    [0, 0],
    [format(2, [])],
    null,
  );
  long[19 + 4 + 2 + 1 + 40] = 0xff; // its config's size
  assert.deepEqual(
    parseNhlt(table("NHLT", 0, [1, ...long])).endpoints[0].formats,
    [],
  );
});

test("parseVfct walks its images to the end, leaving out empty ones", () => {
  const header = (bus, dev, fn, device, length) => [
    ...le(bus, 4),
    ...le(dev, 4),
    ...le(fn, 4),
    ...le(0x1002, 2),
    ...le(device, 2),
    ...le(0x103c, 2),
    ...le(0x8a29, 2),
    ...le(0, 4),
    ...le(length, 4),
  ];
  const rom = [0x55, 0xaa, 1, 0xeb, 0x4b];
  const fixed = [
    ...new Array(16).fill(0), // the table's UUID
    ...le(0x4c, 4), // the first image
    ...le(0, 4),
    ...new Array(16).fill(0),
  ];
  const images = [
    ...header(3, 0, 0, 0x1638, rom.length),
    ...rom,
    ...header(0, 0, 0, 0, 0), // empty: left out
    ...header(4, 0, 1, 0x73ff, 2),
    0x55,
    0xaa,
  ];
  const v = parseVfct(table("VFCT", 1, [...fixed, ...images]));
  assert.deepEqual(
    v.map((x) => [
      x.bus,
      x.device,
      x.function,
      x.vendorId,
      x.deviceId,
      x.subsystemVendorId,
      x.subsystemId,
    ]),
    [
      [3, 0, 0, 0x1002, 0x1638, 0x103c, 0x8a29],
      [4, 0, 1, 0x1002, 0x73ff, 0x103c, 0x8a29],
    ],
  );
  assert.deepEqual(v[0].image, Uint8Array.from(rom));
  // An image that runs past the table ends the walk.
  const cut = [...fixed, ...header(3, 0, 0, 0x1638, 100), ...rom];
  assert.deepEqual(parseVfct(table("VFCT", 1, cut)), []);
  assert.deepEqual(parseVfct(table("VFCT", 1, [])), []);
});

test("parseCrat reads compute units, memory, caches, TLBs and links", () => {
  const entry = (type, flags, rest, length) => {
    const e = [type, length, 0, 0, ...le(flags, 4), ...rest];
    return [...e, ...new Array(length - e.length).fill(0)];
  };
  const siblings = [...le(0, 4), 3, ...new Array(31).fill(0)];
  const cu = entry(
    0,
    1 | 4, // a CPU's
    [...le(0, 4), ...le(0, 4), ...le(8, 2), ...le(0, 2)],
    40,
  );
  const mem = entry(
    1,
    1,
    [...le(0, 4), ...le(0, 8), ...le(0x1_0000_0000, 8), ...le(64, 4)],
    40,
  );
  const cache = entry(
    2,
    1 | 2 | 8,
    [...siblings, ...le(32, 4), 1, 1, ...le(64, 2), 8, 0, ...le(1, 2)],
    64,
  );
  const tlb = entry(
    3,
    1 | 2 | 8,
    [...siblings, ...le(1, 4), 255, 64, 0, 0, 255, 64, 0, 0, 15, 64],
    64,
  );
  const link = entry(
    5,
    1 | ((1 << 31) >>> 0),
    [
      ...le(0, 4),
      ...le(1, 4),
      2,
      3,
      ...le(0, 2),
      ...le(10, 4),
      ...le(20, 4),
      ...le(1000, 4),
      ...le(16000, 4),
      ...le(64, 4),
    ],
    64,
  );
  link[63] = 7;
  const off = entry(1, 0, [], 40); // not enabled: left out
  const short = entry(2, 1, [], 16); // too short for a cache
  const head = [...le(7, 4), ...le(1, 2), ...new Array(6).fill(0)];
  const c = parseCrat(
    table("CRAT", 1, [
      ...head,
      ...cu,
      ...mem,
      ...cache,
      ...tlb,
      ...link,
      ...off,
      ...short,
    ]),
  );
  assert.equal(c.domains, 1);
  assert.equal(c.computeUnits.length, 1);
  assert.equal(c.computeUnits[0].cpu, true);
  assert.equal(c.computeUnits[0].gpu, false);
  assert.equal(c.computeUnits[0].cpuCores, 8);
  assert.deepEqual(c.memory, [
    {
      hotPluggable: false,
      nonVolatile: false,
      proximityDomain: 0,
      base: 0,
      length: 0x1_0000_0000,
      width: 64,
    },
  ]);
  const k = c.caches[0];
  assert.deepEqual(
    [
      k.data,
      k.instruction,
      k.cpu,
      k.size,
      k.level,
      k.lineSize,
      k.associativity,
      k.latency,
      k.siblingMap[0],
    ],
    [true, false, true, 32, 1, 64, 8, 1, 3],
  );
  assert.deepEqual(
    [
      c.tlbs[0].level,
      c.tlbs[0].data2M,
      c.tlbs[0].data4K,
      c.tlbs[0].data1G,
      c.tlbs[0].instruction4K,
    ],
    [1, [255, 64], [255, 64], [15, 64], [0, 0]],
  );
  const l = c.ioLinks[0];
  assert.deepEqual(
    [
      l.from,
      l.to,
      l.interfaceType,
      l.versionMajor,
      l.bidirectional,
      l.nonCoherent,
      l.minimumLatency,
      l.maximumBandwidth,
      l.recommendedTransferSize,
      l.weightXgmi,
    ],
    [0, 1, 2, 3, true, false, 10, 16000, 64, 7],
  );
  assert.deepEqual(c.other, [2]);
  // An entry that runs past the table ends the list.
  const cut = parseCrat(
    table("CRAT", 1, [...head, ...cu, ...mem.slice(0, 20)]),
  );
  assert.equal(cut.computeUnits.length, 1);
  assert.deepEqual(cut.memory, []);
});

test("parsePhat reads versions and health, past a block of zeros", () => {
  const guid = (x) => new Array(16).fill(x);
  const element = (x, lo, hi) => [
    ...guid(x),
    ...le(lo, 4),
    ...le(hi, 4),
    ...ascii("INTC", 4),
  ];
  const versions = [
    0,
    0,
    ...le(12 + 2 * 28, 2),
    1,
    0,
    0,
    0,
    ...le(2, 4),
    ...element(0x11, 0x00650070, 0xc),
    ...element(0x22, 0xffffffff, 0xff),
  ];
  const path = [..."PciRoot(0x0)"]
    .flatMap((c) => [c.charCodeAt(0), 0])
    .concat([0, 0]);
  const data = [1, 2, 3];
  const health = [
    1,
    0,
    ...le(28 + path.length + data.length, 2),
    1,
    0,
    0,
    1,
    ...guid(0x33),
    ...le(28 + path.length, 4),
    ...path,
    ...data,
  ];
  const noData = [
    1,
    0,
    ...le(28 + 4, 2),
    1,
    0,
    0,
    3,
    ...guid(0x44),
    ...le(0, 4),
    0x41,
    0,
    0,
    0,
  ];
  const odd = [9, 0, ...le(5, 2), 0]; // a type that isn't read
  const p = parsePhat(
    table("PHAT", 1, [
      ...versions,
      ...new Array(20).fill(0),
      ...health,
      ...noData,
      ...odd,
    ]),
  );
  assert.deepEqual(p.versions, [
    {
      component: "11111111-1111-1111-1111-111111111111",
      version: { lo: 0x00650070, hi: 0xc },
      producerId: 0x43544e49,
    },
    {
      component: "22222222-2222-2222-2222-222222222222",
      version: { lo: 0xffffffff, hi: 0xff },
      producerId: 0x43544e49,
    },
  ]);
  assert.deepEqual(p.health, [
    {
      revision: 1,
      health: 1,
      device: "33333333-3333-3333-3333-333333333333",
      devicePath: "PciRoot(0x0)",
      data: Uint8Array.from(data),
    },
    {
      revision: 1,
      health: 3,
      device: "44444444-4444-4444-4444-444444444444",
      devicePath: "A",
      data: new Uint8Array(0),
    },
  ]);
  assert.deepEqual(p.other, [9]);
  // A record past the table ends them.
  assert.deepEqual(
    parsePhat(table("PHAT", 1, [...versions, ...health.slice(0, 30)])).health,
    [],
  );
});

test("parseCsrt reads groups, a DMA controller's shared info and descriptors", () => {
  const descriptor = (type, subtype, uid, data = []) => [
    ...le(12 + data.length, 4),
    ...le(type, 2),
    ...le(subtype, 2),
    ...ascii(uid, 4),
    ...data,
  ];
  const group = (shared, descriptors) => {
    const rest = [...shared, ...descriptors.flat()];
    return [
      ...le(24 + rest.length, 4),
      ...ascii("INTL", 4),
      ...le(0, 4),
      ...le(0x9c60, 2),
      ...le(0, 2),
      ...le(2, 2),
      ...le(0, 2),
      ...le(shared.length, 4),
      ...rest,
    ];
  };
  const dma = [
    ...le(1, 2),
    ...le(0, 2),
    ...le(0x90938000, 4),
    ...le(0, 4),
    ...le(42, 4),
    2,
    0,
    6,
    32,
    ...le(0, 2),
    ...le(16, 2),
    ...le(0xfff, 4),
  ];
  const g1 = group(dma, [
    descriptor(3, 1, "SPI "),
    descriptor(3, 0, "CHA0"),
    descriptor(2, 0, "TMR0", [7, 8]),
  ]);
  const g2 = group([1, 2, 3], [descriptor(1, 0, "IRQ0")]);
  const c = parseCsrt(table("CSRT", 0, [...g1, ...g2]));
  assert.equal(c.length, 2);
  assert.equal(c[0].vendor, "INTL");
  assert.equal(c[0].deviceId, 0x9c60);
  assert.equal(c[0].revision, 2);
  assert.deepEqual(c[0].dma, {
    majorVersion: 1,
    minorVersion: 0,
    mmioBase: 0x90938000,
    gsi: 42,
    polarity: 2,
    mode: 0,
    channels: 6,
    addressWidth: 32,
    baseRequestLine: 0,
    handshakeSignals: 16,
    maxBlockSize: 0xfff,
  });
  assert.deepEqual(
    c[0].descriptors.map((d) => [d.type, d.subtype, d.uid, [...d.data]]),
    [
      [3, 1, 0x20495053, []],
      [3, 0, 0x30414843, []],
      [2, 0, 0x30524d54, [7, 8]],
    ],
  );
  // Shared info that isn't a DMA controller's 28 bytes: kept, not read.
  assert.equal(c[1].dma, null);
  assert.deepEqual(c[1].sharedInfo, Uint8Array.from([1, 2, 3]));
  assert.equal(c[1].descriptors[0].type, 1);
  // A group past the table ends them; a descriptor past its group ends its group's.
  assert.equal(
    parseCsrt(table("CSRT", 0, [...g1, ...g2.slice(0, 30)])).length,
    1,
  );
  const bad = group(dma, [descriptor(3, 1, "SPI ")]);
  bad[24 + 28] = 40; // its length
  assert.deepEqual(parseCsrt(table("CSRT", 0, bad))[0].descriptors, []);
});

test("parseWpbt reads the handoff and its arguments as long as they say", () => {
  const head = [...le(0xc953f0, 4), ...le(0x749ac036, 8), 1, 1];
  const utf16 = (x) => [...x].flatMap((c) => [c.charCodeAt(0), 0]);
  assert.deepEqual(
    parseWpbt(table("WPBT", 1, [...head, ...le(8, 2), ...utf16("-q\0x")])),
    {
      handoffSize: 0xc953f0,
      handoffAddress: 0x749ac036,
      layout: 1,
      type: 1,
      arguments: "-q",
    },
  );
  // Bytes after the length it gives aren't its arguments.
  assert.equal(
    parseWpbt(table("WPBT", 1, [...head, ...le(0, 2), ...utf16("junk")]))
      .arguments,
    "",
  );
  assert.equal(
    parseWpbt(table("WPBT", 1, [...head, ...le(4, 2), ...utf16("1"), 0, 0]))
      .arguments,
    "1",
  );
});

test("parseAspt reads the security processor's registers", () => {
  const entry = (type, length, rest) => [
    ...le(type, 2),
    ...le(length, 2),
    ...rest,
  ];
  const global = entry(0, 32, [
    ...le(0, 4),
    ...le(0xfe000000, 8),
    ...le(0xfe000008, 8),
    ...le(0xfe000010, 8),
  ]);
  const sev = entry(1, 32, [
    5,
    0,
    0,
    0,
    ...le(0xfe000100, 8),
    ...le(0xfe000104, 8),
    ...le(0xfe000108, 8),
  ]);
  const acpi = entry(2, 32, [
    ...le(0, 4),
    ...le(0xfe000200, 8),
    ...new Array(16).fill(0),
  ]);
  const odd = entry(7, 4, []);
  const a = parseAspt(
    table("ASPT", 1, [...le(4, 4), ...global, ...sev, ...acpi, ...odd]),
  );
  assert.deepEqual(a, {
    global: {
      featureRegister: 0xfe000000,
      interruptEnableRegister: 0xfe000008,
      interruptStatusRegister: 0xfe000010,
    },
    sevMailbox: {
      interruptId: 5,
      commandResponseRegister: 0xfe000100,
      commandBufferLowRegister: 0xfe000104,
      commandBufferHighRegister: 0xfe000108,
    },
    acpiMailbox: { commandResponseRegister: 0xfe000200 },
    other: [7],
  });
  // As real machines' are: no entries, a zero header after the count.
  assert.deepEqual(parseAspt(table("ASPT", 1, new Array(16).fill(0))), {
    global: null,
    sevMailbox: null,
    acpiMailbox: null,
    other: [],
  });
});

test("parseSdev reads namespace devices, PCIe endpoints and a secure component", () => {
  const path = [...ascii("\\_SB.PC00.XHCI.RHUB.HS08.DCAM", 29), 0];
  // A namespace device whose handoff is allowed: its path, then 2 bytes of vendor data.
  const ns = [
    0,
    1,
    ...le(12 + path.length + 2, 2),
    ...le(12, 2),
    ...le(path.length, 2),
    ...le(12 + path.length, 2),
    ...le(2, 2),
    ...path,
    0xab,
    0xcd,
  ];
  // A PCIe endpoint: segment 0, bus 0, device 0x14 function 0, then 1 byte of vendor data.
  const pcie = [
    1,
    0,
    ...le(16 + 2 + 1, 2),
    ...le(0, 2),
    ...le(0, 2),
    ...le(16, 2),
    ...le(2, 2),
    ...le(18, 2),
    ...le(1, 2),
    0x14,
    0,
    0x80,
  ];
  // A namespace device with a memory component (at 16, 24 bytes), its path after it.
  const mem = [
    1,
    0,
    ...le(24, 2),
    ...le(0, 4),
    ...le(0x1000, 8),
    ...le(0x2000, 8),
  ];
  const name = [...ascii("\\_SB.SDEV", 9), 0];
  const sec = [
    0,
    2,
    ...le(16 + 24 + name.length, 2),
    ...le(40, 2),
    ...le(name.length, 2),
    ...le(40, 2),
    ...le(0, 2),
    ...le(16, 2),
    ...le(24, 2),
    ...mem,
    ...name,
  ];
  const odd = [7, 0, ...le(4, 2)]; // another type: left out
  const d = parseSdev(table("SDEV", 1, [...ns, ...pcie, ...sec, ...odd]));
  assert.equal(d.length, 3);
  assert.equal(d[0].kind, "namespace");
  assert.equal(d[0].path, "\\_SB.PC00.XHCI.RHUB.HS08.DCAM");
  assert.equal(d[0].handoffToUnsecureOs, true);
  assert.equal(d[0].secureComponent, null);
  assert.deepEqual(d[0].vendorData, Uint8Array.from([0xab, 0xcd]));
  assert.equal(d[1].kind, "pcie");
  assert.deepEqual(d[1].path, [{ device: 0x14, function: 0 }]);
  assert.deepEqual(d[1].vendorData, Uint8Array.from([0x80]));
  assert.equal(d[2].path, "\\_SB.SDEV");
  assert.equal(d[2].secureComponent.type, 1);
  assert.deepEqual(d[2].secureComponent.memory, {
    base: 0x1000,
    length: 0x2000,
  });
  // An offset past its entry gives nothing.
  const bad = [...ns];
  bad[4] = 200;
  assert.equal(parseSdev(table("SDEV", 1, bad))[0].path, "");
});

test("parseMsct reads the maximums and each domain range's", () => {
  const range = (start, end, cpus, memory) => [
    1,
    22,
    ...le(start, 4),
    ...le(end, 4),
    ...le(cpus, 4),
    ...le(memory, 8),
  ];
  const head = [
    ...le(56, 4),
    ...le(3, 4),
    ...le(0, 4),
    ...le(0xfffffffffff, 8),
  ];
  const m = parseMsct(
    table("MSCT", 1, [
      ...head,
      ...range(0, 3, 48, 0xfffffffffff),
      ...range(0, 0, 0, 0),
    ]),
  );
  assert.deepEqual(m, {
    maxProximityDomains: 3,
    maxClockDomains: 0,
    maxAddress: 0xfffffffffff,
    domains: [
      {
        revision: 1,
        start: 0,
        end: 3,
        processorCapacity: 48,
        memoryCapacity: 0xfffffffffff,
      },
      {
        revision: 1,
        start: 0,
        end: 0,
        processorCapacity: 0,
        memoryCapacity: 0,
      },
    ],
  });
  // A range past the table ends them; an offset into the header gives none.
  assert.equal(
    parseMsct(table("MSCT", 1, [...head, ...range(0, 3, 48, 1).slice(0, 10)]))
      .domains.length,
    0,
  );
  const into = [...head];
  into[0] = 36;
  assert.deepEqual(
    parseMsct(table("MSCT", 1, [...into, ...range(0, 3, 48, 1)])).domains,
    [],
  );
});

test("parsePrmt reads modules and their handlers as Linux walks them", () => {
  const guid = (x) => new Array(16).fill(x);
  const handler = (g, address, data, param) => [
    ...le(0, 2),
    ...le(44, 2),
    ...guid(g),
    ...le(address, 8),
    ...le(data, 8),
    ...le(param, 8),
  ];
  const module = (g, handlers) => [
    ...le(0, 2),
    ...le(38 + 44 * handlers.length, 2),
    ...guid(g),
    ...le(1, 2),
    ...le(0, 2),
    ...le(handlers.length, 2),
    ...le(38, 4),
    ...le(0, 8),
    ...handlers.flat(),
  ];
  const head = [...guid(0xd7), ...le(60, 4), ...le(2, 4)];
  const m1 = module(0x50, [
    handler(0x77, 0x7215437c, 0, 0x71eef998),
    handler(0x54, 0x721543e4, 0, 0x71eef998),
  ]);
  const m2 = module(0x7a, [handler(0x1d, 0x7205644c, 0x71e2c018, 0x71e2bd18)]);
  const p = parsePrmt(table("PRMT", 0, [...head, ...m1, ...m2]));
  assert.equal(p.platform, "d7d7d7d7-d7d7-d7d7-d7d7-d7d7d7d7d7d7");
  assert.deepEqual(
    p.modules.map((m) => [
      m.guid.slice(0, 2),
      m.majorRevision,
      m.mmioList,
      m.handlers.map((h) => [
        h.guid.slice(0, 2),
        h.address,
        h.staticDataBuffer,
        h.acpiParameterBuffer,
      ]),
    ]),
    [
      [
        "50",
        1,
        0,
        [
          ["77", 0x7215437c, 0, 0x71eef998],
          ["54", 0x721543e4, 0, 0x71eef998],
        ],
      ],
      ["7a", 1, 0, [["1d", 0x7205644c, 0x71e2c018, 0x71e2bd18]]],
    ],
  );
  // A module past the table ends them; handlers stop where the table does.
  assert.equal(
    parsePrmt(table("PRMT", 0, [...head, ...m1, ...m2.slice(0, 20)])).modules
      .length,
    1,
  );
  const short = [...m1];
  short[2] = 38 + 44; // the module's length counts one handler; its count says two
  assert.equal(
    parsePrmt(table("PRMT", 0, [...head, ...short.slice(0, 38 + 44)]))
      .modules[0].handlers.length,
    1,
  );
});

test("parseFidt reads the $FID structure", () => {
  const fid = (size, year) => {
    const b = [
      ...ascii("$FID", 4),
      4,
      ...le(size, 2),
      ...ascii("1AWDV09", 9),
      ...[
        0x8b, 0xcf, 0xf3, 0x01, 0xc6, 0xf1, 0xd6, 0x74, 0xf1, 0x5f, 0xad, 0x31,
        0xbb, 0x93, 0x4b, 0x51,
      ],
      ...ascii("05", 3),
      ...ascii("15", 3),
      ...ascii("00", 3),
      ...ascii("09", 3),
      ...le(year, 2),
      12,
      16,
      10,
      53,
      7,
      0xff,
      0xff,
      ...ascii("_ASUS_", 6),
      ...ascii("Notebook", 8),
      ...ascii("1", 4),
    ];
    return [...b, ...new Array(Math.max(0, size - b.length)).fill(0xff)];
  };
  const f = parseFidt(table("FIDT", 1, fid(120, 2019)));
  assert.deepEqual(
    { ...f, rest: f.rest.length },
    {
      structVersion: 4,
      size: 120,
      biosTag: "1AWDV09",
      firmwareGuid: "01f3cf8b-f1c6-74d6-f15f-ad31bb934b51",
      coreVersion: "05.15",
      projectVersion: "00.09",
      built: {
        year: 2019,
        month: 12,
        day: 16,
        hour: 10,
        minute: 53,
        second: 7,
      },
      oemId: "_ASUS_",
      oemTableId: "Notebook",
      rest: 120 - 51,
    },
  );
  assert.equal(parseFidt(table("FIDT", 1, fid(120, 0))).built, null);
  // A structure too short for the OEM IDs has none.
  const short = parseFidt(table("FIDT", 1, fid(51, 2019).slice(0, 51)));
  assert.equal(short.oemId, null);
  assert.equal(short.built.year, 2019);
  assert.equal(parseFidt(table("FIDT", 1, [1, 2, 3, 4])), null);
});

test("parseAsf reads info, alerts, remote controls, RMCP and addresses", () => {
  const be = (n) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const rec = (type, rest) => [type, 0, ...le(4 + rest.length, 2), ...rest];
  const info = rec(0, [255, 255, ...le(1, 2), ...be(343), 1, 0, 0, 0]);
  const alert = (cmd, sensor) => [
    0x89,
    cmd,
    1,
    1,
    sensor,
    0x6f,
    0,
    0x68,
    8,
    0x88,
    0x17,
    0,
  ];
  const alerts = rec(1, [0, 0, 2, 12, ...alert(4, 5), ...alert(5, 0x19)]);
  const controls = rec(2, [2, 4, 0, 0, 0, 0x88, 0, 3, 1, 0x88, 0, 2]);
  const rmcp = rec(3, [
    0x20,
    0x18,
    0,
    0,
    0,
    0x13,
    0xf0,
    0,
    ...be(343),
    0,
    ...le(0, 2),
    ...le(0x100, 2),
    ...le(0, 2),
  ]);
  const addresses = rec(0x84, [0, 3, 0x5c, 0x68, 0x88]); // the last
  const a = parseAsf(
    table("ASF!", 0x20, [
      ...info,
      ...alerts,
      ...controls,
      ...rmcp,
      ...addresses,
    ]),
  );
  assert.deepEqual(a.info, {
    minResetValue: 255,
    minPollInterval: 255,
    systemId: 1,
    manufacturerId: 343,
    smbusProtocols: true,
  });
  assert.equal(a.alerts.alerts.length, 2);
  assert.deepEqual(a.alerts.alerts[1], {
    address: 0x89,
    command: 5,
    mask: 1,
    value: 1,
    sensorType: 0x19,
    eventType: 0x6f,
    eventOffset: 0,
    sourceType: 0x68,
    severity: 8,
    sensorNumber: 0x88,
    entity: 0x17,
    instance: 0,
  });
  assert.deepEqual(a.remoteControls, [
    { function: 0, address: 0x88, command: 0, value: 3 },
    { function: 1, address: 0x88, command: 0, value: 2 },
  ]);
  assert.equal(a.rmcp.enterpriseId, 343);
  assert.equal(a.rmcp.bootOptions, 0x100);
  assert.deepEqual(
    a.rmcp.capabilities,
    Uint8Array.from([0x20, 0x18, 0, 0, 0, 0x13, 0xf0]),
  );
  assert.deepEqual(a.addresses, { eeprom: 0, devices: [0x5c, 0x68, 0x88] });
  assert.deepEqual(a.other, []);
  // A record past the table ends them; alerts stop at their record's end.
  const overrun = [...rmcp.slice(0, 3), 0xa0, ...rmcp.slice(4)];
  assert.equal(parseAsf(table("ASF!", 0x20, [...info, ...overrun])).rmcp, null);
  const many = rec(1, [0, 0, 9, 12, ...alert(4, 5)]); // says 9, has 1
  assert.equal(parseAsf(table("ASF!", 0x20, many)).alerts.alerts.length, 1);
});

test("parseMadt reads LoongArch's and RISC-V's interrupt controllers", () => {
  const e = (type, rest) => [type, 2 + rest.length, ...rest];
  const hw = (x) => [...ascii(x, 8)];
  const t = table("APIC", 7, [
    ...le(0, 4),
    ...le(0, 4),
    ...e(17, [1, ...le(3, 4), ...le(0x103, 4), ...le(1, 4)]),
    ...e(18, [
      1,
      ...le(0x1fe01400, 8),
      ...le(0x80, 2),
      2,
      3,
      ...le(0x00ffffff, 4),
      ...le(0xff000000, 4),
    ]),
    ...e(19, [
      1,
      ...le(0xefdfb000080, 8),
      ...le(0x40, 2),
      0,
      0,
      0,
      0xff,
      0,
      0,
      0,
      1,
    ]),
    ...e(20, [1, 3, 1, ...le(0x5, 4), ...le(0x80000000, 4)]),
    ...e(21, [1, ...le(0x2ff00000, 8), ...le(64, 4), ...le(192, 4)]),
    ...e(22, [
      1,
      ...le(0x10000000, 8),
      ...le(0x1000, 2),
      ...le(1, 2),
      ...le(64, 2),
    ]),
    ...e(23, [1, ...le(0x10002000, 8), ...le(0x1000, 2), 19]),
    ...e(24, [
      1,
      0,
      ...le(1, 4),
      ...le(5, 8),
      ...le(6, 4),
      ...le(0x20000, 4),
      ...le(0x28000000, 8),
      ...le(0x1000, 4),
    ]),
    // ACPI 6.5's RINTC, without the external controller and IMSIC.
    ...e(24, [1, 0, ...le(0, 4), ...le(7, 8), ...le(8, 4)]),
    ...e(25, [1, 0, ...le(0, 4), ...le(255, 2), ...le(63, 2), 1, 2, 3, 24]),
    ...e(26, [
      1,
      4,
      ...le(0, 4),
      ...hw("APLC0001"),
      ...le(0, 2),
      ...le(96, 2),
      ...le(32, 4),
      ...le(0xd000000, 8),
      ...le(0x8000, 4),
    ]),
    ...e(27, [
      1,
      5,
      ...hw("PLIC\0\0\0\0"),
      ...le(96, 2),
      ...le(7, 2),
      ...le(0, 4),
      ...le(0x600000, 4),
      ...le(0xc000000, 8),
      ...le(128, 4),
    ]),
  ]);
  const m = parseMadt(t);
  assert.deepEqual(m.corePic, [
    { version: 1, uid: 3, id: 0x103, enabled: true, flags: 1 },
  ]);
  assert.deepEqual(m.lioPic, [
    {
      version: 1,
      address: 0x1fe01400,
      size: 0x80,
      cascade: [2, 3],
      cascadeMap: [0x00ffffff, 0xff000000],
    },
  ]);
  assert.deepEqual(m.htPic, [
    {
      version: 1,
      address: 0xefdfb000080,
      size: 0x40,
      cascade: [0, 0, 0, 0xff, 0, 0, 0, 1],
    },
  ]);
  assert.deepEqual(m.eioPic, [
    { version: 1, cascade: 3, node: 1, nodeMap: { lo: 5, hi: 0x80000000 } },
  ]);
  assert.deepEqual(m.msiPic, [
    { version: 1, address: 0x2ff00000, start: 64, count: 192 },
  ]);
  assert.deepEqual(m.bioPic, [
    { version: 1, address: 0x10000000, size: 0x1000, id: 1, gsiBase: 64 },
  ]);
  assert.deepEqual(m.lpcPic, [
    { version: 1, address: 0x10002000, size: 0x1000, cascade: 19 },
  ]);
  assert.deepEqual(m.rintc, [
    {
      version: 1,
      uid: 6,
      id: 5,
      enabled: true,
      flags: 1,
      externalInterruptController: 0x20000,
      imsicAddress: 0x28000000,
      imsicSize: 0x1000,
    },
    {
      version: 1,
      uid: 8,
      id: 7,
      enabled: false,
      flags: 0,
      externalInterruptController: null,
      imsicAddress: null,
      imsicSize: null,
    },
  ]);
  assert.deepEqual(m.imsic, [
    {
      version: 1,
      flags: 0,
      interruptIds: 255,
      guestInterruptIds: 63,
      guestIndexBits: 1,
      hartIndexBits: 2,
      groupIndexBits: 3,
      groupIndexShift: 24,
    },
  ]);
  assert.deepEqual(m.aplic, [
    {
      version: 1,
      id: 4,
      flags: 0,
      hardwareId: "APLC0001",
      idcs: 0,
      sources: 96,
      gsiBase: 32,
      address: 0xd000000,
      size: 0x8000,
    },
  ]);
  assert.deepEqual(m.plic, [
    {
      version: 1,
      id: 5,
      hardwareId: "PLIC",
      sources: 96,
      maxPriority: 7,
      flags: 0,
      size: 0x600000,
      address: 0xc000000,
      gsiBase: 128,
    },
  ]);
  assert.deepEqual(m.other, []);
  // An entry shorter than its layout isn't read.
  const short = parseMadt(
    table("APIC", 7, [...le(0, 8), ...e(26, new Array(20).fill(0))]),
  );
  assert.deepEqual([short.aplic, short.other], [[], [26]]);
});

test("parseRhct gives each hart its ISA string, cache blocks and MMU", () => {
  // Nodes from offset 56: an ISA string, a CMO node and an MMU node, then
  // two harts: one with all three, one with the MMU node and an offset
  // that isn't a node's.
  const isa = "rv64imafdc_zicbom";
  const isaNode = [
    ...le(0, 2),
    ...le(8 + isa.length + 1, 2),
    ...le(1, 2),
    ...le(isa.length + 1, 2),
    ...ascii(isa, isa.length + 1),
  ];
  const cmo = [...le(1, 2), ...le(10, 2), ...le(1, 2), 0, 6, 31, 6];
  const mmu = [...le(2, 2), ...le(8, 2), ...le(1, 2), 0, 1];
  const info = (uid, offsets) => [
    ...le(0xffff, 2),
    ...le(12 + 4 * offsets.length, 2),
    ...le(1, 2),
    ...le(offsets.length, 2),
    ...le(uid, 4),
    ...offsets.flatMap((x) => le(x, 4)),
  ];
  const odd = [...le(7, 2), ...le(6, 2), ...le(1, 2)];
  const atCmo = 56 + isaNode.length;
  const atMmu = atCmo + cmo.length;
  const nodes = [
    ...isaNode,
    ...cmo,
    ...mmu,
    ...info(0, [56, atCmo, atMmu]),
    ...info(1, [atMmu, 57]),
    ...odd,
  ];
  const r = parseRhct(
    table("RHCT", 1, [
      ...le(1, 4),
      ...le(10_000_000, 8),
      ...le(6, 4),
      ...le(56, 4),
      ...nodes,
    ]),
  );
  assert.deepEqual(r, {
    flags: 1,
    timerCannotWakeCpu: true,
    timebaseFrequency: 10_000_000,
    harts: [
      {
        uid: 0,
        isa,
        cacheBlocks: { management: 64, prefetch: null, zero: 64 },
        mmuType: 1,
      },
      { uid: 1, isa: null, cacheBlocks: null, mmuType: 1 },
    ],
    other: [7],
  });
  // A node past the table ends them.
  const cut = parseRhct(
    table("RHCT", 1, [...le(0, 16), ...le(56, 4), ...isaNode.slice(0, 10)]),
  );
  assert.deepEqual([cut.harts, cut.other], [[], []]);
});

test("parseWdrt reads the watchdog's registers", () => {
  const w = parseWdrt(
    table("WDRT", 1, [
      ...gas(0, 32, 0, 3, 0xfeb00000),
      ...gas(1, 16, 0, 2, 0x46e),
      ...le(0xffff, 2),
      ...le(0xffff, 2),
      0,
      0x1f,
      6,
      0,
      ...le(0x3ff, 2),
      0,
    ]),
  );
  assert.deepEqual(w, {
    control: {
      space: 0,
      bitWidth: 32,
      bitOffset: 0,
      accessSize: 3,
      address: 0xfeb00000,
    },
    count: {
      space: 1,
      bitWidth: 16,
      bitOffset: 0,
      accessSize: 2,
      address: 0x46e,
    },
    pciDeviceId: 0xffff,
    pciVendorId: 0xffff,
    pciBus: 0,
    pciDevice: 0x1f,
    pciFunction: 6,
    pciSegment: 0,
    maxCount: 0x3ff,
    units: 0,
  });
});

test("parseWddt reads the TCO timer, its status and capabilities", () => {
  const w = parseWddt(
    table("WDDT", 1, [
      ...le(0, 2),
      ...le(0x100, 2),
      ...le(0x8086, 2),
      ...gas(1, 0xff, 0, 0, 0x460),
      ...le(0x3f, 2),
      ...le(4, 2),
      ...le(600, 2),
      ...le(1 | (1 << 2) | (1 << 12), 2),
      ...le(3, 2),
    ]),
  );
  assert.deepEqual(w, {
    specVersion: 0,
    tableVersion: 0x100,
    pciVendorId: 0x8086,
    timer: {
      space: 1,
      bitWidth: 0xff,
      bitOffset: 0,
      accessSize: 0,
      address: 0x460,
    },
    maxCount: 0x3f,
    minCount: 4,
    period: 600,
    available: true,
    active: false,
    osOwned: true,
    userReset: false,
    watchdogReset: true,
    powerFailReset: false,
    unknownReset: false,
    autoReset: true,
    alert: true,
    status: 0x1005,
    capability: 3,
  });
  assert.equal(parseWddt(table("WDDT", 1, new Array(28).fill(0))).timer, null);
});

test("parseRimt reads IOMMUs, root complexes and platform devices; rimtMapId maps", () => {
  const map = (a, n, b, out, f) => [
    ...le(a, 4),
    ...le(n, 4),
    ...le(b, 4),
    ...le(out, 4),
    ...le(f, 4),
  ];
  // An IOMMU at 48 with two wires, a root complex at 104, a platform
  // device at 144 (its name padded to 4 bytes before its mappings).
  const iommu = [
    0,
    1,
    ...le(56, 2),
    0,
    0,
    ...le(7, 2),
    ...ascii("RSCV0004", 8),
    ...le(0x3010000, 8),
    ...le(3, 4),
    ...le(2, 4),
    ...le(1, 2),
    ...le(0x0108, 2),
    ...le(2, 2),
    ...le(40, 2),
    ...le(32, 4),
    ...le(3, 4),
    ...le(33, 4),
    ...le(0, 4),
  ];
  const rc = [
    1,
    1,
    ...le(40, 2),
    0,
    0,
    ...le(8, 2),
    ...le(3, 4),
    ...le(0, 2),
    ...le(1, 2),
    ...le(20, 2),
    ...le(1, 2),
    ...map(0, 0x10000, 0x100, 48, 1),
  ];
  const plat = [
    2,
    1,
    ...le(64, 2),
    0,
    0,
    ...le(9, 2),
    ...le(24, 2),
    ...le(2, 2),
    ...ascii("\\_SB.DEV0", 12),
    ...map(0, 1, 0x200, 48, 2),
    ...map(5, 2, 0x300, 48, 0),
  ];
  const r = parseRimt(
    table("RIMT", 1, [
      ...le(3, 4),
      ...le(48, 4),
      ...le(0, 4),
      ...iommu,
      ...rc,
      ...plat,
    ]),
  );
  assert.deepEqual(r.nodes[0], {
    offset: 48,
    revision: 1,
    id: 7,
    mappings: [],
    kind: "iommu",
    hardwareId: "RSCV0004",
    base: 0x3010000,
    pcie: true,
    segment: 1,
    bdf: 0x108,
    domain: 2,
    interrupts: [
      { gsi: 32, level: true, activeHigh: true },
      { gsi: 33, level: false, activeHigh: false },
    ],
  });
  assert.deepEqual(r.nodes[1], {
    offset: 104,
    revision: 1,
    id: 8,
    kind: "root-complex",
    segment: 1,
    ats: true,
    pri: true,
    mappings: [
      {
        inputBase: 0,
        count: 0x10000,
        outputBase: 0x100,
        output: 48,
        atsRequired: true,
        priRequired: false,
      },
    ],
  });
  assert.equal(r.nodes[2].kind, "platform-device");
  assert.equal(r.nodes[2].path, "\\_SB.DEV0");
  assert.deepEqual(
    r.nodes[2].mappings.map((m) => [
      m.inputBase,
      m.count,
      m.outputBase,
      m.priRequired,
    ]),
    [
      [0, 1, 0x200, true],
      [5, 2, 0x300, false],
    ],
  );
  assert.equal(rimtMapId(r, 104, 0x0108).id, 0x208);
  assert.equal(rimtMapId(r, 104, 0x0108).node.offset, 48);
  assert.equal(rimtMapId(r, 144, 6).id, 0x301);
  assert.equal(rimtMapId(r, 144, 7), null); // past 5 and 6
  assert.equal(rimtMapId(r, 48, 0), null); // an IOMMU maps nothing
  // A node past the table ends them.
  const cut = parseRimt(
    table("RIMT", 1, [
      ...le(3, 4),
      ...le(48, 4),
      ...le(0, 4),
      ...iommu.slice(0, 30),
    ]),
  );
  assert.deepEqual(cut.nodes, []);
});

test("parseRasf, parseBdat and parseWaet read their fields", () => {
  const id = [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2];
  assert.deepEqual(
    parseRasf(table("RASF", 1, id)).channelId,
    Uint8Array.from(id),
  );
  assert.deepEqual(
    parseBdat(table("BDAT", 1, gas(0, 0, 0, 0, 0x7afb4000))).data,
    {
      space: 0,
      bitWidth: 0,
      bitOffset: 0,
      accessSize: 0,
      address: 0x7afb4000,
    },
  );
  assert.equal(parseBdat(table("BDAT", 1, [])).data, null);
  assert.deepEqual(parseWaet(table("WAET", 1, le(2, 4))), {
    rtcNoAck: false,
    pmTimerOneRead: true,
    flags: 2,
  });
  assert.deepEqual(parseWaet(table("WAET", 1, le(3, 4))), {
    rtcNoAck: true,
    pmTimerOneRead: true,
    flags: 3,
  });
});

test("parseDtpr reads TPR instances and the serialization registers", () => {
  const d = parseDtpr(
    table("DTPR", 1, [
      ...le(0, 4),
      ...le(2, 4),
      ...le(0, 4),
      ...le(2, 4),
      ...le(0xfedd1950, 8),
      ...le(0xfedd1980, 8),
      ...le(1, 4),
      ...le(2, 4),
      ...le(0xfedd1a50, 8),
      ...le(0xfedd1a80, 8),
      ...le(2, 4),
      ...le(0xd8e9e3e0, 8),
      ...le(0xd8e693e0, 8),
    ]),
  );
  assert.deepEqual(d, {
    flags: 0,
    instances: [
      { flags: 0, tprBases: [0xfedd1950, 0xfedd1980] },
      { flags: 1, tprBases: [0xfedd1a50, 0xfedd1a80] },
    ],
    serializeRequests: [0xd8e9e3e0, 0xd8e693e0],
    rest: 0,
  });
  // Counts past the table are followed only as far as it goes.
  const cut = parseDtpr(
    table("DTPR", 1, [
      ...le(0, 4),
      ...le(9, 4),
      ...le(0, 4),
      ...le(99, 4),
      ...le(0xfedd1950, 8),
    ]),
  );
  assert.deepEqual(cut.instances, [{ flags: 0, tprBases: [0xfedd1950] }]);
  assert.deepEqual(cut.serializeRequests, []);
});

test("parseIgdOpRegion reads the header, mailboxes and VBT; parseGsci its copy in a GSCI", () => {
  const op = new Uint8Array(8192);
  op.set(ascii("IntelGraphicsMem", 16), 0);
  op.set(le(8192, 4), 16);
  op.set([0, 1, 1, 2], 20); // revision 1, 2.1
  op.set(
    ascii("American Megatrends Inc.", 32).map((c) => c || 0x20),
    24,
  );
  op.set(ascii("1800", 16), 56);
  op.set(le(0x15, 4), 88); // ACPI, ASLE, ASLE extension
  op.set(le(0x2400, 8), 0x300 + 186); // RVDA: past the OpRegion, relative
  op.set(le(0x1800, 4), 0x300 + 194);
  op.set(
    [
      ...ascii("$VBT EAGLELAKE", 20),
      ...le(100, 2),
      ...le(48, 2),
      ...le(300, 2),
    ],
    0x400,
  );
  const r = parseIgdOpRegion(op);
  assert.deepEqual(
    { ...r, vbt: r.vbt.length },
    {
      major: 2,
      minor: 1,
      revision: 1,
      size: 8192,
      biosVersion: "American Megatrends Inc.",
      vbiosVersion: "1800",
      driverVersion: "",
      mailboxes: {
        acpi: true,
        swsci: false,
        asle: true,
        asleExt: true,
        backlight: false,
      },
      mailboxMask: 0x15,
      driverModel: 0,
      pcon: 0,
      rawVbt: { address: 0x2400, size: 0x1800, relative: true },
      vbt: 300,
    },
  );
  assert.equal(String.fromCharCode(...r.vbt.subarray(0, 4)), "$VBT");
  // A VBT that says it runs past its area (the ASLE extension's, here) isn't one.
  op.set(le(0x1c00, 2), 0x400 + 24);
  assert.equal(parseIgdOpRegion(op).vbt, null);
  assert.equal(parseIgdOpRegion(new Uint8Array(64)), null);
  const g = parseGsci(table("GSCI", 1, [...op]));
  assert.equal(g.vbiosVersion, "1800");
  assert.equal(parseGsci(table("GSCI", 1, [1, 2, 3])), null);
});

test("parsePtdt reads each component's GUID, name and version", () => {
  const u16s = (s) =>
    [...s].flatMap((c) => le(c.charCodeAt(0), 2)).concat([0, 0]);
  const rec = (value, guid, name) => {
    const n = u16s(name);
    return [
      ...le(0, 2),
      ...le(48 + n.length, 2),
      ...le(1, 2),
      ...le(0, 2),
      ...value,
      ...new Array(24 - value.length).fill(0),
      ...guid,
      ...n,
    ];
  };
  const guid = [
    0x5d, 0xa2, 0x2b, 0xa6, 0xfc, 0xff, 0xc6, 0x4a, 0xa9, 0x0e, 0x24, 0x57,
    0xac, 0x0e, 0x47, 0x7e,
  ];
  const p = parsePtdt(
    table("PTDT", 0, [
      ...rec([0xa9, 0x09, 0x2f, 0x00, 0x0f], guid, "ME Firmware Version"),
      ...rec([0xff, 0xff, 0xff, 0xff, 0xff], guid, "MEBx version"),
    ]),
  );
  assert.deepEqual(
    p.records.map((r) => ({ ...r, value: r.value.length })),
    [
      {
        guid: "a62ba25d-fffc-4ac6-a90e-2457ac0e477e",
        name: "ME Firmware Version",
        version: { major: 15, minor: 0, revision: 47, build: 2473 },
        value: 24,
      },
      {
        guid: "a62ba25d-fffc-4ac6-a90e-2457ac0e477e",
        name: "MEBx version",
        version: null,
        value: 24,
      },
    ],
  );
  assert.deepEqual(parsePtdt(table("PTDT", 0, [])).records, []);
  // A record past the table ends them.
  const cut = rec([1], guid, "X");
  assert.deepEqual(
    parsePtdt(
      table("PTDT", 0, [...cut.slice(0, 2), 0xff, 0x00, ...cut.slice(4)]),
    ).records,
    [],
  );
});

test("parseMsdm reads the product key; parseSlic the public key and the marker; parseCdit the distances", () => {
  // A made-up key, laid out as FWTS's MSDM test reads it.
  const key = ascii("ABCDE-12345-FGHIJ-67890-KLMNO", 29);
  const msdm = (type, length, data) =>
    table("MSDM", 3, [
      ...le(1, 4),
      ...le(0, 4),
      ...le(type, 4),
      ...le(0, 4),
      ...le(length, 4),
      ...data,
    ]);
  assert.deepEqual(
    { ...parseMsdm(msdm(1, 29, key)), data: undefined },
    {
      version: 1,
      dataType: 1,
      dataLength: 29,
      data: undefined,
      productKey: "ABCDE-12345-FGHIJ-67890-KLMNO",
    },
  );
  // One nobody set: all 0xFF.
  const unset = parseMsdm(table("MSDM", 3, new Array(49).fill(0xff)));
  assert.equal(unset.productKey, null);
  assert.equal(unset.dataLength, 0xffffffff);
  assert.equal(unset.data.length, 29);
  assert.equal(parseMsdm(msdm(2, 29, key)).productKey, null);
  assert.equal(parseMsdm(table("MSDM", 3, [])).data.length, 0);

  const modulus = Array.from({ length: 128 }, (_, i) => i);
  const signature = Array.from({ length: 128 }, (_, i) => 255 - i);
  const pub = [
    ...le(0, 4),
    ...le(156, 4),
    6,
    2,
    0,
    0,
    ...le(0x2400, 4),
    ...ascii("RSA1", 4),
    ...le(1024, 4),
    ...le(65537, 4),
    ...modulus,
  ];
  const marker = [
    ...le(1, 4),
    ...le(182, 4),
    ...le(0x20000, 4),
    ...ascii("OEMID ", 6),
    ...ascii("OEMTABLE", 8),
    ...ascii("WINDOWS ", 8),
    ...le(0x20001, 4),
    ...new Array(16).fill(0),
    ...signature,
  ];
  const slic = parseSlic(table("SLIC", 1, [...pub, ...marker]));
  assert.deepEqual(
    {
      publicKey: { ...slic.publicKey, modulus: [...slic.publicKey.modulus] },
      marker: { ...slic.marker, signature: [...slic.marker.signature] },
    },
    {
      publicKey: {
        keyType: 6,
        version: 2,
        algorithm: 0x2400,
        magic: "RSA1",
        bitLength: 1024,
        exponent: 65537,
        modulus,
      },
      marker: {
        version: 0x20000,
        oemId: "OEMID ",
        oemTableId: "OEMTABLE",
        windowsFlag: "WINDOWS ",
        slicVersion: 0x20001,
        signature,
      },
    },
  );
  // A marker whose length runs past the table ends them; all 0xFF has neither.
  assert.deepEqual(
    parseSlic(table("SLIC", 1, [...pub, ...marker.slice(0, 100)])).marker,
    null,
  );
  assert.deepEqual(parseSlic(table("SLIC", 1, new Array(338).fill(0xff))), {
    publicKey: null,
    marker: null,
  });

  assert.deepEqual(parseCdit(table("CDIT", 1, [...le(1, 4), 10])), [[10]]);
  assert.deepEqual(parseCdit(table("CDIT", 1, [...le(2, 4), 10, 20, 20, 10])), [
    [10, 20],
    [20, 10],
  ]);
  // A count the table is too short for: the rows it has.
  assert.deepEqual(parseCdit(table("CDIT", 1, [...le(0xffffffff, 4), 10])), []);
  assert.deepEqual(parseCdit(table("CDIT", 1, [...le(2, 4), 10, 20, 20])), [
    [10, 20],
  ]);
});

test("parseRtma walks HP's named records and gives _AUXMAC_'s MAC address", () => {
  // As the corpus's are laid out: _RTACPI_, _RTUE00_ and _AUXMAC_, each a
  // name, a NUL, a length to the table's end, and data ending in a count.
  const rec = (name, length, data) => [
    ...ascii(name, 8),
    0,
    ...le(length, 2),
    ...data,
  ];
  const acpi = [0, ...new Array(16).fill(0xff), 1, 0];
  const ue = [0, 2, 0, 0x0b, 0xda, 0x81, 0x53, ...new Array(34).fill(0), 1, 0];
  const aux = (set, mac) => [
    ...new Array(7).fill(0),
    set,
    ...new Array(7).fill(0),
    1,
    0,
    0,
    0,
    ...mac,
    0,
    0,
  ];
  const rtma = (set, mac) =>
    table("RTMA", 1, [
      ...rec("_RTACPI_", 122, acpi),
      ...rec("_RTUE00_", 92, ue),
      ...rec("_AUXMAC_", 38, aux(set, mac)),
    ]);
  const r = parseRtma(rtma(1, [0x40, 0xb0, 0x34, 0x01, 0x02, 0x03]));
  assert.deepEqual(
    r.records.map((x) => [x.name, x.data.length]),
    [
      ["_RTACPI_", 19],
      ["_RTUE00_", 43],
      ["_AUXMAC_", 27],
    ],
  );
  assert.equal(r.auxMac, "40:b0:34:01:02:03");
  assert.equal(parseRtma(rtma(0, [0, 0, 0, 0, 0, 0])).auxMac, null);
  // What isn't a name ends the records.
  assert.deepEqual(
    parseRtma(table("RTMA", 1, [...ascii("RTACPI__", 8), 0, 0, 0])).records,
    [],
  );
  assert.deepEqual(parseRtma(table("RTMA", 1, [])), {
    records: [],
    auxMac: null,
  });
});
