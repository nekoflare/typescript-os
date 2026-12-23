// virgl's commands (virgl_protocol.h), as device.ts tells them: each is
// written into a stream, which goes to the GPU's side in pieces as it gets
// long, always between two commands. The numbers in them are Gallium's
// (p_defines.h) and virgl's (virgl_hw.h). Only what device.ts needs is here.
import type { Box } from "@/posix/renderer";

// Commands.
const CREATE_OBJECT = 1;
const BIND_OBJECT = 2;
const DESTROY_OBJECT = 3;
const SET_VIEWPORT_STATE = 4;
const SET_FRAMEBUFFER_STATE = 5;
const SET_VERTEX_BUFFERS = 6;
const CLEAR = 7;
const DRAW_VBO = 8;
const RESOURCE_INLINE_WRITE = 9;
const SET_SAMPLER_VIEWS = 10;
const SET_INDEX_BUFFER = 11;
const SET_SCISSOR_STATE = 15;
const BLIT = 16;
const BIND_SAMPLER_STATES = 18;
const BEGIN_QUERY = 19;
const END_QUERY = 20;
const GET_QUERY_RESULT = 21;
const SET_UNIFORM_BUFFER = 27;
const BIND_SHADER = 31;
const SET_SHADER_BUFFERS = 34;
const COPY_TRANSFER3D = 45;

/** Kinds of objects, which are made once and then named by a number. */
export const OBJECT = {
  BLEND: 1,
  RASTERIZER: 2,
  DSA: 3,
  SHADER: 4,
  VERTEX_ELEMENTS: 5,
  SAMPLER_VIEW: 6,
  SAMPLER_STATE: 7,
  SURFACE: 8,
  QUERY: 9,
} as const;
export type ObjectKind = (typeof OBJECT)[keyof typeof OBJECT];

export const STAGES = { vertex: 0, fragment: 1 } as const;
export type Stage = (typeof STAGES)[keyof typeof STAGES];

/** What a resource is for. A buffer is for one thing only. */
export const BIND = {
  DEPTH_STENCIL: 1 << 0,
  RENDER_TARGET: 1 << 1,
  SAMPLER_VIEW: 1 << 3,
  VERTEX_BUFFER: 1 << 4,
  INDEX_BUFFER: 1 << 5,
  CONSTANT_BUFFER: 1 << 6,
  SHADER_BUFFER: 1 << 14,
  /** The host's memory, where it puts a query's result. */
  CUSTOM: 1 << 17,
  /** It's on a screen. */
  SCANOUT: 1 << 18,
  /** Only the memory it was given, from which commands copy. */
  STAGING: 1 << 19,
} as const;

/** Targets (enum pipe_texture_target). */
export const BUFFER = 0;
export const TEXTURE_2D = 2;

export const CLEAR_DEPTH = 1;
export const CLEAR_COLOR0 = 4;

/** PIPE_QUERY_TIME_ELAPSED. */
const TIME_ELAPSED = 4;

/** As much as goes at once, in words of 32 bits: the longest command, whose length has 16 bits, and no more. */
const PIECE = 0x10000;
const LONGEST = 0xffff;
/** An inline write's words before its data, and a shader's before its text. */
const WRITE_HEAD = 11;
const SHADER_HEAD = 5;

export class Commands {
  private readonly words = new Uint32Array(PIECE);
  private readonly floats = new Float32Array(this.words.buffer);
  private readonly bytes = new Uint8Array(this.words.buffer);
  private used = 0;

  /** `send` may not keep what it's given. */
  constructor(private readonly send: (commands: Uint32Array) => void) {}

  /** What was written so far is on its way. */
  flush(): void {
    if (this.used === 0) return;
    this.send(this.words.subarray(0, this.used));
    this.used = 0;
  }

  /** What's in another stream comes after this one's, and both are on their way. */
  flushWith(after: Commands): void {
    if (this.used + after.used <= PIECE) {
      this.words.set(after.words.subarray(0, after.used), this.used);
      this.used += after.used;
      after.used = 0;
    }
    this.flush();
    after.flush();
  }

  /** Begins a command of `length` words after its first: where those are. */
  private begin(command: number, kind: number, length: number): number {
    if (length > LONGEST) throw new Error(`a command of ${length} words`);
    if (this.used + 1 + length > PIECE) this.flush();
    const at = this.used;
    this.words[at] = (command | (kind << 8) | (length << 16)) >>> 0;
    this.used = at + 1 + length;
    return at + 1;
  }
  private say(command: number, kind: number, ...words: number[]): void {
    this.words.set(words, this.begin(command, kind, words.length));
  }

  // ---------------------------------------------------------------- objects

  bind(kind: ObjectKind, object: number): void {
    this.say(BIND_OBJECT, kind, object);
  }
  destroy(kind: ObjectKind, object: number): void {
    this.say(DESTROY_OBJECT, kind, object);
  }

  /** `target`: VIRGL_OBJ_BLEND_S2's bits, for every target. */
  blend(object: number, target: number): void {
    const at = this.begin(CREATE_OBJECT, OBJECT.BLEND, 11);
    this.words.set([object, 0, 0], at);
    this.words.fill(target >>> 0, at + 3, at + 11);
  }
  depthStencil(object: number, s0: number): void {
    this.say(CREATE_OBJECT, OBJECT.DSA, object, s0, 0, 0, 0);
  }
  rasterizer(object: number, s0: number): void {
    const at = this.begin(CREATE_OBJECT, OBJECT.RASTERIZER, 9);
    this.words.set([object, s0, 0, 0, 0, 0, 0, 0, 0], at);
    // (A point's size, and a line's width.)
    this.floats[at + 2] = this.floats[at + 5] = 1;
  }
  /** Each element: its offset, 0, its buffer and its format. */
  vertexElements(object: number, elements: number[]): void {
    this.say(CREATE_OBJECT, OBJECT.VERTEX_ELEMENTS, object, ...elements);
  }
  /** TGSI's text, which is ASCII, and how many tokens that is at most. */
  shader(object: number, stage: Stage, text: string, tokens: number): void {
    // (With a zero at its end.)
    const bytes = text.length + 1;
    const most = (LONGEST - SHADER_HEAD) * 4;
    for (let from = 0; from < bytes; from += most) {
      const n = Math.min(most, bytes - from);
      const length = SHADER_HEAD + Math.ceil(n / 4);
      const at = this.begin(CREATE_OBJECT, OBJECT.SHADER, length);
      // All of its length first, and from then on where it goes on.
      const place = from === 0 ? bytes : (from | 0x80000000) >>> 0;
      this.words.set([object, stage, place, tokens, 0], at);
      this.words[at + length - 1] = 0;
      const to = (at + SHADER_HEAD) * 4;
      for (let i = 0; i < n && from + i < text.length; i++)
        this.bytes[to + i] = text.charCodeAt(from + i);
    }
  }
  samplerState(object: number, s0: number): void {
    this.say(
      CREATE_OBJECT,
      OBJECT.SAMPLER_STATE,
      object,
      s0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
    );
  }
  /** All of a 2D texture, as it is. */
  samplerView(object: number, resource: number, format: number): void {
    const swizzle = 0 | (1 << 3) | (2 << 6) | (3 << 9);
    const as = (format | (TEXTURE_2D << 24)) >>> 0;
    const kind = OBJECT.SAMPLER_VIEW;
    this.say(CREATE_OBJECT, kind, object, resource, as, 0, 0, swizzle);
  }
  surface(object: number, resource: number, format: number): void {
    this.say(CREATE_OBJECT, OBJECT.SURFACE, object, resource, format, 0, 0);
  }
  /** Of how long the GPU takes from its beginning to its end; the result goes into `resource`. */
  timeQuery(object: number, resource: number): void {
    this.say(CREATE_OBJECT, OBJECT.QUERY, object, TIME_ELAPSED, 0, resource);
  }

  // ------------------------------------------------------------------ state

  /** What's drawn into: surfaces, 0 for no depth. */
  framebuffer(colors: number[], depth: number): void {
    this.say(SET_FRAMEBUFFER_STATE, 0, colors.length, depth, ...colors);
  }
  /** From clip space, whose y goes up and whose z is 0 to 1, to pixels from the top left. */
  viewport(width: number, height: number): void {
    const at = this.begin(SET_VIEWPORT_STATE, 0, 7);
    this.words[at] = 0;
    const [x, y] = [width / 2, height / 2];
    this.floats.set([x, -y, 1, x, y, 0], at + 1);
  }
  scissor(x: number, y: number, width: number, height: number): void {
    const low = (x | (y << 16)) >>> 0;
    const high = ((x + width) | ((y + height) << 16)) >>> 0;
    this.say(SET_SCISSOR_STATE, 0, 0, low, high);
  }
  /** Each buffer: its stride, 0, and its resource. */
  vertexBuffers(buffers: number[]): void {
    this.say(SET_VERTEX_BUFFERS, 0, ...buffers);
  }
  /** Of numbers of 32 bits. */
  indexBuffer(resource: number): void {
    this.say(SET_INDEX_BUFFER, 0, resource, 4, 0);
  }
  bindShader(stage: Stage, shader: number): void {
    this.say(BIND_SHADER, 0, shader, stage);
  }
  uniformBuffer(
    stage: Stage,
    slot: number,
    resource: number,
    offset: number,
    bytes: number,
  ): void {
    this.say(SET_UNIFORM_BUFFER, 0, stage, slot, offset, bytes, resource);
  }
  shaderBuffer(
    stage: Stage,
    slot: number,
    resource: number,
    offset: number,
    bytes: number,
  ): void {
    this.say(SET_SHADER_BUFFERS, 0, stage, slot, offset, bytes, resource);
  }
  samplerViewAt(stage: Stage, slot: number, view: number): void {
    this.say(SET_SAMPLER_VIEWS, 0, stage, slot, view);
  }
  samplerStateAt(stage: Stage, slot: number, state: number): void {
    this.say(BIND_SAMPLER_STATES, 0, stage, slot, state);
  }

  // ---------------------------------------------------------------- drawing

  /** Everything of the targets that `which` says: `color`'s four numbers as they're for floats, or for integers. */
  clear(
    which: number,
    color: readonly number[],
    integers: boolean,
    depth: number,
  ): void {
    const at = this.begin(CLEAR, 0, 8);
    this.words[at] = which;
    (integers ? this.words : this.floats).set(color, at + 1);
    // (Of 64 bits.)
    this.words.set(new Uint32Array(new Float64Array([depth]).buffer), at + 5);
    this.words[at + 7] = 0;
  }
  /** `first` is of vertices; there's none where they come by index. */
  draw(
    mode: number,
    count: number,
    first: number,
    indexed: boolean,
    instances: number,
    firstInstance: number,
  ): void {
    const at = this.begin(DRAW_VBO, 0, 12);
    this.words.fill(0, at, at + 12);
    this.words[at] = first;
    this.words[at + 1] = count;
    this.words[at + 2] = mode;
    this.words[at + 3] = indexed ? 1 : 0;
    this.words[at + 4] = instances;
    this.words[at + 6] = firstInstance;
    // The greatest index there can be.
    this.words[at + 10] = 0xffffffff;
  }
  /** All of a picture's samples made into another's pixels. */
  resolve(
    to: number,
    from: number,
    format: number,
    width: number,
    height: number,
  ): void {
    const box = [0, format, 0, 0, 0, width, height, 1];
    this.say(BLIT, 0, 0xf, 0, 0, to, ...box, from, ...box);
  }

  beginQuery(query: number): void {
    this.say(BEGIN_QUERY, 0, query);
  }
  endQuery(query: number): void {
    this.say(END_QUERY, 0, query);
  }
  /** Has it put where it goes, as soon as it's there. */
  queryResult(query: number): void {
    this.say(GET_QUERY_RESULT, 0, query, 0);
  }

  // ---------------------------------------------------------------- writing

  /** What's in the command itself goes to a box of a resource: rows of `rowBytes`, `pitch` apart in `data`. */
  private part(
    resource: number,
    box: Box,
    data: Uint8Array,
    from: number,
    rowBytes: number,
    pitch: number,
  ): void {
    // (A row's length is one of whole words here, where there are more than one.)
    const stride = box.h > 1 ? Math.ceil(rowBytes / 4) * 4 : 0;
    const bytes = stride * (box.h - 1) + rowBytes;
    const length = WRITE_HEAD + Math.ceil(bytes / 4);
    const at = this.begin(RESOURCE_INLINE_WRITE, 0, length);
    const { x, y, z, w, h, d } = box;
    this.words.set([resource, 0, 0, stride, 0, x, y, z, w, h, d], at);
    const to = (at + WRITE_HEAD) * 4;
    if (stride === pitch || box.h === 1)
      this.bytes.set(data.subarray(from, from + bytes), to);
    else
      for (let row = 0; row < box.h; row++) {
        const o = from + row * pitch;
        this.bytes.set(data.subarray(o, o + rowBytes), to + row * stride);
      }
  }
  writeBuffer(resource: number, offset: number, data: Uint8Array): void {
    const most = (LONGEST - WRITE_HEAD) * 4;
    for (let from = 0; from < data.length; from += most) {
      const w = Math.min(most, data.length - from);
      const box = { x: offset + from, y: 0, z: 0, w, h: 1, d: 1 };
      this.part(resource, box, data, from, w, 0);
    }
  }
  /** A picture's rows, `pitch` bytes apart, into a box of a texture of `pixel` bytes a pixel. */
  writeTexture(
    resource: number,
    left: number,
    top: number,
    data: Uint8Array,
    pitch: number,
    pixel: number,
    width: number,
    height: number,
  ): void {
    const row = width * pixel;
    const most = Math.floor(
      ((LONGEST - WRITE_HEAD) * 4) / (Math.ceil(row / 4) * 4),
    );
    if (most < 1) throw new Error(`a texture ${width} pixels wide`);
    for (let y = 0; y < height; y += most) {
      const h = Math.min(most, height - y);
      const box = { x: left, y: top + y, z: 0, w: width, h, d: 1 };
      this.part(resource, box, data, y * pitch, row, pitch);
    }
  }
  /** What's in a staging buffer's memory from `offset` on goes to a box of a texture, rows of `stride` bytes. */
  copy(
    resource: number,
    { x, y, z, w, h, d }: Box,
    from: number,
    offset: number,
    stride: number,
  ): void {
    const box = [x, y, z, w, h, d];
    // (The last: in the order of commands.)
    const words = [resource, 0, 0, stride, 0, ...box, from, offset, 1];
    this.say(COPY_TRANSFER3D, 0, ...words);
  }
}
