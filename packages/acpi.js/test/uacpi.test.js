// uACPI's test cases (test/uacpi/, from scripts/uacpi-cases.mjs), run as
// uACPI's runner (its tests/runner/test_runner.c) runs them: the case's
// DSDT and the runner's own SSDT loaded, the namespace initialised, \MAIN
// evaluated and what it returns compared with what the case expects. The
// host is the runner's too: memory, I/O ports and PCI devices that are
// plain memory, an EmbeddedControl handler, a FACS for the global lock,
// "TestRunner" for _OSI, tables refused or replaced by their OEM table ID.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  INTEGER,
  Interpreter,
  SPACE_EC,
  STRING,
  describe,
  initialize,
  typeName,
} from "../dist/index.js";

const dir = new URL("./uacpi/", import.meta.url);
const { cases } = JSON.parse(readFileSync(new URL("cases.json", dir), "utf8"));

function tableOf(bytes, address) {
  const text = (at, n) => String.fromCharCode(...bytes.subarray(at, at + n));
  return {
    signature: text(0, 4),
    oemId: text(10, 6),
    oemTableId: text(16, 8),
    address,
    bytes,
  };
}

// DefinitionBlock ("x.aml", "SSDT", 1, "uTEST", "RUNRIDTB", 0xF0F0F0F0)
// { Name (\_SI.TID, "uACPI"); Printf ("TestRunner ID SSDT loaded!") }
const RUNNER_ID = new Uint8Array([
  0x53, 0x53, 0x44, 0x54, 0x55, 0x00, 0x00, 0x00, 0x01, 0x45, 0x75, 0x54, 0x45,
  0x53, 0x54, 0x00, 0x52, 0x55, 0x4e, 0x52, 0x49, 0x44, 0x54, 0x42, 0xf0, 0xf0,
  0xf0, 0xf0, 0x49, 0x4e, 0x54, 0x4c, 0x25, 0x09, 0x20, 0x20, 0x08, 0x5c, 0x2e,
  0x5f, 0x53, 0x49, 0x5f, 0x54, 0x49, 0x44, 0x5f, 0x0d, 0x75, 0x41, 0x43, 0x50,
  0x49, 0x00, 0x70, 0x0d, 0x54, 0x65, 0x73, 0x74, 0x52, 0x75, 0x6e, 0x6e, 0x65,
  0x72, 0x20, 0x49, 0x44, 0x20, 0x53, 0x53, 0x44, 0x54, 0x20, 0x6c, 0x6f, 0x61,
  0x64, 0x65, 0x64, 0x21, 0x00, 0x5b, 0x31,
]);
// DefinitionBlock ("x.aml", "SSDT", 1, "uTEST", "OVERRIDE", 0xF0F0F0F0) { Name (VAL, "TestRunner") }
const OVERRIDE = new Uint8Array([
  0x53, 0x53, 0x44, 0x54, 0x35, 0x00, 0x00, 0x00, 0x01, 0xa1, 0x75, 0x54, 0x45,
  0x53, 0x54, 0x00, 0x4f, 0x56, 0x45, 0x52, 0x52, 0x49, 0x44, 0x45, 0xf0, 0xf0,
  0xf0, 0xf0, 0x49, 0x4e, 0x54, 0x4c, 0x25, 0x09, 0x20, 0x20, 0x08, 0x56, 0x41,
  0x4c, 0x5f, 0x0d, 0x54, 0x65, 0x73, 0x74, 0x52, 0x75, 0x6e, 0x6e, 0x65, 0x72,
  0x00,
]);

// The runner's PCI functions, on segment 0xCAFE (root bus 0x10): bus,
// device, function, header type, secondary bus, vendor and device ID.
// Configuration space is plain memory; writing 0x40 sets the secondary bus.
const PCI = [
  [0x00, 0x00, 0, 0x00, 0x00, 0xbad00000],
  [0x10, 0x00, 0, 0x00, 0x00, 0xa0000000],
  [0x10, 0x02, 0, 0x00, 0x00, 0xa0000002],
  [0x10, 0x03, 0, 0x00, 0x00, 0xa0000003],
  [0x10, 0x1c, 0, 0x81, 0x15, 0xa000001c],
  [0x10, 0x18, 0, 0x01, 0x00, 0xa0000018],
  [0x10, 0x19, 0, 0x01, 0x1b, 0xa0000019],
  [0x10, 0x1d, 0, 0x01, 0x00, 0xa000001d],
  [0x10, 0x1f, 0, 0x02, 0x19, 0xa000001f],
  [0x15, 0x00, 0, 0x00, 0x00, 0xa0001500],
  [0x15, 0x01, 0, 0x01, 0x16, 0xa0001501],
  [0x16, 0x02, 3, 0x00, 0x00, 0xa0001623],
  [0x19, 0x00, 0, 0x00, 0x00, 0xa0001900],
  [0x1a, 0x00, 0, 0x00, 0x00, 0xa0001a00],
];

const read = (get, at, width) => {
  let v = 0;
  for (let i = width / 8 - 1; i >= 0; i--) v = v * 256 + get(at + i);
  return v >>> 0;
};
const write = (set, at, width, v) => {
  for (let i = 0; i < width / 8; i++) {
    set(at + i, v & 0xff);
    v = Math.floor(v / 256);
  }
};
const id = (s) => s.replace(/\0+$/, "");

function runnerHost(dsdtBytes, log) {
  const dsdt = tableOf(dsdtBytes, 0x10000000);
  const ssdt = tableOf(RUNNER_ID, 0x10010000);
  const facsBytes = new Uint8Array(64);
  facsBytes.set([0x46, 0x41, 0x43, 0x53, 64]);
  const facs = {
    signature: "FACS",
    oemId: "",
    oemTableId: "",
    address: 0x10040000,
    bytes: facsBytes,
  };
  const tables = [dsdt, ssdt, facs];
  const memory = new Map();
  for (const t of tables) {
    t.bytes.forEach((b, i) => memory.set(t.address + i, b));
  }
  const io = new Uint8Array(0x10000);
  const configs = new Map();
  const config = (p) => {
    if (p.segment !== 0xcafe) return null;
    const i = PCI.findIndex(
      ([bus, device, fn]) =>
        bus === p.bus && device === p.device && fn === p.fn,
    );
    if (i < 0) return null;
    if (!configs.has(i)) {
      const [bus, , , header, secondary, ids] = PCI[i];
      const c = new Uint8Array(0x48);
      write((at, b) => (c[at] = b), 0, 32, ids);
      c[0x0e] = header;
      c[0x18] = bus;
      c[0x19] = secondary;
      configs.set(i, c);
    }
    return configs.get(i);
  };
  const host = {
    now: () => performance.now(),
    log,
    readMemory: (at, width) => read((x) => memory.get(x) ?? 0, at, width),
    writeMemory: (at, width, v) =>
      write((x, b) => memory.set(x, b), at, width, v),
    readIo: (port, width) => read((x) => io[x], port, width),
    writeIo: (port, width, v) => write((x, b) => (io[x] = b), port, width, v),
    readPciConfig: (p, offset, width) => {
      const c = config(p);
      if (c === null) return 2 ** width - 1;
      return offset + width / 8 <= c.length
        ? read((x) => c[x], offset, width)
        : 0;
    },
    writePciConfig: (p, offset, width, v) => {
      const c = config(p);
      if (c === null || offset + width / 8 > c.length) return;
      write((x, b) => (c[x] = b), offset, width, v);
      if (offset <= 0x40 && offset + width / 8 > 0x40) c[0x19] = c[0x40];
    },
    regionHandlers: { [SPACE_EC]: { read: () => 0, write: () => {} } },
    findTable: (sig, oem, oemTable) =>
      tables.find(
        (t) =>
          t.signature === sig &&
          (!oem || id(t.oemId) === id(oem)) &&
          (!oemTable || id(t.oemTableId) === id(oemTable)),
      ) ?? null,
    installTable: (t) =>
      t.oemTableId === "DENYTABL"
        ? null
        : t.oemTableId === "OVERTABL"
          ? tableOf(OVERRIDE, 0x10020000)
          : t,
    // Nobody else wants the global lock here.
    acquireGlobalLock: () => {
      const v = host.readMemory(facs.address + 16, 32);
      assert.equal(v & 2, 0, "the global lock is owned already");
      host.writeMemory(facs.address + 16, 32, (v & ~3) | 2);
    },
    releaseGlobalLock: () =>
      host.writeMemory(
        facs.address + 16,
        32,
        host.readMemory(facs.address + 16, 32) & ~3,
      ),
  };
  return { host, dsdt, ssdt };
}

// Cases that tell a table's load failed by a Load or LoadTable that gives
// False when a statement of the table failed: uACPI's rule. acpi.js has
// ACPICA's, which skips the statement and loads the rest, so the Load is
// True, and what \MAIN returns differs. Each is what ACPICA's rule makes
// of it; `check` is what the case is about, checked otherwise.
const loads10 = (aml) =>
  assert.deepEqual(
    ["\\NUMB", "\\NUMA"].map((n) => aml.find(n).obj.lo),
    [10, 10],
  );
const ACPICA_LOADS = {
  // 7 cyclic stores, each skipped (the Load is True: Ones), and the one
  // that isn't cyclic loaded (0): -7.
  // None was made: PKG0's elements are still Integers.
  "package-reference-cycle.aml": {
    value: -7n,
    check: (aml) =>
      assert.deepEqual(
        aml.find("\\PKG0").obj.items.map((o) => o.type),
        [INTEGER, INTEGER],
      ),
  },
  // The table loaded again, its bad store skipped: True.
  "read-from-deleted-field.aml": { value: -1n },
  // Load (CYCR) is True: 1. The store that would have made a cycle was
  // refused, and REG0 is still a region.
  "reference-cycle-via-reg.aml": {
    value: 1n,
    check: (aml) => assert.equal(aml.find("\\EC0_.REG0").obj.type, 10),
  },
  // All 10 nested loads are True, the deepest too (its bad store skipped),
  // so NUMA is 10, not 9: \MAIN says so (0x11223344).
  "table-loading-2.aml": { value: 0x11223344n, check: loads10 },
  "table-loading-3.aml": { value: 0x11223344n, check: loads10 },
  // The bogus Loads fail, and only they are skipped: what follows runs.
  "table-loading-5.aml": { value: 1n },
};

for (const c of cases) {
  test(`uACPI: ${c.name} (${c.file})`, () => {
    const lines = [];
    const { host, dsdt, ssdt } = runnerHost(
      new Uint8Array(readFileSync(new URL(`cases/${c.file}`, dir))),
      (m) => lines.push(m),
    );
    const aml = new Interpreter(host);
    aml.debugLog = (line) => lines.push(`Debug = ${line}`);
    aml.notify = (node, value) =>
      lines.push(`Notify (${node.path()}, ${value})`);
    aml.loopTimeoutMs = 1000;
    aml.installInterface("TestRunner");
    aml.uninstallInterface("Windows 2006");
    aml.installInterface("3.0 Thermal Model");
    aml.installInterface("Module Device");
    const why = () => lines.slice(-8).join("\n");
    aml.load(dsdt);
    aml.load(ssdt);
    const tid = aml.find("\\_SI.TID");
    assert.equal(tid?.obj.s, "uACPI", why());
    initialize(aml);
    const main = aml.find("\\MAIN");
    assert.notEqual(main, null, `no \\MAIN\n${why()}`);
    let ret;
    try {
      ret = aml.call(main, []);
    } catch (e) {
      assert.fail(`\\MAIN failed: ${e.message}\n${why()}`);
    }
    const acpica = ACPICA_LOADS[c.file];
    if (acpica !== undefined) {
      assert.equal(ret.type, INTEGER);
      const got = (BigInt(ret.v.hi) << 32n) | BigInt(ret.v.lo);
      assert.equal(got, BigInt.asUintN(64, acpica.value), why());
      acpica.check?.(aml);
    } else if (c.type === "int") {
      assert.equal(typeName(ret.type), "Integer", `${describe(ret)}\n${why()}`);
      assert.equal(ret.type, INTEGER);
      const got = (BigInt(ret.v.hi) << 32n) | BigInt(ret.v.lo);
      assert.equal(
        `0x${got.toString(16)}`,
        `0x${BigInt(c.value).toString(16)}`,
        why(),
      );
    } else {
      assert.equal(ret.type, STRING, `${describe(ret)}\n${why()}`);
      assert.equal(ret.s, c.value, why());
    }
  });
}
