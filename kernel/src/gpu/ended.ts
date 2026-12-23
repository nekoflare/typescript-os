// Agent 0: whether GPUs still reach the memory of an agent that ended (the
// POSIX kernel's: its programs' pages, which it gave GPUs itself). The CPU
// has nothing to do with it any more then, but what a GPU was given to draw
// goes on, and may be written there. So that memory is nobody else's before
// the GPU's driver says that all the agent had there has ended (gpu.ts,
// native/gpu.ts), or, where the driver's agent has ended, too, the GPU isn't
// a bus master any more.
import { agentAlive, timeNow } from "jsos:intrinsics";
import { deviceAt } from "@/hw/device";
import { ask } from "@/hw/link";
import { COMMAND_BUS_MASTER, pciCommand } from "@/hw/pci/pci";
import { sleep } from "@/hw/wait";
import { announced } from "./gpu";
import type { GpuInfo } from "./protocol";

/** How often it's looked (ms). */
const LOOK = 5;

/** Nobody drives it any more: whether it's off the bus now, and what it wrote before has arrived. */
function takenOff(path: string): boolean {
  const dev = deviceAt(path);
  if (dev === null) return true; // It was taken away.
  if (dev.pci === null) return false;
  pciCommand(dev.pci, 0, COMMAND_BUS_MASTER);
  // (One that doesn't answer reads as all ones: nobody knows.)
  return (pciCommand(dev.pci, 0) & COMMAND_BUS_MASTER) === 0;
}

async function letGo(
  g: GpuInfo,
  agent: number,
  until: number,
): Promise<string | null> {
  let said: string | null | undefined;
  ask(g.agent, g.kind === "xe" ? "native.ended" : "gpu.ended", agent).then(
    () => (said = null),
    (e: unknown) => (said = e instanceof Error ? e.message : String(e)),
  );
  for (;;) {
    const alive = agentAlive(g.agent);
    if (!alive && takenOff(g.path)) return null;
    if (alive && said !== undefined) return said;
    if (timeNow() >= until)
      return alive ? "its driver doesn't answer" : "it's still on the bus";
    await sleep(LOOK);
  }
}

/** Resolves once no GPU reaches the memory of `agent`, which has ended: with null, or why that isn't known after `ms`. Its memory has to stay taken then. */
export async function gpusLetGo(
  agent: number,
  ms: number,
): Promise<string | null> {
  const until = timeNow() + ms;
  const all = await Promise.all(
    announced.map(async (g) => {
      const why = await letGo(g, agent, until);
      return why === null ? null : `${g.path}: ${why}`;
    }),
  );
  return all.find((why) => why !== null) ?? null;
}
