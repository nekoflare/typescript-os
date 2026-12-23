// The driver's log: what a photograph of the screen, or /var/log/arc.log,
// has to tell of a boot nobody else saw. Lines go to @/hw/driverlog, which
// prints them, shows them on the screen until the desktop starts, and keeps
// them; a step's first line is on the disk before the step begins.
import { driverLog } from "@/hw/driverlog";
import { ArcError } from "./types";
import type { Log } from "./types";

/**
 * How long a step's first line may take to the disk, ms: one that isn't
 * begun without it has more patience, as the system's first boot writes a
 * lot to the same stick meanwhile.
 */
const KEPT_MS = 5000;
const NEEDED_MS = 30000;

/**
 * `mustKeep`: whether a step that writes to the card needs its line on the
 * disk (not with arc.nolog=on). `writes` says it of a step, by its name, and
 * `number` which it is, from 1.
 */
export function openLog(o: {
  mustKeep: boolean;
  writes: (step: string) => boolean;
  number?: (step: string) => number;
}): Log {
  const out = driverLog("arc");
  let now = "--";
  // Once a line didn't get to the disk, only steps that need it wait for theirs.
  let lost = false;
  return {
    async step(name) {
      now = String(o.number?.(name) ?? 0).padStart(2, "0");
      out.line(`arc: ${now} ${name}`);
      const needed = o.mustKeep && o.writes(name);
      if (lost && !needed) return;
      const kept = await out.kept(needed ? NEEDED_MS : KEPT_MS);
      if (kept) {
        lost = false;
        return;
      }
      if (needed)
        throw new ArcError(
          `the log isn't on the disk (${out.lost}), and this step writes to the card (arc.nolog=on does it all the same)`,
        );
      lost = true;
      out.line(
        `arc:   (the log isn't on the disk, only the screen has it: ${out.lost})`,
      );
    },
    say: (line) => out.line(`arc:   ${line}`),
    ok: (result) =>
      out.line(`arc: ${now} ok${result === undefined ? "" : `: ${result}`}`),
    stop: (why, instead) => out.line(`arc: ${instead ?? now} STOP: ${why}`),
    over: (result) => out.over(result),
  };
}

/** 8 hexadecimal digits, as registers' values are written. */
export const hex8 = (v: number): string =>
  (v >>> 0).toString(16).padStart(8, "0");
