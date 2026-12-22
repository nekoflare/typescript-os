// What a frame has in it: an app draws on a DeviceContext, with no notion of
// what will really draw it. It only records, as Direct3D 11's deferred
// contexts do, and a device's Present (device.ts) draws what was recorded,
// the same picture whichever device it is. The names are Direct3D's, mostly
// 9's, whose fixed functions these are. There are three kinds of thing, in
// the order they're drawn: meshes, lit and hidden by each other as in a
// scene; and in pixels from the top left, over whatever is there, flat
// triangles and textures' pictures. A frame that doesn't Clear is drawn onto
// the one before, whose meshes still hide what's behind them.
import {
  MatrixIdentity,
  MatrixLookAtRH,
  MatrixMultiply,
  MatrixPerspectiveFovRH,
  Vec3Cross,
  Vec3Dot,
  Vec3Normalize,
  Vec3Subtract,
} from "./math";
import type { Matrix, Vector3 } from "./math";
import {
  RAYS_AHEAD,
  RAYS_CONSTANTS,
  RAYS_EYE,
  RAYS_FLOOR,
  RAYS_GRID,
  RAYS_HORIZON,
  RAYS_LIGHT,
  RAYS_RIGHT,
  RAYS_SIZE,
  RAYS_TARGET,
  RAYS_TOP,
  RAYS_UP,
} from "./rays";
import type { DispatchRaysDesc, RaytracingAccelerationStructure } from "./rays";
import {
  LAMP,
  TRI_AHEAD,
  TRI_CONSTANTS,
  TRI_COUNTS,
  TRI_DEST,
  TRI_EYE,
  TRI_RIGHT,
  TRI_SUN,
  TRI_SUN_COLOR,
  TRI_UP,
} from "./triangles";
import type {
  AnyTexture,
  DispatchTriangleRaysDesc,
  TextureTable,
  TriangleAccelerationStructure,
} from "./triangles";

/**
 * Triangles, seen from the side they go counterclockwise on. Devices keep
 * what they make of one: what's in it doesn't change once it was drawn.
 */
export type Mesh = {
  /** Six numbers a vertex: where it is, and its normal (of length 1). */
  readonly VertexBuffer: Float32Array;
  /** Three vertices a triangle. */
  readonly IndexBuffer: Uint32Array;
};

/** A directional light, as the sun's. */
export type Light = {
  /** Which way it shines. */
  Direction: Vector3;
  /** How much of its color what's turned away from it shows, 0 to 1; it's added to what the light gives. */
  Ambient?: number;
};

export type Material = {
  /** 0xRRGGBB. */
  Diffuse: number;
  /** How bright its highlight is, 0 (none) to 1, and how sharp. */
  Specular?: number;
  Power?: number;
};

/**
 * A picture for StretchRect: a video's, whose colors are three planes of
 * bytes (I420: BT.601's Y, U and V, of 16 to 235 and 240), the last two with
 * half the pixels each way. Devices keep what they make of one, until its
 * Version is another.
 */
export type Texture = {
  readonly Format: "I420";
  readonly Width: number;
  readonly Height: number;
  /** Where the planes are: each its first byte in Bits, and its bytes a row. */
  Bits: Uint8Array;
  Offset: ArrayLike<number>;
  Pitch: ArrayLike<number>;
  /** Another whenever the picture is. */
  Version: number;
};

/** Pixels [x0, x1) x [y0, y1). */
export type Rect = { x0: number; y0: number; x1: number; y1: number };

export type TransformState = "WORLD" | "VIEW" | "PROJECTION";

/** Where things are in a mesh command's `Constants`: the matrix to clip space (16 numbers), then these, four each. */
export const LIGHT = 16;
export const HALFWAY = 20;
export const COLOR = 24;
export const CONSTANTS = 28;
/** Numbers a vertex of flat triangles has: x, y, red, green, blue, alpha (0 to 1, not premultiplied). */
export const FLAT_STRIDE = 6;

export type Command =
  /**
   * `Constants`: the matrix; the way to the light, in the mesh's own space,
   * and the ambient light; the way halfway from that to the eye, and the
   * highlight's power; the color, and the highlight's brightness.
   */
  | { Type: "INDEXED"; Mesh: Mesh; Constants: Float32Array }
  | { Type: "FLAT"; Vertices: number[] }
  | { Type: "STRETCH"; Texture: AnyTexture; Dest: Rect }
  /** `Constants`: rays.ts says where what is. */
  | {
      Type: "RAYS";
      Scene: RaytracingAccelerationStructure;
      Constants: Float32Array;
    }
  /** `Constants` and `Frame` (the lights, and the groups' ambient light): triangles.ts says where what is. */
  | {
      Type: "TRIANGLES";
      Level: TriangleAccelerationStructure;
      Things: TriangleAccelerationStructure;
      Textures: TextureTable;
      Constants: Float32Array;
      Frame: Float32Array;
    };

const red = (c: number): number => ((c >> 16) & 0xff) / 255;
const green = (c: number): number => ((c >> 8) & 0xff) / 255;
const blue = (c: number): number => (c & 0xff) / 255;

/** A box around a mesh: its least x, y, z, and its greatest. */
const boxes = new WeakMap<Mesh, number[]>();
function boxOf(mesh: Mesh): number[] {
  let b = boxes.get(mesh);
  if (b === undefined) {
    b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    const v = mesh.VertexBuffer;
    for (let i = 0; i < v.length; i += 6)
      for (let j = 0; j < 3; j++) {
        b[j] = Math.min(b[j], v[i + j]);
        b[j + 3] = Math.max(b[j + 3], v[i + j]);
      }
    boxes.set(mesh, b);
  }
  return b;
}

export class DeviceContext {
  /** Whether what was there before the frame goes, and what's behind it all then, 0xRRGGBB. */
  Cleared = false;
  ClearColor = 0x000000;
  Commands: Command[] = [];
  /** Triangles drawn so far. */
  PrimitiveCount = 0;

  private readonly transforms: Record<TransformState, Matrix>;
  private x0 = Infinity;
  private y0 = Infinity;
  private x1 = -Infinity;
  private y1 = -Infinity;
  private light: Light = { Direction: [0, 0, -1] };
  private material: Material = { Diffuse: 0xffffff };

  constructor(
    readonly Width: number,
    readonly Height: number,
  ) {
    this.transforms = {
      WORLD: MatrixIdentity,
      VIEW: MatrixLookAtRH([0, 0, 5], [0, 0, 0], [0, 1, 0]),
      PROJECTION: MatrixPerspectiveFovRH(Math.PI / 4, Width / Height, 0.1),
    };
  }

  /** Everything is `color` (0xRRGGBB): what was drawn before is gone. */
  Clear(color: number): void {
    this.Cleared = true;
    this.ClearColor = color;
    this.Commands = [];
    this.PrimitiveCount = 0;
  }

  /** The pixels it may have changed: what's outside is as it was. */
  get DirtyRect(): Rect {
    if (this.Cleared) return { x0: 0, y0: 0, x1: this.Width, y1: this.Height };
    // (And a pixel around, which a smoothed edge may reach.)
    const x0 = Math.max(0, Math.floor(this.x0) - 1);
    const y0 = Math.max(0, Math.floor(this.y0) - 1);
    const x1 = Math.min(this.Width, Math.ceil(this.x1) + 1);
    const y1 = Math.min(this.Height, Math.ceil(this.y1) + 1);
    return x0 < x1 && y0 < y1
      ? { x0, y0, x1, y1 }
      : { x0: 0, y0: 0, x1: 0, y1: 0 };
  }

  private touch(x: number, y: number): void {
    if (x < this.x0) this.x0 = x;
    if (y < this.y0) this.y0 = y;
    if (x > this.x1) this.x1 = x;
    if (y > this.y1) this.y1 = y;
  }

  /** The box around a mesh, on the screen. */
  private touchMesh(mesh: Mesh, m: Float32Array): void {
    const b = boxOf(mesh);
    for (let i = 0; i < 8; i++) {
      const x = b[i & 1 ? 3 : 0];
      const y = b[i & 2 ? 4 : 1];
      const z = b[i & 4 ? 5 : 2];
      const w = m[3] * x + m[7] * y + m[11] * z + m[15];
      if (w < m[14]) {
        // Some of it is nearer than can be seen: it may be anywhere.
        this.touch(0, 0);
        this.touch(this.Width, this.Height);
        return;
      }
      this.touch(
        (0.5 + (m[0] * x + m[4] * y + m[8] * z + m[12]) / w / 2) * this.Width,
        (0.5 - (m[1] * x + m[5] * y + m[9] * z + m[13]) / w / 2) * this.Height,
      );
    }
  }

  // ---- the scene

  /**
   * What follows is put in the world, seen, or projected so. WORLD moves,
   * turns, and scales alike in every direction (lighting counts on it);
   * PROJECTION is one of MatrixPerspectiveFovRH's.
   */
  SetTransform(state: TransformState, matrix: Matrix): void {
    this.transforms[state] = matrix;
  }

  SetLight(light: Light): void {
    this.light = light;
  }

  SetMaterial(material: Material): void {
    this.material = material;
  }

  DrawIndexedPrimitive(mesh: Mesh): void {
    const { WORLD, VIEW, PROJECTION } = this.transforms;
    const { Direction, Ambient = 0.2 } = this.light;
    const { Diffuse, Specular = 0.5, Power = 32 } = this.material;
    const [x, y, z] = Vec3Normalize(Direction);
    const toLight: Vector3 = [-x, -y, -z];
    // The eye is taken to be as far as the light: one way to it for all.
    const halfway: Vector3 = [
      toLight[0] + VIEW[2],
      toLight[1] + VIEW[6],
      toLight[2] + VIEW[10],
    ];
    // Lit in the mesh's own space: what lights it is turned back, not each normal.
    const own = (v: Vector3): Vector3 =>
      Vec3Normalize([
        Vec3Dot(v, [WORLD[0], WORLD[1], WORLD[2]]),
        Vec3Dot(v, [WORLD[4], WORLD[5], WORLD[6]]),
        Vec3Dot(v, [WORLD[8], WORLD[9], WORLD[10]]),
      ]);
    const c = new Float32Array(CONSTANTS);
    c.set(MatrixMultiply(MatrixMultiply(WORLD, VIEW), PROJECTION));
    c.set(own(toLight), LIGHT);
    c[LIGHT + 3] = Ambient;
    c.set(own(halfway), HALFWAY);
    c[HALFWAY + 3] = Power;
    c.set([red(Diffuse), green(Diffuse), blue(Diffuse), Specular], COLOR);
    this.Commands.push({ Type: "INDEXED", Mesh: mesh, Constants: c });
    this.PrimitiveCount += mesh.IndexBuffer.length / 3;
    if (!this.Cleared) this.touchMesh(mesh, c);
  }

  /**
   * The whole picture by ray tracing, over whatever is there: a scene of
   * capsules (rays.ts), seen by VIEW and PROJECTION, in SetLight's light,
   * with shadows and reflections.
   */
  DispatchRays(desc: DispatchRaysDesc): void {
    const { Scene, Sky, Floor, SampleCount = 1 } = desc;
    const { VIEW: v, PROJECTION: p } = this.transforms;
    const { Direction, Ambient = 0.2 } = this.light;
    const rgb = (n: number): Vector3 => [red(n), green(n), blue(n)];
    const right: Vector3 = [v[0], v[4], v[8]];
    const up: Vector3 = [v[1], v[5], v[9]];
    const back: Vector3 = [v[2], v[6], v[10]];
    const c = new Float32Array(RAYS_CONSTANTS);
    for (let a = 0; a < 3; a++) {
      c[RAYS_EYE + a] = -(v[12] * right[a] + v[13] * up[a] + v[14] * back[a]);
      c[RAYS_RIGHT + a] = right[a] / p[0];
      c[RAYS_UP + a] = up[a] / p[5];
      c[RAYS_AHEAD + a] = -back[a];
    }
    c[RAYS_EYE + 3] = desc.MaxTraceRecursionDepth ?? 3;
    c[RAYS_RIGHT + 3] = SampleCount;
    const [x, y, z] = Vec3Normalize(Direction);
    c.set([-x, -y, -z, Ambient], RAYS_LIGHT);
    c.set(rgb(Sky[0]), RAYS_TOP);
    c.set(rgb(Sky[1]), RAYS_HORIZON);
    if (Floor !== undefined) {
      c[RAYS_UP + 3] = Floor.Height;
      c[RAYS_AHEAD + 3] = 1;
      c[RAYS_TOP + 3] = Floor.Reflectivity;
      c.set(rgb(Floor.Colors[0]), RAYS_FLOOR);
      c.set(rgb(Floor.Colors[1]), RAYS_FLOOR + 4);
    }
    c.set([...Scene.Min, Scene.Cell], RAYS_GRID);
    c.set(Scene.Size, RAYS_SIZE);
    c.set([this.Width, this.Height], RAYS_TARGET);
    this.Commands.push({ Type: "RAYS", Scene, Constants: c });
    this.touch(0, 0);
    this.touch(this.Width, this.Height);
  }

  /**
   * A world of textured triangles by ray tracing (triangles.ts), over
   * whatever is there: seen by VIEW and PROJECTION.
   */
  DispatchTriangleRays(desc: DispatchTriangleRaysDesc): void {
    const { Level, Things, Textures, Ambient, Lights, Sun, Time } = desc;
    const { VIEW: v, PROJECTION: p } = this.transforms;
    const Dest = desc.Dest ?? {
      x0: 0,
      y0: 0,
      x1: this.Width,
      y1: this.Height,
    };
    const c = new Float32Array(TRI_CONSTANTS);
    for (let a = 0; a < 3; a++) {
      const [right, up, back] = [v[a * 4], v[a * 4 + 1], v[a * 4 + 2]];
      c[TRI_EYE + a] = -(v[12] * right + v[13] * up + v[14] * back);
      c[TRI_RIGHT + a] = right / p[0];
      c[TRI_UP + a] = up / p[5];
      c[TRI_AHEAD + a] = -back;
    }
    c[TRI_EYE + 3] = desc.MaxTraceRecursionDepth ?? 2;
    c[TRI_RIGHT + 3] = desc.SampleCount ?? 1;
    c[TRI_UP + 3] = Time;
    c[TRI_AHEAD + 3] = Lights.length;
    const [x, y, z] = Vec3Normalize(Sun.Direction);
    c.set([-x, -y, -z, desc.Sky], TRI_SUN);
    c.set([...Sun.Color, desc.Exposure ?? 1], TRI_SUN_COLOR);
    c.set([Dest.x0, Dest.y0, Dest.x1 - Dest.x0, Dest.y1 - Dest.y0], TRI_DEST);
    c.set(
      [
        Ambient.length,
        Level.Count,
        Things.Count,
        desc.GlobalIllumination === true ? 1 : 0,
      ],
      TRI_COUNTS,
    );
    const Frame = new Float32Array(Lights.length * LAMP + Ambient.length);
    Lights.forEach((l, i) =>
      Frame.set([...l.Position, l.Radius, ...l.Color, l.Range], i * LAMP),
    );
    Frame.set(Ambient, Lights.length * LAMP);
    this.Commands.push({
      Type: "TRIANGLES",
      Level,
      Things,
      Textures,
      Constants: c,
      Frame,
    });
    this.touch(Dest.x0, Dest.y0);
    this.touch(Dest.x1, Dest.y1);
  }

  // ---- flat, in pixels

  /** Any triangle, either way round. */
  DrawTriangle(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    color: number,
    alpha = 1,
  ): void {
    const v = this.flat();
    const r = red(color);
    const g = green(color);
    const b = blue(color);
    v.push(x0, y0, r, g, b, alpha);
    v.push(x1, y1, r, g, b, alpha);
    v.push(x2, y2, r, g, b, alpha);
    this.PrimitiveCount++;
    this.touch(Math.min(x0, x1, x2), Math.min(y0, y1, y2));
    this.touch(Math.max(x0, x1, x2), Math.max(y0, y1, y2));
  }

  /** A box, of one color or going from `color` at its top to `bottom`. */
  ColorFill(
    x: number,
    y: number,
    width: number,
    height: number,
    color: number,
    alpha = 1,
    bottom = color,
  ): void {
    const v = this.flat();
    const top = [red(color), green(color), blue(color), alpha];
    const low = [red(bottom), green(bottom), blue(bottom), alpha];
    const x1 = x + width;
    const y1 = y + height;
    v.push(x, y, ...top, x1, y, ...top, x1, y1, ...low);
    v.push(x, y, ...top, x1, y1, ...low, x, y1, ...low);
    this.PrimitiveCount += 2;
    this.touch(x, y);
    this.touch(x1, y1);
  }

  /** All of a texture's picture, made to fill a box of whole pixels: smoothly by a GPU, by the nearest pixels by the HEL. */
  StretchRect(
    texture: AnyTexture,
    x: number,
    y: number,
    width: number,
    height: number,
  ): void {
    const Dest = { x0: x, y0: y, x1: x + width, y1: y + height };
    this.Commands.push({ Type: "STRETCH", Texture: texture, Dest });
    this.PrimitiveCount += 2;
    this.touch(Dest.x0, Dest.y0);
    this.touch(Dest.x1, Dest.y1);
  }

  /** A straight line, `width` pixels wide, with square ends. */
  DrawLine(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    color: number,
    width = 1,
    alpha = 1,
  ): void {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const l = Math.sqrt(dx * dx + dy * dy);
    if (l === 0) return;
    const nx = (-dy / l) * (width / 2);
    const ny = (dx / l) * (width / 2);
    const [ax, ay, bx, by] = [x0 + nx, y0 + ny, x1 + nx, y1 + ny];
    const [cx, cy, ex, ey] = [x1 - nx, y1 - ny, x0 - nx, y0 - ny];
    this.DrawTriangle(ax, ay, bx, by, cx, cy, color, alpha);
    this.DrawTriangle(ax, ay, cx, cy, ex, ey, color, alpha);
  }

  /** The flat triangles being drawn: what follows them is one command with them. */
  private flat(): number[] {
    const last = this.Commands[this.Commands.length - 1];
    if (last !== undefined && last.Type === "FLAT") return last.Vertices;
    const Vertices: number[] = [];
    this.Commands.push({ Type: "FLAT", Vertices });
    return Vertices;
  }
}

// ---- meshes

/** A surface that's a function of two parameters, each 0 to 1: a grid of quads, its normals the surface's own. Its front is the side the cross product of across and down points to. */
export function CreateSurface(
  across: number,
  down: number,
  at: (u: number, v: number) => { place: Vector3; normal: Vector3 },
): Mesh {
  const VertexBuffer = new Float32Array((across + 1) * (down + 1) * 6);
  let n = 0;
  for (let j = 0; j <= down; j++)
    for (let i = 0; i <= across; i++) {
      const { place, normal } = at(i / across, j / down);
      VertexBuffer.set(place, n);
      VertexBuffer.set(normal, n + 3);
      n += 6;
    }
  const IndexBuffer = new Uint32Array(across * down * 6);
  n = 0;
  for (let j = 0; j < down; j++)
    for (let i = 0; i < across; i++) {
      const a = j * (across + 1) + i;
      const c = a + across + 1;
      IndexBuffer.set([a, a + 1, c, a + 1, c + 1, c], n);
      n += 6;
    }
  return { VertexBuffer, IndexBuffer };
}

/** A ball of radius 1 around the origin. */
export function CreateSphere(slices = 24, stacks = 12): Mesh {
  return CreateSurface(slices, stacks, (u, v) => {
    const a = u * 2 * Math.PI;
    const b = v * Math.PI;
    const p: Vector3 = [
      Math.sin(b) * Math.cos(a),
      Math.cos(b),
      Math.sin(b) * Math.sin(a),
    ];
    return { place: p, normal: p };
  });
}

/** A tube, `radius` thick, that goes `p` times around a torus's axis (z) and `q` times through its hole; its middle is 1.5 from the origin at most. */
export function CreateTorusKnot(
  p = 2,
  q = 3,
  radius = 0.3,
  sides = 16,
  rings = 160,
): Mesh {
  const curve = (t: number): Vector3 => {
    const a = t * 2 * Math.PI;
    const r = 1 + 0.5 * Math.cos(q * a);
    return [r * Math.cos(p * a), r * Math.sin(p * a), 0.5 * Math.sin(q * a)];
  };
  return CreateSurface(sides, rings, (u, v) => {
    const c = curve(v);
    const tangent = Vec3Normalize(
      Vec3Subtract(curve(v + 1e-3), curve(v - 1e-3)),
    );
    // Two ways across the tube, which are the same again after a round.
    const side = Vec3Normalize(Vec3Cross(tangent, c));
    const up = Vec3Cross(tangent, side);
    const a = u * 2 * Math.PI;
    const cos = Math.cos(a);
    const sin = Math.sin(a);
    const n: Vector3 = [
      cos * side[0] + sin * up[0],
      cos * side[1] + sin * up[1],
      cos * side[2] + sin * up[2],
    ];
    return {
      place: [c[0] + radius * n[0], c[1] + radius * n[1], c[2] + radius * n[2]],
      normal: n,
    };
  });
}
