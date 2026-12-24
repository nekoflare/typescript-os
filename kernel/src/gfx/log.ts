// What the log says of who draws with what: on a machine without a serial
// port it's all that's left to tell from (hw/kernellog.ts). Each thing once,
// and in the scripted session, whose log is compared, nothing.
import { agentId, bootOption, print } from "jsos:intrinsics";
import type { AdapterDesc } from "./device";

let app: string | null = null;
/** This agent is an app's, of that name. */
export function drawsAs(name: string): void {
  app = name;
}
/** Whoever draws here. */
export function drawer(): string {
  const n = agentId();
  return app ?? (n === 0 ? "the desktop" : `agent ${n}`);
}

const said = new Set<string>();
export function sayOnce(line: string): void {
  if (said.has(line) || said.size >= 64) return;
  said.add(line);
  if (bootOption("script") === undefined) print(line);
}

/** What an error says, and of which kind it is, if that says something: a bug of ours is a TypeError, say. */
export const messageOf = (e: unknown): string =>
  e instanceof Error && e.name === "Error" ? e.message : String(e);

/** The CPU draws from now on what `adapter` was to (null: whichever there'd be), as `why` says. */
export function cpuDraws(adapter: AdapterDesc | null, why: string): void {
  const instead =
    adapter === null ? "" : `, not ${adapter.Description} (${adapter.Id})`;
  sayOnce(`gfx: ${drawer()}: the CPU draws${instead}: ${why}`);
}
