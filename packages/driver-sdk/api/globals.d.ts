// What a driver has besides ECMAScript's globals and tsos:driver, as npm
// packages expect them: tsos-driver build puts in the driver those it uses
// (src/globals.ts). They're no part of the kernel's interface.
declare var console: Record<
  "log" | "info" | "debug" | "warn" | "error",
  (...args: unknown[]) => void
>;
declare function setTimeout<A extends unknown[]>(
  f: (...args: A) => void,
  ms?: number,
  ...args: A
): number;
declare function setInterval<A extends unknown[]>(
  f: (...args: A) => void,
  ms?: number,
  ...args: A
): number;
declare function clearTimeout(id?: number): void;
declare function clearInterval(id?: number): void;
declare function queueMicrotask(f: () => void): void;
