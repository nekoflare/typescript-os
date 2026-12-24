// The HAL of @/gfx (../device.ts) on GPUs that are told by virgl's commands:
// what they are, by all that they say of themselves, and the device that
// draws with one (../hal.ts, on device.ts). Which GPUs there are, and how one
// is opened, is said by who makes it.
import type { Virgl } from "@/gpu/virgl";
import type { AdapterDesc, Hal } from "../device";
import { parseRenderer } from "../gpu-name";
import { FORMAT, HalDevice } from "../hal";
import { Capabilities } from "./capabilities";
import { VirglDevice } from "./device";

/** A GPU; `Id` tells it from the others. */
export type VirglGpu = {
  Id: string;
  /** Each time a context of its own, which whoever asked closes. */
  open(): Promise<Virgl>;
};

/** Vendors as OpenGL's names begin with them. */
const VENDORS = /^(AMD|Apple|ARM|Intel|NVIDIA|Qualcomm)\b/i;

const idOf = (g: VirglGpu): string => `virgl:${g.Id}`;

function describe(Id: string, bytes: Uint8Array): AdapterDesc {
  const c = new Capabilities(bytes);
  // (A host that's itself a guest draws by virgl, too.)
  const text = c.renderer.replace(/^virgl \((.*)\)$/, "$1");
  const { name, chip, deviceId } = parseRenderer(text);
  const { missing } = c;
  return {
    Id,
    Description: name || "virgl adapter",
    DriverType: missing === null ? "HAL" : "NULL",
    Problem: missing === null ? null : `It doesn't have ${missing}`,
    Vendor: VENDORS.exec(name)?.[1] ?? null,
    Architecture: chip,
    DeviceId: deviceId,
    Driver: /^Mesa\b/.test(text) ? "virgl, by Mesa" : "virgl",
    Software: /llvmpipe|softpipe|swrast|swiftshader/i.test(text),
    Format: missing === null ? FORMAT : null,
    Features: c.times ? ["timestamp-query"] : [],
    Limits: c.limits,
  };
}

/** `gpus`: those there are, the best first. (POSIX programs' OpenGL has commands of its own: posix/gpu.ts.) */
export function createVirglHal(
  gpus: () => Promise<VirglGpu[]>,
): Pick<Hal, "EnumAdapters" | "CreateDevice"> {
  /** What each said: it's always the same. */
  const known = new Map<string, AdapterDesc>();
  const ask = async (g: VirglGpu): Promise<AdapterDesc | null> => {
    const id = idOf(g);
    let d = known.get(id) ?? null;
    if (d !== null) return d;
    try {
      const virgl = await g.open();
      d = describe(id, virgl.capabilities);
      virgl.close();
      known.set(id, d);
    } catch {
      // It went away.
    }
    return d;
  };
  return {
    async EnumAdapters() {
      const all: AdapterDesc[] = [];
      for (const g of await gpus()) {
        const d = await ask(g);
        if (d !== null) all.push(d);
      }
      // (Those that can be drawn with before those that can't.)
      const usable = (d: AdapterDesc): boolean => d.DriverType === "HAL";
      return [...all.filter(usable), ...all.filter((d) => !usable(d))];
    },
    async CreateDevice(id) {
      let why = `virgl: no adapter ${id ?? "to draw with"}`;
      for (const g of await gpus()) {
        if (id !== undefined && idOf(g) !== id) continue;
        const virgl = await g.open();
        const desc = describe(idOf(g), virgl.capabilities);
        known.set(desc.Id, desc);
        if (desc.DriverType === "HAL")
          try {
            const device = new VirglDevice(virgl);
            return new HalDevice(desc, device, device);
          } catch (e) {
            virgl.close();
            throw e;
          }
        virgl.close();
        why = `${desc.Description} (${desc.Id}): ${desc.Problem}`;
        if (id !== undefined) break;
      }
      throw new Error(why);
    },
  };
}
