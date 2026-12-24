// What draws, by Direct3D's names: a Device, of an adapter. There are two
// kinds. The HAL's (the hardware abstraction layer) are the machine's GPUs,
// where something reaches them: on the web, WebGPU does
// (platform/web/webgpu.ts, which the platform gives as `graphicsHal`), and
// natively a driver that takes virgl's commands (@/gpu/hal). The
// HEL's (the hardware emulation layer, hel.ts) is a software rasterizer, and
// is always there. Apps that draw with @/gfx run on every system: which
// device they get is only a matter of speed.
import type { Renderer } from "@/posix/renderer";
import type { Surface } from "@/fb";
import type { DeviceContext } from "./context";
import { nativeHal } from "@/gpu/hal";
import { HEL, HelDevice } from "./hel";
import { cpuDraws, drawer, messageOf, sayOnce } from "./log";

/** An adapter: something that draws, or a graphics card that can't be drawn with, and what it says of itself (null: it doesn't say). */
export type AdapterDesc = {
  /** Which it is, for CreateDevice. */
  Id: string;
  Description: string;
  /** NULL: nothing here draws with it, for the reason in `Problem`. (The HEL's is why it draws, where a GPU was to.) */
  DriverType: "HAL" | "HEL" | "NULL";
  Problem: string | null;
  Vendor: string | null;
  /** The chip, or its family. */
  Architecture: string | null;
  DeviceId: string | null;
  Driver: string | null;
  /** The CPU does the work (a HAL's may be such, too). */
  Software: boolean;
  /** The pixels it draws. */
  Format: string | null;
  /** WebGPU's names of what it can do besides what all can, and of its limits. */
  Features: string[];
  Limits: [string, number][];
};

/** How long a frame took the GPU (ms), if it says. */
export type PresentResult = { GpuTime: number | null };

export interface Device {
  readonly Adapter: AdapterDesc;
  /**
   * Draws what a context recorded onto a surface of its size: it's there
   * when the promise is kept. One at a time. What the context didn't Clear
   * is drawn onto the frame before, if that was for the same surface (for
   * another, all is black). If the promise is broken the device is lost, and
   * of no more use (a GPU that went away). `took`: how long the context took
   * to record (ms), for the log.
   */
  Present(
    context: DeviceContext,
    target: Surface,
    took?: number,
  ): Promise<PresentResult>;
  Release(): void;
}

/** What the platform gives where a GPU can be reached. */
export type Hal = {
  /** The best first; those that can't be drawn with too. */
  EnumAdapters(): Promise<AdapterDesc[]>;
  /** Of the best there is, if `id` is undefined. */
  CreateDevice(id: string | undefined): Promise<Device>;
  /** What POSIX programs' OpenGL is drawn by (posix/drm.ts); `arrived` is called when what one waits for is done, between the agent's turns. */
  CreateRenderer(
    id: string,
    log: (line: string) => void,
    arrived: () => void,
  ): Promise<Renderer>;
};

const hal = (): Hal | undefined =>
  __JSOS_ARCH__ === "web"
    ? (globalThis as { graphicsHal?: Hal }).graphicsHal
    : nativeHal();

/** What there is to draw with, the best first and the HEL last. */
/** For the POSIX agent; null if there's none to be had. */
export async function CreateRenderer(
  a: AdapterDesc,
  log: (line: string) => void,
  arrived: () => void,
): Promise<Renderer | null> {
  try {
    return (await hal()?.CreateRenderer(a.Id, log, arrived)) ?? null;
  } catch (e) {
    log(`${a.Description}: ${e}`);
    return null;
  }
}

export async function EnumAdapters(): Promise<AdapterDesc[]> {
  let found: AdapterDesc[] = [];
  try {
    found = (await hal()?.EnumAdapters()) ?? [];
  } catch (e) {
    // (A browser that has WebGPU's names and fails at them: as if it hadn't.)
    sayOnce(
      `gfx: ${drawer()}: what GPUs there are can't be told: ${messageOf(e)}`,
    );
  }
  return [...found, HEL];
}

/** A device of adapter `id`, or of the best there is; where that one can't be had, the HEL's, and the log says why. */
export async function CreateDevice(id?: string): Promise<Device> {
  const h = hal();
  if (id === HEL.Id) return new HelDevice();
  let why = "nothing here reaches a GPU";
  if (h !== undefined)
    try {
      return telling(await h.CreateDevice(id));
    } catch (e) {
      // Not there any more, or not one to draw with.
      why = messageOf(e);
    }
  cpuDraws(null, why);
  return new HelDevice(why);
}
/** The device, whose end the log hears of. */
function telling(d: Device): Device {
  const { Adapter } = d;
  let released = false;
  return {
    Adapter,
    async Present(context, target, took) {
      try {
        return await d.Present(context, target, took);
      } catch (e) {
        if (!released) cpuDraws(Adapter, messageOf(e));
        throw e;
      }
    },
    Release() {
      released = true;
      d.Release();
    },
  };
}
