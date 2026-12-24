// The HEL, Direct3D's name for this: a software rasterizer, which draws what
// a DeviceContext (context.ts) recorded with the CPU. It's the picture a GPU
// draws of it (hal.ts), but for smoothed edges, and textures' pictures, which
// are made bigger or smaller by the nearest pixels. Meshes are lit at their
// vertices, cut at the near plane, and hidden by a depth buffer of
// 1 / distance; triangles are filled a row at a time, the pixels whose
// centers are inside, so that triangles that share an edge neither miss a
// pixel of it nor draw one twice.
import { machineInfo, print } from "jsos:intrinsics";
import type { Surface } from "@/fb";
import { COLOR, FLAT_STRIDE, HALFWAY, LIGHT } from "./context";
import type { DeviceContext, Mesh, Rect, Texture } from "./context";
import type { AdapterDesc, Device, PresentResult } from "./device";
import type { PixelTexture } from "./triangles";

export const HEL: AdapterDesc = {
  Id: "hel",
  Description: "TypeScriptOS Software Rasterizer",
  DriverType: "HEL",
  Problem: null,
  Vendor: "TypeScriptOS",
  // (A browser doesn't say which CPU it runs on.)
  Architecture: __JSOS_ARCH__ === "web" ? null : machineInfo().cpu,
  DeviceId: null,
  Driver: "src/gfx/hel.ts",
  Software: true,
  Format: "bgra8unorm",
  Features: [],
  Limits: [],
};

/** Numbers a vertex has when it's filled: x, y, then 1 / distance (alpha, for flat ones), red, green, blue (0 to 255). */
const POINT = 6;
/** And before that, for a mesh's: clip space's x, y, w, and the colors. */
const CLIP = 6;

/**
 * Ray tracing, loaded (raytrc64.dll) when there's any to draw: most apps have
 * none. Null: it can't be had, and what it'd draw is left out.
 */
let capsules: typeof import("./hel-rays") | null | undefined;
let triangles: typeof import("./hel-triangles") | null | undefined;
const missing = (e: unknown): null => {
  print(`gfx: no ray tracing: ${e}`);
  return null;
};

const byte = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : v | 0);

export class HelDevice implements Device {
  readonly Adapter: AdapterDesc;
  private width = 0;
  private height = 0;
  private pixels: Uint32Array = new Uint32Array(0);
  private depth = new Float32Array(0);
  private clip = new Float64Array(0);
  private points = new Float64Array(0);

  /** `why` it draws, if a GPU was to. */
  constructor(why: string | null = null) {
    this.Adapter = why === null ? HEL : { ...HEL, Problem: why };
  }

  async Present(
    context: DeviceContext,
    target: Surface,
  ): Promise<PresentResult> {
    for (const c of context.Commands)
      if (c.Type === "RAYS" && capsules === undefined)
        capsules = await import("./hel-rays").catch(missing);
      else if (c.Type === "TRIANGLES" && triangles === undefined)
        triangles = await import("./hel-triangles").catch(missing);
    const n = target.width * target.height;
    const another = this.pixels !== target.pixels;
    this.width = target.width;
    this.height = target.height;
    this.pixels = target.pixels;
    if (context.Cleared || another) {
      // (A video's frames have no use for depth: it's made when a mesh is drawn.)
      if (this.depth.length !== n) this.depth = new Float32Array(0);
      else this.depth.fill(0);
      this.pixels.fill((0xff000000 | context.ClearColor) >>> 0);
    }
    for (const c of context.Commands)
      if (c.Type === "INDEXED") {
        if (this.depth.length !== n) this.depth = new Float32Array(n);
        this.indexed(c.Mesh, c.Constants);
      } else if (c.Type === "FLAT") this.flat(c.Vertices);
      else if (c.Type === "RAYS")
        capsules?.dispatchRays(
          c.Scene,
          c.Constants,
          this.pixels,
          this.width,
          this.height,
        );
      else if (c.Type === "TRIANGLES")
        triangles?.dispatchTriangleRays(
          c.Level,
          c.Things,
          c.Textures,
          c.Constants,
          c.Frame,
          this.pixels,
          this.width,
          this.height,
        );
      else if (c.Texture.Format === "I420") this.stretch(c.Texture, c.Dest);
      else this.squares(c.Texture, c.Dest);
    return { GpuTime: null };
  }

  Release(): void {
    this.pixels = new Uint32Array(0);
    this.depth = new Float32Array(0);
    this.clip = this.points = new Float64Array(0);
  }

  // ---- meshes

  private indexed(mesh: Mesh, d: Float32Array): void {
    const v = mesh.VertexBuffer;
    const count = v.length / 6;
    // (And two for the corners a triangle cut by the near plane gets.)
    if (this.clip.length < (count + 2) * CLIP) {
      this.clip = new Float64Array((count + 2) * CLIP);
      this.points = new Float64Array((count + 2) * POINT);
    }
    const clip = this.clip;
    // The near plane is where w is z, which is the same everywhere (math.ts's MatrixPerspectiveFovRH).
    const near = d[14];
    const lx = d[LIGHT];
    const ly = d[LIGHT + 1];
    const lz = d[LIGHT + 2];
    const ambient = d[LIGHT + 3];
    const hx = d[HALFWAY];
    const hy = d[HALFWAY + 1];
    const hz = d[HALFWAY + 2];
    const shininess = d[HALFWAY + 3];
    const red = d[COLOR];
    const green = d[COLOR + 1];
    const blue = d[COLOR + 2];
    const specular = d[COLOR + 3];
    for (let i = 0; i < count; i++) {
      const o = i * 6;
      const x = v[o];
      const y = v[o + 1];
      const z = v[o + 2];
      const nx = v[o + 3];
      const ny = v[o + 4];
      const nz = v[o + 5];
      const diffuse = Math.max(0, nx * lx + ny * ly + nz * lz);
      const nh = nx * hx + ny * hy + nz * hz;
      const shine =
        diffuse > 0 && nh > 0 ? specular * Math.pow(nh, shininess) : 0;
      const lit = ambient + diffuse;
      const k = i * CLIP;
      clip[k] = d[0] * x + d[4] * y + d[8] * z + d[12];
      clip[k + 1] = d[1] * x + d[5] * y + d[9] * z + d[13];
      clip[k + 2] = d[3] * x + d[7] * y + d[11] * z + d[15];
      clip[k + 3] = 255 * Math.min(1, red * lit + shine);
      clip[k + 4] = 255 * Math.min(1, green * lit + shine);
      clip[k + 5] = 255 * Math.min(1, blue * lit + shine);
      if (clip[k + 2] >= near) this.project(i);
    }
    const ix = mesh.IndexBuffer;
    for (let i = 0; i + 2 < ix.length; i += 3) {
      const a = ix[i];
      const b = ix[i + 1];
      const c = ix[i + 2];
      const ina = clip[a * CLIP + 2] >= near;
      const inb = clip[b * CLIP + 2] >= near;
      const inc = clip[c * CLIP + 2] >= near;
      if (ina && inb && inc) this.front(a, b, c);
      else if (ina && inb) this.two(a, b, c, near, count);
      else if (inb && inc) this.two(b, c, a, near, count);
      else if (inc && ina) this.two(c, a, b, near, count);
      else if (ina) this.one(a, b, c, near, count);
      else if (inb) this.one(b, c, a, near, count);
      else if (inc) this.one(c, a, b, near, count);
    }
  }

  /** From clip space to the screen. */
  private project(i: number): void {
    const c = this.clip;
    const p = this.points;
    const k = i * CLIP;
    const o = i * POINT;
    const q = 1 / c[k + 2];
    p[o] = (0.5 + 0.5 * c[k] * q) * this.width;
    p[o + 1] = (0.5 - 0.5 * c[k + 1] * q) * this.height;
    p[o + 2] = q;
    p[o + 3] = c[k + 3];
    p[o + 4] = c[k + 4];
    p[o + 5] = c[k + 5];
  }

  /** Vertex `to` becomes where the edge from `a` (seen) to `b` (not) meets the near plane. */
  private cut(a: number, b: number, near: number, to: number): void {
    const c = this.clip;
    const wa = c[a * CLIP + 2];
    const t = (wa - near) / (wa - c[b * CLIP + 2]);
    for (let j = 0; j < CLIP; j++) {
      const from = c[a * CLIP + j];
      c[to * CLIP + j] = from + t * (c[b * CLIP + j] - from);
    }
    this.project(to);
  }

  /** Only `a` is seen: a smaller triangle. */
  private one(a: number, b: number, c: number, near: number, n: number): void {
    this.cut(a, b, near, n);
    this.cut(a, c, near, n + 1);
    this.front(a, n, n + 1);
  }

  /** `a` and `b` are seen: a quad. */
  private two(a: number, b: number, c: number, near: number, n: number): void {
    this.cut(b, c, near, n);
    this.cut(a, c, near, n + 1);
    this.front(a, b, n);
    this.front(a, n, n + 1);
  }

  /** Fills it if it's seen from its front: counterclockwise, where y goes down. */
  private front(a: number, b: number, c: number): void {
    const p = this.points;
    const ax = p[a * POINT];
    const ay = p[a * POINT + 1];
    const area =
      (p[b * POINT] - ax) * (p[c * POINT + 1] - ay) -
      (p[c * POINT] - ax) * (p[b * POINT + 1] - ay);
    if (area < 0) this.fill(a, b, c, area, false);
  }

  // ---- flat triangles

  private flat(v: number[]): void {
    if (this.points.length < 3 * POINT) {
      this.clip = new Float64Array(3 * CLIP);
      this.points = new Float64Array(3 * POINT);
    }
    const p = this.points;
    for (let i = 0; i + 3 * FLAT_STRIDE <= v.length; i += 3 * FLAT_STRIDE) {
      for (let j = 0; j < 3; j++) {
        const k = i + j * FLAT_STRIDE;
        const o = j * POINT;
        p[o] = v[k];
        p[o + 1] = v[k + 1];
        p[o + 2] = v[k + 5];
        p[o + 3] = 255 * v[k + 2];
        p[o + 4] = 255 * v[k + 3];
        p[o + 5] = 255 * v[k + 4];
      }
      const area =
        (p[POINT] - p[0]) * (p[2 * POINT + 1] - p[1]) -
        (p[2 * POINT] - p[0]) * (p[POINT + 1] - p[1]);
      if (area !== 0) this.fill(0, 1, 2, area, true);
    }
  }

  // ---- textures

  private stretch(t: Texture, d: Rect): void {
    const w = d.x1 - d.x0;
    const h = d.y1 - d.y0;
    const x0 = Math.max(0, d.x0);
    const x1 = Math.min(this.width, d.x1);
    const y1 = Math.min(this.height, d.y1);
    if (x0 >= x1) return;
    // For each column, the picture's.
    const xs = new Int32Array(x1 - x0);
    for (let x = x0; x < x1; x++)
      xs[x - x0] = Math.min(t.Width - 1, (((x - d.x0) * t.Width) / w) | 0);
    for (let y = Math.max(0, d.y0); y < y1; y++) {
      const sy = Math.min(t.Height - 1, (((y - d.y0) * t.Height) / h) | 0);
      yuvRow(
        t.Bits,
        t.Offset[0] + sy * t.Pitch[0],
        t.Offset[1] + (sy >> 1) * t.Pitch[1],
        t.Offset[2] + (sy >> 1) * t.Pitch[2],
        xs,
        this.pixels,
        y * this.width + x0,
        x1 - x0,
      );
    }
  }

  /** Each pixel of the picture is a square, over what's there: those with no alpha (most, of a picture with something in a corner) are passed over whole. */
  private squares(t: PixelTexture, d: Rect): void {
    const w = d.x1 - d.x0;
    const h = d.y1 - d.y0;
    const y1 = Math.min(this.height, d.y1);
    // Where on the screen each column begins: the pixels whose centers are in it.
    const xs = new Int32Array(t.Width + 1);
    for (let i = 0; i <= t.Width; i++) {
      const x = d.x0 + Math.ceil((i * w) / t.Width - 0.5);
      xs[i] = Math.max(0, Math.min(this.width, x));
    }
    for (let y = Math.max(0, d.y0); y < y1; y++)
      squareRow(
        t.Bits,
        Math.floor(((y - d.y0 + 0.5) * t.Height) / h) * t.Width,
        t.Width,
        xs,
        this.pixels,
        y * this.width,
      );
  }

  // ---- filling

  /**
   * Fills a triangle, `area` twice its area (signed). Blended: the third
   * number is alpha, over what's there; else 1 / distance, and the nearest
   * wins.
   */
  private fill(
    a: number,
    b: number,
    c: number,
    area: number,
    blended: boolean,
  ): void {
    const p = this.points;
    const W = this.width;
    // From the top down.
    let t = a * POINT;
    let m = b * POINT;
    let l = c * POINT;
    let s = area;
    if (p[m + 1] < p[t + 1]) {
      [t, m] = [m, t];
      s = -s;
    }
    if (p[l + 1] < p[t + 1]) {
      [t, l] = [l, t];
      s = -s;
    }
    if (p[l + 1] < p[m + 1]) {
      [m, l] = [l, m];
      s = -s;
    }
    const tx = p[t];
    const ty = p[t + 1];
    const mx = p[m];
    const my = p[m + 1];
    const lx = p[l];
    const ly = p[l + 1];
    const y0 = Math.max(0, Math.ceil(ty - 0.5));
    const y1 = Math.min(this.height, Math.ceil(ly - 0.5));
    if (y0 >= y1) return;
    // How each of the four numbers changes a pixel right, and a row down.
    const inv = 1 / s;
    const ux = (ly - ty) * inv;
    const uy = (lx - tx) * inv;
    const wx = (my - ty) * inv;
    const wy = (mx - tx) * inv;
    const dm2 = p[m + 2] - p[t + 2];
    const dl2 = p[l + 2] - p[t + 2];
    const dm3 = p[m + 3] - p[t + 3];
    const dl3 = p[l + 3] - p[t + 3];
    const dm4 = p[m + 4] - p[t + 4];
    const dl4 = p[l + 4] - p[t + 4];
    const dm5 = p[m + 5] - p[t + 5];
    const dl5 = p[l + 5] - p[t + 5];
    const qx = dm2 * ux - dl2 * wx;
    const qy = dl2 * wy - dm2 * uy;
    const rx = dm3 * ux - dl3 * wx;
    const ry = dl3 * wy - dm3 * uy;
    const gx = dm4 * ux - dl4 * wx;
    const gy = dl4 * wy - dm4 * uy;
    const bx = dm5 * ux - dl5 * wx;
    const by = dl5 * wy - dm5 * uy;
    // The long edge is on the left when the middle corner is right of it.
    const long = (lx - tx) / (ly - ty);
    const upper = my > ty ? (mx - tx) / (my - ty) : 0;
    const lower = ly > my ? (lx - mx) / (ly - my) : 0;
    const longLeft = s > 0;
    const pixels = this.pixels;
    const depth = this.depth;
    for (let y = y0; y < y1; y++) {
      const cy = y + 0.5;
      const e0 = tx + (cy - ty) * long;
      const e1 = cy < my ? tx + (cy - ty) * upper : mx + (cy - my) * lower;
      const x0 = Math.max(0, Math.ceil((longLeft ? e0 : e1) - 0.5));
      const x1 = Math.min(W, Math.ceil((longLeft ? e1 : e0) - 0.5));
      if (x0 >= x1) continue;
      const dx = x0 + 0.5 - tx;
      const dy = cy - ty;
      let q = p[t + 2] + dx * qx + dy * qy;
      let r = p[t + 3] + dx * rx + dy * ry;
      let g = p[t + 4] + dx * gx + dy * gy;
      let u = p[t + 5] + dx * bx + dy * by;
      const end = y * W + x1;
      for (let i = y * W + x0; i < end; i++) {
        if (blended) {
          const under = pixels[i];
          const k = 1 - q;
          pixels[i] =
            (0xff000000 |
              (byte(r * q + ((under >> 16) & 0xff) * k + 0.5) << 16) |
              (byte(g * q + ((under >> 8) & 0xff) * k + 0.5) << 8) |
              byte(u * q + (under & 0xff) * k + 0.5)) >>>
            0;
        } else if (q > depth[i]) {
          depth[i] = q;
          pixels[i] =
            (0xff000000 |
              (byte(r + 0.5) << 16) |
              (byte(g + 0.5) << 8) |
              byte(u + 0.5)) >>>
            0;
        }
        q += qx;
        r += rx;
        g += gx;
        u += bx;
      }
    }
  }
}

/** One row of an I420 picture (BT.601's colors), in fixed point: the arrays as parameters, so jsosc indexes them directly. */
function yuvRow(
  src: Uint8Array,
  yRow: number,
  uRow: number,
  vRow: number,
  xs: Int32Array,
  px: Uint32Array,
  o: number,
  dw: number,
): void {
  for (let x = 0; x < dw; x++) {
    const sx = xs[x];
    const l = 298 * (src[yRow + sx] - 16) + 128;
    const u = src[uRow + (sx >> 1)] - 128;
    const v = src[vRow + (sx >> 1)] - 128;
    let r = (l + 409 * v) >> 8;
    let g = (l - 100 * u - 208 * v) >> 8;
    let b = (l + 516 * u) >> 8;
    r = r < 0 ? 0 : r > 255 ? 255 : r;
    g = g < 0 ? 0 : g > 255 ? 255 : g;
    b = b < 0 ? 0 : b > 255 ? 255 : b;
    px[o + x] = (0xff000000 | (r << 16) | (g << 8) | b) >>> 0;
  }
}

/** One row of a picture of squares (its first pixel at `from`), blended over the row at `o`. */
function squareRow(
  src: Uint32Array,
  from: number,
  width: number,
  xs: Int32Array,
  px: Uint32Array,
  o: number,
): void {
  for (let i = 0; i < width; i++) {
    const c = src[from + i];
    const a = c >>> 24;
    if (a === 0) continue;
    const end = o + xs[i + 1];
    if (a === 255) {
      for (let x = o + xs[i]; x < end; x++) px[x] = c;
      continue;
    }
    const k = 255 - a;
    const r = ((c >> 16) & 0xff) * a + 127;
    const g = ((c >> 8) & 0xff) * a + 127;
    const b = (c & 0xff) * a + 127;
    for (let x = o + xs[i]; x < end; x++) {
      const under = px[x];
      px[x] =
        (0xff000000 |
          (((r + ((under >> 16) & 0xff) * k) / 255) << 16) |
          (((g + ((under >> 8) & 0xff) * k) / 255) << 8) |
          ((b + (under & 0xff) * k) / 255)) >>>
        0;
    }
  }
}
