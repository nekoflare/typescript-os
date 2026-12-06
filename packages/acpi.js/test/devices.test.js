// The standard objects devices.ts reads (_PRT, _PRW, _BIX/_BIF, _BST, a
// thermal zone's, _PSx and _PRx, _PSS, _CST, _CPC, _PSD, _CSD, _TSS,
// _DOD, _BCL, _PSR, _LID, _UPC, _PLD, _DEP, _STR, _SUN, _EJ0, _OST,
// _DCK), against a DSDT assembled here.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DevicePower,
  integer,
  REFERENCE,
  batteryInfo,
  batteryStatus,
  brightness,
  brightnessLevels,
  cppc,
  dependencies,
  description,
  dock,
  eject,
  ejectDependents,
  ejectionList,
  idleDependencies,
  idleStates,
  lowPowerIdle,
  lidOpen,
  ost,
  performance,
  performanceDependency,
  physicalLocation,
  powerSourceOnline,
  prepareForSleep,
  removable,
  routingTable,
  setInterruptModel,
  sleepStateLimits,
  outputState,
  dosName,
  disableDevice,
  ataTaskFiles,
  ideTiming,
  proximity,
  hardwareRevision,
  subsystemId,
  setBatteryTrip,
  notificationThreshold,
  readRom,
  edid,
  fanInfo,
  hotPlugParameters,
  madtEntries,
  fanPerformanceStates,
  fanStatus,
  setFanLevel,
  indicateTemperature,
  setDriveData,
  ambientLight,
  powerConsumers,
  thermalRelationships,
  descriptions,
  activeRelationships,
  setIdeTiming,
  processorsToIdle,
  resetPowerResource,
  resetDevice,
  setOutputState,
  setCoolingPolicy,
  COOLING_ACTIVE,
  COOLING_PASSIVE,
  INTERRUPT_MODEL_APIC,
  setBrightness,
  setOutputSwitching,
  slotNumber,
  thermalZone,
  throttling,
  throttlingDependency,
  u64ToNumber,
  usbPort,
  videoOutputs,
  wakeFromSleep,
  wakeInfo,
} from "../dist/index.js";
import {
  arg,
  ascii,
  buf,
  device,
  iff,
  int,
  loadedWith,
  method,
  name,
  op,
  path,
  pkg,
  le,
  pkgOf,
  ret,
  scope,
  store,
  str,
} from "./aml.js";

const ONES = int(0xffffffffffffffffn);
/** UTF-16LE. */
const ascii16 = (s) => ascii(s).flatMap((c) => [c, 0]);

function table() {
  return loadedWith([
    ...device("LNKA", []),
    ...device("PUBS", []),
    ...device("GPEB", []),
    ...device("PCI0", [
      // Package () {
      //   Package () { 0x0001FFFF, 0, LNKA, 0 },     // a link
      //   Package () { 0x0002FFFF, 3, 0, 18 },       // GSI 18
      //   Package () { 0x0003FFFF, 1, NONE, 0 },     // no such device: left out
      //   Package () { 0x0004FFFF, 4, 0, 0 },        // no pin 4: left out
      // }
      ...name(
        "_PRT",
        pkgOf(
          pkgOf(int(0x0001ffff), int(0), path("LNKA"), int(0)),
          pkgOf(int(0x0002ffff), int(3), int(0), int(18)),
          pkgOf(int(0x0003ffff), int(1), path("NONE"), int(0)),
          pkgOf(int(0x0004ffff), int(4), int(0), int(0)),
        ),
      ),
      ...device("XHC_", [
        ...name("_PRW", pkgOf(int(0x6d), int(3), path("\\PUBS"))),
      ]),
      ...device("GBE_", [
        ...name("_PRW", pkgOf(pkgOf(path("\\GPEB"), int(2)), int(4))),
      ]),
    ]),
    ...device("BAT0", [
      // _BIX, revision 1: mWh, 50000 design, unknown last full, rechargeable.
      ...method(
        "_BIX",
        0,
        ret(
          pkgOf(
            int(1),
            int(0),
            int(50000),
            int(0xffffffff),
            int(1),
            int(11400),
            int(5000),
            int(200),
            int(42),
            int(95000),
            int(0),
            int(0),
            int(0),
            int(0),
            int(1),
            int(1),
            str("M1"),
            str("S1"),
            str("LION"),
            str("ACME"),
            int(1),
          ),
        ),
      ),
      // Charging, 64-bit Ones as the rate (unknown), 30000 left, 12000 mV.
      ...method("_BST", 0, ret(pkgOf(int(2), ONES, int(30000), int(12000)))),
    ]),
    ...device("BAT1", [
      ...name(
        "_BIF",
        pkgOf(
          int(1),
          int(4000),
          int(3900),
          int(1),
          int(7400),
          int(400),
          int(100),
          int(1),
          int(1),
          str("M2"),
          str("S2"),
          str("NiMH"),
          str("OEM2"),
        ),
      ),
    ]),
    ...device("TZ00", [
      ...name("_TMP", int(3032)),
      ...name("_CRT", int(3732)),
      ...name("_PSV", int(3632)),
      ...name("_AC0", int(3532)),
      ...name("_AC1", int(3332)),
      // Fans for _AC0 only.
      ...name("_AL0", pkgOf(path("\\PUBS"))),
      ...name("_PSL", pkgOf(path("\\LNKA"), path("\\GPEB"))),
      ...name("_TC1", int(2)),
      ...name("_TC2", int(5)),
      ...name("_TSP", int(50)),
      ...name("_TZP", int(0)),
      ...name("SCPM", int(9)),
      ...method("_SCP", 1, store(arg(0), path("SCPM"))),
    ]),
  ]);
}

test("routingTable reads _PRT's entries", () => {
  const { aml } = table();
  assert.deepEqual(routingTable(aml, aml.find("\\PCI0")), [
    { device: 1, pin: 0, link: aml.find("\\LNKA"), index: 0 },
    { device: 2, pin: 3, link: null, index: 18 },
  ]);
  assert.equal(routingTable(aml, aml.find("\\LNKA")), null);
});

test("wakeInfo reads _PRW, with a GPE or a GPE block's", () => {
  const { aml } = table();
  assert.deepEqual(wakeInfo(aml, aml.find("\\PCI0.XHC_")), {
    gpe: 0x6d,
    gpeDevice: null,
    sleepState: 3,
    powerResources: [aml.find("\\PUBS")],
  });
  assert.deepEqual(wakeInfo(aml, aml.find("\\PCI0.GBE_")), {
    gpe: 2,
    gpeDevice: aml.find("\\GPEB"),
    sleepState: 4,
    powerResources: [],
  });
  assert.equal(wakeInfo(aml, aml.find("\\PCI0")), null);
});

test("batteryInfo reads _BIX, or _BIF; batteryStatus _BST", () => {
  const { aml } = table();
  assert.deepEqual(batteryInfo(aml, aml.find("\\BAT0")), {
    unit: "mW",
    designCapacity: 50000,
    lastFullCapacity: null,
    rechargeable: true,
    designVoltage: 11400,
    warningCapacity: 5000,
    lowCapacity: 200,
    cycleCount: 42,
    model: "M1",
    serial: "S1",
    type: "LION",
    oem: "ACME",
  });
  assert.deepEqual(batteryInfo(aml, aml.find("\\BAT1")), {
    unit: "mA",
    designCapacity: 4000,
    lastFullCapacity: 3900,
    rechargeable: true,
    designVoltage: 7400,
    warningCapacity: 400,
    lowCapacity: 100,
    cycleCount: null,
    model: "M2",
    serial: "S2",
    type: "NiMH",
    oem: "OEM2",
  });
  assert.deepEqual(batteryStatus(aml, aml.find("\\BAT0")), {
    discharging: false,
    charging: true,
    critical: false,
    limited: false,
    rate: null,
    remaining: 30000,
    voltage: 12000,
  });
  assert.equal(batteryStatus(aml, aml.find("\\BAT1")), null);
  assert.equal(batteryInfo(aml, aml.find("\\TZ00")), null);
});

test("thermalZone reads the temperatures in degrees Celsius", () => {
  const { aml } = table();
  assert.deepEqual(thermalZone(aml, aml.find("\\TZ00")), {
    temperature: 30,
    critical: 100,
    hot: null,
    passive: 90,
    active: [80, 60],
    activeDevices: [[aml.find("\\PUBS")], null],
    criticalSleeping: null,
    passiveDevices: [aml.find("\\LNKA"), aml.find("\\GPEB")],
    tc1: 2,
    tc2: 5,
    passiveSamplingMs: 5000,
    pollingMs: 0,
    devices: null,
  });
});

test("setCoolingPolicy calls _SCP", () => {
  const { aml } = table();
  const zone = aml.find("\\TZ00");
  assert.equal(setCoolingPolicy(aml, zone, COOLING_PASSIVE), true);
  assert.equal(aml.find("\\TZ00.SCPM").obj.lo, 1);
  assert.equal(setCoolingPolicy(aml, aml.find("\\PUBS"), COOLING_ACTIVE), null);
});

test("prepareForSleep and wakeFromSleep run _PTS, _SST and _WAK in order", () => {
  const ADD = 0x72;
  const MULTIPLY = 0x77;
  // _SST appends its argument as a hex digit to SSTL.
  const sst = method("_SST", 1, [
    0x70,
    ...op(ADD, op(MULTIPLY, path("\\SSTL"), int(16), [0]), arg(0), [0]),
    ...path("\\SSTL"),
  ]);
  const { aml } = loadedWith([
    ...name("_S3_", pkgOf(int(5), int(5), int(0), int(0))),
    ...name("SSTL", int(0)),
    ...name("PTSV", int(0)),
    ...name("WAKV", int(0)),
    ...method("_PTS", 1, store(arg(0), path("PTSV"))),
    ...method("_WAK", 1, store(arg(0), path("WAKV"))),
    ...scope("\\_SI", [...sst]),
  ]);
  const v = (p) => u64ToNumber(aml.find(p).obj);
  assert.deepEqual(prepareForSleep(aml, 3), [5, 5]);
  assert.equal(v("\\PTSV"), 3);
  assert.equal(v("\\SSTL"), 0x3);
  wakeFromSleep(aml, 3);
  assert.equal(v("\\WAKV"), 3);
  assert.equal(v("\\SSTL"), 0x321);
  // No \_S4: not supported, nothing run.
  assert.equal(prepareForSleep(aml, 4), null);
  assert.equal(v("\\SSTL"), 0x321);
  assert.throws(() => prepareForSleep(aml, 6), RangeError);

  // A _PTS that fails: nothing more is run.
  const failing = loadedWith([
    ...name("_S5_", pkgOf(int(7), int(7), int(0), int(0))),
    ...name("SSTL", int(0)),
    ...method("_PTS", 1, store(path("NOPE"), path("SSTL"))),
    ...scope("\\_SI", [...sst]),
  ]).aml;
  assert.equal(prepareForSleep(failing, 5), null);
  assert.equal(u64ToNumber(failing.find("\\SSTL").obj), 0);
});

test("DevicePower turns shared power resources on and off as devices change state", () => {
  const ADD = 0x72;
  const MULTIPLY = 0x77;
  // LOG = LOG * 16 + code: what ran, a hex digit each.
  const log = (code) => [
    0x70,
    ...op(ADD, op(MULTIPLY, path("\\LOG_"), int(16), [0]), int(code), [0]),
    ...path("\\LOG_"),
  ];
  // PowerResource (PR, 0, 0) { _STA, _ON (code on, STAT = 1), _OFF (code off, STAT = 0) }
  const powerResource = (n, stat, on, off) => [
    0x5b,
    0x84,
    ...pkg([
      ...path(n),
      0,
      0,
      0,
      ...method("_STA", 0, ret(path(stat))),
      ...method("_ON_", 0, [...log(on), ...store(int(1), path(stat))]),
      ...method("_OFF", 0, [...log(off), ...store(int(0), path(stat))]),
    ]),
  ];
  const dev = (n, ps0, ps3) =>
    device(n, [
      ...name("_PR0", pkgOf(path("\\PWR1"))),
      ...name("_PR3", pkgOf(path("\\PWR1"))),
      ...method("_PS0", 0, log(ps0)),
      ...method("_PS3", 0, log(ps3)),
    ]);
  const { aml } = loadedWith([
    ...name("LOG_", int(0)),
    ...name("ST1_", int(0)),
    ...powerResource("PWR1", "\\ST1_", 1, 2),
    ...dev("DEVA", 3, 4),
    ...dev("DEVB", 5, 6),
  ]);
  const p = new DevicePower(aml);
  const a = aml.find("\\DEVA");
  const b = aml.find("\\DEVB");
  const seen = () => u64ToNumber(aml.find("\\LOG_").obj);
  assert.deepEqual(p.resources(a, 0), [aml.find("\\PWR1")]);
  // On before _PS0; the second device finds it on.
  assert.equal(p.setState(a, 0), true);
  assert.equal(seen(), 0x13);
  assert.equal(p.setState(b, 0), true);
  assert.equal(seen(), 0x135);
  // D3hot keeps what _PR3 lists; D3cold lets it go, but B still has it.
  assert.equal(p.setState(a, 3), true);
  assert.equal(seen(), 0x1354);
  assert.equal(p.setState(a, 3, true), true);
  assert.equal(seen(), 0x13544);
  // The last user lets go: _PS3 first, then off.
  assert.equal(p.setState(b, 3, true), true);
  assert.equal(seen(), 0x1354462);
  assert.equal(p.state(b), 3);
  assert.equal(p.state(aml.find("\\LOG_")), null);
  assert.throws(() => p.setState(a, 4), RangeError);
});

// ResourceTemplate () { Register (space, width, offset, address, access) }, as iasl lays it out.
const register = (space, width, offset, address, access) => {
  const a = [];
  for (let i = 0; i < 8; i++)
    a.push(Number((BigInt(address) >> BigInt(8 * i)) & 0xffn));
  return buf([
    0x82,
    0x0c,
    0x00,
    space,
    width,
    offset,
    access,
    ...a,
    0x79,
    0x00,
  ]);
};

test("lowPowerIdle reads _LPI as Linux does", () => {
  const FFH = 0x7f;
  const IO = 0x01;
  const none = register(0, 0, 0, 0, 0);
  const state = (residency, latency, flags, parent, entry, name) =>
    pkgOf(
      residency,
      latency,
      int(flags),
      int(0),
      int(0),
      int(parent),
      entry,
      none,
      none,
      ...(name === null ? [] : [str(name)]),
    );
  const { aml } = loadedWith([
    ...device("CPU0", [
      ...name(
        "_LPI",
        pkgOf(
          int(0),
          int(0),
          int(4),
          state(int(2), int(1), 1, 0, register(FFH, 2, 2, 0, 0), "C1"),
          state(int(700), int(350), 1, 1, register(IO, 8, 0, 0x415, 1), "C3"),
          // Its residency isn't an Integer: 10 µs; no name.
          state(str("x"), int(9), 0, 0, int(0x1000000), null),
          pkgOf(int(1), int(2)), // too short: left out
        ),
      ),
    ]),
    ...device("CPU1", [
      ...name("_LPI", pkgOf(int(0), int(0), int(2), pkgOf())),
    ]),
  ]);
  const lpi = lowPowerIdle(aml, aml.find("\\CPU0"));
  assert.equal(lpi.levelId, 0);
  assert.deepEqual(
    lpi.states.map((s) => [
      s.minResidency,
      s.wakeLatency,
      s.enabled,
      s.enabledParentState,
      typeof s.entry === "number" ? s.entry : s.entry.space,
      s.residencyCounter,
      s.name,
    ]),
    [
      [2, 1, true, 0, FFH, null, "C1"],
      [700, 350, true, 1, IO, null, "C3"],
      [10, 9, false, 0, 0x1000000, null, null],
    ],
  );
  // Its count isn't how many states there are.
  assert.equal(lowPowerIdle(aml, aml.find("\\CPU1")), null);
  assert.equal(lowPowerIdle(aml, aml.root), null);
});

test("performance reads _PSS, _PPC and _PCT; idleStates _CST", () => {
  const FFH = 0x7f;
  const IO = 0x01;
  const { aml } = loadedWith([
    ...device("CPU0", [
      ...name("_HID", str("ACPI0007")),
      ...name(
        "_PSS",
        pkgOf(
          pkgOf(
            int(3000),
            int(35000),
            int(10),
            int(10),
            int(0x1e00),
            int(0x1e00),
          ),
          pkgOf(
            int(2000),
            int(20000),
            int(10),
            int(10),
            int(0x1400),
            int(0x1400),
          ),
          pkgOf(int(1), int(2)), // not one: left out
          pkgOf(
            int(800),
            int(8000),
            int(10),
            int(10),
            int(0x0800),
            int(0x0800),
          ),
        ),
      ),
      ...method("_PPC", 0, ret(int(1))),
      ...name("_PDL", int(2)),
      ...name(
        "_PCT",
        pkgOf(register(FFH, 0, 0, 0, 0), register(FFH, 0, 0, 0, 0)),
      ),
      ...name(
        "_CST",
        pkgOf(
          int(3),
          pkgOf(register(FFH, 1, 2, 0x00, 1), int(1), int(1), int(1000)),
          pkgOf(register(IO, 8, 0, 0x1814, 0), int(2), int(150), int(500)),
          pkgOf(register(IO, 8, 0, 0x1815, 0), int(4), int(1), int(1)), // no C4: left out
          pkgOf(
            register(FFH, 1, 2, 0x100000060, 3),
            int(3),
            int(500),
            int(100),
          ),
        ),
      ),
    ]),
    ...device("ADP0", [...method("_PSR", 0, ret(int(1)))]),
    ...device("LID0", [...name("_LID", int(0))]),
  ]);
  const cpu = aml.find("\\CPU0");
  const p = performance(aml, cpu);
  assert.deepEqual(
    p.states.map((s) => [s.frequency, s.power, s.control]),
    [
      [3000, 35000, 0x1e00],
      [2000, 20000, 0x1400],
      [800, 8000, 0x0800],
    ],
  );
  assert.equal(p.limit, 1);
  assert.equal(p.depthLimit, 2);
  assert.equal(p.control.space, FFH);
  assert.deepEqual(idleStates(aml, cpu), [
    {
      register: {
        space: FFH,
        bitWidth: 1,
        bitOffset: 2,
        accessSize: 1,
        address: 0,
      },
      type: 1,
      latency: 1,
      power: 1000,
    },
    {
      register: {
        space: IO,
        bitWidth: 8,
        bitOffset: 0,
        accessSize: 0,
        address: 0x1814,
      },
      type: 2,
      latency: 150,
      power: 500,
    },
    {
      register: {
        space: FFH,
        bitWidth: 1,
        bitOffset: 2,
        accessSize: 3,
        address: 0x100000060,
      },
      type: 3,
      latency: 500,
      power: 100,
    },
  ]);
  assert.equal(performance(aml, aml.find("\\ADP0")), null);
  assert.equal(idleStates(aml, aml.find("\\ADP0")), null);
  assert.equal(powerSourceOnline(aml, aml.find("\\ADP0")), true);
  assert.equal(lidOpen(aml, aml.find("\\LID0")), false);
  assert.equal(lidOpen(aml, aml.find("\\ADP0")), null);
});

test("cppc reads _CPC by name; brightness, _BCL, _BCM and _BQC", () => {
  const FFH = 0x7f;
  const MEMORY = 0x00;
  const ints = (n) => Array.from({ length: n }, (_, i) => int(100 + i));
  const { aml } = loadedWith([
    ...name("BRIT", int(50)),
    ...device("CPU0", [
      ...name(
        "_CPC",
        pkgOf(
          int(23),
          int(3),
          register(FFH, 8, 0, 0x771, 4), // highest performance
          ...ints(16),
          register(MEMORY, 0, 0, 0, 0), // EPP: not supported
          int(28), // reference performance
          int(400),
          int(2100),
        ),
      ),
    ]),
    ...device("CPU1", [...name("_CPC", pkgOf(int(21), int(2), ...ints(19)))]),
    ...device("LCD0", [
      ...name(
        "_BCL",
        pkgOf(int(80), int(50), int(100), int(10), int(50), int(10), int(101)),
      ),
      ...method("_BCM", 1, store(arg(0), path("\\BRIT"))),
      ...method("_BQC", 0, ret(path("\\BRIT"))),
    ]),
  ]);
  const c = cppc(aml, aml.find("\\CPU0"));
  assert.equal(c.revision, 3);
  assert.deepEqual(c.highestPerformance, {
    space: FFH,
    bitWidth: 8,
    bitOffset: 0,
    accessSize: 4,
    address: 0x771,
  });
  assert.equal(c.nominalPerformance, 100);
  assert.equal(c.autonomousActivityWindow, 115);
  assert.equal(c.energyPerformancePreference.address, 0);
  assert.equal(c.referencePerformance, 28);
  assert.equal(c.lowestFrequency, 400);
  assert.equal(c.nominalFrequency, 2100);
  const c2 = cppc(aml, aml.find("\\CPU1"));
  assert.equal(c2.revision, 2);
  assert.equal(c2.referencePerformance, 118);
  assert.equal(c2.lowestFrequency, null);
  assert.equal(cppc(aml, aml.find("\\LCD0")), null);

  const lcd = aml.find("\\LCD0");
  assert.deepEqual(brightnessLevels(aml, lcd), {
    ac: 80,
    battery: 50,
    levels: [10, 50, 100],
  });
  assert.equal(brightness(aml, lcd), 50);
  assert.equal(setBrightness(aml, lcd, 10), true);
  assert.equal(brightness(aml, lcd), 10);
  assert.equal(setBrightness(aml, aml.find("\\CPU0"), 10), false);
  assert.equal(brightnessLevels(aml, aml.find("\\CPU0")), null);
});

test("dependency domains, throttling, and a display adapter's outputs", () => {
  const { aml } = loadedWith([
    ...name("TCNT", int(4)),
    ...name("DOSV", int(0xff)),
    ...device("CPU0", [
      // The count is a name: its Integer.
      ...name(
        "_PSD",
        pkgOf(pkgOf(int(5), int(0), int(0), int(0xfc), path("\\TCNT"))),
      ),
      ...name("_TSD", pkgOf(pkgOf(int(5), int(0), int(1), int(0), int(4)))), // no such coordination
      ...name(
        "_CSD",
        pkgOf(
          pkgOf(int(6), int(0), int(2), int(0xfd), int(2), int(1)),
          pkgOf(int(6), int(1), int(2), int(0xfd), int(2), int(2)), // revision 1: left out
        ),
      ),
      ...name(
        "_TSS",
        pkgOf(
          pkgOf(int(100), int(1000), int(0), int(0), int(0)),
          pkgOf(int(50), int(500), int(0), int(0x1c), int(0)),
        ),
      ),
      ...method("_TPC", 0, ret(int(5))),
      ...name("_TDL", int(9)),
    ]),
    ...device("GFX0", [
      ...name(
        "_DOD",
        pkgOf(int(0x80010400), int(0x80000100), int(0x110), int(0x400)),
      ),
      ...method("_DOS", 1, store(arg(0), path("\\DOSV"))),
      ...device("LCD0", [...name("_ADR", int(0x400))]),
      ...device("CRT0", [...method("_ADR", 0, ret(int(0x100)))]),
    ]),
  ]);
  const cpu = aml.find("\\CPU0");
  assert.deepEqual(performanceDependency(aml, cpu), {
    domain: 0,
    coordination: "sw-all",
    processors: 4,
  });
  assert.equal(throttlingDependency(aml, cpu), null);
  assert.deepEqual(idleDependencies(aml, cpu), [
    { domain: 2, coordination: "sw-any", processors: 2, index: 1 },
  ]);
  const t = throttling(aml, cpu);
  assert.deepEqual(
    t.states.map((s) => [s.percent, s.control]),
    [
      [100, 0],
      [50, 0x1c],
    ],
  );
  assert.equal(t.limit, 1); // clamped to the states there are
  assert.equal(t.depthLimit, 1);
  assert.equal(t.control, null);
  // The Name of the _PSD is unchanged: its element is still a reference.
  assert.equal(aml.find("\\CPU0._PSD").obj.items[0].items[4].type, REFERENCE);

  const gfx = aml.find("\\GFX0");
  assert.deepEqual(videoOutputs(aml, gfx), [
    { id: 0x80010400, type: "internal-panel", node: aml.find("\\GFX0.LCD0") },
    { id: 0x80000100, type: "vga", node: aml.find("\\GFX0.CRT0") },
    { id: 0x110, type: "internal-panel", node: null },
    { id: 0x400, type: "unknown", node: aml.find("\\GFX0.LCD0") },
  ]);
  assert.equal(setOutputSwitching(aml, gfx, 1, false), true);
  assert.equal(u64ToNumber(aml.find("\\DOSV").obj), 5);
  assert.equal(setOutputSwitching(aml, cpu, 0), false);
  assert.equal(videoOutputs(aml, cpu), null);
});

// ToPLD (PLD_Revision = 2, PLD_Red = 0x12, PLD_Green = 0x34, PLD_Blue = 0x56,
//   PLD_Width = 0x20, PLD_Height = 8, PLD_UserVisible = 1, PLD_Lid = 1,
//   PLD_Panel = "BACK", PLD_VerticalPosition = "CENTER",
//   PLD_HorizontalPosition = "RIGHT", PLD_Shape = "VERTICALRECTANGLE",
//   PLD_GroupOrientation = 1, PLD_GroupToken = 3, PLD_GroupPosition = 5,
//   PLD_Ejectable = 1, PLD_EjectRequired = 1, PLD_CabinetNumber = 2,
//   PLD_CardCageNumber = 7, PLD_Reference = 1, PLD_Rotation = 2,
//   PLD_Order = 3, PLD_VerticalOffset = 0x10, PLD_HorizontalOffset = 0x20),
// as iasl (20251212) compiles it.
const PLD = [
  0x02, 0x12, 0x34, 0x56, 0x20, 0x00, 0x08, 0x00, 0x6d, 0xce, 0x81, 0x02, 0x0b,
  0x1c, 0x94, 0x01, 0x10, 0x00, 0x20, 0x00,
];

test("_UPC, _PLD (in a Package, alone, or as Integers), _DEP, _STR, _SUN", () => {
  const { aml } = loadedWith([
    ...device("PRT1", [
      ...name("_UPC", pkgOf(int(0xff), int(3), int(0), int(0))),
      ...name("_PLD", pkgOf(buf(PLD))),
      ...name("_STR", buf([...ascii16("USB port 1"), 0, 0])),
      ...name("_SUN", int(4)),
      ...name("_DEP", pkgOf(path("\\PRT2"), path("\\NONE"), path("\\PRT2"))),
    ]),
    ...device("PRT2", [
      ...name("_UPC", pkgOf(int(0), int(0xff), int(0), int(0))),
      ...name("_PLD", buf(PLD)),
    ]),
    ...device("PRT3", [...name("_PLD", pkgOf(...PLD.map((b) => int(b))))]),
  ]);
  assert.deepEqual(usbPort(aml, aml.find("\\PRT1")), {
    connectable: true,
    type: 3,
  });
  assert.deepEqual(usbPort(aml, aml.find("\\PRT2")), {
    connectable: false,
    type: 0xff,
  });
  const want = {
    revision: 2,
    color: { red: 0x12, green: 0x34, blue: 0x56 },
    width: 0x20,
    height: 8,
    userVisible: true,
    dock: false,
    lid: true,
    panel: "back",
    vertical: "center",
    horizontal: "right",
    shape: 3,
    groupOrientation: true,
    groupToken: 3,
    groupPosition: 5,
    bay: false,
    ejectable: true,
    ospmEjectRequired: true,
    cabinet: 2,
    cardCage: 7,
    reference: true,
    rotation: 90,
    order: 3,
    verticalOffset: 0x10,
    horizontalOffset: 0x20,
  };
  for (const p of ["\\PRT1", "\\PRT2", "\\PRT3"]) {
    assert.deepEqual(physicalLocation(aml, aml.find(p)), want);
  }
  assert.deepEqual(dependencies(aml, aml.find("\\PRT1")), [aml.find("\\PRT2")]);
  assert.equal(description(aml, aml.find("\\PRT1")), "USB port 1");
  assert.equal(slotNumber(aml, aml.find("\\PRT1")), 4);
  assert.equal(physicalLocation(aml, aml.find("\\PRT1._UPC")), null);
  assert.equal(description(aml, aml.find("\\PRT2")), null);
});

test("removable, eject (_LCK, _EJ0, _STA), _EJD's dependents, _EDL, _OST, _DCK", () => {
  const ADD = 0x72;
  const MULTIPLY = 0x77;
  // LOG = LOG * 16 + code.
  const log = (code) =>
    store(
      op(ADD, op(MULTIPLY, path("\\LOG_"), int(16), [0]), code, [0]),
      path("\\LOG_"),
    );
  const { aml } = loadedWith([
    ...name("LOG_", int(0)),
    ...name("STAV", int(0xf)),
    ...device("BAY0", [
      ...method("_STA", 0, ret(path("\\STAV"))),
      ...method("_LCK", 1, log(op(ADD, arg(0), int(1), [0]))), // 1: unlocked
      ...method("_EJ0", 1, [
        ...log(op(ADD, arg(0), int(2), [0])),
        ...store(int(0), path("\\STAV")),
      ]), // 3
      // _OST (source, status, info): logs source and status.
      ...method("_OST", 3, [...log(arg(0)), ...log(arg(1))]),
    ]),
    ...device("STUK", [
      ...name("_RMV", int(1)),
      ...method("_EJ0", 1, []), // its _STA stays 0xF
    ]),
    ...device("FIXD", [...name("_RMV", int(0))]),
    ...device("DEP0", [...name("_EJD", str("\\BAY0"))]),
    ...device("DOCK", [
      ...method("_DCK", 1, ret(arg(0))),
      // \NONE names nothing: left out.
      ...name("_EDL", pkgOf(path("\\BAY0"), path("\\NONE"), path("DEP0"))),
    ]),
  ]);
  const v = () => u64ToNumber(aml.find("\\LOG_").obj);
  const bay = aml.find("\\BAY0");
  assert.equal(removable(aml, bay), true);
  assert.equal(removable(aml, aml.find("\\FIXD")), false);
  assert.equal(removable(aml, aml.find("\\DOCK")), null);
  assert.deepEqual(ejectDependents(aml, bay), [aml.find("\\DEP0")]);
  assert.deepEqual(ejectionList(aml, aml.find("\\DOCK")), [
    bay,
    aml.find("\\DEP0"),
  ]);
  assert.equal(ejectionList(aml, bay), null);
  assert.equal(eject(aml, bay), "ejected");
  assert.equal(v(), 0x13);
  assert.equal(eject(aml, aml.find("\\STUK")), "incomplete");
  assert.equal(eject(aml, aml.find("\\FIXD")), "not-ejectable");
  assert.equal(ost(aml, bay, 3, 0x8), true);
  assert.equal(v(), 0x1338);
  assert.equal(ost(aml, aml.find("\\FIXD"), 3, 0), null);
  assert.equal(dock(aml, aml.find("\\DOCK"), true), true);
  assert.equal(dock(aml, aml.find("\\DOCK"), false), false);
  assert.equal(dock(aml, bay, true), null);
});

test("setInterruptModel calls \\_PIC, after which _PRT routes to GSIs", () => {
  // Name (PICM, 0)  Method (_PIC, 1) { PICM = Arg0 }
  // Device (PCI0) { Method (_PRT) {
  //   If (PICM) { Return (Package { Package { 0x1FFFF, 0, 0, 16 } }) }
  //   Return (Package { Package { 0x1FFFF, 0, LNKA, 0 } }) } }
  const { aml } = loadedWith([
    ...name("PICM", int(0)),
    ...method("_PIC", 1, store(arg(0), path("PICM"))),
    ...device("LNKA", []),
    ...device("PCI0", [
      ...method("_PRT", 0, [
        ...iff(
          path("PICM"),
          ret(pkgOf(pkgOf(int(0x1ffff), int(0), int(0), int(16)))),
        ),
        ...ret(pkgOf(pkgOf(int(0x1ffff), int(0), path("LNKA"), int(0)))),
      ]),
    ]),
  ]);
  const pci0 = aml.find("\\PCI0");
  assert.deepEqual(routingTable(aml, pci0), [
    { device: 1, pin: 0, link: aml.find("\\LNKA"), index: 0 },
  ]);
  assert.equal(setInterruptModel(aml, INTERRUPT_MODEL_APIC), true);
  assert.deepEqual(routingTable(aml, pci0), [
    { device: 1, pin: 0, link: null, index: 16 },
  ]);
  // Without a \\_PIC: null.
  assert.equal(
    setInterruptModel(loadedWith([]).aml, INTERRUPT_MODEL_APIC),
    null,
  );
});

test("sleepStateLimits reads _SxD and _SxW", () => {
  const { aml } = loadedWith([
    ...device("DEV0", [
      ...name("_S3D", int(2)),
      ...name("_S3W", int(3)),
      ...name("_S4D", int(4)),
      ...name("_S0W", int(4)),
      // Out of range: left out.
      ...name("_S1D", int(7)),
    ]),
  ]);
  const dev = aml.find("\\DEV0");
  assert.deepEqual(sleepStateLimits(aml, dev, 3), {
    shallowest: 2,
    deepestWake: 3,
  });
  assert.deepEqual(sleepStateLimits(aml, dev, 4), {
    shallowest: 4,
    deepestWake: null,
  });
  assert.deepEqual(sleepStateLimits(aml, dev, 0), {
    shallowest: null,
    deepestWake: 4,
  });
  assert.deepEqual(sleepStateLimits(aml, dev, 1), {
    shallowest: null,
    deepestWake: null,
  });
  assert.throws(() => sleepStateLimits(aml, dev, 5), RangeError);
});

test("outputState reads _DCS and _DGS; setOutputState calls _DSS", () => {
  const { aml } = loadedWith([
    ...device("LCD0", [
      ...name("_DCS", int(0x1f)),
      ...name("_DGS", int(0)),
      ...name("DSSV", int(0)),
      ...method("_DSS", 1, store(arg(0), path("DSSV"))),
    ]),
    ...device("CRT0", [...name("_DCS", int(0x1d))]),
  ]);
  const lcd = aml.find("\\LCD0");
  assert.deepEqual(outputState(aml, lcd), {
    status: {
      exists: true,
      active: true,
      ready: true,
      functional: true,
      attached: true,
    },
    desired: false,
  });
  assert.deepEqual(outputState(aml, aml.find("\\CRT0")), {
    status: {
      exists: true,
      active: false,
      ready: true,
      functional: true,
      attached: true,
    },
    desired: null,
  });
  assert.equal(setOutputState(aml, lcd, true), true);
  assert.equal(aml.find("\\LCD0.DSSV").obj.lo, 0x80000001);
  assert.equal(setOutputState(aml, lcd, false, false, true), true);
  assert.equal(aml.find("\\LCD0.DSSV").obj.lo, 0x40000000);
  assert.equal(setOutputState(aml, aml.find("\\CRT0"), true), false);
});

test("dosName reads _DDN; disableDevice calls _DIS", () => {
  const { aml } = loadedWith([
    ...device("UAR1", [
      ...name("_DDN", str("COM1")),
      ...name("ENAB", int(1)),
      ...method("_DIS", 0, store(int(0), path("ENAB"))),
    ]),
    ...device("UAR2", [...name("_DDN", int(2))]),
  ]);
  const u1 = aml.find("\\UAR1");
  assert.equal(dosName(aml, u1), "COM1");
  assert.equal(dosName(aml, aml.find("\\UAR2")), null);
  assert.equal(disableDevice(aml, u1), true);
  assert.equal(aml.find("\\UAR1.ENAB").obj.lo, 0);
  assert.equal(disableDevice(aml, aml.find("\\UAR2")), false);
});

test("ataTaskFiles reads _GTF", () => {
  const { aml } = loadedWith([
    ...device("SAT0", [
      // SET FEATURES (0xEF), enable SATA feature 3; then a stray byte.
      ...method("_GTF", 0, ret(buf([0x10, 3, 0, 0, 0, 0xa0, 0xef, 9]))),
    ]),
  ]);
  assert.deepEqual(ataTaskFiles(aml, aml.find("\\SAT0")), [
    {
      features: 0x10,
      sectorCount: 3,
      lbaLow: 0,
      lbaMid: 0,
      lbaHigh: 0,
      device: 0xa0,
      command: 0xef,
    },
  ]);
});

test("processorsToIdle reads _PUR", () => {
  const { aml } = loadedWith([
    ...device("PAD0", [...name("_PUR", pkgOf(int(1), int(4)))]),
    ...device("PAD1", [...name("_PUR", pkgOf(int(2), int(4)))]),
  ]);
  assert.equal(processorsToIdle(aml, aml.find("\\PAD0")), 4);
  assert.equal(processorsToIdle(aml, aml.find("\\PAD1")), null);
});

test("resetDevice: its own _RST, else its _PRR's", () => {
  const { aml } = loadedWith([
    ...name("RSTS", int(0)),
    // PowerResource (PRST, 0, 0) { _RST: RSTS = 2 }
    0x5b,
    0x84,
    ...pkg([
      ...path("PRST"),
      0,
      0,
      0,
      ...method("_RST", 0, store(int(2), path("\\RSTS"))),
    ]),
    ...device("FLR0", [...method("_RST", 0, store(int(1), path("\\RSTS")))]),
    ...device("PLR0", [...name("_PRR", pkgOf(path("\\PRST")))]),
    ...device("NONE", []),
  ]);
  assert.equal(resetDevice(aml, aml.find("\\FLR0")), "device");
  assert.equal(aml.find("\\RSTS").obj.lo, 1);
  assert.equal(resetPowerResource(aml, aml.find("\\PLR0")), aml.find("\\PRST"));
  assert.equal(resetDevice(aml, aml.find("\\PLR0")), "power resource");
  assert.equal(aml.find("\\RSTS").obj.lo, 2);
  assert.equal(resetDevice(aml, aml.find("\\NONE")), null);
});

test("ideTiming reads _GTM; setIdeTiming calls _STM", () => {
  const dw = (n) => [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, n >>> 24];
  const { aml } = loadedWith([
    ...device("IDE0", [
      ...name(
        "GTMB",
        buf([
          ...dw(120),
          ...dw(20),
          ...dw(600),
          ...dw(0xffffffff),
          ...dw(0x11),
        ]),
      ),
      ...method("_GTM", 0, ret(path("GTMB"))),
      ...name("STMB", buf(new Array(20).fill(0))),
      ...name("ID1B", buf([0, 0])),
      ...method("_STM", 3, [
        ...store(arg(0), path("STMB")),
        ...store(arg(2), path("ID1B")),
      ]),
    ]),
  ]);
  const ide = aml.find("\\IDE0");
  const t = ideTiming(aml, ide);
  assert.deepEqual(t, { pio: [120, 600], dma: [20, 0xffffffff], flags: 0x11 });
  const id1 = new Uint8Array(512);
  id1[0] = 0x40;
  assert.equal(setIdeTiming(aml, ide, t, [null, id1]), true);
  assert.deepEqual(
    [...aml.find("\\IDE0.STMB").obj.data],
    [...aml.find("\\IDE0.GTMB").obj.data],
  );
  // A store into a Buffer keeps its size: the first two bytes.
  assert.deepEqual([...aml.find("\\IDE0.ID1B").obj.data], [0x40, 0]);
});

test("DevicePower.current: from its power resources, then _PSC", () => {
  // PowerResource (n) { _STA: the value of `stat` }
  const pr = (n, stat) => [
    0x5b,
    0x84,
    ...pkg([...path(n), 0, 0, 0, ...method("_STA", 0, ret(path(stat)))]),
  ];
  const { aml } = loadedWith([
    ...name("STA0", int(0)),
    ...name("STA3", int(1)),
    ...pr("PRD0", "\\STA0"),
    ...pr("PRD3", "\\STA3"),
    ...name("PSCV", int(0)),
    ...device("DEVA", [
      ...name("_PR0", pkgOf(path("\\PRD0"), path("\\PRD3"))),
      ...name("_PR3", pkgOf(path("\\PRD3"))),
      ...method("_PSC", 0, ret(path("\\PSCV"))),
    ]),
    ...device("DEVB", [...name("_PR0", pkgOf(path("\\PRD0")))]),
    ...device("DEVC", [...name("_PSC", int(2))]),
    ...device("DEVD", []),
  ]);
  const p = new DevicePower(aml);
  const set = (n, v) => {
    aml.find("\\" + n).obj = integer(v);
  };
  const a = aml.find("\\DEVA");
  const b = aml.find("\\DEVB");
  // PRD0 is off, PRD3 on: D3hot, which _PSC (0) doesn't make shallower.
  assert.equal(p.current(a), 3);
  set("STA0", 1);
  assert.equal(p.current(a), 0);
  assert.equal(p.current(b), 0);
  // _PSC says it's deeper than its (shared) resources are.
  set("PSCV", 1);
  assert.equal(p.current(a), 1);
  // Everything off: D3cold, as it has a _PR3; without one, D3hot.
  set("STA0", 0);
  set("STA3", 0);
  set("PSCV", 0);
  assert.equal(p.current(a), 4);
  assert.equal(p.current(b), 3);
  // _PSC alone; nothing.
  assert.equal(p.current(aml.find("\\DEVC")), 2);
  assert.equal(p.current(aml.find("\\DEVD")), null);
});

test("proximity (its own _PXM or an ancestor's), hardwareRevision, subsystemId", () => {
  const { aml } = loadedWith([
    ...device("PCI1", [
      ...name("_PXM", int(1)),
      ...device("DEV0", [
        ...name("_HRV", int(3)),
        ...name("_SUB", str("ABCD1234")),
      ]),
      ...device("DEV1", [...name("_PXM", int(2))]),
    ]),
    ...device("PCI0", []),
  ]);
  const d0 = aml.find("\\PCI1.DEV0");
  assert.equal(proximity(aml, d0), 1);
  assert.equal(proximity(aml, aml.find("\\PCI1.DEV1")), 2);
  assert.equal(proximity(aml, aml.find("\\PCI0")), null);
  assert.equal(hardwareRevision(aml, d0), 3);
  assert.equal(subsystemId(aml, d0), "ABCD1234");
  assert.equal(subsystemId(aml, aml.find("\\PCI0")), null);
});

test("setBatteryTrip calls _BTP", () => {
  const { aml } = loadedWith([
    ...device("BAT0", [
      ...name("TRIP", int(0)),
      ...method("_BTP", 1, store(arg(0), path("TRIP"))),
    ]),
    ...device("BAT1", []),
  ]);
  assert.equal(setBatteryTrip(aml, aml.find("\\BAT0"), 4200), true);
  assert.equal(aml.find("\\BAT0.TRIP").obj.lo, 4200);
  assert.equal(setBatteryTrip(aml, aml.find("\\BAT1"), 1), false);
});

test("madtEntries reads _MAT as the MADT's entries", () => {
  const { aml } = loadedWith([
    ...device("CPU8", [
      // A Processor Local x2APIC (APIC ID 0x108, online capable, _UID 8),
      // an I/O APIC, and an entry cut short: not read.
      ...name(
        "_MAT",
        buf([
          9,
          16,
          0,
          0,
          ...le(0x108, 4),
          ...le(2, 4),
          ...le(8, 4),
          1,
          12,
          4,
          0,
          ...le(0xfec01000, 4),
          ...le(24, 4),
          0,
          8,
          1,
        ]),
      ),
    ]),
    ...device("CPU9", [...name("_MAT", int(0))]),
  ]);
  const m = madtEntries(aml, aml.find("\\CPU8"));
  assert.deepEqual(m.cpus, [
    { uid: 8, id: 0x108, enabled: false, onlineCapable: true },
  ]);
  assert.deepEqual(m.ioApics, [{ id: 4, address: 0xfec01000, gsiBase: 24 }]);
  assert.deepEqual(m.other, []);
  assert.equal(madtEntries(aml, aml.find("\\CPU9")), null);
  assert.equal(madtEntries(aml, aml.root), null);
});

test("hotPlugParameters finds the nearest _HPP up to the root bridge", () => {
  const { aml } = loadedWith([
    ...name("_HPP", pkgOf(int(1), int(1), int(1), int(1))), // above the root: not reached
    ...device("PCI0", [
      ...name("_HID", str("PNP0A08")),
      ...name("_HPP", pkgOf(int(8), int(0x40), int(1), int(0))),
      ...device("RP01", [
        ...name("_HPP", pkgOf(int(16), int(0), int(0), int(1))),
        ...device("PXSX", []),
      ]),
      ...device("RP02", [
        // Not four Integers: passed over
        ...name("_HPP", pkgOf(int(1), int(2))),
        ...device("PXSX", []),
      ]),
    ]),
    ...device("PCI1", [...name("_HID", str("PNP0A03"))]),
  ]);
  assert.deepEqual(hotPlugParameters(aml, aml.find("\\PCI0.RP01.PXSX")), {
    cacheLineSize: 16,
    latencyTimer: 0,
    enableSerr: false,
    enablePerr: true,
  });
  assert.equal(
    hotPlugParameters(aml, aml.find("\\PCI0.RP02.PXSX")).cacheLineSize,
    8,
  );
  assert.equal(hotPlugParameters(aml, aml.find("\\PCI1")), null);
});

test("fanInfo (_FIF), fanPerformanceStates (_FPS), fanStatus (_FST), setFanLevel (_FSL)", () => {
  const NONE = 0xffffffff;
  const { aml } = loadedWith([
    ...device("FAN0", [
      ...name("_HID", str("PNP0C0B")),
      ...name("LVL_", int(0)),
      ...name("_FIF", pkgOf(int(0), int(1), int(0), int(1))),
      ...name(
        "_FPS",
        pkgOf(
          int(0),
          pkgOf(int(100), int(NONE), int(12000), int(500), int(5000)),
          pkgOf(int(50), int(0), int(6000), int(NONE), int(1200)),
        ),
      ),
      ...method("_FST", 0, ret(pkgOf(int(0), path("LVL_"), int(NONE)))),
      ...method("_FSL", 1, store(arg(0), path("LVL_"))),
    ]),
    ...device("FAN1", [
      ...name("_FIF", pkgOf(int(0), int(0), int(12), int(0))),
      ...name("_FPS", pkgOf(int(0), pkgOf(int(1), int(2)))),
      ...name("_FST", pkgOf(int(0), int(1))),
    ]),
  ]);
  const fan = aml.find("\\FAN0");
  // A step size of 0 is 1, as Linux makes it; more than 9 is 9.
  assert.deepEqual(fanInfo(aml, fan), {
    revision: 0,
    fineGrainControl: true,
    stepSize: 1,
    lowSpeedNotification: true,
  });
  assert.equal(fanInfo(aml, aml.find("\\FAN1")).stepSize, 9);
  assert.deepEqual(fanPerformanceStates(aml, fan), [
    {
      control: 100,
      tripPoint: null,
      speed: 12000,
      noiseLevel: 500,
      power: 5000,
    },
    { control: 50, tripPoint: 0, speed: 6000, noiseLevel: null, power: 1200 },
  ]);
  assert.equal(setFanLevel(aml, fan, 40), true);
  assert.deepEqual(fanStatus(aml, fan), { control: 40, speed: null });
  // A state that isn't five Integers spoils them all; _FST must be three.
  assert.equal(fanPerformanceStates(aml, aml.find("\\FAN1")), null);
  assert.equal(fanStatus(aml, aml.find("\\FAN1")), null);
  assert.equal(setFanLevel(aml, aml.find("\\FAN1"), 1), false);
});

test("edid asks _DDC for 512 bytes down to 128, and takes a Package of one", () => {
  const LEQUAL = 0x93;
  const e256 = Array.from({ length: 256 }, (_, i) => i & 0xff);
  const { aml } = loadedWith([
    ...device("LCD0", [
      // Only 256 bytes: _DDC (2)
      ...method("_DDC", 1, [
        ...iff([LEQUAL, ...arg(0), ...int(2)], ret(buf(e256))),
        ...ret(int(0)),
      ]),
    ]),
    ...device("CRT0", [...method("_DDC", 1, ret(pkgOf(buf([0, 0xff]))))]),
    ...device("TV00", [...method("_DDC", 1, ret(buf([])))]),
  ]);
  assert.deepEqual(edid(aml, aml.find("\\LCD0")), Uint8Array.from(e256));
  assert.deepEqual(edid(aml, aml.find("\\CRT0")), Uint8Array.from([0, 0xff]));
  assert.equal(edid(aml, aml.find("\\TV00")), null);
  assert.equal(edid(aml, aml.root), null);
});

test("readRom calls _ROM 4 KiB at a time, and stops at a short piece", () => {
  // Buffer (6000) {...}, its first 3000 bytes given, the rest zeros.
  const given = Array.from({ length: 3000 }, (_, i) => (i * 7) & 0xff);
  const rom = [...given, ...new Array(3000).fill(0)];
  const { aml } = loadedWith([
    ...device("GFX0", [
      ...name("ROMB", [0x11, ...pkg([...int(6000), ...given])]),
      ...name("CALL", int(0)),
      // Return (Mid (ROMB, Arg0, Arg1)), counting the calls
      ...method("_ROM", 2, [
        0x75, // Increment
        ...path("CALL"),
        0xa4,
        0x9e,
        ...path("ROMB"),
        ...arg(0),
        ...arg(1),
        0x00,
      ]),
    ]),
  ]);
  const gfx = aml.find("\\GFX0");
  assert.deepEqual(readRom(aml, gfx, 0, 0x2000), Uint8Array.from(rom));
  assert.equal(aml.find("\\GFX0.CALL").obj.lo, 2);
  assert.deepEqual(
    readRom(aml, gfx, 100, 4),
    Uint8Array.from(rom.slice(100, 104)),
  );
  assert.equal(readRom(aml, aml.root, 0, 16), null);
});

test("notificationThreshold reads _NTT either way, indicateTemperature calls _DTI", () => {
  const { aml } = loadedWith([
    ...device("WRLS", [
      ...name("LSTM", int(0)),
      ...method("_NTT", 0, ret(int(0x0ade))),
      ...method("_DTI", 1, store(arg(0), path("LSTM"))),
    ]),
    ...device("TSR0", [...method("_NTT", 0, ret(int(50)))]),
  ]);
  const wrls = aml.find("\\WRLS");
  assert.equal(notificationThreshold(aml, wrls), 5);
  assert.equal(notificationThreshold(aml, aml.find("\\TSR0")), 5);
  assert.equal(indicateTemperature(aml, wrls, 41.5), true);
  assert.equal(aml.find("\\WRLS.LSTM").obj.lo, 3147);
  assert.equal(indicateTemperature(aml, aml.find("\\TSR0"), 20), false);
  assert.equal(notificationThreshold(aml, aml.root), null);
});

test("setDriveData calls _SDD with 512 bytes", () => {
  const { aml } = loadedWith([
    ...device("SAT0", [
      ...name("LEN_", int(0)),
      ...method("_SDD", 1, store(op(0x87, arg(0)), path("LEN_"))),
    ]),
  ]);
  assert.equal(setDriveData(aml, aml.find("\\SAT0"), new Uint8Array(10)), true);
  assert.equal(aml.find("\\SAT0.LEN_").obj.lo, 512);
});

test("ambientLight reads _ALI and _ALR", () => {
  const { aml } = loadedWith([
    ...device("ALS0", [
      ...name("_ALI", int(320)),
      ...name(
        "_ALR",
        pkgOf(
          pkgOf(int(70), int(0)),
          pkgOf(int(100), int(300)),
          int(5),
          pkgOf(int(150), int(1000)),
        ),
      ),
    ]),
    ...device("ALS1", []),
  ]);
  assert.deepEqual(ambientLight(aml, aml.find("\\ALS0")), {
    illuminance: 320,
    response: [
      { adjustment: 70, illuminance: 0 },
      { adjustment: 100, illuminance: 300 },
      { adjustment: 150, illuminance: 1000 },
    ],
  });
  assert.deepEqual(ambientLight(aml, aml.find("\\ALS1")), {
    illuminance: null,
    response: null,
  });
});

test("powerConsumers reads _PCL", () => {
  const { aml } = loadedWith([
    ...device("ADP1", [...name("_PCL", pkgOf(path("\\_SB_"), path("\\NONE")))]),
    // As HP's: the device itself, not a Package.
    ...device("ADP2", [...method("_PCL", 0, ret(path("\\_SB_")))]),
  ]);
  assert.deepEqual(powerConsumers(aml, aml.find("\\ADP1")), [
    aml.find("\\_SB_"),
  ]);
  assert.deepEqual(powerConsumers(aml, aml.find("\\ADP2")), [
    aml.find("\\_SB_"),
  ]);
});

test("thermalRelationships reads _TRT, activeRelationships _ART", () => {
  const NONE = 0xffffffffffffffffn;
  const { aml } = loadedWith([
    ...device("CPU0", []),
    ...device("FAN0", []),
    ...device("TZ01", []),
    ...device("IETM", [
      ...name(
        "_TRT",
        pkgOf(
          pkgOf(
            path("\\CPU0"),
            path("\\TZ01"),
            int(10),
            int(50),
            int(0),
            int(0),
            int(0),
            int(0),
          ),
          // A source that isn't there: left out.
          pkgOf(
            path("\\NONE"),
            path("\\TZ01"),
            int(10),
            int(50),
            int(0),
            int(0),
            int(0),
            int(0),
          ),
        ),
      ),
      ...name(
        "_ART",
        pkgOf(
          int(0),
          pkgOf(
            path("\\FAN0"),
            path("\\TZ01"),
            int(100),
            int(100),
            int(80),
            int(50),
            ...Array.from({ length: 7 }, () => int(NONE)),
          ),
        ),
      ),
    ]),
  ]);
  const ietm = aml.find("\\IETM");
  assert.deepEqual(thermalRelationships(aml, ietm), [
    {
      source: aml.find("\\CPU0"),
      target: aml.find("\\TZ01"),
      influence: 10,
      samplingPeriod: 50,
    },
  ]);
  assert.deepEqual(activeRelationships(aml, ietm), {
    revision: 0,
    entries: [
      {
        source: aml.find("\\FAN0"),
        target: aml.find("\\TZ01"),
        weight: 100,
        speeds: [100, 80, 50, null, null, null, null, null, null, null],
      },
    ],
  });
});

test("descriptions reads _MLS", () => {
  const utf16 = (t) =>
    [...t].flatMap((c) => [c.charCodeAt(0), 0]).concat([0, 0]);
  const { aml } = loadedWith([
    ...device("DEV0", [
      ...name(
        "_MLS",
        pkgOf(
          pkgOf(str("en"), buf(utf16("Fan"))),
          pkgOf(str("de"), buf(utf16("Lüfter"))),
          int(3),
        ),
      ),
    ]),
  ]);
  assert.deepEqual(descriptions(aml, aml.find("\\DEV0")), [
    { language: "en", text: "Fan" },
    { language: "de", text: "Lüfter" },
  ]);
});
