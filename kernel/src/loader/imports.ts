// import("/boot/drivers/NAME.sys"), in any agent: agent 0 loads the file
// (loader.ts), and says which module it is. Nothing else can be imported by
// a path: what's in the kernel is known when it's built.
import { ask } from "@/hw/link";

/** Where drivers' files are, the only place that code is loaded from. */
export const DRIVERS = "/boot/drivers";
/** What agent 0 is asked: a file's name there, for its module's ID. */
export const LOAD = "library.load";

/** The ID of the module that `specifier` names. */
export async function moduleFor(specifier: string): Promise<string> {
  const name = specifier.startsWith(`${DRIVERS}/`)
    ? specifier.slice(DRIVERS.length + 1)
    : "";
  if (!/^[^/]+\.sys$/i.test(name))
    throw new Error(`only ${DRIVERS}/NAME.sys can be imported by its path`);
  return (await ask(0, LOAD, name)) as string;
}
