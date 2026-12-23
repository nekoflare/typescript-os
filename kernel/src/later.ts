// The kernel's second stage, system.ts: here it's in the kernel, and evaluated
// with it. Where parts of it are DLLs on the root (kernel/libraries.json), the
// build puts another module in this one's place (tools/drivers.mjs), in which
// `system` is null, and `later` import()s it: once the libraries it needs have
// been loaded, and not before.
import * as all from "./system";

export type System = typeof all;

/** The second stage, if it's there from the start. */
export const system: System | null = all;
/** The second stage, evaluated. */
export const later = (): Promise<System> => Promise.resolve(all);
