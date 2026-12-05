// The standard objects devices.ts reads (_PRT, _PRW, _BIX/_BIF, _BST, a
// thermal zone's), against a DSDT assembled here.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  batteryInfo,
  batteryStatus,
  routingTable,
  thermalZone,
  wakeInfo,
} from "../dist/index.js";
import {
  device,
  int,
  loadedWith,
  method,
  name,
  path,
  pkgOf,
  ret,
  str,
} from "./aml.js";

const ONES = int(0xffffffffffffffffn);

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
  });
});
