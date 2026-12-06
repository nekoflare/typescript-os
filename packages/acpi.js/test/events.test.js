// GPE methods, wake devices and their _DSW/_PSW, a GED's interrupts and a
// GPIO controller's _AEI, against a DSDT assembled here.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  gedEvent,
  gedInterrupts,
  gpeMethods,
  gpioEvent,
  gpioEvents,
  setWake,
  u64ToNumber,
  wakeDevices,
} from "../dist/index.js";
import {
  arg,
  ascii,
  buf,
  device,
  int,
  loadedWith,
  method,
  name,
  op,
  path,
  pkgOf,
  scope,
  store,
  str,
} from "./aml.js";

const ADD = 0x72;
const MULTIPLY = 0x77;
const END = [0x79, 0];

/** GpioInt (Level or Edge, ActiveLow, ExclusiveAndWake, PullUp, 500, "\_SB.GPI0") { pin }: iasl's bytes, pin and mode set. */
const gpioInt = (edge, pin) => [
  140,
  32,
  0,
  1,
  0,
  1,
  0,
  edge ? 19 : 18,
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
  pin,
  0,
  ...ascii("\\_SB.GPI0"),
  0,
];
/** Interrupt (ResourceConsumer, Edge or Level, ActiveHigh, Exclusive) { gsi } */
const interrupt = (edge, gsi) => [
  0x89,
  6,
  0,
  edge ? 3 : 1,
  1,
  gsi & 0xff,
  (gsi >> 8) & 0xff,
  0,
  0,
];
// HIT = what ran.
const hit = (v) => store(v, path("\\HIT_"));

function table() {
  return loadedWith([
    ...name("HIT_", int(0)),
    ...scope("\\_GPE", [
      ...method("_L0D", 0, hit(int(0x0d))),
      ...method("_E1F", 0, []),
      ...method("_L1F", 0, []), // GPE 0x1F twice: the first is taken
      ...method("_Lxy", 0, []), // not hex: left out
      ...name("_L20", int(0)), // not a method: left out
    ]),
    ...device("XHC0", [
      ...name("_PRW", pkgOf(int(0x6d), int(3))),
      // HIT = Arg0 * 100 + Arg1 * 10 + Arg2
      ...method(
        "_DSW",
        3,
        hit(
          op(
            ADD,
            op(
              ADD,
              op(MULTIPLY, arg(0), int(100), [0]),
              op(MULTIPLY, arg(1), int(10), [0]),
              [0],
            ),
            arg(2),
            [0],
          ),
        ),
      ),
    ]),
    ...device("USB1", [
      ...name("_PRW", pkgOf(int(0x0d), int(4))),
      ...method("_PSW", 1, hit(op(ADD, arg(0), int(0x50), [0]))),
    ]),
    ...device("NOWK", []),
    ...scope("\\_SB", [
      ...device("GPI0", [
        ...name(
          "_AEI",
          buf([...gpioInt(false, 0x12), ...gpioInt(true, 0x40), ...END]),
        ),
        ...method("_L12", 0, hit(int(0x12))),
        ...method("_EVT", 1, hit(op(ADD, arg(0), int(0x100), [0]))),
      ]),
      ...device("GED0", [
        ...name("_HID", str("ACPI0013")),
        ...name(
          "_CRS",
          buf([...interrupt(true, 0x29), ...interrupt(false, 0x130), ...END]),
        ),
        ...method("_E29", 0, hit(int(0x29))),
        ...method("_EVT", 1, hit(arg(0))),
      ]),
      ...device("GED1", [
        ...name("_CRS", buf([...interrupt(true, 5), ...END])),
      ]),
    ]),
  ]);
}

test("gpeMethods reads \\_GPE's _Lxx and _Exx", () => {
  const { aml } = table();
  assert.deepEqual(
    gpeMethods(aml).map((g) => [g.gpe, g.edge, g.method.path()]),
    [
      [0x0d, false, "\\_GPE._L0D"],
      [0x1f, true, "\\_GPE._E1F"],
    ],
  );
  assert.deepEqual(gpeMethods(aml, aml.find("\\NOWK")), []);
});

test("wakeDevices and setWake (_DSW, else _PSW)", () => {
  const { aml } = table();
  assert.deepEqual(
    wakeDevices(aml).map((w) => [
      w.device.path(),
      w.gpe,
      w.block,
      w.sleepState,
    ]),
    [
      ["\\XHC0", 0x6d, null, 3],
      ["\\USB1", 0x0d, null, 4],
    ],
  );
  const v = () => u64ToNumber(aml.find("\\HIT_").obj);
  assert.equal(setWake(aml, aml.find("\\XHC0"), true, 3, 2), true);
  assert.equal(v(), 132);
  assert.equal(setWake(aml, aml.find("\\USB1"), true, 4, 3), true);
  assert.equal(v(), 0x51);
  assert.equal(setWake(aml, aml.find("\\NOWK"), true, 3, 3), null);
});

test("a GED's interrupts and a GPIO controller's _AEI run _Exx/_Lxx, else _EVT", () => {
  const { aml } = table();
  const v = () => u64ToNumber(aml.find("\\HIT_").obj);
  const ged = gedInterrupts(aml, aml.find("\\_SB_.GED0"));
  assert.deepEqual(
    ged.map((i) => [i.gsi, i.irq.trigger, i.method.path(), i.evt]),
    [
      [0x29, "edge", "\\_SB_.GED0._E29", false],
      [0x130, "level", "\\_SB_.GED0._EVT", true],
    ],
  );
  assert.equal(gedEvent(aml, ged[0]), true);
  assert.equal(v(), 0x29);
  assert.equal(gedEvent(aml, ged[1]), true);
  assert.equal(v(), 0x130);
  // No method at all.
  const none = gedInterrupts(aml, aml.find("\\_SB_.GED1"));
  assert.equal(none[0].method, null);
  assert.equal(gedEvent(aml, none[0]), false);

  const pins = gpioEvents(aml, aml.find("\\_SB_.GPI0"));
  assert.deepEqual(
    pins.map((p) => [p.pin, p.connection.trigger, p.method.path(), p.evt]),
    [
      [0x12, "level", "\\_SB_.GPI0._L12", false],
      [0x40, "edge", "\\_SB_.GPI0._EVT", true],
    ],
  );
  assert.equal(gpioEvent(aml, pins[0]), true);
  assert.equal(v(), 0x12);
  assert.equal(gpioEvent(aml, pins[1]), true);
  assert.equal(v(), 0x140);
  assert.equal(gpioEvents(aml, aml.find("\\NOWK")), null);
});

test("a malformed _CRS or _AEI: no interrupts or pins (null), logged", () => {
  // A Memory32Fixed cut after its tag and the first byte of its length.
  const { aml, log } = loadedWith([
    ...device("GEDX", [...name("_CRS", buf([0x86, 0x09]))]),
    ...device("GPIX", [...name("_AEI", buf([0x8c, 0x20]))]),
  ]);
  assert.equal(gedInterrupts(aml, aml.find("\\GEDX")), null);
  assert.match(log.at(-1), /^\\GEDX\._CRS: resource template: /);
  assert.equal(gpioEvents(aml, aml.find("\\GPIX")), null);
  assert.match(log.at(-1), /^\\GPIX\._AEI: resource template: /);
});
