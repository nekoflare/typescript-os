// The card, simulated as far as our batches go: does what a batch says, from
// its own words and what they point to in memory, with the shaders' code run
// by the simulated EU (../eu/). What's drawn with a batch here is what the
// card has to draw with it. It's no judge: whether the batch makes sense is
// ../state/judge.mjs's, which has to have seen it before; what this doesn't
// know, it throws at.
//
// The rasterizer is ../judge/device.ts's, but told by the state.
import type { CompiledShader } from "../../../src/gfx/xe2/compiled";
import type { Output } from "../../../src/gfx/xe2/ir";
import * as P from "../../../src/gfx/xe2/state/packets";
import type { Layout } from "../../../src/gfx/xe2/state/pack";
import { ADDRESS, FLOAT } from "../../../src/gfx/xe2/state/kinds";
import { runThread } from "../eu";
import { toBits, toFloat } from "../eu/start";
import { SPOTS } from "../judge/device";
import { key } from "../world";
import type { Given, Picture, World } from "../world";

/** Bytes from an address to the end of what's bound there; null: nothing is. */
export type Memory = { at(address: number): Uint8Array | null };
/** As parse() of ../state/judge.mjs has them. */
export type Command = { name: string; address: number; words: number };
/** How a picture of one sample lies in memory, as ../state/tiles.mjs' placesOf() wants it: `bytes` of a texel. */
export type Lies = {
  tiling: string;
  pitch: number;
  bytes: number;
  width: number;
  height: number;
};
/** A target of one sample that was drawn to: whole, its rows one after the other. */
export type Target = {
  address: number;
  /** The hardware's number of it. */
  format: number;
  width: number;
  height: number;
  /** Bytes of a pixel, and of a row in `bytes`. */
  pixel: number;
  pitch: number;
  /** And in memory. */
  lay: Lies;
  /** The fragment shaders that have drawn there. */
  by: string[];
  bytes: Uint8Array;
};
/** A draw, as it went. */
export type Drew = {
  vertex: string;
  fragment: string;
  samples: number;
  /** Drawn so often, one after the other, with nothing said in between. */
  times: number;
  /** Of one of them: pixels, and all threads' instructions. */
  pixels: number;
  threads: number;
  steps: number;
};
/** A thread that a shader ran in: what's needed to run it again. */
export type Began = {
  shader: CompiledShader;
  outputs: Output[];
  world: World;
  given: (Given | null)[];
  samples: 1 | 4;
};
export type Ran = {
  targets: Target[];
  /** What's written besides: by the commands themselves. */
  writes: { address: number; words: number[] }[];
  draws: number;
  drew: Drew[];
  /** Each shader's first thread. */
  began: Began[];
  threads: number;
  /** Instructions of all threads, and the most that one took. */
  steps: number;
  longest: number;
  /** What the EU says would go wrong. */
  faults: string[];
};
export type How = {
  /** Where the bytes of a picture are: placesOf() of ../state/tiles.mjs. */
  places: (p: Lies) => { across: Float64Array; down: Float64Array };
  /** Not 0: the math unit's results are off in the last place now and then (../eu/). */
  shaky?: number;
  /** Texture filters' weights aren't rounded to the hardware's 8 bits. */
  exact?: boolean;
  /** Shaders that aren't ours: what the EU says of what they don't wait for is let be. */
  trusted?: boolean;
};

const ONE = toBits(1);

// ---------------------------------------------------------------- words

const viewOf = (b: Uint8Array): DataView =>
  new DataView(b.buffer, b.byteOffset, b.byteLength);
/** A field of a structure in memory, by its layout. */
function field(l: Layout, b: DataView, name: string): number {
  const f = l.fields[name];
  if (f === undefined) throw new Error(`${l.name} has no ${name}`);
  const [first, last, kind] = f;
  let v = 0;
  let scale = 1;
  for (let bit = first; bit <= last;) {
    const n = Math.min(32 - (bit % 32), last + 1 - bit);
    const word = b.getUint32((bit >>> 5) * 4, true);
    v += (Math.floor(word / 2 ** (bit % 32)) % 2 ** n) * scale;
    scale *= 2 ** n;
    bit += n;
  }
  if (kind === FLOAT) return toFloat(v);
  return kind === ADDRESS ? v * 2 ** (first % 32) : v;
}
const named = (l: Layout, name: string, value: string): number =>
  l.fields[name][4]![value];

// ---------------------------------------------------------------- formats

type Format = {
  pixel: number;
  scalar: "f32" | "u32";
  read(b: DataView, at: number): number[];
  write(b: DataView, at: number, four: ArrayLike<number>): void;
};
/** The nearest of 256, which a register's float is. */
const unorm = (bits: number): number => {
  const x = toFloat(bits);
  return Math.round(Math.min(Math.max(Number.isNaN(x) ? 0 : x, 0), 1) * 255);
};
function toHalf(x: number): number {
  const sign = x < 0 || Object.is(x, -0) ? 0x8000 : 0;
  const size = Math.abs(x);
  if (Number.isNaN(x)) return 0x7e00;
  if (size >= 65520) return sign | 0x7c00;
  const e = Math.max(-14, Math.floor(Math.log2(size || 2 ** -30)));
  const n = size / 2 ** (e - 10);
  const down = Math.floor(n);
  const up = n - down > 0.5 || (n - down === 0.5 && down % 2 === 1);
  const all = down + (up ? 1 : 0);
  return size < 2 ** -14 ? sign | all : (sign | ((e + 14) << 10)) + all;
}
function fromHalf(h: number): number {
  const sign = h & 0x8000 ? -1 : 1;
  const [e, m] = [(h >> 10) & 31, h & 1023];
  if (e === 31) return m === 0 ? sign * Infinity : NaN;
  return sign * (e === 0 ? m * 2 ** -24 : (1024 + m) * 2 ** (e - 25));
}
const four = [0, 1, 2, 3];
/** By the hardware's numbers (isl.h). */
export const FORMATS: { readonly [number: number]: Format } = {
  // R8_UNORM
  320: {
    ...{ pixel: 1, scalar: "f32" },
    read: (b, at) => [toBits(b.getUint8(at) / 255), 0, 0, ONE],
    write: (b, at, v) => b.setUint8(at, unorm(v[0])),
  },
  // B8G8R8A8_UNORM
  192: {
    ...{ pixel: 4, scalar: "f32" },
    read: (b, at) => [2, 1, 0, 3].map((i) => toBits(b.getUint8(at + i) / 255)),
    write: (b, at, v) =>
      [2, 1, 0, 3].forEach((c, i) => b.setUint8(at + i, unorm(v[c]))),
  },
  // R16G16_UINT (what's too much is clamped)
  207: {
    ...{ pixel: 4, scalar: "u32" },
    read: (b, at) => [b.getUint16(at, true), b.getUint16(at + 2, true), 0, 1],
    write: (b, at, v) =>
      [0, 1].forEach((i) =>
        b.setUint16(at + i * 2, Math.min(v[i] >>> 0, 0xffff), true),
      ),
  },
  // R16G16B16A16_FLOAT
  132: {
    ...{ pixel: 8, scalar: "f32" },
    read: (b, at) =>
      four.map((i) => toBits(fromHalf(b.getUint16(at + i * 2, true)))),
    write: (b, at, v) =>
      four.forEach((i) => b.setUint16(at + i * 2, toHalf(toFloat(v[i])), true)),
  },
  // R32G32B32A32_UINT, and _FLOAT
  2: {
    ...{ pixel: 16, scalar: "u32" },
    read: (b, at) => four.map((i) => b.getUint32(at + i * 4, true)),
    write: (b, at, v) =>
      four.forEach((i) => b.setUint32(at + i * 4, v[i] >>> 0, true)),
  },
  0: {
    ...{ pixel: 16, scalar: "f32" },
    read: (b, at) => four.map((i) => b.getUint32(at + i * 4, true)),
    write: (b, at, v) =>
      four.forEach((i) => b.setUint32(at + i * 4, v[i] >>> 0, true)),
  },
};

/** What's at an address, as registers have it. How several samples lie is nobody's but the card's: those begin with nothing in them. */
class Image {
  readonly picture: Picture;
  readonly drawnBy = new Set<string>();
  constructor(
    memory: Memory,
    readonly address: number,
    readonly number: number,
    private readonly tiling: string,
    private readonly rows: number,
    places: How["places"],
    width: number,
    height: number,
    samples: number,
  ) {
    const format = FORMATS[number];
    if (format === undefined) throw new Error(`format ${number}`);
    const texels = new Uint32Array(width * height * samples * 4);
    const { scalar } = format;
    this.picture = { width, height, samples, scalar, texels };
    if (samples > 1) return;
    const { across, down } = places(this.lay);
    const b = viewOf(memory.at(address)!);
    for (let y = 0; y < height; y++)
      for (let x = 0; x < width; x++)
        texels.set(
          format.read(b, down[y] + across[x * format.pixel]),
          (y * width + x) * 4,
        );
  }
  private get lay(): Lies {
    const { width, height } = this.picture;
    const bytes = FORMATS[this.number].pixel;
    return { tiling: this.tiling, pitch: this.rows, bytes, width, height };
  }
  /** What a format can't hold is lost on the way, as in memory. */
  put(at: number, values: number[]): void {
    const format = FORMATS[this.number];
    this.picture.texels.set(kept(format, values), at);
  }
  target(): Target {
    const { width, height, texels } = this.picture;
    const { address, lay, number: format } = this;
    const { pixel, write } = FORMATS[format];
    const pitch = width * pixel;
    const bytes = new Uint8Array(pitch * height);
    const to = viewOf(bytes);
    for (let n = 0; n < width * height; n++)
      write(to, n * pixel, texels.subarray(n * 4, n * 4 + 4));
    const by = [...this.drawnBy];
    return { address, format, width, height, pitch, pixel, lay, by, bytes };
  }
}
const cell = new DataView(new ArrayBuffer(16));
const kept = (f: Format, values: number[]): number[] => {
  f.write(cell, 0, values);
  return f.read(cell, 0);
};

type Corner = { at: number[]; values: number[] };

// ---------------------------------------------------------------- a batch

const FACTORS: { [n: number]: (alpha: number) => number } = {
  1: () => 1, // ONE
  3: (a) => a, // SRC_ALPHA
  17: () => 0, // ZERO
  19: (a) => 1 - a, // INV_SRC_ALPHA
};

export function simulate(
  commands: readonly Command[],
  memory: Memory,
  shaders: readonly CompiledShader[],
  { places, shaky = 0, exact = false, trusted = false }: How,
): Ran {
  const ran: Ran = {
    ...{ targets: [], writes: [], draws: 0, drew: [], began: [] },
    ...{ threads: 0, steps: 0, longest: 0, faults: [] },
  };
  const bytesAt = (address: number): Uint8Array => {
    const b = memory.at(address);
    if (b === null) throw new Error(`nothing's at 0x${address.toString(16)}`);
    return b;
  };
  const there = (address: number): DataView => viewOf(bytesAt(address));
  /** The last of each command. */
  const now = new Map<string, number>();
  const get = (l: Layout, name: string, at = 0): number => {
    const address = now.get(l.name);
    if (address === undefined) throw new Error(`nobody said ${l.name}`);
    return field(l, there(address + at), name);
  };
  const images = new Map<number, Image>();
  const buffers = new Map<string, Uint32Array>();
  const deep = new Map<number, Float32Array>();

  const codeOf = shaders.map((s) => ({
    s,
    bytes: new Uint8Array(s.code.buffer, s.code.byteOffset, s.code.byteLength),
  }));
  const shaderAt = (address: number, stage: string): CompiledShader => {
    const b = bytesAt(address);
    const found = codeOf.find(
      ({ s, bytes }) => s.stage === stage && bytes.every((x, i) => x === b[i]),
    );
    if (found === undefined) throw new Error(`no ${stage} shader is there`);
    return found.s;
  };
  let turn = 0;
  const thread = (
    s: CompiledShader,
    outputs: Output[],
    world: World,
    given: (Given | null)[],
    samples: 1 | 4,
  ) => {
    const r = runThread(s, outputs, world, given, {
      ...{ samples, exact, trusted, most: 5e6 },
      shaky: shaky === 0 ? 0 : shaky * 7919 + turn++,
    });
    if (!ran.began.some((b) => b.shader === s))
      ran.began.push({ shader: s, outputs, world, given, samples });
    ran.threads++;
    ran.steps += r.steps;
    ran.longest = Math.max(ran.longest, r.steps);
    for (const f of [...r.faults, ...(trusted ? [] : r.hazards)])
      if (ran.faults.length < 20)
        ran.faults.push(`${s.entryPoint}, instruction ${f.at}: ${f.what}`);
    return r.results;
  };

  // -------------------------------------------------------------- bound

  const S = P.RENDER_SURFACE_STATE;
  const image = (b: DataView): Image => {
    const address = field(S, b, "SurfaceBaseAddress");
    let i = images.get(address);
    if (i === undefined) {
      const tiles = field(S, b, "TileMode");
      const tiling = ["LINEAR", "TILE64", "XMAJOR", "TILE4"][tiles];
      i = new Image(
        memory,
        address,
        field(S, b, "SurfaceFormat"),
        tiling,
        field(S, b, "SurfacePitch") + 1,
        places,
        field(S, b, "Width") + 1,
        field(S, b, "Height") + 1,
        2 ** field(S, b, "NumberofMultisamples"),
      );
      images.set(address, i);
    }
    return i;
  };
  /** What a stage's tables say. */
  const bound = (stage: "VS" | "PS", s: CompiledShader) => {
    const world: World = {
      buffers: new Map(),
      textures: new Map(),
      samplers: new Map(),
    };
    const targets: (Image | null)[] = [];
    const surfaces = get(P.STATE_BASE_ADDRESS, "SurfaceStateBaseAddress");
    if (s.surfaces.length > 0) {
      const tables = get(
        P._3DSTATE_BINDING_TABLE_POOL_ALLOC,
        "BindingTablePoolBaseAddress",
      );
      const table = there(
        tables +
          (stage === "VS"
            ? get(
                P._3DSTATE_BINDING_TABLE_POINTERS_VS,
                "PointertoVSBindingTable",
              )
            : get(
                P._3DSTATE_BINDING_TABLE_POINTERS_PS,
                "PointertoPSBindingTable",
              )),
      );
      s.surfaces.forEach((use, i) => {
        const b = there(surfaces + table.getUint32(i * 4, true));
        const type = field(S, b, "SurfaceType");
        if (use.kind === "target") {
          targets.push(type === 7 ? null : image(b));
          return;
        }
        if (use.kind === "texture") {
          world.textures.set(key(use), image(b).picture);
          return;
        }
        const address = field(S, b, "SurfaceBaseAddress");
        const size =
          field(S, b, "Width") +
          field(S, b, "Height") * 2 ** 7 +
          field(S, b, "Depth") * 2 ** 21 +
          1;
        const at = `${address} ${size}`;
        let words = buffers.get(at);
        if (words === undefined) {
          const bytes = Uint8Array.from(bytesAt(address).subarray(0, size));
          words = new Uint32Array(bytes.buffer, 0, size >> 2);
          buffers.set(at, words);
        }
        world.buffers.set(key(use), words);
      });
    }
    if (s.samplers.length > 0) {
      const at =
        get(P.STATE_BASE_ADDRESS, "DynamicStateBaseAddress") +
        (stage === "VS"
          ? get(P._3DSTATE_SAMPLER_STATE_POINTERS_VS, "PointertoVSSamplerState")
          : get(
              P._3DSTATE_SAMPLER_STATE_POINTERS_PS,
              "PointertoPSSamplerState",
            ));
      s.samplers.forEach((use, i) => {
        const mag = field(P.SAMPLER_STATE, there(at + i * 16), "MagModeFilter");
        world.samplers.set(key(use), {
          linear: mag === named(P.SAMPLER_STATE, "MagModeFilter", "LINEAR"),
        });
      });
    }
    return { world, targets };
  };

  // -------------------------------------------------------------- a draw

  /** The draw before: its command, how much had been said then, and whether nothing's another when it's drawn once more. */
  let before: { words: string; said: number; settled: boolean } | null = null;
  let said = 0;
  const draw = (command: Command): void => {
    ran.draws++;
    const words = bytesAt(command.address)
      .subarray(0, P._3DPRIMITIVE_EXTENDED.first.length * 4)
      .join();
    const last = before;
    if (
      last !== null &&
      last.settled &&
      last.words === words &&
      last.said === said
    ) {
      const drew = ran.drew.at(-1)!;
      drew.times++;
      ran.threads += drew.threads;
      ran.steps += drew.steps;
      return;
    }
    const [threads, steps] = [ran.threads, ran.steps];
    let covers = 0;
    const code = get(P.STATE_BASE_ADDRESS, "InstructionBaseAddress");
    const vs = shaderAt(
      code + get(P._3DSTATE_VS, "KernelStartPointer"),
      "vertex",
    );
    const fs = shaderAt(
      code + get(P._3DSTATE_PS, "KernelStartPointer0"),
      "fragment",
    );
    const v = bound("VS", vs);
    const f = bound("PS", fs);
    const samples = 2 ** get(P._3DSTATE_MULTISAMPLE, "NumberofMultisamples");
    if (samples !== 1 && samples !== 4) throw new Error(`${samples} samples`);
    const dynamic = get(P.STATE_BASE_ADDRESS, "DynamicStateBaseAddress");
    const blending = there(
      dynamic + get(P._3DSTATE_BLEND_STATE_POINTERS, "BlendStatePointer"),
    );
    const entryOf = (n: number): DataView =>
      new DataView(blending.buffer, blending.byteOffset + 4 + n * 8);
    // Without blending, and nobody asking for a depth, or for what's drawn to, it only comes to the same again.
    before = {
      ...{ words, said },
      settled:
        get(P._3DSTATE_WM_DEPTH_STENCIL, "DepthTestEnable") === 0 &&
        f.targets.every(
          (t, n) =>
            t === null ||
            (field(
              P.BLEND_STATE_ENTRY,
              entryOf(n),
              "ColorBufferBlendEnable",
            ) === 0 &&
              ![v, f].some((s) =>
                [...s.world.textures.values()].includes(t.picture),
              )),
        ),
    };

    // Vertices.
    const { attributes, outputs: locations, system } = vs.vertex!;
    const elements = attributes.map((location, i) => {
      const b = there(now.get("3DSTATE_VERTEX_ELEMENTS")! + 4 + i * 8);
      const e = (name: string) => field(P.VERTEX_ELEMENT_STATE, b, name);
      const buffer = there(now.get("3DSTATE_VERTEX_BUFFERS")! + 4);
      return {
        location,
        offset: e("SourceElementOffset"),
        controls: four.map((n) => e(`Component${n}Control`)),
        pitch: field(P.VERTEX_BUFFER_STATE, buffer, "BufferPitch"),
        from: field(P.VERTEX_BUFFER_STATE, buffer, "BufferStartingAddress"),
        size: field(P.VERTEX_BUFFER_STATE, buffer, "BufferSize"),
      };
    });
    if (system) {
      const [a, b] = [P._3DSTATE_VF_SGVS, P._3DSTATE_VF_SGVS_2];
      // (Which of the last element's is what: compiled.ts.)
      const as = [
        get(b, "XP0ComponentNumber"),
        get(b, "XP1ComponentNumber"),
        get(a, "VertexIDComponentNumber"),
        get(a, "InstanceIDComponentNumber"),
      ];
      if (as.join() !== "0,1,2,3")
        throw new Error(`the vertices' numbers are at ${as.join()}`);
    }
    const wanted: Output[] = four.map((comp) => ({
      ...{ kind: "position", comp, type: "f32" },
    }));
    for (const location of locations)
      for (const comp of four)
        wanted.push({ kind: "varying", location, comp, type: "u32" });
    const D = P._3DPRIMITIVE_EXTENDED;
    const say = (name: string): number =>
      field(D, there(command.address), name);
    const [count, first] = [
      say("VertexCountPerInstance"),
      say("StartVertexLocation"),
    ];
    const random = say("VertexAccessType") === 1;
    const indices = random
      ? there(get(P._3DSTATE_INDEX_BUFFER, "BufferStartingAddress"))
      : null;
    const strip = get(P._3DSTATE_VF_TOPOLOGY, "PrimitiveTopologyType") === 5;
    const base = say("StartInstanceLocation");
    for (let instance = 0; instance < say("InstanceCount"); instance++) {
      const order = Array.from({ length: count }, (_, n) =>
        indices === null ? first + n : indices.getUint32((first + n) * 4, true),
      );
      const all = [...new Set(order)];
      const corners = new Map<number, Corner>();
      for (let at = 0; at < all.length; at += 16) {
        const some = all.slice(at, at + 16);
        const given = Array.from({ length: 16 }, (_, i): Given | null => {
          const index = some[i];
          if (index === undefined) return null;
          return (x) => {
            if (x.kind === "vertex_index") return index;
            if (x.kind === "instance_index") return base + instance;
            if (x.kind !== "attribute") return 0;
            const e = elements.find((e) => e.location === x.location)!;
            // (STORE_1_FP; and what isn't STORE_SRC is a zero.)
            if (e.controls[x.comp] === 3) return ONE;
            if (e.controls[x.comp] !== 1) return 0;
            const from = index * e.pitch + e.offset + x.comp * 4;
            return from + 4 > e.size
              ? 0
              : there(e.from + from).getUint32(0, true);
          };
        });
        thread(vs, wanted, v.world, given, 1).forEach(({ outputs }, i) => {
          if (i < some.length)
            corners.set(some[i], {
              at: outputs.slice(0, 4).map(toFloat),
              values: outputs.slice(4),
            });
        });
      }
      for (let i = 0; i + 2 < count; i += strip ? 1 : 3) {
        // (Every other one of a strip goes the other way round.)
        const three =
          strip && i % 2 === 1 ? [i, i + 2, i + 1] : [i, i + 1, i + 2];
        triangle(three.map((n) => corners.get(order[n])!));
      }
    }
    ran.drew.push({
      ...{ vertex: vs.entryPoint, fragment: fs.entryPoint, samples },
      ...{ times: 1, pixels: covers },
      threads: ran.threads - threads,
      steps: ran.steps - steps,
    });

    function triangle(corners: Corner[]): void {
      const view = there(
        dynamic +
          get(
            P._3DSTATE_VIEWPORT_STATE_POINTERS_SF_CLIP,
            "SFClipViewportPointer",
          ),
      );
      const m = (name: string): number =>
        field(P.SF_CLIP_VIEWPORT, view, `ViewportMatrixElementm${name}`);
      const cut = there(
        dynamic + get(P._3DSTATE_SCISSOR_STATE_POINTERS, "ScissorRectPointer"),
      );
      const edge = (name: string): number =>
        field(P.SCISSOR_RECT, cut, `ScissorRectangle${name}`);
      const [a, b, c] = corners.map(({ at: [x, y, , w] }) => [
        x * m("00") + w * m("30"),
        y * m("11") + w * m("31"),
        w,
      ]);
      const depthOf = ({ at }: Corner): number =>
        at[2] * m("22") + at[3] * m("32");
      const cross = (p: number[], q: number[]): number[] => [
        p[1] * q[2] - p[2] * q[1],
        p[2] * q[0] - p[0] * q[2],
        p[0] * q[1] - p[1] * q[0],
      ];
      const edges = [cross(b, c), cross(c, a), cross(a, b)];
      const det = a[0] * edges[0][0] + a[1] * edges[0][1] + a[2] * edges[0][2];
      if (!(Math.abs(det) > 0)) return;
      // (Down is up here: what goes counterclockwise is below 0.)
      const R = P._3DSTATE_RASTER;
      if (get(R, "CullMode") === named(R, "CullMode", "BACK")) {
        const ccw = get(R, "FrontWinding") !== 0;
        if (det > 0 === ccw) return;
      } else if (get(R, "CullMode") !== named(R, "CullMode", "NONE"))
        throw new Error("it's culled in another way");
      for (const e of edges) for (let i = 0; i < 3; i++) e[i] /= det;
      /** Each corner's part, over w; null if it's outside. */
      const parts = (px: number, py: number): number[] | null => {
        const out = [0, 0, 0];
        for (let i = 0; i < 3; i++) {
          const [p, q, r] = edges[i];
          out[i] = p * px + q * py + r;
          if (out[i] < 0 || (out[i] === 0 && !(p > 0 || (p === 0 && q > 0))))
            return null;
        }
        return out;
      };
      const mixed = (k: number[], of: (c: Corner) => number): number =>
        k[0] * of(corners[0]) + k[1] * of(corners[1]) + k[2] * of(corners[2]);
      const spots = samples === 1 ? [[0, 0]] : SPOTS;
      let [left, top, right, bottom] = [
        edge("XMin"),
        edge("YMin"),
        edge("XMax") + 1,
        edge("YMax") + 1,
      ];
      const size = f.targets.find((t) => t !== null)?.picture;
      right = Math.min(
        right,
        size?.width ?? field(P.SF_CLIP_VIEWPORT, view, "XMaxViewPort") + 1,
      );
      bottom = Math.min(
        bottom,
        size?.height ?? field(P.SF_CLIP_VIEWPORT, view, "YMaxViewPort") + 1,
      );
      if (a[2] > 0 && b[2] > 0 && c[2] > 0) {
        const xs = [a, b, c].map((p) => p[0] / p[2]);
        const ys = [a, b, c].map((p) => p[1] / p[2]);
        left = Math.max(left, Math.floor(Math.min(...xs)));
        right = Math.min(right, Math.ceil(Math.max(...xs)));
        top = Math.max(top, Math.floor(Math.min(...ys)));
        bottom = Math.min(bottom, Math.ceil(Math.max(...ys)));
      }

      // What's covered, in squares of two by two.
      type Pixel = {
        x: number;
        y: number;
        there: number;
        z: number[];
        given: Given;
      };
      const squares = new Map<string, (Pixel | null)[]>();
      const { inputs } = fs.fragment!;
      for (let y = top; y < bottom; y++)
        for (let x = left; x < right; x++) {
          let covered = 0;
          const z: number[] = [];
          spots.forEach(([dx, dy], i) => {
            const k = parts(x + 0.5 + dx, y + 0.5 + dy);
            if (k === null || !(k[0] + k[1] + k[2] > 0)) return;
            const d = mixed(k, depthOf);
            if (d < 0 || d > 1) return;
            z[i] = Math.fround(d);
            covered |= 1 << i;
          });
          if (covered === 0) continue;
          covers++;
          const k = edges.map(([p, q, r]) => p * (x + 0.5) + q * (y + 0.5) + r);
          const total = k[0] + k[1] + k[2];
          const position = [x + 0.5, y + 0.5, mixed(k, depthOf), total];
          const values = new Map<number, number>();
          for (const { location, flat } of inputs)
            for (const comp of four) {
              const n = locations.indexOf(location) * 4 + comp;
              // (The first corner's is a flat one's.)
              let bits = corners[0].values[n];
              const of = (c: Corner): number => toFloat(c.values[n]);
              if (!flat)
                bits = toBits(
                  fs.fragment!.linear
                    ? mixed(k, (c) => of(c) * c.at[3])
                    : mixed(k, of) / total,
                );
              values.set(location * 4 + comp, bits);
            }
          const given: Given = (i) =>
            i.kind === "position"
              ? toBits(position[i.comp])
              : i.kind === "varying"
                ? values.get(i.location * 4 + i.comp)!
                : 0;
          const at = `${x >> 1} ${y >> 1}`;
          let square = squares.get(at);
          if (square === undefined)
            squares.set(at, (square = [null, null, null, null]));
          square[(y & 1) * 2 + (x & 1)] = { x, y, there: covered, z, given };
        }
      const lanes = [...squares.values()].flat();
      for (let at = 0; at < lanes.length; at += 16) {
        const some = lanes.slice(at, at + 16);
        while (some.length < 16) some.push(null);
        pixels(some);
      }
    }

    function pixels(
      some: ({
        x: number;
        y: number;
        there: number;
        z: number[];
        given: Given;
      } | null)[],
    ): void {
      const wanted: Output[] = f.targets.flatMap((_, location) =>
        four.map((comp): Output => ({
          ...{ kind: "color", location, comp, type: "u32" },
        })),
      );
      const { sampleMask } = fs.fragment!;
      if (sampleMask) wanted.push({ kind: "sample_mask", type: "u32" });
      const results = thread(
        fs,
        wanted,
        f.world,
        some.map((p) => p?.given ?? null),
        samples as 1 | 4,
      );
      const W = P._3DSTATE_WM_DEPTH_STENCIL;
      const test = get(W, "DepthTestEnable") !== 0;
      const greater =
        get(W, "DepthTestFunction") ===
        named(W, "DepthTestFunction", "GREATER");
      if (
        test &&
        !greater &&
        get(W, "DepthTestFunction") !== named(W, "DepthTestFunction", "ALWAYS")
      )
        throw new Error("another test of depth");
      let depth: Float32Array | null = null;
      const size = f.targets.find((t) => t !== null)?.picture;
      const width = size?.width ?? get(P._3DSTATE_DEPTH_BUFFER, "Width") + 1;
      if (test) {
        const at = get(P._3DSTATE_DEPTH_BUFFER, "SurfaceBaseAddress");
        depth = deep.get(at) ?? null;
        if (depth === null) {
          const height = get(P._3DSTATE_DEPTH_BUFFER, "Height") + 1;
          deep.set(at, (depth = new Float32Array(width * height * samples)));
        }
      }
      results.forEach(({ alive, outputs }, lane) => {
        const p = some[lane];
        if (p === null || !alive) return;
        const at = (p.y * width + p.x) * samples;
        let live = p.there;
        if (sampleMask) live &= outputs[outputs.length - 1];
        for (let s = 0; s < samples; s++) {
          if ((live & (1 << s)) === 0) continue;
          if (depth !== null) {
            if (greater && !(p.z[s] > depth[at + s])) continue;
            if (get(W, "DepthBufferWriteEnable") !== 0) depth[at + s] = p.z[s];
          }
          f.targets.forEach((t, n) => {
            if (t === null) return;
            blend(t, (at + s) * 4, outputs.slice(n * 4, n * 4 + 4), n);
          });
        }
      });

      function blend(t: Image, at: number, from: number[], n: number): void {
        const entry = entryOf(n);
        const e = (name: string): number =>
          field(P.BLEND_STATE_ENTRY, entry, name);
        const off = ["Red", "Green", "Blue", "Alpha"].map(
          (c) => e(`WriteDisable${c}`) !== 0,
        );
        if (off.every((x) => x)) return;
        if (off.some((x) => x)) throw new Error("only some of a color");
        t.drawnBy.add(fs.entryPoint);
        if (e("ColorBufferBlendEnable") === 0) return t.put(at, from);
        const alpha = toFloat(from[3]);
        const by = (name: string): number => {
          const g = FACTORS[e(name)];
          if (g === undefined) throw new Error(`${name} ${e(name)}`);
          return g(alpha);
        };
        const apart = field(
          P.BLEND_STATE,
          blending,
          "IndependentAlphaBlendEnable",
        );
        const old = t.picture.texels;
        t.put(
          at,
          from.map((x, i) => {
            const which = i === 3 && apart !== 0 ? "Alpha" : "";
            return toBits(
              toFloat(x) * by(`Source${which}BlendFactor`) +
                toFloat(old[at + i]) * by(`Destination${which}BlendFactor`),
            );
          }),
        );
      }
    }
  };

  const clock = (): number[] => [
    ran.steps >>> 0,
    Math.floor(ran.steps / 2 ** 32),
  ];
  for (const c of commands) {
    now.set(c.name, c.address);
    if (c.name === "3DPRIMITIVE") {
      draw(c);
      continue;
    }
    if (c.name === "MI_STORE_REGISTER_MEM") {
      // (The clock, half by half: here it's instructions that go by.)
      const b = there(c.address);
      const address = b.getUint32(8, true) + b.getUint32(12, true) * 2 ** 32;
      const high = (b.getUint32(4, true) & 4) !== 0;
      ran.writes.push({ address, words: [clock()[high ? 1 : 0]] });
      continue;
    }
    if (c.name !== "PIPE_CONTROL") said++;
    if (c.name === "PIPE_CONTROL") {
      const l = P.PIPE_CONTROL;
      const op = get(l, "PostSyncOperation");
      const address = get(l, "Address");
      if (op === named(l, "PostSyncOperation", "Write Immediate Data")) {
        const b = there(c.address);
        ran.writes.push({
          address,
          words: [b.getUint32(16, true), b.getUint32(20, true)],
        });
      } else if (op !== 0) ran.writes.push({ address, words: clock() });
    } else if (c.name === "MI_STORE_DATA_IMM") {
      const b = there(c.address);
      const address = b.getUint32(4, true) + b.getUint32(8, true) * 2 ** 32;
      ran.writes.push({ address, words: [b.getUint32(12, true)] });
    }
  }
  for (const i of images.values())
    if (i.picture.samples === 1 && i.drawnBy.size > 0)
      ran.targets.push(i.target());
  return ran;
}
