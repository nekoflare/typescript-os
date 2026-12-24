// What the HAL and the compositor draw with (../gpu.ts) on an Xe2 GPU, by its
// own commands: batches that the driver's agent runs as they are
// (@/gpu/native/client.ts), in an address space of the device's own. Shaders
// are compiled by compile.ts, when a pipeline is first drawn with, unless
// that was asked for before (compiled()).
//
// Textures are in tiles, and uncompressed (state/surfaces.ts); only what the
// screen shows is linear. Commands' layouts are state/packets.ts's, and what's
// said with them context.ts's, pipeline.ts's and copies.ts's.
//
// What passes are told becomes commands at once, in memory of JavaScript's.
// Submit copies them to memory the GPU reaches: a frame's, which has its
// commands, its states and its binding tables, and which is used again once
// it's drawn. What's written to buffers and textures goes through memory of
// that kind, too, and from there to buffers by the driver's own copies, and to
// textures, which it knows nothing of, by a batch for the blitter: they wait
// for what was drawn before them, and what's drawn after waits for them. So
// anything may be written to at any time, as with WebGPU's queue. What's read
// back is copied by the blitter, too.
import { performance, setTimeout } from "@/globals";
import type { NativeClient } from "@/gpu/native/client";
import { COPY, RENDER } from "@/gpu/native/protocol";
import type { CopyRows, Done, Kind, Range, Token } from "@/gpu/native/protocol";
import type { Rect } from "../context";
import type * as gpu from "../gpu";
import { compileInSteps, parseWgsl } from "./compile";
import type { Options, WgslModule } from "./compile";
import type { CompiledShader } from "./compiled";
import { atOnce } from "./steps";
import type { Steps } from "./steps";
import {
  betweenPasses,
  epilogue,
  prologue,
  rhwo,
  timeAfter,
  timeBefore,
} from "./state/context";
import {
  beginCopies,
  betweenCopies,
  copyTexels,
  endCopies,
} from "./state/copies";
import type { Picture } from "./state/copies";
import {
  CLEAR_FRAGMENT,
  CLEAR_VERTEX,
  RESOLVE,
  RESOLVE_FRAGMENT,
  RESOLVE_VERTEX,
  clearShader,
  clearSize,
} from "./state/internal";
import type { Clear } from "./state/internal";
import { divideUrb, limitsOf } from "./state/limits";
import type { Limits } from "./state/limits";
import { Memory, Pool, Undone } from "./state/memory";
import type { Block } from "./state/memory";
import { Words, halves, pack } from "./state/pack";
import * as P from "./state/packets";
import {
  blendState,
  pipelineCommands,
  scissorState,
  viewportState,
} from "./state/pipeline";
import type { Fixed, Placed } from "./state/pipeline";
import {
  FORMATS,
  MOCS,
  SURFACE_STATE,
  bufferState,
  depthCommands,
  layOf,
  linearOf,
  nullState,
  samplerState,
  scratchState,
  textureState,
} from "./state/surfaces";
import type { Lay } from "./state/surfaces";

/** What the machine has to do with the GPU's memory: the kernel's way, or a test's. */
export interface Reach {
  /** A buffer's pages (NativeClient.make's ranges) as memory the CPU reads and writes; it stays until unmap(). */
  map(ranges: readonly Range[], size: number): Uint8Array;
  unmap(bytes: Uint8Array): void;
}

export type Xe2 = {
  readonly device: gpu.GPUDevice & gpu.Readback;
  /** Only for who may show something: agent 0, where the GPU's driver has the screen. */
  readonly presenter: gpu.Presenter;
};

/** For so long at most a shader is compiled before the agent has its turn, but for the step that's under way (ms). */
const PIECE = 8;

/** Who makes machine code of a shader, at once or in steps: compile.ts, or a test, which has it from elsewhere. */
export type Compile = (
  code: string,
  entryPoint: string,
  samples: 1 | 4,
) => CompiledShader | Steps<CompiledShader>;

const PAGE = 4096;
/** All shaders are in one piece of memory, and after each is room for what's fetched ahead of it. */
const CODE = 4 * 1024 * 1024;
const AHEAD = 512;
/** What's written goes through blocks of at least this. */
const STAGE = 4 * 1024 * 1024;
/** Binding tables have to be in the first 2 MiB of a frame's surfaces: that's all of them there can be. */
const SURFACES_MOST = 2 * 1024 * 1024;
const DYNAMIC_MOST = 64 * 1024 * 1024;
/** Scratch memory's states are first there: for threads of 2 KiB, 4 KiB and so on, up to 256 KiB. */
const SCRATCH_LEAST = 2048;
const SCRATCH_KINDS = 8;
/** The clock's times have so many bits. */
const TIME_BITS = 36;
/** A pipeline's shaders are 0 and 1. */
const BINDINGS = [
  P._3DSTATE_BINDING_TABLE_POINTERS_VS,
  P._3DSTATE_BINDING_TABLE_POINTERS_PS,
] as const;

const bytesOf = (a: ArrayBufferView): Uint8Array =>
  new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
const up = (n: number, to: number): number => Math.ceil(n / to) * to;
const same = (a: ArrayLike<number>, b: ArrayLike<number>): boolean => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};

/** A picture that's in a block, from there on. */
const pictureIn = (
  { address, where }: Block,
  lay: Lay,
  offset = 0,
): Picture => ({ lay, address: address + offset, where });

// ---------------------------------------------------------------- objects

class Buffer implements gpu.GPUBuffer {
  constructor(
    private readonly device: Device,
    readonly size: number,
    readonly block: Block,
  ) {}
  destroy(): void {
    this.device.drop(this.block);
  }
}
class Texture implements gpu.GPUTexture, gpu.GPUTextureView {
  readonly label = "";
  constructor(
    private readonly device: Device,
    readonly lay: Lay,
    readonly block: Block,
  ) {}
  get width(): number {
    return this.lay.width;
  }
  get height(): number {
    return this.lay.height;
  }
  get format(): gpu.GPUTextureFormat {
    return this.lay.format;
  }
  createView(): Texture {
    return this;
  }
  /** As the blitter has it. */
  get picture(): Picture {
    return pictureIn(this.block, this.lay);
  }
  destroy(): void {
    this.device.drop(this.block);
  }
}
class Sampler implements gpu.GPUSampler {
  readonly label = "";
  constructor(readonly state: number[]) {}
}
class Queries implements gpu.GPUQuerySet {
  readonly count = 2;
  constructor(
    private readonly device: Device,
    readonly block: Block,
  ) {}
  destroy(): void {
    this.device.drop(this.block);
  }
}

/** Its shaders, each compiled when it's needed. */
class Module implements gpu.GPUShaderModule {
  readonly label = "";
  private readonly shaders = new Map<string, Placed>();
  constructor(
    private readonly device: Device,
    readonly code: string,
  ) {}
  shader(entryPoint: string, samples: 1 | 4): Placed {
    return (
      this.shaders.get(`${entryPoint} ${samples}`) ??
      this.put(
        entryPoint,
        samples,
        atOnce(this.device.steps(this.code, entryPoint, samples)),
      )
    );
  }
  /** Has it there for shader(). */
  async compiled(entryPoint: string, samples: 1 | 4): Promise<void> {
    const key = `${entryPoint} ${samples}`;
    if (this.shaders.has(key)) return;
    const { device, code } = this;
    const made = await device.inTurns(device.steps(code, entryPoint, samples));
    // (Somebody may have drawn with it meanwhile.)
    if (!this.shaders.has(key)) this.put(entryPoint, samples, made);
  }
  private put(entryPoint: string, samples: 1 | 4, made: CompiledShader) {
    const s = this.device.place(made);
    this.shaders.set(`${entryPoint} ${samples}`, s);
    return s;
  }
}

class Layout implements gpu.GPUBindGroupLayout {
  readonly label = "";
  /** Bindings whose offsets are said when they're bound, in order. */
  readonly dynamic: number[];
  constructor(entries: gpu.GPUBindGroupLayoutEntry[]) {
    this.dynamic = entries
      .filter((e) => e.buffer?.hasDynamicOffset === true)
      .map((e) => e.binding)
      .sort((a, b) => a - b);
  }
}
/** (What's where is known from the shaders.) */
const AUTO = new Layout([]);
class Layouts implements gpu.GPUPipelineLayout {
  readonly label = "";
  constructor(readonly groups: Layout[]) {}
}

type BoundBuffer = { buffer: Buffer; offset: number; size: number };
class Group implements gpu.GPUBindGroup {
  readonly label = "";
  readonly entries = new Map<number, BoundBuffer | Texture | Sampler>();
  constructor(
    readonly layout: Layout,
    entries: gpu.GPUBindGroupEntry[],
  ) {
    for (const { binding, resource } of entries)
      if ("buffer" in resource) {
        const { buffer, offset = 0 } = resource;
        const size = resource.size ?? buffer.size - offset;
        this.entries.set(binding, { buffer: buffer as Buffer, offset, size });
      } else this.entries.set(binding, resource as Texture | Sampler);
  }
}

class Pipeline implements gpu.GPURenderPipeline {
  private made: {
    shaders: readonly [Placed, Placed];
    commands: Uint32Array;
    blend: number[];
  } | null = null;
  constructor(
    private readonly device: Device,
    private readonly layout: Layouts | "auto",
    private readonly vertex: [Module, string],
    private readonly fragment: [Module, string],
    readonly fixed: Fixed,
  ) {}
  getBindGroupLayout(index: number): Layout {
    return this.layout === "auto" ? AUTO : this.layout.groups[index];
  }
  get state(): NonNullable<Pipeline["made"]> {
    return (this.made ??= this.make());
  }
  /** Has it there for whoever draws with it. */
  async compiled(): Promise<void> {
    if (this.made !== null) return;
    await this.vertex[0].compiled(this.vertex[1], 1);
    await this.fragment[0].compiled(this.fragment[1], this.fixed.samples);
  }
  private make(): NonNullable<Pipeline["made"]> {
    const { fixed, device } = this;
    const [vm, vertex] = this.vertex;
    const [fm, fragment] = this.fragment;
    // (To a vertex shader it's all the same how many samples there are.)
    const shaders = [
      vm.shader(vertex, 1),
      fm.shader(fragment, fixed.samples),
    ] as const;
    const { limits } = device;
    const slots = shaders[0].shader.vertex?.entrySlots ?? 1;
    const urb = divideUrb(limits, Math.ceil(slots / 4));
    return {
      shaders,
      commands: pipelineCommands(...shaders, fixed, limits, urb),
      blend: blendState(fixed),
    };
  }
}

// ---------------------------------------------------------------- recording

/** What's recorded between two Submits. */
class Recording {
  readonly commands = new Words(16 * 1024);
  /** From the dynamic state's base; from the surfaces' (binding tables are among them). */
  readonly dynamic = new Words(4 * 1024);
  readonly surfaces = new Words(8 * 1024);
  /** Surfaces' states whose addresses are in the frame's own dynamic state: which words, and where. */
  readonly own: { word: number; offset: number }[] = [];
  /** States that are there already: where. */
  readonly states = new Map<string, number>();
  readonly scratch = new Set<number>();
  clear(): void {
    this.commands.clear();
    this.dynamic.clear();
    this.surfaces.clear();
    this.own.length = 0;
    this.states.clear();
    this.scratch.clear();
    this.surfaces.take((SCRATCH_KINDS * SURFACE_STATE) / 4);
  }
}

/** What's set on the GPU's side, and what a pass was told, which is only said when it draws. */
class Pass implements gpu.GPURenderPassEncoder {
  private passes = 0;
  private samples: 1 | 4 = 1;
  private set: Pipeline | null = null;
  private vertices = "";
  private indices = "";
  private scissor: number[] = [];
  private readonly tables: [number[], number[]] = [[], []];
  private readonly samplers: [string, string] = ["", ""];

  private descriptor: gpu.GPURenderPassDescriptor | null = null;
  private targets: Texture[] = [];
  private pipeline: Pipeline | null = null;
  private groups: { group: Group; offsets: number[] }[] = [];
  private buffer: Buffer | null = null;
  private index: Buffer | null = null;
  private area: number[] = [];

  constructor(
    private readonly device: Device,
    private readonly r: Recording,
  ) {}

  /** A batch counts on nothing that was said before it. */
  fresh(): void {
    const { r } = this;
    r.clear();
    this.passes = 0;
    this.samples = 1;
    this.forget();
    r.commands.emit(P._3DSTATE_VIEWPORT_STATE_POINTERS_CC, {
      CCViewportPointer: this.state(
        32,
        pack(P.CC_VIEWPORT, { MaximumDepth: 1 }),
      ),
    });
    r.commands.emit(P._3DSTATE_CC_STATE_POINTERS, {
      ColorCalcStatePointer: this.state(64, pack(P.COLOR_CALC_STATE)),
      ColorCalcStatePointerValid: true,
    });
  }
  private forget(): void {
    this.set = null;
    this.vertices = this.indices = "";
    this.scissor = [];
    this.tables[0] = this.tables[1] = [];
    this.samplers[0] = this.samplers[1] = "";
  }
  private state(align: number, words: ArrayLike<number>): number {
    const at = this.r.dynamic.state(align, words);
    if (this.r.dynamic.length * 4 > DYNAMIC_MOST)
      throw new Error("xe2: too much for one frame");
    return at;
  }

  /** Another pass begins. */
  begin(d: gpu.GPURenderPassDescriptor): this {
    const times = d.timestampWrites;
    this.open(
      d.colorAttachments.map((a) => a.view as Texture),
      (d.depthStencilAttachment?.view as Texture | undefined) ?? null,
      times?.beginningOfPassWriteIndex === 0
        ? (times.querySet as Queries)
        : null,
    );
    this.descriptor = d;
    this.clear(d);
    return this;
  }
  /** Targets to draw to: nothing's cleared. */
  private open(
    targets: Texture[],
    depth: Texture | null,
    times: Queries | null,
  ): void {
    const { device, r } = this;
    const { commands: c } = r;
    if (this.passes++ > 0) betweenPasses(c, device.odds.address);
    if (times !== null) {
      device.uses(times.block);
      timeBefore(c, times.block.address);
    }
    this.targets = targets;
    this.pipeline = this.buffer = this.index = null;
    this.groups = [];
    for (const t of targets) device.uses(t.block);
    if (depth !== null) device.uses(depth.block);
    const { width, height, samples } = (targets[0] ?? depth).lay;
    if (samples !== this.samples) {
      this.samples = samples;
      rhwo(c, samples > 1);
    }
    c.push(depthCommands(depth?.lay ?? null, depth?.block.address ?? 0));
    c.emit(P._3DSTATE_VIEWPORT_STATE_POINTERS_SF_CLIP, {
      SFClipViewportPointer: this.state(64, viewportState(width, height)),
    });
    this.setScissorRect(0, 0, width, height);
  }
  private clear(d: gpu.GPURenderPassDescriptor): void {
    const depth = d.depthStencilAttachment;
    const deep = depth?.depthLoadOp === "clear";
    const colors = d.colorAttachments;
    if (!deep && colors.every((a) => a.loadOp !== "clear")) return;
    const kinds = this.targets.map((t, i): Clear => {
      if (colors[i].loadOp !== "clear") return "keep";
      return FORMATS[t.format].integers ? "uint" : "float";
    });
    const values = new Float32Array(clearSize(kinds.length) / 4);
    const whole = new Uint32Array(values.buffer);
    values[0] = depth?.depthClearValue ?? 0;
    kinds.forEach((kind, i) =>
      (colors[i].clearValue ?? [0, 0, 0, 0]).forEach((v, k) => {
        if (kind === "uint") whole[4 + i * 4 + k] = v;
        else values[4 + i * 4 + k] = v;
      }),
    );
    this.setPipeline(this.device.clearing(kinds, this.targets, deep, depth));
    this.apply({ offset: this.state(64, whole), size: whole.byteLength });
    this.primitive(false, 3, 1, 0, 0);
    this.pipeline = null;
  }

  setPipeline(pipeline: gpu.GPURenderPipeline): void {
    this.pipeline = pipeline as Pipeline;
  }
  setBindGroup(
    index: number,
    group: gpu.GPUBindGroup,
    offsets: number[] = [],
  ): void {
    this.groups[index] = { group: group as Group, offsets };
  }
  setVertexBuffer(slot: number, buffer: gpu.GPUBuffer): void {
    if (slot !== 0) throw new Error("xe2: only one vertex buffer");
    this.buffer = buffer as Buffer;
  }
  setIndexBuffer(buffer: gpu.GPUBuffer): void {
    this.index = buffer as Buffer;
  }
  setScissorRect(x: number, y: number, width: number, height: number): void {
    this.area = [x, y, width, height];
  }

  draw(count: number, instances = 1, first = 0, firstInstance = 0): void {
    if (count < 1 || instances < 1) return;
    this.apply(null);
    this.primitive(false, count, instances, first, firstInstance);
  }
  drawIndexed(count: number): void {
    if (count < 1) return;
    const { commands: c } = this.r;
    const { block, size } = this.index!;
    this.device.uses(block);
    const key = `${block.address}:${size}`;
    if (this.indices !== key) {
      this.indices = key;
      c.emit(P._3DSTATE_INDEX_BUFFER, {
        IndexFormat: "DWORD",
        BufferStartingAddress: block.address,
        BufferSize: size,
        L3BypassDisable: true,
        MOCS,
      });
    }
    this.apply(null);
    this.primitive(true, count, 1, 0, 0);
  }
  private primitive(
    indexed: boolean,
    count: number,
    instances: number,
    first: number,
    firstInstance: number,
  ): void {
    this.r.commands.emit(P._3DPRIMITIVE_EXTENDED, {
      VertexAccessType: indexed ? "RANDOM" : "SEQUENTIAL",
      VertexCountPerInstance: count,
      StartVertexLocation: first,
      InstanceCount: instances,
      StartInstanceLocation: firstInstance,
      // (What vertices' numbers begin with: pipeline.ts.)
      ExtendedParameter0: first,
      ExtendedParameter1: firstInstance,
    });
  }

  end(): void {
    const { colorAttachments, timestampWrites } = this.descriptor!;
    for (const { view, resolveTarget } of colorAttachments) {
      if (resolveTarget === undefined) continue;
      const to = resolveTarget as Texture;
      const { pipeline, layout } = this.device.resolving(to.format);
      this.open([to], null, null);
      this.setPipeline(pipeline);
      this.setBindGroup(
        0,
        new Group(layout, [{ binding: 0, resource: view as Texture }]),
      );
      this.draw(3);
    }
    if (timestampWrites?.endOfPassWriteIndex === 1) {
      const { block } = timestampWrites.querySet as Queries;
      this.device.uses(block);
      timeAfter(this.r.commands, block.address + 8);
    }
    this.descriptor = null;
  }

  /** Says what's another than for the last draw. `values`: what a clearing pipeline's buffer is, in the dynamic state. */
  private apply(values: { offset: number; size: number } | null): void {
    const { device } = this;
    const { commands: c } = this.r;
    const p = this.pipeline!;
    const s = p.state;
    if (this.set !== p) {
      this.set = p;
      c.push(s.commands);
      c.emit(P._3DSTATE_BLEND_STATE_POINTERS, {
        BlendStatePointer: this.state(64, s.blend),
        BlendStatePointerValid: true,
      });
    }
    if (!same(this.scissor, this.area)) {
      this.scissor = this.area;
      const [x, y, w, h] = this.area;
      c.emit(P._3DSTATE_SCISSOR_STATE_POINTERS, {
        ScissorRectPointer: this.state(64, scissorState(x, y, w, h)),
      });
    }
    const [layout] = p.fixed.buffers;
    if (layout !== undefined) {
      const { block, size } = this.buffer!;
      device.uses(block);
      const key = `${block.address}:${size}:${layout.arrayStride}`;
      if (this.vertices !== key) {
        this.vertices = key;
        c.emitWith(P._3DSTATE_VERTEX_BUFFERS, P.VERTEX_BUFFER_STATE, [
          {
            VertexBufferIndex: 0,
            AddressModifyEnable: true,
            BufferPitch: layout.arrayStride,
            BufferStartingAddress: block.address,
            BufferSize: size,
            L3BypassDisable: true,
            MOCS,
          },
        ]);
      }
    }
    s.shaders.forEach((shader, stage) =>
      this.bind(stage as 0 | 1, shader, values),
    );
  }

  /** A shader's binding table, and its samplers. */
  private bind(
    stage: 0 | 1,
    { shader }: Placed,
    values: { offset: number; size: number } | null,
  ): void {
    const { commands: c, surfaces, scratch } = this.r;
    if (shader.scratch > 0) scratch.add(shader.scratch);
    const table = shader.surfaces.map((s): number => {
      if (s.kind === "target") return this.target(s.index);
      if (values !== null) return this.ownBuffer(values.offset, values.size);
      const { group, offsets } = this.groups[s.group];
      const r = group.entries.get(s.binding);
      if (r instanceof Texture) return this.texture(r, "texture");
      if (r === undefined || r instanceof Sampler)
        throw new Error(`xe2: nothing's bound at ${s.group}.${s.binding}`);
      const nth = group.layout.dynamic.indexOf(s.binding);
      const from = r.offset + (nth < 0 ? 0 : (offsets[nth] ?? 0));
      return this.buffered(r.buffer, from, r.size);
    });
    if (table.length > 0 && !same(this.tables[stage], table)) {
      this.tables[stage] = table;
      const at = surfaces.state(32, table);
      if (surfaces.length * 4 > SURFACES_MOST)
        throw new Error("xe2: too many draws for one frame");
      if (stage === 0) c.emit(BINDINGS[0], { PointertoVSBindingTable: at });
      else c.emit(BINDINGS[1], { PointertoPSBindingTable: at });
    }
    if (shader.samplers.length === 0) return;
    const states = shader.samplers.flatMap(({ group, binding }) => {
      const s = this.groups[group].group.entries.get(binding);
      if (!(s instanceof Sampler))
        throw new Error(`xe2: no sampler is bound at ${group}.${binding}`);
      return s.state;
    });
    const key = states.join();
    if (this.samplers[stage] === key) return;
    this.samplers[stage] = key;
    const at = this.known(`sampler ${key}`, () => this.state(32, states));
    if (stage === 0)
      c.emit(P._3DSTATE_SAMPLER_STATE_POINTERS_VS, {
        PointertoVSSamplerState: at,
      });
    else
      c.emit(P._3DSTATE_SAMPLER_STATE_POINTERS_PS, {
        PointertoPSSamplerState: at,
      });
  }
  /** A state that's only written once in a frame. */
  private known(key: string, make: () => number): number {
    const { states } = this.r;
    let at = states.get(key);
    if (at === undefined) states.set(key, (at = make()));
    return at;
  }
  private surface(words: number[]): number {
    return this.r.surfaces.state(SURFACE_STATE, words);
  }
  private target(i: number): number {
    const t = this.targets[i];
    if (t !== undefined) return this.texture(t, "target");
    const { width, height } = this.targets[0] ?? { width: 1, height: 1 };
    return this.known(`null ${width} ${height}`, () =>
      this.surface(nullState(width, height)),
    );
  }
  private texture(t: Texture, as: "texture" | "target"): number {
    this.device.uses(t.block);
    const { address } = t.block;
    return this.known(`${as} ${address}`, () =>
      this.surface(textureState(t.lay, address, as)),
    );
  }
  private buffered(b: Buffer, offset: number, size: number): number {
    if (offset + size > b.size)
      throw new Error(`xe2: ${offset} + ${size} of a buffer of ${b.size}`);
    this.device.uses(b.block);
    const address = b.block.address + offset;
    return this.known(`buffer ${address} ${size}`, () =>
      this.surface(bufferState(address, size, this.device.odds.address)),
    );
  }
  /** One that's in the frame's own memory, whose address isn't known yet. */
  private ownBuffer(offset: number, size: number): number {
    return this.known(`own ${offset}`, () => {
      const at = this.surface(bufferState(0, size, this.device.odds.address));
      this.r.own.push({ word: at / 4 + ADDRESS_WORD, offset });
      return at;
    });
  }
}
/** Where a surface's state has its address. */
const ADDRESS_WORD = P.RENDER_SURFACE_STATE.fields.SurfaceBaseAddress[0] / 32;

// ---------------------------------------------------------------- the device

/** What's to be written: in memory of the machine's, or if there was no room, what was kept of it. */
type Taken = { block: Block; offset: number } | Uint8Array;
/** Bytes of a buffer. */
type Write = { to: Block; toOffset: number; size: number; from: Taken };
/** A rectangle of a texture; what's taken of it is linear, as `lay` says. */
type Paint = { to: Texture; x: number; y: number; lay: Lay; from: Taken };
/** A frame as it was recorded. */
type Frame = {
  batch: number;
  commands: Uint32Array;
  dynamic: Uint32Array;
  surfaces: Uint32Array;
  own: readonly { word: number; offset: number }[];
  scratch: readonly number[];
  writes: Write[];
  paints: Paint[];
  /** What's read back of it. */
  back: Back | null;
};
/** A rectangle of a texture, and where the CPU has it then: linear, as `lay` says. */
type Back = { from: Texture; x: number; y: number; lay: Lay; to: Block };
/** What the GPU was given: its token, and a promise of when it's done. */
type Going = { token: Token; done: Promise<void> };
/** Where a texel is in a linear texture. */
const offsetIn = ({ pitch, format }: Lay, x: number, y: number): number =>
  y * pitch + x * FORMATS[format].bytes;

class Device implements gpu.GPUDevice, gpu.Readback, gpu.Presenter {
  readonly features = { has: () => true };
  readonly lost: Promise<{ reason: string; message: string }>;
  onuncapturederror: gpu.GPUDevice["onuncapturederror"] = null;
  readonly limits: Limits;
  /** A page that's nobody's. */
  readonly odds: Block;
  private readonly code: Block;
  private codeUsed = 0;
  private readonly memory: Memory;
  private readonly undone: Undone;
  private readonly rendering: number;
  /** Null: textures aren't in tiles, and nothing's asked of the blitter. */
  private readonly copying: number | null;
  private readonly frames: Pool;
  private readonly stages: Pool;
  private readonly reading: Pool;
  /** What's recorded is a batch: the one that's coming, and the last that's known to be drawn. */
  private batch = 1;
  private drawn = 0;
  /** Those that aren't over. */
  private readonly running = new Set<number>();
  /** The last that was given to the GPU. */
  private last: Token | null = null;
  private lose: (why: { reason: string; message: string }) => void = () => {};
  private why: string | null = null;
  private readonly recording = new Recording();
  private readonly pass: Pass;
  private writes: Write[] = [];
  private paints: Paint[] = [];
  /** What's being filled with what's written: how far. */
  private stage: { block: Block; used: number } | null = null;
  /** Blocks nobody wants any more, which a batch still uses. */
  private readonly leaving = new Set<Block>();
  private readonly scratch = new Map<number, Block>();
  private readonly internal = new Map<string, Pipeline>();
  private readonly resolveLayout = new Layout([]);
  /** Batches are given to the GPU one after another. */
  private turn: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly client: NativeClient,
    reach: Reach,
    private readonly compile: Compile,
    private readonly tiles: boolean,
  ) {
    this.limits = limitsOf(client.facts);
    this.lost = new Promise((resolve) => (this.lose = resolve));
    const failed = (why: string): void => this.fail(why);
    client.onLost = failed;
    client.onBanned = (_, why) => failed(why);
    this.undone = new Undone(failed);
    this.memory = new Memory(client, reach, this.undone, failed);
    const queue = (kind: Kind, what: string): number => {
      const engine = client.facts.engines.find((e) => e.kind === kind);
      if (engine === undefined) throw new Error(`xe2: nothing here ${what}`);
      return client.queue(this.memory.number, kind, {
        instance: engine.instance,
        priority: 1,
        noStateCacheFix: false,
      });
    };
    this.rendering = queue(RENDER, "draws");
    this.copying = tiles ? queue(COPY, "copies") : null;
    const drawn = (): number => this.drawn;
    this.frames = new Pool(this.memory, 256 * 1024, 3, drawn);
    this.stages = new Pool(this.memory, STAGE, 2, drawn);
    this.reading = new Pool(this.memory, 64 * 1024, 2, drawn);
    this.odds = this.memory.block(PAGE, "system");
    this.code = this.memory.block(CODE, "vram");
    this.pass = new Pass(this, this.recording);
    this.pass.fresh();
    this.nextStage(1);
  }
  /** Its own memory is there. Rejects if there was none. */
  async ready(): Promise<void> {
    await this.memory.settled();
    if (this.why !== null) throw new Error(this.why);
  }

  private fail(message: string): void {
    if (this.why !== null) return;
    this.why = message;
    this.lose({ reason: "unknown", message });
  }

  // ---------------------------------------------------------------- memory

  /** What's being recorded uses it. */
  uses(b: Block): void {
    b.batch = this.batch;
  }
  drop(b: Block): void {
    if (b.batch <= this.drawn) this.memory.drop(b);
    else this.leaving.add(b);
  }
  /** All that had to do with a batch is over: what was read from it, too. */
  private finished(batch: number): void {
    this.running.delete(batch);
    // (One that came later may be over before one that isn't.)
    this.drawn = Math.min(this.batch, ...this.running) - 1;
    for (const b of this.leaving)
      if (b.batch <= this.drawn) {
        this.leaving.delete(b);
        this.memory.drop(b);
      }
    this.stages.trim();
    this.frames.trim();
    this.reading.trim();
  }

  /** A shader, in the GPU's memory before anything's drawn that is being recorded. */
  place(shader: CompiledShader): Placed {
    const at = this.codeUsed;
    const bytes = bytesOf(shader.code);
    this.codeUsed = up(at + bytes.length + AHEAD, 64);
    if (this.codeUsed > CODE) throw new Error("xe2: too many shaders");
    this.write(this.code, at, bytes);
    let scratch = 0;
    if (shader.scratch > 0) {
      const kind = this.scratchKind(shader.scratch);
      scratch = kind * SURFACE_STATE;
      const each = SCRATCH_LEAST * 2 ** kind;
      if (!this.scratch.has(kind))
        this.scratch.set(
          kind,
          this.memory.block(each * this.limits.threads, "vram"),
        );
    }
    return { shader, at, scratch };
  }
  private scratchKind(bytes: number): number {
    const kind = Math.max(0, Math.ceil(Math.log2(bytes / SCRATCH_LEAST)));
    if (kind >= SCRATCH_KINDS)
      throw new Error(`xe2: ${bytes} bytes of scratch memory for a thread`);
    return kind;
  }

  createBuffer({ size }: { size: number; usage: number }): Buffer {
    return new Buffer(this, size, this.memory.block(size, "vram"));
  }
  createTexture(d: Parameters<gpu.GPUDevice["createTexture"]>[0]): Texture {
    const [width, height] = d.size;
    const samples = d.sampleCount ?? 1;
    if (samples !== 1 && samples !== 4)
      throw new Error(`xe2: a texture of ${samples} samples`);
    if (!(width >= 1 && height >= 1 && width <= 16384 && height <= 16384))
      throw new Error(`xe2: a texture of ${width} by ${height}`);
    return this.texture(layOf(width, height, d.format, samples, this.tiles));
  }
  private texture(lay: Lay): Texture {
    return new Texture(this, lay, this.memory.block(lay.size, "vram"));
  }
  createSampler(d: Parameters<gpu.GPUDevice["createSampler"]>[0]): Sampler {
    return new Sampler(
      samplerState(d.minFilter === "linear", d.magFilter === "linear"),
    );
  }
  createShaderModule({ code }: { code: string }): Module {
    return new Module(this, code);
  }
  createBindGroupLayout(d: { entries: gpu.GPUBindGroupLayoutEntry[] }): Layout {
    return new Layout(d.entries);
  }
  createPipelineLayout(d: {
    bindGroupLayouts: gpu.GPUBindGroupLayout[];
  }): Layouts {
    return new Layouts(d.bindGroupLayouts as Layout[]);
  }
  createBindGroup(d: {
    layout: gpu.GPUBindGroupLayout;
    entries: gpu.GPUBindGroupEntry[];
  }): Group {
    return new Group(d.layout as Layout, d.entries);
  }
  createRenderPipeline(d: gpu.GPURenderPipelineDescriptor): Pipeline {
    const samples = d.multisample?.count ?? 1;
    if (samples !== 1 && samples !== 4)
      throw new Error(`xe2: a pipeline for ${samples} samples`);
    return new Pipeline(
      this,
      d.layout === "auto" ? "auto" : (d.layout as Layouts),
      [d.vertex.module as Module, d.vertex.entryPoint],
      [d.fragment.module as Module, d.fragment.entryPoint],
      {
        buffers: d.vertex.buffers ?? [],
        targets: d.fragment.targets,
        primitive: d.primitive,
        depthStencil: d.depthStencil,
        samples,
      },
    );
  }
  async compiled(pipelines: readonly gpu.GPURenderPipeline[]): Promise<void> {
    for (const p of pipelines) await (p as Pipeline).compiled();
  }
  /** Makes machine code of a shader. (Who does it at once does it in one step.) */
  *steps(...of: Parameters<Compile>): Steps<CompiledShader> {
    const made = this.compile(...of);
    return "next" in made ? yield* made : made;
  }
  /** Goes through the steps, and lets the agent see to what else there is each time they took a PIECE. */
  async inTurns<T>(steps: Steps<T>): Promise<T> {
    let until = performance.now() + PIECE;
    for (;;) {
      const { done, value } = steps.next();
      if (done === true) return value;
      if (performance.now() < until) continue;
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (this.why !== null) throw new Error(this.why);
      until = performance.now() + PIECE;
    }
  }
  createQuerySet(): Queries {
    return new Queries(this, this.memory.block(PAGE, "system"));
  }

  /** What clears targets, some of them perhaps, and depth. */
  clearing(
    kinds: Clear[],
    targets: Texture[],
    deep: boolean,
    depth: gpu.GPURenderPassDescriptor["depthStencilAttachment"],
  ): Pipeline {
    const samples = (targets[0] ?? (depth!.view as Texture)).lay.samples;
    const formats = targets.map((t) => t.format);
    const has = depth !== undefined;
    const key = `clear ${kinds.join()} ${formats.join()} ${samples} ${deep} ${has}`;
    return this.own(key, () =>
      this.triangle(clearShader(kinds), [CLEAR_VERTEX, CLEAR_FRAGMENT], {
        buffers: [],
        targets: formats.map((format) => ({ format })),
        writes: kinds.map((k) => k !== "keep"),
        samples,
        ...(has && {
          depthStencil: {
            format: "depth32float",
            depthWriteEnabled: deep,
            depthCompare: "always",
          } as const,
        }),
      }),
    );
  }
  resolving(format: gpu.GPUTextureFormat): {
    pipeline: Pipeline;
    layout: Layout;
  } {
    const pipeline = this.own(`resolve ${format}`, () =>
      this.triangle(RESOLVE, [RESOLVE_VERTEX, RESOLVE_FRAGMENT], {
        buffers: [],
        targets: [{ format }],
        samples: 1,
      }),
    );
    return { pipeline, layout: this.resolveLayout };
  }
  private own(key: string, make: () => Pipeline): Pipeline {
    let p = this.internal.get(key);
    if (p === undefined) this.internal.set(key, (p = make()));
    return p;
  }
  private triangle(
    code: string,
    [vertex, fragment]: [string, string],
    fixed: Fixed,
  ): Pipeline {
    const m = new Module(this, code);
    return new Pipeline(this, "auto", [m, vertex], [m, fragment], fixed);
  }

  // ---------------------------------------------------------------- writing

  readonly queue: gpu.GPUQueue = {
    writeBuffer: (buffer, offset, data) => {
      const { block, size } = buffer as Buffer;
      const bytes = bytesOf(data);
      const n = bytes.length;
      if (offset + n > size)
        throw new Error(`xe2: ${offset} + ${n} of a buffer of ${size}`);
      if (n > 0) this.write(block, offset, bytes);
    },
    writeTexture: (
      { texture, origin: [x, y] = [0, 0] },
      data,
      { offset = 0, bytesPerRow },
      [width, height],
    ) => {
      if (width < 1 || height < 1) return;
      const to = texture as Texture;
      if (to.lay.samples !== 1 || x + width > to.width)
        throw new Error("xe2: that can't be written to a texture");
      if (y + height > to.height)
        throw new Error("xe2: rows beyond a texture's end");
      const lay = this.staged(width, height, to.format);
      const row = width * FORMATS[to.format].bytes;
      const bytes = bytesOf(data).subarray(offset);
      const from = this.taken(to.block, lay.size, (into, at) => {
        if (bytesPerRow === lay.pitch)
          into.set(bytes.subarray(0, lay.pitch * (height - 1) + row), at);
        else
          for (let i = 0; i < height; i++) {
            const first = i * bytesPerRow;
            into.set(bytes.subarray(first, first + row), at + i * lay.pitch);
          }
      });
      if (from !== null) this.paints.push({ to, x, y, lay, from });
    },
  };

  /** Bytes are taken as they are now, and are there before what's being recorded is drawn. */
  private write(to: Block, toOffset: number, data: Uint8Array): void {
    const size = data.length;
    const from = this.taken(to, size, (into, at) => into.set(data, at));
    if (from !== null) this.writes.push({ to, toOffset, size, from });
  }
  /** How texels lie where the CPU has them. (For the driver's copies without anything between rows.) */
  private staged(w: number, h: number, format: gpu.GPUTextureFormat): Lay {
    return linearOf(w, h, format, this.tiles ? 64 : 1);
  }
  /** Has so many bytes for `to` put where they're copied from. Null: nothing's drawn any more. */
  private taken(
    to: Block,
    size: number,
    put: (into: Uint8Array, at: number) => void,
  ): Taken | null {
    if (this.why !== null) return null;
    this.uses(to);
    const room = this.room(size);
    const from = room ?? new Uint8Array(size);
    if (from instanceof Uint8Array) put(from, 0);
    else put(from.block.bytes!, from.offset);
    return from;
  }
  /** Memory for so much that the GPU can copy from; null if there's none yet. */
  private room(size: number): { block: Block; offset: number } | null {
    let s = this.stage;
    if (s === null || s.used + size > s.block.size) s = this.nextStage(size);
    if (s.block.bytes === null) return null;
    const offset = s.used;
    s.used += up(size, 64);
    s.block.batch = this.batch;
    return { block: s.block, offset };
  }
  private nextStage(size: number): { block: Block; used: number } {
    const block = this.stages.take(size, this.batch);
    return (this.stage = { block, used: 0 });
  }

  // ---------------------------------------------------------------- drawing

  /** One at a time: what's set is as the last left it. */
  createCommandEncoder(): gpu.GPUCommandEncoder {
    return { beginRenderPass: (d) => this.pass.begin(d) };
  }

  /** What was recorded; and what's recorded from now on is another frame's. */
  private take(back: Back | null): Frame {
    const { recording: r } = this;
    epilogue(r.commands, this.odds.address);
    const frame: Frame = {
      batch: this.batch++,
      commands: r.commands.view().slice(),
      dynamic: r.dynamic.view().slice(),
      surfaces: r.surfaces.view().slice(),
      own: r.own.slice(),
      scratch: [...r.scratch],
      writes: this.writes,
      paints: this.paints,
      back,
    };
    this.writes = [];
    this.paints = [];
    this.stage = null;
    this.pass.fresh();
    return frame;
  }

  /** Gives the GPU a frame: its token, and a promise of when it's drawn, and read back. */
  private async send(f: Frame): Promise<Going> {
    // What was kept because there was no room for it gets some now.
    const kept = new Map<Uint8Array, number>();
    let more = 0;
    for (const { from } of [...f.writes, ...f.paints])
      if (from instanceof Uint8Array) {
        kept.set(from, more);
        more += up(from.length, 64);
      }
    const room = more > 0 ? this.stages.take(more, f.batch) : null;
    const source = (from: Taken): { block: Block; offset: number } =>
      from instanceof Uint8Array
        ? { block: room!, offset: kept.get(from)! }
        : from;

    const begin = new Words(512);
    const at = { odds: this.odds.address, code: this.code.address };
    const places = { ...at, dynamic: 0, surfaces: 0 };
    const [dynamicSize, surfacesSize] = [f.dynamic, f.surfaces].map((w) =>
      up(Math.max(4, w.byteLength), PAGE),
    );
    const sizes = { dynamicSize, surfacesSize };
    // (As long, whatever the addresses are.)
    prologue(begin, { ...places, ...sizes }, this.limits);
    const dynamic = up(begin.length * 4 + f.commands.byteLength, PAGE);
    const surfaces = dynamic + dynamicSize;
    const painting = this.painting(this.tiles ? f.paints : [], source);
    const reading = this.readingBack(this.tiles ? f.back : null);
    const paint = surfaces + surfacesSize;
    const read = paint + up(painting.length * 4, 64);
    const size = read + reading.length * 4;
    const block = this.frames.take(size, f.batch);
    await this.memory.settled();
    if (this.why !== null) throw new Error(this.why);

    const base = block.address;
    begin.clear();
    prologue(
      begin,
      { ...at, dynamic: base + dynamic, surfaces: base + surfaces, ...sizes },
      this.limits,
    );
    for (const { word, offset } of f.own)
      f.surfaces.set(halves(base + dynamic + offset), word);
    for (const bytes of f.scratch) {
      const kind = this.scratchKind(bytes);
      const { address } = this.scratch.get(kind)!;
      f.surfaces.set(
        scratchState(
          address,
          SCRATCH_LEAST * 2 ** kind,
          this.limits.threads,
          this.odds.address,
        ),
        (kind * SURFACE_STATE) / 4,
      );
    }
    const bytes = block.bytes!;
    bytes.set(bytesOf(begin.view()), 0);
    bytes.set(bytesOf(f.commands), begin.length * 4);
    bytes.set(bytesOf(f.dynamic), dynamic);
    bytes.set(bytesOf(f.surfaces), surfaces);
    bytes.set(bytesOf(painting.view()), paint);
    bytes.set(bytesOf(reading.view()), read);
    for (const [k, offset] of kept) room!.bytes!.set(k, offset);

    const { client, undone } = this;
    // (After all that was given to it before, and binds that aren't done.)
    if (this.copying !== null && f.paints.length > 0)
      this.run(this.copying, base + paint);
    /** By the driver, after what's drawn from it, and what was written there before. */
    const write = (
      to: Block,
      taken: Taken,
      rows: Omit<CopyRows, "offset" | "pat">,
    ): void => {
      const { block: from, offset } = source(taken);
      const all = { ...rows, offset, pat: 0 };
      const first = undone.of([this.last, to.written]);
      to.written = undone.follow((done) =>
        client.copy(from.buffer!, to.buffer!, all, first, done),
      );
    };
    for (const { to, toOffset, size, from } of f.writes) {
      const strides = { stride: size, toStride: size };
      write(to, from, { toOffset, ...strides, width: size, height: 1 });
    }
    if (this.copying === null)
      for (const { to, x, y, lay, from } of f.paints)
        write(to.block, from, {
          ...{ stride: lay.pitch, width: lay.pitch, height: lay.height },
          ...{ toOffset: offsetIn(to.lay, x, y), toStride: to.lay.pitch },
        });
    const drawn = this.run(this.rendering, base);
    this.last = drawn.token;
    if (f.back === null) return drawn;
    const back =
      this.copying === null
        ? this.readRows(f.back, drawn.token)
        : this.run(this.copying, base + read);
    // (What's written or drawn from now on waits for it, too.)
    this.last = back.token;
    const both = Promise.all([drawn.done, back.done]);
    return { token: drawn.token, done: both.then(() => {}) };
  }
  /** Runs a batch after everything that isn't done yet. */
  private run(queue: number, address: number): Going {
    const waits = this.undone.of(this.undone.tokens);
    return this.begun((done) => this.client.run(queue, address, waits, done));
  }
  /** What's read back of a linear texture, by the driver, once it's drawn. */
  private readRows({ from, x, y, lay, to }: Back, drawn: Token): Going {
    const rows = {
      ...{ offset: offsetIn(from.lay, x, y), stride: from.lay.pitch },
      ...{ toOffset: 0, toStride: lay.pitch },
      ...{ width: lay.pitch, height: lay.height, pat: 0 },
    };
    const waits = this.undone.of([drawn]);
    return this.begun((done) =>
      this.client.copy(from.block.buffer!, to.buffer!, rows, waits, done),
    );
  }
  private begun(start: (done: Done) => Token): Going {
    let token: Token = 0;
    const done = new Promise<void>((resolve, reject) => {
      token = this.undone.follow((over) =>
        start((error) => {
          over(error);
          if (error === null) resolve();
          else reject(new Error(error));
        }),
      );
    });
    // (Not everybody waits for it: that it failed is known by then.)
    done.catch(() => {});
    return { token, done };
  }
  /** The blitter's batch for what's written to textures. */
  private painting(
    paints: readonly Paint[],
    source: (from: Taken) => { block: Block; offset: number },
  ): Words {
    const b = new Words(256);
    if (paints.length === 0) return b;
    beginCopies(b, this.odds.address);
    /** What may be going on at once. */
    let now: Paint[] = [];
    for (const p of paints) {
      const { to, x, y, lay } = p;
      const over = (o: Paint): boolean =>
        o.to === to &&
        o.x < x + lay.width &&
        x < o.x + o.lay.width &&
        o.y < y + lay.height &&
        y < o.y + o.lay.height;
      if (now.some(over)) {
        betweenCopies(b, this.odds.address);
        now = [];
      }
      now.push(p);
      const { block, offset } = source(p.from);
      const { width, height } = lay;
      const from = pictureIn(block, lay, offset);
      copyTexels(b, from, [0, 0], to.picture, [x, y], width, height);
    }
    endCopies(b, this.odds.address);
    return b;
  }
  /** And the one that reads back. */
  private readingBack(back: Back | null): Words {
    const b = new Words(64);
    if (back === null) return b;
    const { from, x, y, lay, to } = back;
    const { width, height } = lay;
    const there = pictureIn(to, lay);
    beginCopies(b, this.odds.address);
    copyTexels(b, from.picture, [x, y], there, [0, 0], width, height);
    endCopies(b, this.odds.address);
    return b;
  }

  async Submit(
    _encoder: gpu.GPUCommandEncoder,
    texture: gpu.GPUTexture,
    box: Rect,
    pixels: Uint32Array,
    times: gpu.GPUQuerySet | null,
  ): Promise<number | null> {
    if (this.why !== null) throw new Error(this.why);
    const from = texture as Texture;
    const { x0, y0 } = box;
    const [w, h] = [box.x1 - x0, box.y1 - y0];
    const queries = times as Queries | null;
    this.uses(from.block);
    if (queries !== null) this.uses(queries.block);
    let back: Back | null = null;
    if (w > 0 && h > 0) {
      const lay = this.staged(w, h, from.format);
      const to = this.reading.take(lay.size, this.batch);
      back = { from, x: x0, y: y0, lay, to };
    }
    const frame = this.take(back);
    this.running.add(frame.batch);
    const sent = this.turn.then(() => this.send(frame));
    // (What can't be given to the GPU was written to nothing, and never will be.)
    this.turn = sent.catch((e: unknown) =>
      this.fail(e instanceof Error ? e.message : String(e)),
    );
    const { done } = await sent;
    await done;
    if (this.why !== null) throw new Error(this.why);
    if (back !== null) {
      const { buffer, byteOffset } = back.to.bytes!;
      const row = back.lay.pitch / 4;
      const all = new Uint32Array(buffer, byteOffset, row * h);
      for (let y = 0; y < h; y++)
        pixels.set(
          all.subarray(y * row, y * row + w),
          (y0 + y) * from.width + x0,
        );
    }
    this.finished(frame.batch);
    return queries === null ? null : this.time(queries);
  }

  /** (The driver's display takes linear pictures only: drivers/arc/display/plane.ts.) */
  CreateScreen(width: number, height: number): Texture {
    return this.texture(linearOf(width, height, "bgra8unorm"));
  }
  async Show(
    _encoder: gpu.GPUCommandEncoder,
    texture: gpu.GPUTexture,
    _box: Rect,
    times: gpu.GPUQuerySet | null,
  ): Promise<number | null> {
    if (this.why !== null) throw new Error(this.why);
    const { block, lay } = texture as Texture;
    const queries = times as Queries | null;
    this.uses(block);
    if (queries !== null) this.uses(queries.block);
    const frame = this.take(null);
    this.running.add(frame.batch);
    const sent = this.turn.then(() => this.send(frame));
    this.turn = sent.catch((e: unknown) =>
      this.fail(e instanceof Error ? e.message : String(e)),
    );
    const { token, done } = await sent;
    const { client, undone } = this;
    const { width, height, pitch: stride } = lay;
    const shown = new Promise<void>((resolve, reject) => {
      const waits = undone.of([token]);
      undone.follow((over) =>
        client.show(
          block.buffer!,
          { width, height, stride },
          waits,
          (error) => {
            over(error);
            if (error === null) resolve();
            else reject(new Error(error));
          },
        ),
      );
    });
    await Promise.all([done, shown]);
    if (this.why !== null) throw new Error(this.why);
    this.finished(frame.batch);
    return queries === null ? null : this.time(queries);
  }
  Hide(): void {
    if (this.why === null) this.client.hide();
  }

  /** Milliseconds between a pair of times. */
  private time({ block }: Queries): number {
    const { buffer, byteOffset } = block.bytes!;
    const [a, b, c, d] = new Uint32Array(buffer, byteOffset, 4);
    const wrap = 2 ** TIME_BITS;
    const [from, to] = [b * 2 ** 32 + a, d * 2 ** 32 + c].map((t) => t % wrap);
    return (((to - from + wrap) % wrap) / this.client.facts.clockHz) * 1000;
  }

  destroy(): void {
    if (this.why === null) {
      this.why = "destroyed";
      this.lose({ reason: "destroyed", message: "" });
    }
    this.memory.close();
    this.client.close();
  }
}

/** The compiler's options, and one of the device's own. */
export type DeviceOptions = Partial<Options> & {
  /**
   * False: textures are as they were before they were in tiles, which the real
   * card has drawn from: those of one sample are linear, and written and read
   * by the driver's copies. The blitter's (state/copies.ts) hadn't run there
   * when this was made: it's a way back that needs no other build, and goes
   * once pictures in tiles have been seen on the card.
   */
  tiles?: boolean;
};

/**
 * For the client's whole life: the device closes it when it's destroyed.
 * `compile`: who makes machine code, if not compile.ts.
 */
export async function createDevice(
  client: NativeClient,
  reach: Reach,
  options: DeviceOptions = {},
  compile: Compile = compiling(options),
): Promise<Xe2> {
  const device = new Device(client, reach, compile, options.tiles ?? true);
  try {
    await device.ready();
  } catch (e) {
    device.destroy();
    throw e;
  }
  return { device, presenter: device };
}
/** compile.ts, which reads a module once for all of its shaders. */
export function compiling(options: Partial<Options>) {
  const modules = new Map<string, WgslModule>();
  return function* (
    ...[code, entryPoint, samples]: Parameters<Compile>
  ): Steps<CompiledShader> {
    let m = modules.get(code);
    if (m === undefined) {
      modules.set(code, (m = parseWgsl(code)));
      yield;
    }
    return yield* compileInSteps(m, entryPoint, { ...options, samples });
  };
}
