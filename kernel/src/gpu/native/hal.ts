// @/gfx on a GPU that's drawn with by its own commands (client.ts), an Intel
// Arc's: the device that makes them, and compiles the shaders, is
// @/gfx/xe2/device's, which is loaded when there's a use for it. The
// adapters it gives are gpu/hal.ts's, beside those that take virgl's
// commands; the compositor (@/compositor) has it by openArc(), with the
// screen.
//
// It's asked for by a boot option, gfx=arc, so far. Whatever fails is said in
// the log, and whoever wanted to draw does so with the CPU.
import { bootOption, print } from "jsos:intrinsics";
import type { AdapterDesc, Device } from "@/gfx/device";
import { FORMAT, HalDevice } from "@/gfx/hal";
import type { Reach, Xe2 } from "@/gfx/xe2/device";
import type { GpuInfo } from "../protocol";
import { openNative } from "./client";
import type { NativeClient } from "./client";
import type { Range } from "./protocol";

/** Whether an Arc is to be drawn with natively, and not only by programs. */
export const arcDraws = (): boolean => bootOption("gfx") === "arc";

const idOf = (g: GpuInfo): string => `xe:${g.path}`;

/** The adapter's own words. (There's one card the driver is for.) */
export function describeArc(g: GpuInfo): AdapterDesc {
  const draws = arcDraws();
  return {
    Id: idOf(g),
    Description: "Intel Arc B580 Graphics",
    DriverType: draws ? "HAL" : "NULL",
    Problem: draws
      ? null
      : "Apps draw with it only if the system is started with gfx=arc",
    Vendor: "Intel",
    Architecture: "Xe2 (Battlemage)",
    DeviceId: "e20b",
    Driver: "arc",
    Software: false,
    Format: draws ? FORMAT : null,
    Features: ["timestamp-query"],
    Limits: [["maxTextureDimension2D", 16384]],
  };
}

/** The machine's memory that both reach is the driver's agent's, so that it outlives this one, if the GPU is still at it then: it's given as shared memory, in one stretch. */
function shared(client: NativeClient): Reach {
  const stretches = new Map<number, Uint8Array>();
  const make = client.make.bind(client);
  client.make = async (size, where) => {
    if (where !== "system") return make(size, where);
    const m = await make(size, "shared");
    stretches.set(m.ranges[0].phys, new Uint8Array(m.bytes!, 0, size));
    return m;
  };
  return {
    map([{ phys }]: readonly Range[]) {
      const bytes = stretches.get(phys);
      if (bytes === undefined) throw new Error("memory that isn't shared");
      stretches.delete(phys);
      return bytes;
    },
    unmap() {},
  };
}

/** A device of its own on that GPU: whoever asked destroys it. Throws if there can't be one. */
export async function openArc(g: GpuInfo): Promise<Xe2> {
  const { createDevice } = await import("@/gfx/xe2/device");
  const client = await openNative(g);
  try {
    return await createDevice(client, shared(client));
  } catch (e) {
    client.close();
    throw e;
  }
}

/** Throws, and says why in the log. */
export async function createArcDevice(g: GpuInfo): Promise<Device> {
  const { device } = await openArc(g).catch((e: unknown) => {
    print(`gfx: ${g.path}: ${e}: the CPU draws`);
    throw e;
  });
  const hal = new HalDevice(describeArc(g), device, device);
  return {
    Adapter: hal.Adapter,
    async Present(context, target) {
      try {
        return await hal.Present(context, target);
      } catch (e) {
        // (The GPU's fault, or not: a shader that doesn't compile, too.)
        print(`gfx: ${g.path}: ${e}: the CPU draws`);
        throw e;
      }
    },
    Release: () => hal.Release(),
  };
}
