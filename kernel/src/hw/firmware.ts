// Firmware that a device's driver has to load into it: a file in
// /boot/drivers, next to the driver's own, named by its .inf
// (Firmware=NAME; DriverInfo.firmware). It isn't the system's: the builder
// puts it there ("make firmware"). Agent 0 reads it for the driver's agent
// (loader/loader.ts), and only what that one's .inf names.
import { ask } from "./link";

/** What agent 0 is asked. */
export const FIRMWARE = "firmware";

/** In a driver's agent: the file, whole (16 MiB at most), or null if there's none. Throws if the driver's .inf doesn't name it, or it can't be read. */
export async function firmware(name: string): Promise<Uint8Array | null> {
  return (await ask(0, FIRMWARE, name)) as Uint8Array | null;
}
