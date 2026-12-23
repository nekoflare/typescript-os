import { BUILTINS } from "./builtins";

/** The constructors that no global names, or what has the prototype as theirs does. */
const unnamed: Record<string, object> = {
  "%TypedArray%": Object.getPrototypeOf(Uint8Array),
  "%Iterator%": {
    prototype: Object.getPrototypeOf(Object.getPrototypeOf([].values())),
  },
  "%Generator%": {
    prototype: Object.getPrototypeOf(function* () {}.prototype),
  },
};

/** What this kernel hasn't of the built-ins that the interface has (packages/driver-sdk/api/builtins.txt, whose lines the build puts here). */
export function missing(): string[] {
  const out: string[] = [];
  const global = globalThis as unknown as Record<string, object | undefined>;
  for (const line of BUILTINS) {
    const [, name, ...properties] = line.split(" ");
    const [constructor, prototype] = name.split(".");
    let of: any = constructor.startsWith("%")
      ? unnamed[constructor]
      : global[constructor];
    if (!(constructor in global) && of === undefined) {
      out.push(name);
      continue;
    }
    if (prototype !== undefined) of = of.prototype;
    for (const p of properties) {
      const key = p.startsWith("@@")
        ? (Symbol as unknown as Record<string, symbol>)[p.slice(2)]
        : p;
      if (!(key in of)) out.push(`${name}.${p}`);
    }
  }
  return out;
}
