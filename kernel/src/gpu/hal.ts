// The HAL of @/gfx (gfx/device.ts) natively: the GPUs whose drivers take
// virgl's commands (gpu.ts). Apps' drawing is made into those by
// gfx/virgl/; programs' comes in them (posix/gpu.ts). An adapter's Id is
// "virgl:" and its device's place in the tree.
import type { Hal } from "@/gfx/device";
import { createVirglHal } from "@/gfx/virgl/hal";
import { GpuRenderer } from "@/posix/gpu";
import { GpuClient, gpus, openVirgl } from "./client";

let hal: Hal | null = null;
/** (An Arc is there for programs only: native/.) */
const drawable = async () => (await gpus()).filter((g) => g.kind === "virgl");
/** (Made when it's asked for: on the web nobody does, and none of it is there.) */
export const nativeHal = (): Hal =>
  (hal ??= {
    ...createVirglHal(async () =>
      (await drawable()).map((g) => ({ Id: g.path, open: () => openVirgl(g) })),
    ),
    async CreateRenderer(id, log, arrived) {
      const g = (await drawable()).find((x) => id === `virgl:${x.path}`);
      if (g === undefined) throw new Error(`no adapter ${id}`);
      return new GpuRenderer(await GpuClient.open(g), g.pci, log, arrived);
    },
  });
