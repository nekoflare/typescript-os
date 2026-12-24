// The compositor (../scene.ts) of this machine's screen, if a GPU has it that
// can be drawn with: a virtio GPU whose host draws (gpu.ts, by ../gpu's and
// ../gfx/virgl's), or an Intel Arc (by ../gpu/native's and ../gfx/xe2's). On the web there's none for now: the screen is a canvas
// there, which its platform draws.
import { fbScreenHeight, fbScreenWidth } from "jsos:intrinsics";
import { followPointer } from "@/display";
import type { DrawnPointer } from "@/display";
import { INVERT, newSurface } from "@/fb";
import type { Surface } from "@/fb";
import { clearTimeout, performance, setTimeout } from "@/globals";
import { FrameLog } from "@/gfx/frame-log";
import type { GPUDevice, Presenter } from "@/gfx/gpu";
import { messageOf, sayOnce } from "@/gfx/log";
import { Capabilities } from "@/gfx/virgl/capabilities";
import { VirglDevice } from "@/gfx/virgl/device";
import { gpus, openVirgl } from "@/gpu/client";
import { arcDraws, describeArc, openArc } from "@/gpu/native/hal";
import type { GpuInfo } from "@/gpu/protocol";
import type { Compositor, SceneLayer } from "@/scene";
import { GpuCompositor } from "./gpu";
import type { FrameTimes } from "./gpu";

const SOFTWARE = /llvmpipe|softpipe|swrast|swiftshader/i;

export type CompositorHooks = {
  /** It's over, and was released: the GPU is gone, or couldn't do something. Whoever has it composites in memory from now on. */
  lost?(why: string): void;
  /** Told how long each frame took, for measuring. */
  onFrame?(t: FrameTimes): void;
};

/** What it draws with, the biggest texture there can be, and who's told how long frames took and of their end. */
type Opened = {
  device: GPUDevice;
  presenter: Presenter;
  most?: number;
  onFrame?(t: FrameTimes): void;
  over?(): void;
};

/** Throws, and says why, if it can't be drawn with. */
async function openVirtio(g: GpuInfo): Promise<Opened> {
  const virgl = await openVirgl(g);
  const c = new Capabilities(virgl.capabilities);
  const why =
    c.missing !== null
      ? `it doesn't have ${c.missing}`
      : !c.screens
        ? "what it draws can't be shown"
        : SOFTWARE.test(c.renderer)
          ? `it's a program of the host's (${c.renderer})`
          : null;
  if (why !== null) {
    virgl.close();
    throw new Error(why);
  }
  const device = new VirglDevice(virgl, true);
  const [, most] = c.limits.find(([n]) => n === "maxTextureDimension2D") ?? [];
  return { device, presenter: device, most };
}

/** How long a frame may take (ms). A GPU that hangs is reset by its driver before that, and another's work given up for ours. */
const FRAME_MS = 2000;
/** The screen doesn't stand still for longer than that, whatever the GPU does. */
function inTime(p: Presenter, log: FrameLog): Presenter {
  return {
    CreateScreen: (width, height) => p.CreateScreen(width, height),
    Hide: () => p.Hide(),
    Show(encoder, texture, box, times) {
      log.begin(texture.width, texture.height, 1);
      const shown = p.Show(encoder, texture, box, times);
      return new Promise((resolve, reject) => {
        const late = setTimeout(
          () => reject(new Error(`a frame isn't there after ${FRAME_MS} ms`)),
          FRAME_MS,
        );
        shown.then(resolve, reject).finally(() => clearTimeout(late));
      });
    },
  };
}
async function openOurs(g: GpuInfo): Promise<Opened> {
  const { Description, Problem } = describeArc(g);
  if (!arcDraws()) throw new Error(Problem ?? "it isn't drawn with");
  const log = new FrameLog({
    name: `compositor: ${Description}`,
    ...{ before: "scenes", after: "vblank", least: 30 },
  });
  const { device, presenter, times } = await openArc(g, log);
  return {
    ...{ device, presenter: inTime(presenter, log), most: 16384 },
    onFrame({ scenes, gpu, all }) {
      const now = performance.now();
      const cpu = times.given - (now - all);
      log.done({ before: scenes, cpu, gpu, after: now - times.drawn, all });
    },
    over: () => log.end(),
  };
}

/** Why there's none: the screen is composited in memory. */
const none = (why: string): null => {
  sayOnce(`compositor: the CPU composites: ${why}`);
  return null;
};

/** One for the screen, which it has from its first scene on; null if there's no GPU for that, or only one that's a program of the host's: the log says which. */
export async function createCompositor(
  hooks: CompositorHooks = {},
): Promise<Compositor | null> {
  if (__JSOS_ARCH__ === "web") return null;
  let path = "";
  try {
    const all = await gpus();
    const gpu = all.find((g) => g.screen);
    if (gpu === undefined)
      return none(
        all.length === 0
          ? "no driver has a GPU to draw with"
          : "no GPU that can be drawn with has the screen",
      );
    path = `${gpu.path}: `;
    const opened = await (gpu.kind === "virgl" ? openVirtio : openOurs)(gpu);
    const { device, presenter, most, onFrame, over } = opened;
    const compositor = new GpuCompositor(device, presenter, {
      most,
      size: () => ({ width: fbScreenWidth(), height: fbScreenHeight() }),
      ...((onFrame ?? hooks.onFrame) && {
        onFrame(t) {
          onFrame?.(t);
          hooks.onFrame?.(t);
        },
      }),
      lost: (why) => {
        over?.();
        followPointer(null);
        hooks.lost?.(why);
      },
    });
    followPointer((p) => compositor.point(p === null ? null : pointer(p)));
    return {
      present: (scene) => compositor.present(scene),
      invalidate: () => compositor.invalidate(),
      release() {
        over?.();
        followPointer(null);
        compositor.release();
      },
    };
  } catch (e) {
    // (It went away, perhaps.)
    return none(`${path}${messageOf(e)}`);
  }
}

// ---------------------------------------------------------------- the pointer

const KEY = {};
/** What the images are drawn as: those that have pixels that invert can't be as they are. */
const drawn = new WeakMap<Uint32Array, Surface>();

/** The pointer as a layer. */
function pointer({ cursor, x, y }: DrawnPointer): SceneLayer {
  let surface = drawn.get(cursor.pixels);
  if (surface === undefined) {
    surface = outlined(cursor);
    drawn.set(cursor.pixels, surface);
  }
  // (It has a pixel more on each side.)
  const [left, top] = [x - cursor.hotX - 1, y - cursor.hotY - 1];
  const rect = { x: left, y: top, w: surface.width, h: surface.height };
  return {
    ...{ key: KEY, surface, rect, box: rect, damage: [] },
    ...{ opaque: false, glass: null, opacity: 1, motion: null },
  };
}

/** A cursor with a pixel more around it: those of its that invert what's below are black, with white around them. */
function outlined(c: Surface): Surface {
  const s = newSurface(c.width + 2, c.height + 2);
  const at = (x: number, y: number): number =>
    x < 0 || y < 0 || x >= c.width || y >= c.height
      ? 0
      : c.pixels[y * c.width + x];
  const inverts = (x: number, y: number): boolean => at(x, y) === INVERT;
  for (let y = -1; y <= c.height; y++)
    for (let x = -1; x <= c.width; x++) {
      let p = at(x, y);
      if (inverts(x, y)) p = 0xff000000;
      else if (p === 0)
        for (let i = -1; i <= 1; i++)
          for (let j = -1; j <= 1; j++)
            if (inverts(x + i, y + j)) p = 0xffffffff;
      s.pixels[(y + 1) * s.width + x + 1] = p;
    }
  return s;
}
