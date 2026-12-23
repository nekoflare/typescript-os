// The compositor (../scene.ts) of this machine's screen, if a GPU has it that
// can be drawn with: a virtio GPU whose host draws (gpu.ts, by ../gpu's and
// ../gfx/virgl's). On the web there's none for now: the screen is a canvas
// there, which its platform draws.
import { fbScreenHeight, fbScreenWidth } from "jsos:intrinsics";
import { followPointer } from "@/display";
import type { DrawnPointer } from "@/display";
import { INVERT, newSurface } from "@/fb";
import type { Surface } from "@/fb";
import { Capabilities } from "@/gfx/virgl/capabilities";
import { VirglDevice } from "@/gfx/virgl/device";
import { gpus, openVirgl } from "@/gpu/client";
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

/** One for the screen, which it has from its first scene on; null if there's no GPU for that, or only one that's a program of the host's. */
export async function createCompositor(
  hooks: CompositorHooks = {},
): Promise<Compositor | null> {
  if (__JSOS_ARCH__ === "web") return null;
  try {
    const gpu = (await gpus()).find((g) => g.kind === "virgl" && g.screen);
    if (gpu === undefined) return null;
    const virgl = await openVirgl(gpu);
    const c = new Capabilities(virgl.capabilities);
    if (c.missing !== null || !c.screens || SOFTWARE.test(c.renderer)) {
      virgl.close();
      return null;
    }
    const device = new VirglDevice(virgl, true);
    const [, most] =
      c.limits.find(([n]) => n === "maxTextureDimension2D") ?? [];
    const compositor = new GpuCompositor(device, device, {
      most,
      size: () => ({ width: fbScreenWidth(), height: fbScreenHeight() }),
      onFrame: hooks.onFrame,
      lost: (why) => {
        followPointer(null);
        hooks.lost?.(why);
      },
    });
    followPointer((p) => compositor.point(p === null ? null : pointer(p)));
    return {
      present: (scene) => compositor.present(scene),
      invalidate: () => compositor.invalidate(),
      release() {
        followPointer(null);
        compositor.release();
      },
    };
  } catch {
    // It went away.
    return null;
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
