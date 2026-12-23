// The bridges above a PCI function, for its driver: a function's reads and
// writes of memory (and its MSIs) only get through if each bridge above it
// may be a bus master, too, which the firmware may have left off.
// (Drivers' agents have their function alone: agent 0 has the bridges, and
// answers in hw/agent.ts.)
import type { Device } from "../device";
import { ask } from "../link";

/** What agent 0 is asked: a device's path, and whether they're to be bus masters. */
export const BRIDGES = "pci.bridges";

/** A bridge ("0000:0b:01.0") and its command register, before and after. */
export type BridgeCommand = { address: string; before: number; after: number };

const asked = async (dev: Device, master: boolean): Promise<BridgeCommand[]> =>
  (await ask(0, BRIDGES, dev.path(), master)) as BridgeCommand[];

/** In a driver's agent: the bridges above `dev`, from the root on; only read. */
export const bridgesAbove = (dev: Device): Promise<BridgeCommand[]> =>
  asked(dev, false);

/** Bus mastering on, in each of them (they go on with it: others may be below them). */
export const busMasterAbove = (dev: Device): Promise<BridgeCommand[]> =>
  asked(dev, true);
