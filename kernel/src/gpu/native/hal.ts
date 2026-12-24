// @/gfx on a GPU that's drawn with by its own commands (client.ts), an Intel
// Arc's: the device that makes them, and compiles the shaders, is
// @/gfx/xe2/device's, which is loaded when there's a use for it. The
// adapters it gives are gpu/hal.ts's, beside those that take virgl's
// commands; the compositor (@/compositor) has it by openArc(), with the
// screen.
//
// It's asked for by a boot option, gfx=arc, so far. Whatever fails is said in
// the log (whoever wanted to draw does so with the CPU), and so is how long
// frames take (@/gfx/frame-log).
import { bootOption } from "jsos:intrinsics";
import type { AdapterDesc, Device } from "@/gfx/device";
import { FrameLog } from "@/gfx/frame-log";
import { FORMAT, HalDevice, SAMPLES } from "@/gfx/hal";
import { drawer, messageOf } from "@/gfx/log";
import type { Compile, DeviceOptions, Reach, Xe2 } from "@/gfx/xe2/device";
import { performance } from "@/globals";
import type { GpuInfo } from "../protocol";
import { openNative } from "./client";
import type { NativeClient } from "./client";
import { RENDER } from "./protocol";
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
    DeviceId: "8086 E20B",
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

/** When the GPU was given the last batch that draws, and when that was drawn. (Those that copy are the blitter's.) */
export type Times = { given: number; drawn: number };
function timed(client: NativeClient): Times {
  const times = { given: 0, drawn: 0 };
  const drawing = new Set<number>();
  const queue = client.queue.bind(client);
  client.queue = (space, kind, o) => {
    const n = queue(space, kind, o);
    if (kind === RENDER) drawing.add(n);
    return n;
  };
  const run = client.run.bind(client);
  client.run = (queue, batch, waits, done) => {
    if (!drawing.has(queue)) return run(queue, batch, waits, done);
    times.given = performance.now();
    return run(queue, batch, waits, (error) => {
      times.drawn = performance.now();
      done(error);
    });
  };
  return times;
}

/** A device of its own on that GPU: whoever asked destroys it. Throws if there can't be one. */
export async function openArc(
  g: GpuInfo,
  log: FrameLog | null = null,
): Promise<Xe2 & { times: Times }> {
  const { compiling, createDevice } = await import("@/gfx/xe2/device");
  // (gfx.tiles=off is the way back from pictures in tiles, until the card has
  // shown some: DeviceOptions.)
  const options: DeviceOptions = { tiles: bootOption("gfx.tiles") !== "off" };
  const compiled = compiling(options);
  const compile = function* (
    ...[code, entryPoint, samples]: Parameters<Compile>
  ): ReturnType<typeof compiled> {
    log?.compile(entryPoint);
    const steps = compiled(code, entryPoint, samples);
    // (What the agent does between two steps isn't the compiler's.)
    let took = 0;
    try {
      for (;;) {
        const start = performance.now();
        const { done, value } = steps.next();
        took += performance.now() - start;
        if (done === true) {
          log?.compiled(entryPoint, took, value.code.byteLength);
          return value;
        }
        yield;
      }
    } catch (e) {
      throw new Error(`the shader ${entryPoint}: ${messageOf(e)}`);
    }
  };
  const client = await openNative(g);
  const times = timed(client);
  try {
    const reach = shared(client);
    return { ...(await createDevice(client, reach, options, compile)), times };
  } catch (e) {
    client.close();
    throw e;
  }
}

/** Throws if there can't be one. */
export async function createArcDevice(g: GpuInfo): Promise<Device> {
  const desc = describeArc(g);
  const log = new FrameLog({
    name: `gfx: ${drawer()}: ${desc.Description}`,
    before: "app",
    after: "reading back",
  });
  const { device, times } = await openArc(g, log).catch((e: unknown) => {
    throw new Error(`${desc.Description} (${desc.Id}): ${messageOf(e)}`);
  });
  let hal: HalDevice;
  try {
    hal = new HalDevice(desc, device, device);
  } catch (e) {
    device.destroy();
    throw e;
  }
  return {
    Adapter: desc,
    async Present(context, target, took) {
      const start = performance.now();
      log.begin(target.width, target.height, SAMPLES);
      try {
        const r = await hal.Present(context, target);
        const now = performance.now();
        log.done({
          ...{ before: took ?? null, cpu: times.given - start },
          ...{ gpu: r.GpuTime, after: now - times.drawn, all: now - start },
        });
        return r;
      } catch (e) {
        // (The GPU's fault, or not: a shader that doesn't compile, too.)
        log.end();
        throw e;
      }
    },
    Release() {
      log.end();
      hal.Release();
    },
  };
}
