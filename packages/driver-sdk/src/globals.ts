// The globals that npm packages expect besides ECMAScript's, written on
// tsos:driver: build.ts has esbuild put in a driver those that it uses.
import { log, timer } from "tsos:driver";

const text = (args: unknown[]): string =>
  args
    .map((a) => (a instanceof Error ? `${a.name}: ${a.message}` : String(a)))
    .join(" ");
const line = (...args: unknown[]): void => log(text(args));
const console_ = {
  log: line,
  info: line,
  debug: line,
  warn: line,
  error: line,
};
export { console_ as console };

type Callback = (...args: unknown[]) => void;
const timers = new Map<number, { cancel: () => void }>();
let last = 0;

export function setTimeout(f: Callback, ms = 0, ...args: unknown[]): number {
  const id = ++last;
  const t = timer(Math.max(0, Number(ms) || 0), () => {
    timers.delete(id);
    f(...args);
  });
  timers.set(id, t);
  return id;
}
export function setInterval(f: Callback, ms = 0, ...args: unknown[]): number {
  const id = ++last;
  const every = Math.max(1, Number(ms) || 0);
  const next = (): void => {
    timers.set(
      id,
      timer(every, () => {
        next();
        f(...args);
      }),
    );
  };
  next();
  return id;
}
export function clearTimeout(id?: number): void {
  if (id === undefined) return;
  timers.get(id)?.cancel();
  timers.delete(id);
}
export const clearInterval = clearTimeout;
/** (A throw is a rejection that nobody handles, which the log has.) */
export function queueMicrotask(f: () => void): void {
  void Promise.resolve().then(() => {
    f();
  });
}
