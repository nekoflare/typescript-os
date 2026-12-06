// The Time and Alarm device (ACPI000E, ACPI 6.5's 9.18): a real-time
// clock the firmware keeps, and two wake timers, one for when the machine
// is on AC power and one for when it's on its battery (DC), as Linux's
// acpi-tad driver uses them.
import type { Interpreter } from "./interpreter.js";
import { evaluateNode, integer } from "./namespace.js";
import { BUFFER, Buffer, INTEGER, Node } from "./objects.js";
import { num } from "./u64.js";

// _GCP's bits.
/** The AC timer can wake the system. */
export const TAD_AC_WAKE = 1 << 0;
/** The DC timer can wake the system. */
export const TAD_DC_WAKE = 1 << 1;
/** _GRT and _SRT get and set the time. */
export const TAD_REAL_TIME = 1 << 2;
/** The time has milliseconds. */
export const TAD_MILLISECONDS = 1 << 3;
/** _GWS says when a timer woke the system from S4 or S5. */
export const TAD_WAKE_STATUS = 1 << 4;
/** The AC timer wakes the system from S4, and from S5. */
export const TAD_AC_S4 = 1 << 5;
export const TAD_AC_S5 = 1 << 6;
/** The DC timer wakes the system from S4, and from S5. */
export const TAD_DC_S4 = 1 << 7;
export const TAD_DC_S5 = 1 << 8;

/** The two timers. */
export const TAD_TIMER_AC = 0;
export const TAD_TIMER_DC = 1;

/** A timer's value (_TIV, _STV) or policy (_TIP, _STP) that's disabled. */
export const TAD_DISABLED = 0xffffffff;

/** The time, as _GRT gives it and _SRT takes it. */
export type TadTime = {
  /** 1900-9999. */
  year: number;
  /** 1-12. */
  month: number;
  /** 1-31. */
  day: number;
  hour: number;
  minute: number;
  second: number;
  milliseconds: number;
  /** Minutes from UTC (-1440 to 1440), or null if it's unspecified (2047: local time). */
  timeZone: number | null;
  /** Bit 0: daylight saving time is observed here; bit 1: it's in effect. */
  daylight: number;
};

const TIME_SIZE = 16;
const TZ_UNSPECIFIED = 2047;

/** An Integer a method of the device gives, or null if it has no such method, it failed, or it gave something else. */
function intCall(
  aml: Interpreter,
  device: Node,
  name: string,
  args: number[] = [],
): number | null {
  const m = device.child(name);
  if (m === undefined) return null;
  const v = evaluateNode(
    aml,
    m,
    args.map((a) => integer(a)),
  );
  return v !== null && v.type === INTEGER ? num(v) : null;
}

/** The device's capabilities (_GCP: TAD_AC_WAKE, ...), or null. */
export function tadCapabilities(aml: Interpreter, device: Node): number | null {
  return intCall(aml, device, "_GCP");
}

/**
 * The time (_GRT), or null if there's no _GRT, it failed, gave fewer than
 * 16 bytes, or says the time isn't valid.
 */
export function tadTime(aml: Interpreter, device: Node): TadTime | null {
  const m = device.child("_GRT");
  if (m === undefined) return null;
  const v = evaluateNode(aml, m);
  if (v === null || v.type !== BUFFER) return null;
  const b = v.data;
  if (b.length < TIME_SIZE || b[7] !== 1) return null;
  const tz = ((b[10] | (b[11] << 8)) << 16) >> 16;
  return {
    year: b[0] | (b[1] << 8),
    month: b[2],
    day: b[3],
    hour: b[4],
    minute: b[5],
    second: b[6],
    milliseconds: b[8] | (b[9] << 8),
    timeZone: tz === TZ_UNSPECIFIED ? null : tz,
    daylight: b[12],
  };
}

/** Sets the time (_SRT): true if it did, false if it failed or refused, null if there's no _SRT. */
export function setTadTime(
  aml: Interpreter,
  device: Node,
  t: TadTime,
): boolean | null {
  const m = device.child("_SRT");
  if (m === undefined) return null;
  const b = new Uint8Array(TIME_SIZE);
  const tz = t.timeZone === null ? TZ_UNSPECIFIED : t.timeZone & 0xffff;
  b.set(
    [
      t.year & 0xff,
      t.year >> 8,
      t.month,
      t.day,
      t.hour,
      t.minute,
      t.second,
      1,
      t.milliseconds & 0xff,
      t.milliseconds >> 8,
      tz & 0xff,
      tz >> 8,
      t.daylight,
    ],
    0,
  );
  const v = evaluateNode(aml, m, [new Buffer(b)]);
  return v !== null && v.type === INTEGER && num(v) === 0;
}

/** A timer's value (_TIV: seconds left, TAD_DISABLED if it's off), or null. */
export function tadTimerValue(
  aml: Interpreter,
  device: Node,
  timer: number,
): number | null {
  return intCall(aml, device, "_TIV", [timer]);
}

/**
 * Starts a timer to wake the system in `seconds` (_STV), or stops it
 * (TAD_DISABLED): true if it did, false if it failed or refused, null if
 * there's no _STV.
 */
export function setTadTimer(
  aml: Interpreter,
  device: Node,
  timer: number,
  seconds: number,
): boolean | null {
  if (device.child("_STV") === undefined) return null;
  return intCall(aml, device, "_STV", [timer, seconds]) === 0;
}

/** A timer's expired-timer wake policy (_TIP: seconds, or TAD_DISABLED, as ACPI 6.5's 9.18.5 has them), or null. */
export function tadTimerPolicy(
  aml: Interpreter,
  device: Node,
  timer: number,
): number | null {
  return intCall(aml, device, "_TIP", [timer]);
}

/** Sets a timer's expiry policy (_STP): true if it did, false if it failed or refused, null if there's no _STP. */
export function setTadTimerPolicy(
  aml: Interpreter,
  device: Node,
  timer: number,
  seconds: number,
): boolean | null {
  if (device.child("_STP") === undefined) return null;
  return intCall(aml, device, "_STP", [timer, seconds]) === 0;
}

/** A timer's wake status (_GWS): whether it expired, and whether it woke the system; null if there's no _GWS or it failed. */
export function tadWakeStatus(
  aml: Interpreter,
  device: Node,
  timer: number,
): { expired: boolean; wokeSystem: boolean } | null {
  const s = intCall(aml, device, "_GWS", [timer]);
  if (s === null) return null;
  return { expired: (s & 1) !== 0, wokeSystem: (s & 2) !== 0 };
}

/** Clears a timer's wake status (_CWS): true if it did, false if it failed, null if there's no _CWS. */
export function clearTadWakeStatus(
  aml: Interpreter,
  device: Node,
  timer: number,
): boolean | null {
  if (device.child("_CWS") === undefined) return null;
  return intCall(aml, device, "_CWS", [timer]) === 0;
}
