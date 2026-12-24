// The HAL of @/gfx (gfx/device.ts) natively: the GPUs whose drivers take
// virgl's commands (gpu.ts), and those drawn with by their own (native/).
// Apps' drawing is made into the first's by gfx/virgl/, and into the
// second's by gfx/xe2/; programs' comes in them (posix/gpu.ts, posix/drm/).
// An adapter's Id is "virgl:" or "xe:" and its device's place in the tree.
import type { Hal } from "@/gfx/device";
import { createVirglHal } from "@/gfx/virgl/hal";
import { GpuRenderer } from "@/posix/gpu";
import { GpuClient, gpus, openVirgl } from "./client";
import { arcDraws, createArcDevice, describeArc } from "./native/hal";

let hal: Hal | null = null;
const of = async (kind: "virgl" | "xe") =>
  (await gpus()).filter((g) => g.kind === kind);
/** (Made when it's asked for: on the web nobody does, and none of it is there.) */
export function nativeHal(): Hal {
  if (hal !== null) return hal;
  const virgl = createVirglHal(async () =>
    (await of("virgl")).map((g) => ({ Id: g.path, open: () => openVirgl(g) })),
  );
  return (hal = {
    async EnumAdapters() {
      const arcs = (await of("xe")).map(describeArc);
      const others = await virgl.EnumAdapters();
      // (Those that can be drawn with before those that can't.)
      return arcDraws() ? [...arcs, ...others] : [...others, ...arcs];
    },
    async CreateDevice(id) {
      const arcs = await of("xe");
      if (arcDraws())
        for (const g of arcs)
          if (id === undefined || id === describeArc(g).Id)
            return createArcDevice(g);
      if ((await of("virgl")).length > 0) return virgl.CreateDevice(id);
      const [card] = arcs.map(describeArc);
      throw new Error(
        id !== undefined && card?.Id !== id
          ? `there's no GPU ${id} (any more)`
          : (card?.Problem ?? "no driver has a GPU to draw with"),
      );
    },
    async CreateRenderer(id, log, arrived) {
      const g = (await of("virgl")).find((x) => id === `virgl:${x.path}`);
      if (g === undefined) throw new Error(`no adapter ${id}`);
      return new GpuRenderer(await GpuClient.open(g), g.pci, log, arrived);
    },
  });
}
