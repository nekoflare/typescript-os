// import("/boot/drivers/NAME.sys"), and import() of a module in a DLL that
// isn't loaded yet, in any agent: agent 0 loads the file (loader.ts), and
// says which module it is. Nothing else can be imported by a path: what's in
// the kernel is known when it's built.
import { ask } from "@/hw/link";

/** Where drivers' files are, and the kernel's own DLLs: the only places that code is loaded from. */
export const DRIVERS = "/boot/drivers";
export const SYSTEM32 = "/System32";
/** The folder in DRIVERS for those from outside this repository (sdk.ts): so none has the name of one of the system's own, nor a later one's. */
export const OTHER = "other";
/** What agent 0 is asked: a driver's file's name, for its module's ID; a DLL's, to have it loaded. */
export const LOAD = "library.load";
export const LOAD_DLL = "library.dll";

/** The name of the file in `directory` that `path` is, or "". */
const inside = (directory: string, path: string): string => {
  const name = path.startsWith(`${directory}/`)
    ? path.slice(directory.length + 1)
    : "";
  return name.includes("/") ? "" : name;
};

/** The ID of the module that `specifier` names, or, of a DLL's (its path), `module`, which is in it. */
export async function moduleFor(
  specifier: string,
  module?: string,
): Promise<string> {
  const dll = inside(SYSTEM32, specifier);
  if (module !== undefined && dll !== "") {
    await ask(0, LOAD_DLL, dll);
    return module;
  }
  const name = inside(DRIVERS, specifier);
  if (!/.\.sys$/i.test(name))
    throw new Error(`only ${DRIVERS}/NAME.sys can be imported by its path`);
  return (await ask(0, LOAD, name)) as string;
}
