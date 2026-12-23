// What a driver from outside finds in its agent's world: the built-ins that its
// driver interface has (packages/driver-sdk/api/builtins.txt), and no others.
// Whatever else this kernel has, and its own globals (crypto, Worker, ...), is
// taken away before the driver runs. So a driver can't come to need what a later
// kernel may not have; and what a later one has besides isn't there for a file
// that's older, whose `typeof X` goes the way it always went.
//
// The kernel's modules in that agent (what agent.ts imports) run after that, too:
// they use what every interface has, and keep what else they need from before
// (globals.ts). tests/sdkcompat.mjs looks whether they do.

/** What functions have, whoever they are. */
const OF_FUNCTIONS = ["length", "name", "prototype"];

/** The objects that builtins.txt names and no global does. */
function unnamed(name: string): object {
  const of = Object.getPrototypeOf as (o: object) => object;
  switch (name) {
    case "%TypedArray%":
      return of(Uint8Array);
    case "%TypedArray%.prototype":
      return of(Uint8Array.prototype);
    case "%Iterator%.prototype":
      return of(of([].values()));
    case "%Generator%.prototype":
      return of(function* () {}.prototype as object);
    default:
      throw new Error(`what's ${name}?`);
  }
}

/** Takes from `global` and its built-ins all that interface `version` hasn't, by the lines of builtins.txt. */
export function hideOthers(
  global: object,
  lines: readonly string[],
  version: number,
): void {
  const has = new Map<string, Set<string | symbol>>();
  for (const line of lines) {
    const [since, name, ...properties] = line.split(" ");
    if (Number(since) > version) continue;
    let s = has.get(name);
    if (s === undefined) has.set(name, (s = new Set(OF_FUNCTIONS)));
    for (const p of properties)
      s.add(
        p.startsWith("@@")
          ? (Symbol as unknown as Record<string, symbol>)[p.slice(2)]
          : p,
      );
  }
  const keep = (
    o: object,
    which: { has(key: string | symbol): boolean },
  ): void => {
    for (const key of Reflect.ownKeys(o))
      if (!which.has(key)) Reflect.deleteProperty(o, key);
  };
  const globals = global as Record<string, unknown>;
  for (const [name, properties] of has) {
    const [first, second] = name.split(".");
    let o = name.startsWith("%") ? unnamed(name) : globals[first];
    if (second !== undefined && !name.startsWith("%"))
      o = (o as { prototype: unknown }).prototype;
    // (undefined, NaN.)
    if (typeof o === "function" || (typeof o === "object" && o !== null))
      if (o !== global) keep(o, properties);
  }
  keep(global, has);
}
