// What a driver from outside gives tsos:driver, checked (v1.ts): each option
// is read once, has the type it's to have, and one that isn't known is refused,
// so that a later interface can give its name a meaning. What's wrong is a
// TypeError or a RangeError, which says where: "addNetwork: mac is 6 bytes".

/** An error's text, whatever was thrown. */
export function describe(e: unknown): string {
  try {
    return e instanceof Error ? `${e.name}: ${e.message}` : String(e);
  } catch {
    return "something that has no text";
  }
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null;

/** What's given as `what`'s options, of which there are those `known`: a copy of them. (Methods are called with `this` as they were given.) */
export function options<K extends string>(
  what: string,
  given: unknown,
  known: readonly K[],
): Record<K, unknown> {
  if (!isObject(given)) throw new TypeError(`${what}: its options aren't one`);
  for (const name of Object.keys(given))
    if (!known.includes(name as K))
      throw new TypeError(`${what}: unknown option "${name}"`);
  const out = {} as Record<K, unknown>;
  for (const name of known) {
    const v = given[name];
    out[name] =
      typeof v === "function"
        ? (...args: unknown[]) => Reflect.apply(v, given, args)
        : v;
  }
  return out;
}

/** A whole number from `min` to `max`. */
export function whole(
  what: string,
  v: unknown,
  min: number,
  max: number,
): number {
  if (typeof v !== "number") throw new TypeError(`${what} is a number`);
  if (!Number.isInteger(v) || v < min || v > max)
    throw new RangeError(
      `${what} is a whole number from ${min} to ${max}, not ${v}`,
    );
  return v;
}

export function finite(what: string, v: unknown): number {
  if (typeof v !== "number") throw new TypeError(`${what} is a number`);
  if (!Number.isFinite(v)) throw new RangeError(`${what} is ${v}`);
  return v;
}

export function text(what: string, v: unknown): string {
  if (typeof v !== "string" || v === "")
    throw new TypeError(`${what} is a text`);
  return v;
}

export function oneOf<T extends string>(
  what: string,
  v: unknown,
  these: readonly T[],
): T {
  if (!these.includes(v as T))
    throw new TypeError(
      `${what} is ${these.map((t) => `"${t}"`).join(", ")}, not ${String(v)}`,
    );
  return v as T;
}

export function list(what: string, v: unknown): readonly unknown[] {
  if (!Array.isArray(v)) throw new TypeError(`${what} is an array`);
  return [...(v as unknown[])];
}

type Callable = (...args: never[]) => unknown;
/** A function; what it's to be given and give is its type's to say. */
export function callback<F extends Callable>(what: string, v: unknown): F {
  if (typeof v !== "function") throw new TypeError(`${what} is a function`);
  return v as F;
}

export function bytes(what: string, v: unknown): Uint8Array {
  if (!(v instanceof Uint8Array))
    throw new TypeError(`${what} is a Uint8Array`);
  return v;
}
