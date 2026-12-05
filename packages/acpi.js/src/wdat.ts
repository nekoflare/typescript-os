// A WDAT watchdog's actions (Microsoft's Watchdog Action Table), run as
// Linux's wdat_wdt runs them: each of the action's instructions in the
// table's order, on its register (SystemMemory or SystemIO, of its access
// size, a memory one mapped uncached the first time), the value shifted
// by the register's bit offset and masked.
import type { Host } from "./host.js";
import { readRegister, writeRegister } from "./pcc.js";
import { SPACE_MEMORY } from "./objects.js";
import type { Wdat } from "./tables.js";

/** The addresses of memory registers each host has been asked to map. */
const mapped = new WeakMap<Host, Set<number>>();

/** The actions' numbers. A query gives a value; a set writes one. */
export const WATCHDOG = {
  /** Restarts the countdown (pets it). */
  RESET: 1,
  QUERY_CURRENT_COUNTDOWN: 4,
  QUERY_COUNTDOWN: 5,
  SET_COUNTDOWN: 6,
  QUERY_RUNNING: 8,
  SET_RUNNING: 9,
  QUERY_STOPPED: 10,
  SET_STOPPED: 11,
  /** Whether it reboots the machine when it runs out, or shuts it down. */
  QUERY_REBOOT: 16,
  SET_REBOOT: 17,
  QUERY_SHUTDOWN: 18,
  SET_SHUTDOWN: 19,
  /** Whether it has run out (and caused the last reboot); setting it clears that. */
  QUERY_STATUS: 32,
  SET_STATUS: 33,
} as const;

const READ_VALUE = 0;
const READ_COUNTDOWN = 1;
const WRITE_VALUE = 2;
const WRITE_COUNTDOWN = 3;

/**
 * Runs `action` (one of WATCHDOG's): a count to write is `count` (for
 * SET_COUNTDOWN). What its last read gave: a read of a value, 1 if the
 * register's bits are the instruction's value and 0 if they aren't; a
 * read of the countdown, the count; 0 if it reads nothing. Throws if the
 * table has no instruction for it, or one it doesn't know.
 */
export function watchdogAction(
  host: Host,
  wdat: Wdat,
  action: number,
  count = 0,
): number {
  let result = 0;
  let any = false;
  for (const i of wdat.instructions) {
    if (i.action !== action) continue;
    any = true;
    const r = i.register;
    if (r.space === SPACE_MEMORY && host.mapMemory !== undefined) {
      let done = mapped.get(host);
      if (done === undefined) mapped.set(host, (done = new Set()));
      if (!done.has(r.address)) {
        host.mapMemory(r.address, 4, true);
        done.add(r.address);
      }
    }
    const shift = r.bitOffset;
    if (i.instruction === READ_VALUE || i.instruction === READ_COUNTDOWN) {
      const x = ((readRegister(host, r).lo >>> shift) & i.mask) >>> 0;
      result = i.instruction === READ_COUNTDOWN ? x : x === i.value ? 1 : 0;
    } else if (
      i.instruction === WRITE_VALUE ||
      i.instruction === WRITE_COUNTDOWN
    ) {
      const v = i.instruction === WRITE_VALUE ? i.value : count;
      let x = ((v & i.mask) << shift) >>> 0;
      if (i.preserve) {
        const keep = ~(i.mask << shift);
        x = (x | (readRegister(host, r).lo & keep)) >>> 0;
      }
      writeRegister(host, r, { lo: x, hi: 0 });
    } else {
      throw new Error(`a watchdog instruction ${i.instruction}`);
    }
  }
  if (!any) throw new Error(`the watchdog has no action ${action}`);
  return result;
}
