// What the web's interfaces have in common, that classes of ours don't of
// themselves (Web IDL): their members are listed (for (k in e)), objects say
// what they are ("[object HTMLDivElement]"), a list that's asked for twice
// is the same one, and what there's one of (navigator, screen) has its
// members in its interface. Nothing here is there that isn't ours or the
// engine's: a page that looks for what we haven't got finds nothing.

/** Members that are our own business, not the interface's. */
const OURS = new Set(
  "says to child sibling go place from list rowsIn part made put tell answered records look".split(
    " ",
  ),
);

/** The interfaces there are, by name, for the global object. */
export const interfaces: Record<string, unknown> = {};

type Class = { prototype: object };

/** Makes `c` the interface `name`. */
export function dress(name: string, c: Class): void {
  const p = c.prototype as object | undefined;
  if (p === undefined) return; // (A plain function: Image, Option.)
  if (!Object.hasOwn(p, Symbol.toStringTag))
    Object.defineProperty(p, Symbol.toStringTag, {
      value: name,
      configurable: true,
    });
  for (const k of Object.getOwnPropertyNames(p)) {
    if (k === "constructor" || k.startsWith("_") || OURS.has(k)) continue;
    const d = Object.getOwnPropertyDescriptor(p, k) as PropertyDescriptor;
    if (d.configurable !== true || d.enumerable === true) continue;
    Object.defineProperty(p, k, { ...d, enumerable: true });
  }
  interfaces[name] = c;
}

/** An interface nobody makes objects of by `new`. */
export function interfaceNamed(name: string, base?: Class): any {
  const c = {
    [name]: class {
      constructor() {
        throw new TypeError("Illegal constructor.");
      }
    },
  }[name] as unknown as Class;
  if (base !== undefined) Object.setPrototypeOf(c.prototype, base.prototype);
  dress(name, c);
  return c;
}

/** The one object of interface `name`, whose members are `o`'s. */
export function theOne(name: string, o: object, base?: Class): any {
  const c = interfaceNamed(name, base) as Class;
  for (const k of Object.keys(o)) {
    const d = Object.getOwnPropertyDescriptor(o, k) as PropertyDescriptor;
    const { get, set, value } = d;
    Object.defineProperty(
      c.prototype,
      k,
      typeof value === "function"
        ? { ...d, enumerable: true }
        : {
            get: get ?? (() => value),
            ...(set === undefined ? {} : { set }),
            enumerable: true,
            configurable: true,
          },
    );
  }
  return Object.create(c.prototype);
}

/** Makes getters of `c`'s give the same object each time. */
export function sameObjects(c: Class, names: string): void {
  for (const k of names.split(" ")) {
    const d = Object.getOwnPropertyDescriptor(c.prototype, k);
    const get = d?.get;
    if (d === undefined || get === undefined) continue;
    const had = new WeakMap<object, unknown>();
    Object.defineProperty(c.prototype, k, {
      ...d,
      get(this: object) {
        let v = had.get(this);
        if (v === undefined) had.set(this, (v = get.call(this)));
        return v;
      },
    });
  }
}
