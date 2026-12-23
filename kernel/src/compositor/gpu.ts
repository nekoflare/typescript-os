// The compositor (../scene.ts) on a GPU: a texture of each layer, and what
// Windows 7's Desktop Window Manager does with them. What it draws with is
// the part of WebGPU that ../gfx/gpu.ts has, and how it gets to the screen
// is a Presenter's: natively a virtio GPU's (../gfx/virgl/device.ts).
//
// A frame is put together in a picture of its own, the lowest layer first
// (plan.ts says which, and where), and then copied to one of two that take
// turns on the screen: so none is shown half drawn. Each of those lacks what
// changed since it was drawn, and only that is drawn, a rectangle after
// another; with nothing changed nothing is done at all.
//
// Glass needs what's behind it, so before a layer that has some, what's been
// put together so far is blurred, there: averaged into cells, which are
// blurred along rows and columns.
//
// Nothing here waits. One frame is on its way at a time; scenes that come
// meanwhile have their pixels copied and what they change remembered, and
// the last of them is the next frame. (There are as many scenes a second at
// most as the display shows, as react-fb has it.)
import { streakAt } from "@/glass";
import type { Rect } from "@/gfx/context";
import { GPUBufferUsage, GPUShaderStage, GPUTextureUsage } from "@/gfx/gpu";
import type {
  GPUBindGroup,
  GPUBindGroupLayout,
  GPUBuffer,
  GPUCommandEncoder,
  GPUDevice,
  GPUQuerySet,
  GPURenderPassEncoder,
  GPURenderPipeline,
  GPUSampler,
  GPUTexture,
  GPUTextureFormat,
  Presenter,
} from "@/gfx/gpu";
import { frameDue, frameTime } from "@/framerate";
import { performance, setTimeout } from "@/globals";
import type { Compositor, Scene, SceneLayer } from "@/scene";
import { TAPS_MAX, changes, place, plan, Region } from "./plan";
import type { Blur, Cells, Placed, Step, View } from "./plan";
import { SHADERS } from "./shaders";

const PIXELS: GPUTextureFormat = "bgra8unorm";
/** Cells have more bits: a tint and a blur of few of them would be seen as steps. */
const CELLS: GPUTextureFormat = "rgba16float";
/** Bytes between two draws' constants. */
const SLOT = 256;
/** How many places the streaks' brightness is known at. */
const STREAKS = 2048;
/** The most samples a side for a pixel of a layer that's made smaller. */
const SAMPLES_MAX = 6;
/** Cells this big are averaged of those that have 4 pixels a side. */
const FIRST = 4;
/** Textures' sides are multiples of this; one that a layer outgrew is made this much bigger than it needs to be. */
const STEP = 32;
const ROOM = 1.2;
/** How long after it's released the screen goes on showing the last frame (ms): there's another in memory by then. */
const LAST = 100;
/** Frames' times, in ms: what taking the pixels that are new in its scenes took before it, this agent's CPU's, the GPU's (null if it wasn't asked), and from its beginning until it was there. */
export type FrameTimes = {
  scenes: number;
  cpu: number;
  gpu: number | null;
  all: number;
};

export type CompositorOptions = {
  /** The screen's size, in its pixels. */
  size(): { width: number; height: number };
  /** The GPU can't be drawn with any more: the compositor is of no more use, and was released. */
  lost(why: string): void;
  /** The biggest texture there can be. */
  most?: number;
  /** Told of every frame, whose GPU time is asked for then. */
  onFrame?(t: FrameTimes): void;
};

/** What's kept of a layer. */
type Kept = {
  texture: GPUTexture;
  pixels: Uint32Array;
  /** How much of the surface is in it. */
  width: number;
  height: number;
  plain: GPUBindGroup;
  /** With what's behind it: by those cells. */
  glass: { of: Cellar; group: GPUBindGroup } | null;
  /** What's new since the scene before: x0, y0, x1, y1 each. */
  damage: number[][];
};
/** The pictures of cells of one size: from the screen's, and back and forth. */
type Cellar = {
  width: number;
  height: number;
  textures: [GPUTexture, GPUTexture];
  groups: [GPUBindGroup, GPUBindGroup];
};
type Target = {
  texture: GPUTexture;
  /** What it lacks. */
  stale: Region;
};
type Pictures = {
  width: number;
  height: number;
  /** Where a frame's put together. */
  canvas: GPUTexture;
  source: GPUBindGroup;
  targets: Target[];
  cellars: Map<number, Cellar>;
};

export class GpuCompositor implements Compositor {
  private readonly kept = new Map<object, Kept>();
  private pictures: Pictures | null = null;
  private view: View | null = null;
  private scene: Scene | null = null;
  /** The pointer, where the display doesn't draw it: over everything. */
  private pointer: SceneLayer | null = null;
  private placed: Placed[] = [];
  /** What's another than on the screen. */
  private changed = new Region();
  private next = 0;
  private busy = false;
  /** How long the scenes took since the last frame was begun (ms). */
  private scenes = 0;
  /** When the last frame was begun, whether there was a scene since, and whether the next waits for its time. */
  private begun = 0;
  private fresh = false;
  private waiting = false;
  private over = false;

  private constants: GPUBuffer;
  private uniforms: GPUBindGroup;
  private data = new Float32Array((64 * SLOT) / 4);
  private used = 0;
  private readonly sampler: GPUSampler;
  private readonly streaks: GPUTexture;
  private readonly slots: GPUBindGroupLayout;
  private readonly one: GPUBindGroupLayout;
  private readonly three: GPUBindGroupLayout;
  private readonly pipelines: Record<
    "plain" | "frosted" | "average" | "blur" | "copy",
    GPURenderPipeline
  >;
  private readonly times: GPUQuerySet | null;

  constructor(
    private readonly device: GPUDevice,
    private readonly presenter: Presenter,
    private readonly options: CompositorOptions,
  ) {
    const timed = device.features.has("timestamp-query");
    this.times =
      options.onFrame !== undefined && timed
        ? device.createQuerySet({ type: "timestamp", count: 2 })
        : null;
    const visibility = GPUShaderStage.FRAGMENT;
    this.slots = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.VERTEX | visibility,
          buffer: { type: "uniform", hasDynamicOffset: true },
        },
      ],
    });
    const textures = (...bindings: number[]): GPUBindGroupLayout =>
      device.createBindGroupLayout({
        entries: [
          { binding: 0, visibility, sampler: {} },
          ...bindings.map((binding) => ({ binding, visibility, texture: {} })),
        ],
      });
    this.one = textures(1);
    this.three = textures(1, 2, 3);
    const module = device.createShaderModule({ code: SHADERS });
    const pipeline = (
      vertex: string,
      fragment: string,
      layout: GPUBindGroupLayout,
      format: GPUTextureFormat,
      blended: boolean,
    ): GPURenderPipeline => {
      const over = {
        srcFactor: "one",
        dstFactor: "one-minus-src-alpha",
      } as const;
      const blend = blended ? { blend: { color: over, alpha: over } } : {};
      return device.createRenderPipeline({
        layout: device.createPipelineLayout({
          bindGroupLayouts: [this.slots, layout],
        }),
        vertex: { module, entryPoint: vertex },
        fragment: {
          module,
          entryPoint: fragment,
          targets: [{ format, ...blend }],
        },
        primitive: {
          topology: blended ? "triangle-strip" : "triangle-list",
        },
      });
    };
    this.pipelines = {
      plain: pipeline("layer", "plain", this.one, PIXELS, true),
      frosted: pipeline("layer", "frosted", this.three, PIXELS, true),
      average: pipeline("whole", "average", this.one, CELLS, false),
      blur: pipeline("whole", "blur", this.one, CELLS, false),
      copy: pipeline("whole", "copy", this.one, PIXELS, false),
    };
    this.sampler = device.createSampler({
      magFilter: "linear",
      minFilter: "linear",
    });
    this.streaks = device.createTexture({
      size: [STREAKS, 1],
      format: "r8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const bright = new Uint8Array(STREAKS);
    for (let i = 0; i < STREAKS; i++)
      bright[i] = Math.round(streakAt((i + 0.5) / STREAKS) * 255);
    device.queue.writeTexture(
      { texture: this.streaks },
      bright,
      { bytesPerRow: STREAKS },
      [STREAKS, 1],
    );
    this.constants = this.buffer();
    this.uniforms = this.bound(this.constants);
    device.lost.then((l) => this.fail(l.message || l.reason));
  }

  // ---------------------------------------------------------------- the scene

  present(scene: Scene): void {
    this.attempt(() => {
      this.scene = {
        ...scene,
        layers: scene.layers.map((l) => ({ ...l, damage: [] })),
      };
      this.fresh = true;
      this.look(scene.layers);
    });
  }
  /** The pointer is this layer from now on, if it isn't the display that draws it. */
  point(pointer: SceneLayer | null): void {
    if (pointer === null && this.pointer === null) return;
    this.attempt(() => {
      this.pointer = pointer;
      if (this.scene !== null) this.look(this.scene.layers);
    });
  }
  invalidate(): void {
    this.attempt(() => {
      const { width, height } = this.options.size();
      const { pictures } = this;
      // (What's of another size waits for the scene that is.)
      if (pictures?.width !== width || pictures.height !== height) {
        this.scene = null;
        return;
      }
      this.all(pictures);
      this.go();
    });
  }
  release(): void {
    if (this.over) return;
    this.over = true;
    setTimeout(() => this.end(), LAST);
  }
  private end(): void {
    this.presenter.Hide();
    this.kept.clear();
    this.device.destroy();
  }
  private fail(why: string): void {
    if (this.over) return;
    this.over = true;
    this.end();
    this.options.lost(why);
  }
  /** What can't be done (there's no memory, or the GPU is gone) is the end of it. */
  private attempt(f: () => void): void {
    if (this.over) return;
    try {
      f();
    } catch (e) {
      this.fail((e as Error).message);
    }
  }

  /** Nothing on the screen is known. */
  private all(p: Pictures): void {
    const whole = { x0: 0, y0: 0, x1: p.width, y1: p.height };
    for (const { stale } of p.targets) stale.add(whole);
    this.changed.add(whole);
  }

  /** Takes what's new in the layers' pixels, and draws what's another than before. */
  private look(layers: SceneLayer[]): void {
    const { width, height } = this.options.size();
    const scene = this.scene!;
    if (width < 1 || height < 1 || scene.width < 1 || scene.height < 1) return;
    const start = performance.now();
    const view: View = {
      width,
      height,
      kx: width / scene.width,
      ky: height / scene.height,
    };
    const was = this.view;
    this.view = view;
    if (this.pictures?.width !== width || this.pictures.height !== height)
      this.pictures = this.paint(width, height);
    if (was !== null && (was.kx !== view.kx || was.ky !== view.ky))
      this.all(this.pictures);
    const all = this.pointer === null ? layers : [...layers, this.pointer];
    const placed: Placed[] = [];
    for (const l of all) if (this.keep(l)) placed.push(place(l, view));
    const keys = new Set(all.map((l) => l.key));
    for (const [key, k] of this.kept)
      if (!keys.has(key)) {
        k.texture.destroy();
        this.kept.delete(key);
      }
    const damage = (p: Placed): number[][] =>
      this.kept.get(p.layer.key)!.damage;
    for (const r of changes(this.placed, placed, damage, view).rects) {
      this.changed.add(r);
      for (const { stale } of this.pictures.targets) stale.add(r);
    }
    this.placed = placed;
    this.scenes += performance.now() - start;
    this.go();
  }

  /** Has what's new of a layer's pixels in its texture; false if it has none. */
  private keep(l: SceneLayer): boolean {
    const { surface } = l;
    const { most = 8192 } = this.options;
    const w = Math.min(Math.round(l.rect.w), surface.width, most);
    const h = Math.min(Math.round(l.rect.h), surface.height, most);
    if (!(w > 0 && h > 0)) return false;
    let k = this.kept.get(l.key);
    let whole = false;
    if (
      k === undefined ||
      k.texture.width < w ||
      k.texture.height < h ||
      k.texture.width * k.texture.height > 4 * w * h + 65536
    ) {
      // (One that grew is growing, as a window that's being resized.)
      const side = (n: number, had: number): number => {
        const wanted = had > 0 && n > had ? n * ROOM : n;
        return Math.min(most, Math.ceil(wanted / STEP) * STEP);
      };
      const size = [
        side(w, k?.texture.width ?? 0),
        side(h, k?.texture.height ?? 0),
      ];
      k?.texture.destroy();
      const texture = this.device.createTexture({
        size,
        format: PIXELS,
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
      });
      const plain = this.sampled(texture);
      k = {
        ...{ texture, plain, glass: null, damage: [] },
        ...{ pixels: surface.pixels, width: w, height: h },
      };
      this.kept.set(l.key, k);
      whole = true;
    }
    if (k.pixels !== surface.pixels || k.width !== w || k.height !== h)
      whole = true;
    k.pixels = surface.pixels;
    k.width = w;
    k.height = h;
    const parts = new Region();
    if (whole) parts.add({ x0: 0, y0: 0, x1: w, y1: h });
    else
      for (const { x, y, w: dw, h: dh } of l.damage)
        parts.add({
          x0: Math.max(0, Math.floor(x)),
          y0: Math.max(0, Math.floor(y)),
          x1: Math.min(w, Math.ceil(x + dw)),
          y1: Math.min(h, Math.ceil(y + dh)),
        });
    k.damage = parts.rects.map((r) => [r.x0, r.y0, r.x1, r.y1]);
    const bytesPerRow = surface.width * 4;
    for (const { x0, y0, x1, y1 } of parts.rects)
      this.device.queue.writeTexture(
        { texture: k.texture, origin: [x0, y0] },
        surface.pixels,
        { offset: y0 * bytesPerRow + x0 * 4, bytesPerRow },
        [x1 - x0, y1 - y0],
      );
    return true;
  }

  // ---------------------------------------------------------------- what's drawn with

  private buffer(): GPUBuffer {
    return this.device.createBuffer({
      size: this.data.byteLength,
      usage: GPUBufferUsage.UNIFORM,
    });
  }
  private bound(buffer: GPUBuffer): GPUBindGroup {
    return this.device.createBindGroup({
      layout: this.slots,
      entries: [{ binding: 0, resource: { buffer, size: SLOT } }],
    });
  }
  private sampled(texture: GPUTexture): GPUBindGroup {
    return this.device.createBindGroup({
      layout: this.one,
      entries: [
        { binding: 0, resource: this.sampler },
        { binding: 1, resource: texture.createView() },
      ],
    });
  }
  private picture(w: number, h: number, format: GPUTextureFormat): GPUTexture {
    return this.device.createTexture({
      size: [w, h],
      format,
      usage:
        GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.RENDER_ATTACHMENT,
    });
  }
  /** The pictures for a screen of that size: all of them has to be drawn. */
  private paint(width: number, height: number): Pictures {
    const old = this.pictures;
    this.pictures = null;
    if (old !== null) {
      old.canvas.destroy();
      for (const { texture } of old.targets) texture.destroy();
      for (const { textures } of old.cellars.values())
        for (const t of textures) t.destroy();
    }
    const canvas = this.picture(width, height, PIXELS);
    const targets = [0, 1].map(() => ({
      texture: this.presenter.CreateScreen(width, height),
      stale: new Region(),
    }));
    const p: Pictures = {
      ...{ width, height, canvas, targets },
      source: this.sampled(canvas),
      cellars: new Map(),
    };
    this.changed = new Region();
    this.placed = [];
    this.all(p);
    return p;
  }
  private cellar(p: Pictures, cell: number): Cellar {
    let c = p.cellars.get(cell);
    if (c !== undefined) return c;
    const width = Math.ceil(p.width / cell);
    const height = Math.ceil(p.height / cell);
    const a = this.picture(width, height, CELLS);
    const b = this.picture(width, height, CELLS);
    c = {
      ...{ width, height, textures: [a, b] },
      groups: [this.sampled(a), this.sampled(b)],
    };
    p.cellars.set(cell, c);
    return c;
  }

  // ---------------------------------------------------------------- a frame

  /** Draws the next frame, if there's something to draw and none is on its way. */
  private go(): void {
    const { pictures } = this;
    if (this.busy || this.over || pictures === null) return;
    if (this.scene === null || this.changed.rects.length === 0) return;
    const start = performance.now();
    const early = this.begun + frameTime() - start;
    if (!this.fresh && early > 0) {
      if (this.waiting) return;
      this.waiting = true;
      setTimeout(() => {
        this.waiting = false;
        this.attempt(() => this.go());
      }, early);
      return;
    }
    this.begun = frameDue(this.begun, start);
    this.fresh = false;
    const { scenes } = this;
    this.scenes = 0;
    const t = pictures.targets[this.next];
    this.next = (this.next + 1) % pictures.targets.length;
    const parts = t.stale.rects;
    const shown = this.changed.all;
    t.stale = new Region();
    this.changed = new Region();
    const encoder = this.device.createCommandEncoder();
    this.draw(encoder, pictures, t.texture, parts);
    this.busy = true;
    const done = this.presenter.Show(encoder, t.texture, shown, this.times);
    const cpu = performance.now() - start;
    done.then(
      (gpu) => {
        this.busy = false;
        const all = performance.now() - start;
        this.options.onFrame?.({ scenes, cpu, gpu, all });
        this.attempt(() => this.go());
      },
      (e: Error) => this.fail(e.message),
    );
  }

  private draw(
    encoder: GPUCommandEncoder,
    p: Pictures,
    target: GPUTexture,
    parts: Rect[],
  ): void {
    const { view, device, times } = this;
    const plans = parts.map((r) => plan(this.placed, r, view!));
    // A layer's constants, and those of what's behind it: an average or two, and two blurs.
    const slots = plans.reduce((n, { steps }) => n + 1 + 5 * steps.length, 0);
    this.used = 0;
    if (slots * SLOT > this.data.byteLength) {
      this.data = new Float32Array((slots * 2 * SLOT) / 4);
      this.constants.destroy();
      this.constants = this.buffer();
      this.uniforms = this.bound(this.constants);
    }
    plans.forEach(({ steps, covered }, i) => {
      let fresh = !covered;
      const begin = (): GPURenderPassEncoder => {
        const pass = this.pass(encoder, p.canvas, fresh, i === 0 && first);
        first = fresh = false;
        return pass;
      };
      let first = true;
      let pass: GPURenderPassEncoder | null = null;
      for (const s of steps) {
        let cells: Cellar | null = null;
        if (s.behind !== null) {
          // (With nothing drawn yet there's nothing there, not what was.)
          if (pass === null && fresh) pass = begin();
          pass?.end();
          pass = null;
          cells = this.blur(encoder, p, s.placed.blur!, s.behind);
        }
        pass ??= begin();
        this.layer(pass, s, cells);
      }
      (pass ?? begin()).end();
      const r = parts[i];
      const last = i === plans.length - 1;
      const copy = encoder.beginRenderPass({
        colorAttachments: [
          { view: target.createView(), loadOp: "load", storeOp: "store" },
        ],
        ...(last && times !== null
          ? { timestampWrites: { querySet: times, endOfPassWriteIndex: 1 } }
          : {}),
      });
      this.fill(copy, "copy", r, p.source, []);
      copy.end();
    });
    device.queue.writeBuffer(
      this.constants,
      0,
      this.data.subarray(0, this.used / 4),
    );
  }

  private pass(
    encoder: GPUCommandEncoder,
    texture: GPUTexture,
    clear: boolean,
    timed = false,
  ): GPURenderPassEncoder {
    const { times } = this;
    return encoder.beginRenderPass({
      colorAttachments: [
        {
          view: texture.createView(),
          clearValue: [0, 0, 0, 1],
          loadOp: clear ? "clear" : "load",
          storeOp: "store",
        },
      ],
      ...(timed && times !== null
        ? { timestampWrites: { querySet: times, beginningOfPassWriteIndex: 0 } }
        : {}),
    });
  }

  /** Constants for a draw: where they are. */
  private slot(values: ArrayLike<number>): number {
    const at = this.used;
    this.data.fill(0, at / 4, (at + SLOT) / 4);
    this.data.set(values, at / 4);
    this.used += SLOT;
    return at;
  }

  /** A pass's whole target, but only a rectangle of it. */
  private fill(
    pass: GPURenderPassEncoder,
    how: "average" | "blur" | "copy",
    r: Rect,
    from: GPUBindGroup,
    values: number[],
  ): void {
    pass.setPipeline(this.pipelines[how]);
    pass.setBindGroup(0, this.uniforms, [this.slot(values)]);
    pass.setBindGroup(1, from);
    pass.setScissorRect(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0);
    pass.draw(3);
  }

  /** What's been drawn so far, blurred, where a layer's glass needs it: the first of what's returned has it. */
  private blur(
    encoder: GPUCommandEncoder,
    p: Pictures,
    { cell, reach, taps }: Blur,
    { wide, rows, done }: Cells,
  ): Cellar {
    const c = this.cellar(p, cell);
    const step = (
      to: GPUTexture,
      how: "average" | "blur",
      r: Rect,
      from: GPUBindGroup,
      values: number[],
    ): void => {
      const pass = this.pass(encoder, to, false);
      this.fill(pass, how, r, from, values);
      pass.end();
    };
    const [a, b] = c.textures;
    if (cell <= FIRST)
      step(a, "average", wide, p.source, [p.width, p.height, cell]);
    else {
      const m = this.cellar(p, FIRST);
      const f = cell / FIRST;
      const some = {
        x0: wide.x0 * f,
        y0: wide.y0 * f,
        x1: Math.min(m.width, wide.x1 * f),
        y1: Math.min(m.height, wide.y1 * f),
      };
      const [first] = m.textures;
      step(first, "average", some, p.source, [p.width, p.height, FIRST]);
      step(a, "average", wide, m.groups[0], [m.width, m.height, f]);
    }
    if (reach === 0) return c;
    const all = taps.slice(0, TAPS_MAX).flatMap(([o, w]) => [o, w, 0, 0]);
    const size = [c.width, c.height, 0, 0];
    const n = taps.length;
    step(b, "blur", rows, c.groups[0], [...size, 1, 0, n, 0, ...all]);
    step(a, "blur", done, c.groups[1], [...size, 0, 1, n, 0, ...all]);
    return c;
  }

  private layer(
    pass: GPURenderPassEncoder,
    { placed, clip }: Step,
    cells: Cellar | null,
  ): void {
    const { layer, matrix: m, scale } = placed;
    const { rect, box, glass, opacity } = layer;
    const { width, height } = this.view!;
    const k = this.kept.get(layer.key)!;
    const samples =
      scale > 0.75 ? 1 : Math.min(SAMPLES_MAX, Math.ceil(1 / scale));
    const values = [
      ...[m[0], m[1], m[2], 0, m[3], m[4], m[5], 0, m[6], m[7], m[8], 0],
      ...[k.width, k.height, k.texture.width, k.texture.height],
      ...[scale, samples, Math.min(1, opacity), layer.opaque ? 1 : 0],
    ];
    let group = k.plain;
    if (cells !== null && glass !== null) {
      const { color, radius, streaks, saturation } = glass;
      const part = (v: number): number => Math.min(1, Math.max(0, v));
      const alpha = part(glass.alpha);
      const afterglow = Math.min(1 - alpha, part(glass.afterglow ?? 0));
      const round = Math.min(Math.max(0, radius), box.w / 2, box.h / 2);
      values.push(box.x - rect.x, box.y - rect.y, box.w, box.h);
      values.push((color >>> 16) & 255, (color >>> 8) & 255, color & 255);
      for (let i = 1; i <= 3; i++) values[values.length - i] /= 255;
      values.push(alpha, afterglow, part(saturation), streaks, round);
      values.push(width, height, placed.blur!.cell, 0);
      if (k.glass?.of !== cells)
        k.glass = { of: cells, group: this.frosted(k.texture, cells) };
      group = k.glass.group;
    }
    pass.setPipeline(this.pipelines[cells === null ? "plain" : "frosted"]);
    pass.setBindGroup(0, this.uniforms, [this.slot(values)]);
    pass.setBindGroup(1, group);
    const { x0, y0, x1, y1 } = clip;
    pass.setScissorRect(x0, y0, x1 - x0, y1 - y0);
    pass.draw(4);
  }
  /** A layer's texture, and what's behind it. */
  private frosted(texture: GPUTexture, cells: Cellar): GPUBindGroup {
    const all = [texture, cells.textures[0], this.streaks];
    return this.device.createBindGroup({
      layout: this.three,
      entries: [
        { binding: 0, resource: this.sampler },
        ...all.map((t, i) => ({ binding: i + 1, resource: t.createView() })),
      ],
    });
  }
}
