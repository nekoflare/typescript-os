// The Time and Alarm device (ACPI000E), against a DSDT assembled here.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  TAD_AC_WAKE,
  TAD_DISABLED,
  TAD_REAL_TIME,
  TAD_TIMER_AC,
  clearTadWakeStatus,
  setTadTime,
  setTadTimer,
  tadCapabilities,
  tadTime,
  tadTimerValue,
  tadWakeStatus,
} from "../dist/index.js";
import {
  arg,
  buf,
  device,
  int,
  loadedWith,
  method,
  name,
  path,
  ret,
  store,
} from "./aml.js";

// 2026-12-06 09:30:15.250, valid, UTC+60, daylight bit 1.
const TIME = [0xea, 0x07, 12, 6, 9, 30, 15, 1, 0xfa, 0, 60, 0, 1, 0, 0, 0];

function table() {
  return loadedWith([
    ...device("TAD0", [
      ...name("_GCP", int(TAD_AC_WAKE | TAD_REAL_TIME)),
      ...name("TIME", buf(TIME)),
      ...method("_GRT", 0, ret(path("TIME"))),
      // _SRT (time): kept, 0 (success).
      ...method("_SRT", 1, [...store(arg(0), path("TIME")), ...ret(int(0))]),
      ...name("TIV0", int(0xffffffff)),
      ...method("_STV", 2, [...store(arg(1), path("TIV0")), ...ret(int(0))]),
      ...method("_TIV", 1, ret(path("TIV0"))),
      ...name("WSTS", int(3)),
      ...method("_GWS", 1, ret(path("WSTS"))),
      ...method("_CWS", 1, [...store(int(0), path("WSTS")), ...ret(int(0))]),
    ]),
  ]);
}

test("tadCapabilities, tadTime and setTadTime", () => {
  const { aml } = table();
  const tad = aml.find("\\TAD0");
  assert.equal(tadCapabilities(aml, tad), TAD_AC_WAKE | TAD_REAL_TIME);
  const t = {
    year: 2026,
    month: 12,
    day: 6,
    hour: 9,
    minute: 30,
    second: 15,
    milliseconds: 250,
    timeZone: 60,
    daylight: 1,
  };
  assert.deepEqual(tadTime(aml, tad), t);
  // West of UTC, and an unspecified zone, round trip.
  assert.equal(setTadTime(aml, tad, { ...t, timeZone: -300 }), true);
  assert.equal(tadTime(aml, tad).timeZone, -300);
  assert.equal(setTadTime(aml, tad, { ...t, timeZone: null }), true);
  assert.equal(tadTime(aml, tad).timeZone, null);
  assert.deepEqual(
    [...aml.find("\\TAD0.TIME").obj.data].slice(10, 12),
    [0xff, 0x07],
  );
});

test("a timer: setTadTimer, tadTimerValue, tadWakeStatus, clearTadWakeStatus", () => {
  const { aml } = table();
  const tad = aml.find("\\TAD0");
  assert.equal(tadTimerValue(aml, tad, TAD_TIMER_AC), TAD_DISABLED);
  assert.equal(setTadTimer(aml, tad, TAD_TIMER_AC, 600), true);
  assert.equal(tadTimerValue(aml, tad, TAD_TIMER_AC), 600);
  assert.deepEqual(tadWakeStatus(aml, tad, TAD_TIMER_AC), {
    expired: true,
    wokeSystem: true,
  });
  assert.equal(clearTadWakeStatus(aml, tad, TAD_TIMER_AC), true);
  assert.deepEqual(tadWakeStatus(aml, tad, TAD_TIMER_AC), {
    expired: false,
    wokeSystem: false,
  });
});

test("a time that isn't valid is null", () => {
  const bad = [...TIME];
  bad[7] = 0;
  const { aml } = loadedWith([
    ...device("TAD0", [...method("_GRT", 0, ret(buf(bad)))]),
  ]);
  assert.equal(tadTime(aml, aml.find("\\TAD0")), null);
});
