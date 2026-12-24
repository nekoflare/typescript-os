// Work that's done a step at a time. A big shader takes long enough to compile
// for whoever waits for it to notice: so the compiler stops after each of its
// parts, and an agent can see to what else there is before it goes on. A step
// leaves nothing half done but what's its own compilation's: several may be on
// their way at once.
export type Steps<T> = Generator<undefined, T>;

/** All of them, one after the other. */
export function atOnce<T>(steps: Steps<T>): T {
  for (;;) {
    const { done, value } = steps.next();
    if (done === true) return value;
  }
}
