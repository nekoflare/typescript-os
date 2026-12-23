// What a driver gives defineDriver or defineUsbDriver, checked: in its agent, as
// it runs (v1.ts), and by the SDK as it's built (packages/driver-sdk/src/build.ts),
// so that what no kernel takes isn't built. (What a match says in numbers is the
// .inf's, which only the build sees.)
import { callback, list, oneOf, options, text } from "./check";

const KINDS = {
  defineDriver: {
    classes: ["Net", "Media", "System"],
    match: ["vendor", "device", "classCode", "subclass", "progIf", "name"],
  },
  defineUsbDriver: {
    classes: ["Net", "Ports", "System"],
    match: ["vendor", "product", "class", "subclass", "protocol", "name"],
  },
} as const;

type Callable = (...args: never[]) => unknown;

/** The name and `start` of what's given to `what`; a TypeError or a RangeError for one that isn't right. */
export function defined<S extends Callable>(
  what: keyof typeof KINDS,
  given: unknown,
): { name: string; start: S } {
  const o = options(what, given, [
    "name",
    "title",
    "manufacturer",
    "class",
    "matches",
    "start",
  ]);
  const name = text(`${what}: name`, o.name);
  if (!/^[a-z0-9-]{1,32}$/.test(name))
    throw new RangeError(
      `${what}: name is a-z, 0-9 and -, at most 32, not ${name}`,
    );
  text(`${what}: title`, o.title);
  text(`${what}: manufacturer`, o.manufacturer);
  oneOf(`${what}: class`, o.class, KINDS[what].classes);
  const matches = list(`${what}: matches`, o.matches);
  if (!matches.length) throw new RangeError(`${what}: it matches nothing`);
  for (const m of matches) options(`${what}: a match`, m, KINDS[what].match);
  return { name, start: callback<S>(`${what}: start`, o.start) };
}
