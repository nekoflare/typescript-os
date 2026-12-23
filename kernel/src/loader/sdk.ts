// Drivers from outside this repository, made with the driver SDK
// (packages/driver-sdk/): two files as the others are, but in a folder of their
// own (/boot/drivers/other), so that they may have the names of the system's
// own, and not for one kernel: their .inf says Interface= and a number, and their code has
// of the kernel only what that interface has, which every later kernel has too
// (runtime/src/sdk.c, hw/sdk/v1.ts). loader.ts reads the files; here is what's
// different of these: their linking, and that their agent starts with a module
// of the kernel's own (hw/sdk/agent.ts), which is told what to run.
//
// What's checked is whether the file fits this kernel, not whether it's to be
// trusted: a driver's code can do all that the kernel's can.
import { sdkRegister, sdkSymbol } from "jsos:intrinsics";
import { Worker } from "@/globals";
import { agentHaving, agentOnItsOwn } from "@/hw/agent";
import type { FileDriver } from "@/hw/agent";
import { deviceAt } from "@/hw/device";
import type { DriverSource } from "@/hw/device";
import { handle, tell } from "@/hw/link";
import { LibraryError, linkDriver } from "./elf";
import type { DriverKernel, LinkedDriver } from "./elf";
import type { InfDriver } from "./inf";
import { NAMES } from "./sdk-names";

/** Links such a driver's file for the room there is; its .inf says it's made for interface `made`. */
export function linkOutside(
  file: Uint8Array,
  room: Omit<DriverKernel, "find" | "names">,
  made: number,
): LinkedDriver {
  if (__JSOS_ARCH__ !== "x86_64")
    throw new LibraryError("only x86-64 has drivers that are files");
  const lib = linkDriver(file, {
    ...room,
    find: (name) => sdkSymbol(name) ?? null,
    names: NAMES,
  });
  if (lib.interface !== made)
    throw new LibraryError(
      `made for driver interface ${lib.interface}, not ${made}, as its .inf says`,
    );
  return lib;
}

/** Such a file that's in its place, for every agent. */
export function registerOutside(name: string, lib: LinkedDriver): void {
  if (__JSOS_ARCH__ !== "x86_64") return;
  const { data, dataSize, size, offset } = lib.tls;
  const where = Float64Array.of(data, dataSize, size, offset);
  if (!sdkRegister(name, where, lib.record))
    throw new LibraryError("there are too many drivers");
}

/** Where its code is, for the log: what an address of a crash is an address of. */
export function whereIs(lib: LinkedDriver): string {
  const [text] = lib.segments;
  const at = (text.address + 2 ** 32).toString(16);
  return `at 0xffffffff${at}, ${text.bytes.length} bytes of code`;
}

/** Starts the agent of the driver `name` in `file`. */
export function spawnOutside(
  file: string,
  name: string,
  version: number,
): Worker {
  const w = new Worker(new URL("../hw/sdk/agent.ts", import.meta.url), {
    name,
    driver: true,
  });
  // (Messages are read in order: before it's asked to probe anything.)
  tell(w.agent, "sdk.start", file, name, version);
  return w;
}

/** Those of USB devices, by their files: `start` loads the file and starts the agent, and gives its number. */
const usb = new Map<
  string,
  { start: () => Promise<number>; hangs: () => void }
>();

/** What the agent of USB's controllers is told of a driver of such devices, whose agent asks for it (hw/sdk/usbhost.ts) when it first finds one; `load` loads the file. */
export function outsideForUsb(
  d: InfDriver,
  path: string,
  from: DriverSource,
  load: () => Promise<void>,
): FileDriver {
  const { name, matches, file } = d;
  const { start, hangs } = agentOnItsOwn(name, () =>
    spawnOutside(file, name, d.interface!),
  );
  usb.set(from.file, { start: () => load().then(start), hangs });
  return { name, matches, path, from };
}
handle("sdk.usb", (_from, file: string) => {
  const d = usb.get(file);
  if (d === undefined) throw new Error(`there's no driver in ${file}`);
  return d.start();
});
handle("sdk.usb.hangs", (_from, file: string) => usb.get(file)?.hangs());

// What's wrong with a device after its driver took it (null: nothing any more).
handle("device.problem", (from, path: string, why: string | null) => {
  const dev = deviceAt(path);
  if (dev !== null && agentHaving(dev) === from) dev.problem = why;
});
