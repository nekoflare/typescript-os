// The WDAT's parser, and its actions run on registers the test keeps.
import assert from "node:assert/strict";
import { test } from "node:test";
import { WATCHDOG, parseWdat, watchdogAction } from "../dist/index.js";

const le = (v, n) => {
  const out = [];
  for (let i = 0; i < n; i++) out.push(Math.floor(v / 2 ** (8 * i)) & 0xff);
  return out;
};
const hex = (s) => new Uint8Array(s.match(/../g).map((x) => parseInt(x, 16)));

// iasl -T WDAT's: it says 14 entries, but has the bytes for one.
const TEMPLATE =
  "574441545c00000001d7494e54454c2054454d504c41544500000000494e544c" +
  "1212252020000000ff00ffffff00000058020000ff0300000200000000000000" +
  "0e000000010200000110000260040000000000000100000001000000";

test("parseWdat reads iasl's template", () => {
  assert.deepEqual(parseWdat(hex(TEMPLATE)), {
    pci: null,
    period: 600,
    maxCount: 1023,
    minCount: 2,
    enabled: false,
    stoppedInSleep: false,
    instructions: [
      {
        action: 1,
        instruction: 2,
        preserve: false,
        register: {
          space: 1,
          bitWidth: 16,
          bitOffset: 0,
          accessSize: 2,
          address: 0x460,
        },
        value: 1,
        mask: 1,
      },
    ],
  });
});

/** A WDAT of `entries` ([action, instruction, space, offset, access, address, value, mask]), on PCI 0:0:31.4. */
function wdat(entries) {
  const b = [];
  for (const [
    action,
    ins,
    space,
    offset,
    access,
    address,
    value,
    mask,
  ] of entries)
    b.push(
      action,
      ins,
      0,
      0,
      space,
      32,
      offset,
      access,
      ...le(address, 8),
      ...le(value, 4),
      ...le(mask, 4),
    );
  const head = [
    ...le(32, 4),
    ...le(0, 2),
    0,
    31,
    4,
    0,
    0,
    0,
    ...le(600, 4),
    ...le(1023, 4),
    ...le(2, 4),
    0x81,
    0,
    0,
    0,
    ...le(entries.length, 4),
  ];
  const t = new Uint8Array(36 + head.length + b.length);
  t.set([..."WDAT"].map((c) => c.charCodeAt(0)));
  t.set(le(t.length, 4), 4);
  t.set([...head, ...b], 36);
  return t;
}

/** A host whose registers keep what's written; `log` has each access. */
function machine() {
  const regs = new Map();
  const log = [];
  const rd = (a, w) => {
    let v = 0;
    for (let i = w / 8 - 1; i >= 0; i--) v = v * 256 + (regs.get(a + i) ?? 0);
    return v;
  };
  const wr = (a, w, v) => {
    for (let i = 0; i < w / 8; i++)
      regs.set(a + i, Math.floor(v / 2 ** (8 * i)) & 0xff);
  };
  return {
    regs,
    log,
    rd,
    host: {
      readIo: (p, w) => (log.push(`in${w} ${p.toString(16)}`), rd(p, w)),
      writeIo: (p, w, v) => (
        log.push(`out${w} ${p.toString(16)} ${v.toString(16)}`),
        wr(p, w, v)
      ),
      readMemory: (a, w) => rd(a, w),
      writeMemory: (a, w, v) => wr(a, w, v),
      mapMemory: (a, n) => log.push(`map ${a.toString(16)} ${n}`),
    },
  };
}

test("watchdogAction: counts, values, preserved bits and memory", () => {
  const W = WATCHDOG;
  // A TCO-like timer: its countdown in bits 0-9 of port 0x472 (16 bits),
  // running when bit 11 of port 0x468 is 0, the reboot bit in memory.
  const table = parseWdat(
    wdat([
      [W.RESET, 2, 1, 0, 2, 0x460, 1, 1],
      [W.SET_COUNTDOWN, 0x83, 1, 0, 2, 0x472, 0, 0x3ff],
      [W.QUERY_COUNTDOWN, 1, 1, 0, 2, 0x472, 0, 0x3ff],
      [W.SET_RUNNING, 0x82, 1, 11, 2, 0x468, 0, 1],
      [W.QUERY_RUNNING, 0, 1, 11, 2, 0x468, 0, 1],
      [W.SET_STOPPED, 0x82, 1, 11, 2, 0x468, 1, 1],
      [W.SET_REBOOT, 0x82, 0, 4, 3, 0xfed1f410, 1, 1],
      [W.QUERY_REBOOT, 0, 0, 4, 3, 0xfed1f410, 1, 1],
    ]),
  );
  assert.deepEqual(table.pci, { segment: 0, bus: 0, device: 31, fn: 4 });
  assert.equal(table.enabled, true);
  assert.equal(table.stoppedInSleep, true);
  const m = machine();
  m.regs.set(0x473, 0xfc); // bits above the countdown's, to keep
  assert.equal(watchdogAction(m.host, table, W.SET_COUNTDOWN, 0x1234), 0);
  assert.equal(m.rd(0x472, 16), 0xfc00 | 0x234);
  assert.equal(watchdogAction(m.host, table, W.QUERY_COUNTDOWN), 0x234);

  m.regs.set(0x468, 0xff);
  m.regs.set(0x469, 0xff);
  assert.equal(watchdogAction(m.host, table, W.QUERY_RUNNING), 0);
  watchdogAction(m.host, table, W.SET_RUNNING);
  assert.equal(m.rd(0x468, 16), 0xf7ff);
  assert.equal(watchdogAction(m.host, table, W.QUERY_RUNNING), 1);
  watchdogAction(m.host, table, W.SET_STOPPED);
  assert.equal(watchdogAction(m.host, table, W.QUERY_RUNNING), 0);

  // Memory: mapped once.
  watchdogAction(m.host, table, W.SET_REBOOT);
  assert.equal(watchdogAction(m.host, table, W.QUERY_REBOOT), 1);
  assert.equal(m.rd(0xfed1f410, 32), 0x10);
  assert.deepEqual(
    m.log.filter((l) => l.startsWith("map")),
    ["map fed1f410 4"],
  );

  // A reset writes without reading.
  m.log.length = 0;
  watchdogAction(m.host, table, W.RESET);
  assert.deepEqual(m.log, ["out16 460 1"]);

  assert.throws(
    () => watchdogAction(m.host, table, W.QUERY_STATUS),
    /no action 32/,
  );
  const odd = parseWdat(wdat([[W.RESET, 5, 1, 0, 2, 0x460, 1, 1]]));
  assert.throws(() => watchdogAction(m.host, odd, W.RESET), /instruction 5/);
});
