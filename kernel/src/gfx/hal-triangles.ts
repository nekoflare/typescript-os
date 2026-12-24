// Ray tracing of textured triangles by the GPU: what a context's
// DispatchTriangleRays recorded, for hal.ts. triangles.ts says
// what's where and what a ray does, and hel-triangles.ts does the same with
// the CPU. The rays are traced in a pass of their own, before the picture's,
// into a texture of what's seen, as bright as it is; the picture's pass puts
// that where it belongs, exposed.
import {
  DEEPEST,
  FUZZ,
  LIQUID,
  MASKED,
  NODE,
  NO_CAMERA,
  NO_SHADOW,
  ROUND,
  SKY,
  TEXTURE,
  TRIANGLE,
  TRI_CONSTANTS,
  TRI_COUNTS,
  TRI_DEST,
  TRI_EYE,
  TRI_OFF,
  TRI_RIGHT,
} from "./triangles";
import type { TextureTable, TriangleAccelerationStructure } from "./triangles";
import type { Command } from "./context";
import { GPUBufferUsage, GPUShaderStage, GPUTextureUsage } from "./gpu";
import type {
  GPUBindGroup,
  GPUBindGroupLayout,
  GPUBlendComponent,
  GPUBuffer,
  GPUColorTargetState,
  GPUCommandEncoder,
  GPUDevice,
  GPURenderPassDescriptor,
  GPURenderPassEncoder,
  GPURenderPassTimestampWrites,
  GPURenderPipeline,
  GPUTexture,
  GPUTextureBindingLayout,
  GPUTextureFormat,
} from "./gpu";

type Triangles = Extract<Command, { Type: "TRIANGLES" }>;

/** What the picture is seen as: a float for each color, so that light can be more than 1. */
const SEEN = "rgba16float";
/** Which triangle is met first, for each sample: a number, in halves, as whole ones can't have samples. */
const MET = "rg16uint";
/** Which lamps' light is there: a bit each. */
const LAMPS = "rgba32uint";
/** What surface is seen: its normal and how far it is. */
const SHAPE = "rgba32float";
/** How often the bounced light is smoothed; and from how many pixels on there's a ray of it for one in four, and in nine. */
const SMOOTHED = 7;
const MANY = 400000;
const MOST = 1200000;

const COMMON = `
struct View {
  eye: vec4f, // depth
  right: vec4f, // samples
  up: vec4f, // time
  ahead: vec4f, // lamps
  sun: vec4f, // the sky's texture
  sun_color: vec4f, // exposure
  dest: vec4f,
  counts: vec4f, // groups, Level's triangles, Things' triangles, global illumination
  part: vec4f, // where in the target the textures are, and their size
  bounce: vec4f, // pixels to one of the bounced light's, each way
}
@group(0) @binding(0) var<uniform> c: View;

/** A triangle that's over everything. */
fn over(i: u32) -> vec4f {
  return vec4f(f32(i & 1) * 4.0 - 1.0, f32(i >> 1) * 4.0 - 1.0, 0.0, 1.0);
}
@vertex fn whole(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  return over(i);
}
`;

const TRACE = `${COMMON}
/** Two nodes that have the same parent. */
struct Pair {
  low0: vec4f,
  high0: vec4f,
  low1: vec4f,
  high1: vec4f,
}
// The first are the roots, Level's and Things'. A node's number is its
// children's here, or that of its first triangle in triangles.
@group(0) @binding(1) var<storage, read> pairs: array<Pair>;
@group(0) @binding(2) var<storage, read> triangles: array<vec4f>;
@group(0) @binding(3) var<storage, read> texels: array<u32>;
// (With what a texture is all in all, too, its texels' mean.)
@group(0) @binding(4) var<storage, read> table: array<vec4u>;
// The lamps, two each, then the groups' ambient light, four in each.
@group(0) @binding(5) var<storage, read> frame: array<vec4f>;

const FAR = 1e9;
const OFF = ${TRI_OFF};
const TURN = 6.2831853;

/** The pixel, and which of its rays it is. */
var<private> pixel: vec2i;
var<private> ray: i32;
/** Every other pixel's is odd. */
var<private> odd: i32;

fn begins(at: vec2i) {
  pixel = at + vec2i(c.part.xy);
  odd = pixel.x + pixel.y;
}

struct Hit {
  t: f32,
  which: u32, // where in triangles
  at: vec2f,
}

/** Where a ray comes into a box, if it's before far; or FAR. */
fn enters(low: vec3f, high: vec3f, o: vec3f, inv: vec3f, far: f32) -> f32 {
  let one = (low - o) * inv;
  let two = (high - o) * inv;
  let near = min(one, two);
  let end = max(one, two);
  let enter = max(0.0, max(near.x, max(near.y, near.z)));
  // (A bit more, as what's in it may be as flat as a wall.)
  let leave = min(end.x, min(end.y, end.z)) * 1.00001;
  return select(FAR, enter, enter <= min(leave, far));
}

/** A texture's texel, by texture coordinates in texels. */
fn texel(which: u32, at: vec2f) -> u32 {
  let t = table[which];
  let size = vec2f(t.yz);
  let k = vec2u(clamp(floor(at) - floor(floor(at) / size) * size, vec2f(0.0), size - 1.0));
  return texels[t.x + k.y * t.y + k.x];
}

fn coordinates(i: u32, at: vec2f) -> vec2f {
  let uv = triangles[i + 3];
  return uv.xy * (1.0 - at.x - at.y) + uv.zw * at.x + triangles[i + 4].xy * at.y;
}

/** Whether what's hardly there is, for this pixel's rays. */
fn shimmers() -> bool {
  return ((odd + i32(floor(c.up.w * 35.0))) & 1) != 0;
}

/** The nearest triangle before far without a flag of skip; or any, which is enough to know there's a shadow. */
fn trace(o: vec3f, d: vec3f, far: f32, skip: u32, any_hit: bool) -> Hit {
  var best = Hit(far, 0, vec2f(0.0));
  let inv = 1.0 / select(d, vec3f(1e-7), abs(d) < vec3f(1e-7));
  var stack: array<vec2f, ${DEEPEST + 2}>;
  var top = 0;
  // What's next: a node's number and count.
  var next = vec2f(0.0);
  loop {
    // Down to a leaf, the nearer child first.
    while (next.y == 0.0) {
      let pair = pairs[u32(next.x)];
      let t0 = enters(pair.low0.xyz, pair.high0.xyz, o, inv, best.t);
      let t1 = enters(pair.low1.xyz, pair.high1.xyz, o, inv, best.t);
      if (min(t0, t1) >= FAR) {
        if (top == 0) { return best; }
        top--;
        next = stack[top];
        continue;
      }
      let one = vec2f(pair.low0.w, pair.high0.w);
      let two = vec2f(pair.low1.w, pair.high1.w);
      let second = t1 < t0;
      if (max(t0, t1) < FAR) {
        stack[top] = select(two, one, second);
        top++;
      }
      next = select(one, two, second);
    }
    let first = u32(next.x);
    let end = first + u32(next.y) * 5;
    for (var i = first; i < end; i += 5) {
      let a = triangles[i];
      let b = triangles[i + 1];
      let e = triangles[i + 2];
      let p = cross(d, e.xyz);
      let det = dot(b.xyz, p);
      if (det == 0.0) { continue; }
      let s = o - a.xyz;
      let q = cross(s, b.xyz);
      let hit = vec3f(dot(s, p), dot(d, q), dot(e.xyz, q)) / det;
      // (No gaps between triangles, for all that numbers are rounded.)
      if (hit.x < -1e-5 || hit.y < -1e-5 || hit.x + hit.y > 1.00001) { continue; }
      if (hit.z <= 0.0 || hit.z >= best.t) { continue; }
      let flags = u32(b.w);
      let at = max(hit.xy, vec2f(0.0));
      if (flags != 0) {
        if ((flags & skip) != 0) { continue; }
        if ((flags & ${MASKED}) != 0
          && texel(u32(a.w), coordinates(i, at)) < 0x1000000) { continue; }
        if ((flags & ${FUZZ}) != 0) {
          if (!shimmers()) { continue; }
        }
      }
      best = Hit(hit.z, i, at);
      if (any_hit) { return best; }
    }
    if (top == 0) { return best; }
    top--;
    next = stack[top];
  }
}

fn dark(o: vec3f, d: vec3f, far: f32) -> bool {
  return trace(o, d, far, ${SKY | NO_SHADOW}, true).t < far;
}

fn rgb(texel: u32) -> vec3f {
  let k = unpack4x8unorm(texel).zyx;
  return k * k;
}

fn sky(d: vec3f) -> vec3f {
  let t = table[u32(c.sun.w)];
  let size = vec2f(t.yz);
  let u = atan2(d.x, -d.z) / TURN * 4.0 * size.x;
  let v = 100.0 - 160.0 * d.y / max(1e-6, length(d.xz));
  return rgb(texel(u32(c.sun.w), vec2f(u, clamp(v, 0.0, size.y - 1.0))));
}

fn ambient(group: u32) -> f32 {
  let g = u32(c.ahead.w) * 8 + group;
  return frame[g / 4][g % 4];
}

/** A number from 0 to 1 for each pixel, as different from those around it as can be. */
fn scattered(p: vec2i) -> f32 {
  return fract(52.9829189 * fract(dot(vec2f(p), vec2f(0.06711056, 0.00583715))));
}

/** Where on a lamp the nth of four rays to it goes: spread evenly over a disk, as a sunflower's seeds. */
fn seed(nth: i32, turn: f32) -> vec2f {
  let a = turn + f32(nth) * 2.3999632;
  return sqrt((f32(nth) + 0.5) / 4.0) * vec2f(cos(a), sin(a));
}

/** Whether a lamp is seen from a place, by a ray to this part of it. */
fn shines(p: vec3f, away: vec3f, lamp: vec4f, part: vec2f) -> bool {
  var goal = lamp.xyz;
  if (c.right.w > 1.0) {
    // The lamp's a disk from here.
    let l = normalize(goal - p);
    let side = normalize(select(cross(l, vec3f(0.0, 1.0, 0.0)), vec3f(1.0, 0.0, 0.0), abs(l.y) > 0.99));
    goal += lamp.w * (part.x * side + part.y * cross(l, side));
  }
  let o = p + away * OFF;
  let far = distance(goal, o);
  return far <= 1e-6 || !dark(o, (goal - o) / far, far);
}

/** What a lamp's light is on a place, but for its color and what's in between. */
fn reaches(i: u32, p: vec3f, n: vec3f, is_round: bool) -> f32 {
  let to = frame[i * 2].xyz - p;
  let range = frame[i * 2 + 1].w;
  let dd = dot(to, to);
  if (dd >= range * range) { return 0.0; }
  let fade = 1.0 - dd / (range * range);
  return fade * fade * select(max(0.0, dot(n, to) / sqrt(max(1e-6, dd))), 0.6, is_round);
}

/** The way from a surface where rays to a light begin. */
fn away(p: vec3f, n: vec3f, light: vec3f, is_round: bool) -> vec3f {
  return select(n, normalize(light - p), is_round);
}

fn sunny(n: vec3f, is_round: bool) -> f32 {
  if (all(c.sun_color.rgb <= vec3f(0.0))) { return 0.0; }
  return select(max(0.0, dot(n, c.sun.xyz)), 0.6, is_round);
}

fn in_sun(p: vec3f, n: vec3f, is_round: bool) -> bool {
  return !dark(p + select(n, c.sun.xyz, is_round) * OFF, c.sun.xyz, FAR);
}

/** The lamps' and the sun's light on a place, with shadows, by a ray to each: less what is faint of each, and none to those that give no more. */
fn lamps(p: vec3f, n: vec3f, is_round: bool, faint: f32) -> vec3f {
  var sum = vec3f(0.0);
  let count = u32(c.ahead.w);
  for (var i = 0u; i < count; i++) {
    let color = frame[i * 2 + 1].rgb;
    let much = reaches(i, p, n, is_round) - faint / max(1e-6, max(color.r, max(color.g, color.b)));
    if (much <= 0.0) { continue; }
    let lamp = frame[i * 2];
    if (shines(p, away(p, n, lamp.xyz, is_round), lamp, seed(ray, scattered(pixel) * TURN))) {
      sum += much * color;
    }
  }
  let much = sunny(n, is_round);
  if (much > 0.0 && in_sun(p, n, is_round)) { sum += much * c.sun_color.rgb; }
  return sum;
}

/** Which way a liquid is where it is: it goes in waves. */
fn waves(p: vec3f, n: vec3f) -> vec3f {
  let t = c.up.w;
  let a = vec3f(
    sin(p.x * 0.05 + p.z * 0.02 + t * 1.7) + 0.5 * sin(p.z * 0.11 - t * 1.3),
    sin(p.y * 0.07 + t * 1.1),
    sin(p.z * 0.06 - p.x * 0.03 + t * 1.5) + 0.5 * sin(p.x * 0.12 + t * 0.9),
  );
  return normalize(n + 0.012 * a);
}

/** A surface where a ray met it. */
struct Surface {
  p: vec3f,
  n: vec3f,
  color: vec3f, // what it reflects of light
  own: f32, // its emission
  mirror: f32, // how much of what's seen is reflected
  group: u32,
  flags: u32,
}

fn surface(hit: Hit, o: vec3f, d: vec3f) -> Surface {
  let a = triangles[hit.which];
  let b = triangles[hit.which + 1];
  let e = triangles[hit.which + 2];
  let rest = triangles[hit.which + 4];
  var n = normalize(cross(b.xyz, e.xyz));
  n = select(n, -n, dot(n, d) > 0.0);
  let color = rgb(texel(u32(a.w), coordinates(hit.which, hit.at)));
  let k = 1.0 - min(1.0, -dot(n, d));
  // (What nobody would see isn't followed.)
  var f = rest.z * (0.35 + 0.65 * k * k * k);
  if (f < 0.01 || c.eye.w < 1.0) { f = 0.0; }
  return Surface(o + hit.t * d, n, color, e.w, f, u32(rest.w), u32(b.w));
}

/** What's seen that way, but for surfaces: the sky, or something black. */
fn beyond(hit: Hit, d: vec3f) -> vec4f {
  if (hit.t >= FAR) { return vec4f(sky(d), 1.0); }
  let flags = u32(triangles[hit.which + 1].w);
  if ((flags & ${SKY}) != 0) { return vec4f(sky(d), 1.0); }
  return vec4f(0.0, 0.0, 0.0, select(0.0, 1.0, (flags & ${FUZZ}) != 0));
}

/** Which way a ray goes that's seen at a place in the picture. */
fn way(place: vec2f) -> vec3f {
  let at = (place + c.part.xy - c.dest.xy) / c.dest.zw * 2.0 - 1.0;
  return normalize(c.ahead.xyz + at.x * c.right.xyz - at.y * c.up.xyz);
}

/** Where the rays of a pixel go through it: where the GPU has its samples. */
fn spot(nth: i32) -> vec2f {
  if (c.right.w == 1.0) { return vec2f(0.0); }
  var spots = array<vec2f, 4>(
    vec2f(-0.125, -0.375), vec2f(0.375, -0.125),
    vec2f(-0.375, 0.125), vec2f(0.125, 0.375),
  );
  return spots[nth];
}

/** Where a ray from the eye meets a triangle it's known to; where it's nearest to that, if it just passes it. */
fn meets(which: u32, d: vec3f) -> Hit {
  let b = triangles[which + 1].xyz;
  let e = triangles[which + 2].xyz;
  let p = cross(d, e);
  let s = triangles[which].xyz - c.eye.xyz;
  let det = dot(b, p);
  let inv = 1.0 / select(det, 1e-12, abs(det) < 1e-12);
  var at = clamp(-vec2f(dot(s, p), dot(d, cross(s, b))) * inv, vec2f(0.0), vec2f(1.0));
  at /= max(1.0, at.x + at.y);
  return Hit(dot(s + at.x * b + at.y * e, d), which, at);
}

struct Corner {
  @builtin(position) place: vec4f,
  @location(0) @interpolate(flat) which: u32,
}

/** Where a point is in the textures, as far from the eye as w; from Dest to the part of it that's in the picture. */
fn projected(p: vec3f) -> vec3f {
  let w = dot(p, c.ahead.xyz);
  let x = dot(p, c.right.xyz) / dot(c.right.xyz, c.right.xyz);
  let y = dot(p, c.up.xyz) / dot(c.up.xyz, c.up.xyz);
  let shift = (2.0 * (c.dest.xy - c.part.xy) + c.dest.zw) / c.part.zw - 1.0;
  let size = c.dest.zw / c.part.zw;
  return vec3f(x * size.x + w * shift.x, y * size.y - w * shift.y, w);
}

/** From a corner, the way that moves the sides to two others out by 1. */
fn outward(one: vec2f, two: vec2f) -> vec2f {
  let a = one / max(1e-6, length(one));
  let b = two / max(1e-6, length(two));
  return -(a + b) / max(0.1, abs(a.x * b.y - a.y * b.x));
}

// What rays from the eye meet first is what a rasterizer finds, too, and
// much sooner: which triangle, for each of a pixel's samples. A triangle is
// a bit bigger here, by a part of a pixel, as in a level sides meet that
// don't share their corners, and what's behind would shine through.
@vertex fn corner(@builtin(vertex_index) i: u32) -> Corner {
  let which = i / 3 * 5;
  let nth = i % 3;
  let b = triangles[which + 1];
  if ((u32(b.w) & ${NO_CAMERA}) != 0) { return Corner(vec4f(0.0, 0.0, 0.0, 1.0), 0); }
  let p = triangles[which].xyz - c.eye.xyz;
  var corners = array<vec3f, 3>(p, p + b.xyz, p + triangles[which + 2].xyz);
  let own = corners[nth];
  let one = corners[(nth + 1) % 3];
  let two = corners[(nth + 2) % 3];
  var at = projected(own);
  let k = projected(one);
  let m = projected(two);
  if (min(at.z, min(k.z, m.z)) > NEAR) {
    let half = c.part.zw / 2.0;
    let here = at.xy / at.z * half;
    let more = MORE * outward(k.xy / k.z * half - here, m.xy / m.z * half - here);
    at += vec3f(more / half * at.z, 0.0);
  } else {
    // Some of it is behind the eye: it's made bigger before it's projected.
    let n = normalize(cross(b.xyz, triangles[which + 2].xyz));
    let side = normalize(one - own);
    let up = cross(n, side);
    let to = two - own;
    let more = outward(vec2f(1.0, 0.0), vec2f(dot(to, side), dot(to, up)));
    let pixel_there = 2.0 * length(c.right.xyz) / c.dest.z * max(1.0, abs(at.z));
    at = projected(own + MORE * pixel_there * (more.x * side + more.y * up));
  }
  return Corner(vec4f(at.xy, NEAR, at.z), which);
}
/** How near what's seen may be, and how much bigger triangles are, in pixels. */
const NEAR = 1e-4;
const MORE = 0.01;

struct Met {
  @location(0) which: vec2u, // and 1, as 0 is nothing; in halves
  @builtin(sample_mask) there: u32,
}

@fragment fn first(k: Corner) -> Met {
  let flags = u32(triangles[k.which + 1].w);
  begins(vec2i(k.place.xy));
  if ((flags & ${FUZZ}) != 0 && !shimmers()) { discard; }
  var there = 15u;
  if ((flags & ${MASKED}) != 0) {
    let texture = u32(triangles[k.which].w);
    for (var i = 0; i < i32(c.right.w); i++) {
      let hit = meets(k.which, way(k.place.xy + spot(i)));
      if (texel(texture, coordinates(k.which, hit.at)) < 0x1000000) { there &= ~(1u << u32(i)); }
    }
    // (A mask doesn't count natively where there's one sample: OpenGL's rule.)
    if ((there & ((1u << u32(c.right.w)) - 1)) == 0) { discard; }
  }
  return Met(vec2u((k.which + 1) & 0xffff, (k.which + 1) >> 16), there);
}
`;

/** What's seen, from which triangle that is; of 1 or 4 samples. */
const shade = (samples: 1 | 4): string => `${TRACE}
@group(1) @binding(0) var met: ${samples === 1 ? "texture_2d" : "texture_multisampled_2d"}<u32>;
@group(2) @binding(0) var seen_lamps: texture_2d<u32>;
@group(2) @binding(1) var direct_light: texture_2d<f32>;
@group(3) @binding(0) var bounced: texture_2d<f32>;
@group(3) @binding(1) var shapes: texture_2d<f32>;
@group(3) @binding(2) var faint_mirrors: texture_2d<f32>;
const SAMPLES = ${samples};

/** A triangle there, or not one. */
fn found(at: vec2i, nth: i32, d: vec3f) -> Hit {
  let which = textureLoad(met, at, nth).xy;
  let i = which.x + (which.y << 16);
  if (i == 0) { return Hit(FAR, 0, vec2f(0.0)); }
  return meets(i - 1, d);
}

/** Whether two samples are of one plane: one place's light is both's, then. */
fn alike(a: Surface, b: Surface) -> bool {
  return a.group == b.group && ((a.flags ^ b.flags) & ${ROUND}) == 0
    && dot(a.n, b.n) > 0.999 && abs(dot(a.p - b.p, a.n)) < 0.1;
}

// Most of the picture is wholly in a lamp's light or wholly in its shadow.
// So there's one ray to each lamp first, for every other pixel, as on a
// chessboard. The eight of any four by four pixels go to eight places of the
// lamp, always the same: if they don't agree, that's a shadow's edge, and
// how many of them see the lamp is how dark it is there. A bit for each lamp; the last is the sun's.
const BITS = 127u;

/** Which of the eight rays to a lamp is that one. */
fn share_of(half: vec2i) -> i32 {
  return (half.y & 3) * 2 + (half.x & 1);
}

@fragment fn lamplight(@builtin(position) halved: vec4f) -> @location(0) vec4u {
  // (The texture has half the columns.)
  let half = vec2i(halved.xy);
  let at = vec2i(half.x * 2 + (half.y & 1), half.y);
  if (at.x >= i32(c.part.z)) { return vec4u(0); }
  let place = vec2f(at) + 0.5;
  begins(at);
  // (On a chessboard they'd all be the same.)
  odd = half.x + half.y;
  ray = 0;
  let d = way(place + spot(0));
  let hit = found(at, 0, d);
  if (beyond(hit, d).w > 0.0) { return vec4u(0); }
  let s = surface(hit, c.eye.xyz, d);
  let is_round = (s.flags & ${ROUND}) != 0;
  // Where they are on a disk: such that a shadow's edge, whichever way it
  // goes, and above all if it's level or upright, comes to one after the
  // other as it moves, and not to several at once; and half of them are on
  // either side of any that goes through the middle.
  var parts = array<vec2f, 8>(
    vec2f(0.278, 0.782), vec2f(-0.742, -0.090), vec2f(-0.098, -0.293), vec2f(0.522, -0.511),
    vec2f(-0.278, -0.782), vec2f(0.742, 0.090), vec2f(0.098, 0.293), vec2f(-0.522, 0.511),
  );
  let part = parts[share_of(half)];
  var bits = vec4u(0);
  let count = min(BITS, u32(c.ahead.w));
  for (var i = 0u; i < count; i++) {
    let lamp = frame[i * 2];
    if (reaches(i, s.p, s.n, is_round) > 0.0
      && shines(s.p, away(s.p, s.n, lamp.xyz, is_round), lamp, part)) {
      bits[i >> 5] |= 1u << (i & 31);
    }
  }
  if (sunny(s.n, is_round) > 0.0 && in_sun(s.p, s.n, is_round)) {
    bits[BITS >> 5] |= 1u << (BITS & 31);
  }
  return bits;
}

/** What the chessboard's pixels, of the four by four around one, say of each lamp: how many see it, in binary, and how many were asked. */
struct Told {
  ones: vec4u,
  twos: vec4u,
  fours: vec4u,
  eights: vec4u,
  asked: u32,
}

/** All of them; or those on a plane with it. */
fn told(at: vec2i, flat: bool, p: vec3f, n: vec3f) -> Told {
  var t = Told(vec4u(0), vec4u(0), vec4u(0), vec4u(0), 0);
  for (var k = 0; k < 8; k++) {
    let y = at.y - 1 + (k >> 1);
    let q = vec2i(at.x - 1 + ((at.x - 1 + y) & 1) + (k & 1) * 2, y);
    if (any(q < vec2i(0)) || any(q >= vec2i(c.part.zw))) { continue; }
    if (flat) {
      let d = way(vec2f(q) + 0.5 + spot(0));
      let hit = found(q, 0, d);
      if (hit.t >= FAR) { continue; }
      let m = normalize(cross(triangles[hit.which + 1].xyz, triangles[hit.which + 2].xyz));
      if (abs(dot(m, n)) < 0.999 || abs(dot(c.eye.xyz + hit.t * d - p, n)) > 0.1) { continue; }
    }
    // (All lamps are counted at once, a bit of each number in each of these.)
    var more = textureLoad(seen_lamps, vec2i(q.x >> 1, q.y), 0);
    var over = t.ones & more;
    t.ones ^= more;
    more = over;
    over = t.twos & more;
    t.twos ^= more;
    more = over;
    over = t.fours & more;
    t.fours ^= more;
    t.eights |= over;
    t.asked++;
  }
  return t;
}

/** How many of them see a lamp. */
fn count_of(t: Told, i: u32) -> u32 {
  let w = (i >> 5) & 3;
  let b = i & 31;
  return ((t.ones[w] >> b) & 1) + 2 * ((t.twos[w] >> b) & 1) + 4 * ((t.fours[w] >> b) & 1) + 8 * ((t.eights[w] >> b) & 1);
}

/** The light on the plane that some of a pixel's rays met, at these places. */
fn shared_light(at: vec2i, spots: ptr<function, array<vec3f, SAMPLES>>, rays: i32, n: vec3f, is_round: bool) -> vec3f {
  var middle = vec3f(0.0);
  for (var k = 0; k < rays; k++) { middle += (*spots)[k] / f32(rays); }
  var t = told(at, false, middle, n);
  let some = t.ones | t.twos | t.fours | t.eights;
  var every = t.eights;
  if (t.asked < 8) { every = vec4u(0); }
  // Only where they don't agree does it matter which of them are neighbors.
  if (rays < SAMPLES || any(some != every)) { t = told(at, true, middle, n); }
  var sum = vec3f(0.0);
  let count = u32(c.ahead.w);
  for (var i = 0u; i < count; i++) {
    let sees = count_of(t, i);
    let known = i < BITS && t.asked >= 3;
    if (known && sees == 0) { continue; }
    let much = reaches(i, middle, n, is_round);
    if (much <= 0.0) { continue; }
    var share = 0.0;
    // (With one ray for a pixel a shadow's edge is as sharp as that makes it.)
    if (known && (SAMPLES > 1 || sees == t.asked)) {
      share = f32(sees) / f32(t.asked);
    } else {
      let lamp = frame[i * 2];
      for (var k = 0; k < rays; k++) {
        let p = (*spots)[k];
        if (shines(p, away(p, n, lamp.xyz, is_round), lamp, seed(k, 1.0))) { share += 1.0 / f32(rays); }
      }
    }
    sum += share * much * frame[i * 2 + 1].rgb;
  }
  let much = sunny(n, is_round);
  let sun = count_of(t, BITS);
  if (much > 0.0 && (sun > 0 || t.asked < 3)) {
    var share = 1.0;
    if (sun < t.asked || t.asked < 3) {
      // Its shadows are sharp.
      share = 0.0;
      for (var k = 0; k < rays; k++) {
        if (in_sun((*spots)[k], n, is_round)) { share += 1.0 / f32(rays); }
      }
    }
    sum += share * much * c.sun_color.rgb;
  }
  return sum;
}

/** The lamps' and the sun's light on each pixel, and 1; or where it's of several planes, what's seen by it, and 0. */
@fragment fn direct(@builtin(position) place: vec4f) -> @location(0) vec4f {
  let at = vec2i(place.xy);
  begins(at);
  var sum = vec3f(0.0);
  var done = 0u;
  for (var i = 0; i < SAMPLES; i++) {
    if ((done & (1u << u32(i))) != 0) { continue; }
    let d = way(place.xy + spot(i));
    let hit = found(at, i, d);
    if (beyond(hit, d).w > 0.0) { continue; }
    let s = surface(hit, c.eye.xyz, d);
    var places: array<vec3f, SAMPLES>;
    places[0] = s.p;
    var colors = s.color * (1.0 - s.mirror);
    var rays = 1;
    for (var k = i + 1; k < SAMPLES; k++) {
      if ((done & (1u << u32(k))) != 0) { continue; }
      let e = way(place.xy + spot(k));
      let other = found(at, k, e);
      if (beyond(other, e).w > 0.0) { continue; }
      let o = surface(other, c.eye.xyz, e);
      if (!alike(o, s)) { continue; }
      done |= 1u << u32(k);
      places[rays] = o.p;
      colors += o.color * (1.0 - o.mirror);
      rays++;
    }
    let light = shared_light(at, &places, rays, s.n, (s.flags & ${ROUND}) != 0);
    if (rays == SAMPLES) { return vec4f(light, 1.0); }
    sum += colors * light;
  }
  return vec4f(sum, 0.0);
}

/** The lamps' light on a surface that a ray met elsewhere: what it is in the picture, if it's there. */
fn light_on(s: Surface, faint: f32) -> vec3f {
  let is_round = (s.flags & ${ROUND}) != 0;
  let at = projected(s.p - c.eye.xyz);
  if (at.z > NEAR) {
    let q = vec2i(floor((at.xy / at.z * vec2f(0.5, -0.5) + 0.5) * c.part.zw));
    if (all(q >= vec2i(0)) && all(q < vec2i(c.part.zw))) {
      let light = textureLoad(direct_light, q, 0);
      if (light.w == 1.0) {
        let d = way(vec2f(q) + 0.5 + spot(0));
        let hit = found(q, 0, d);
        var n = normalize(cross(triangles[hit.which + 1].xyz, triangles[hit.which + 2].xyz));
        n = select(n, -n, dot(n, d) > 0.0);
        var same = dot(n, s.n);
        if (is_round) { same = abs(same); }
        if (same > 0.999 && abs(dot(c.eye.xyz + hit.t * d - s.p, s.n)) < 0.1) { return light.rgb; }
      }
    }
  }
  return lamps(s.p, s.n, is_round, faint);
}

/** What a surface reflects. */
fn mirrored(from_eye: Surface, looks: vec3f) -> vec3f {
  var s = from_eye;
  var d = looks;
  var seen = vec3f(0.0);
  var share = 1.0;
  let depth = i32(c.eye.w);
  for (var bounce = 1; bounce <= depth; bounce++) {
    var m = s.n;
    if ((s.flags & ${LIQUID}) != 0) { m = waves(s.p, s.n); }
    d = reflect(d, m);
    // (Not into what it's reflected by.)
    d = normalize(d + s.n * max(0.0, 0.01 - dot(d, s.n)));
    let o = s.p + s.n * OFF;
    let hit = trace(o, d, FAR, 0, false);
    let sees = beyond(hit, d);
    if (sees.w > 0.0) { return seen + share * sees.rgb; }
    s = surface(hit, o, d);
    let on = bounce < depth && share * s.mirror * from_eye.mirror > 0.02;
    let light = ambient(s.group) + s.own + light_on(s, 0.003 / max(0.01, share * from_eye.mirror));
    seen += share * select(1.0, 1.0 - s.mirror, on) * s.color * light;
    if (!on) { break; }
    share *= s.mirror;
  }
  return seen;
}

// Global illumination: what light falls on lights what's around it. That's
// one more ray from what's seen, for each pixel or for one of some, and what
// it meets is the light from there. One ray says little, so all 256 pixels
// of a square have others, which together are spread evenly over all ways;
// and smoothed() adds up a square around each pixel, of those on the same
// plane. No chance is in it, so it's the same from frame to frame.
struct Bounced {
  @location(0) light: vec4f,
  @location(1) shape: vec4f, // the surface's normal, and how far it is; 0 if there's none
}

/** The pixel's ray that one of the bounced light's is about. */
fn bounce_way(at: vec2i) -> vec3f {
  return way(vec2f(at) * c.bounce.x + 0.5 + spot(0));
}

@fragment fn gather(@builtin(position) place: vec4f) -> Bounced {
  let at = vec2i(place.xy);
  let to = at * i32(c.bounce.x);
  begins(to);
  odd = at.x + at.y;
  ray = 0;
  var d = bounce_way(at);
  var hit = found(to, 0, d);
  if (beyond(hit, d).w > 0.0) { return Bounced(vec4f(0.0), vec4f(0.0)); }
  let s = surface(hit, c.eye.xyz, d);
  let shape = vec4f(s.n, hit.t);
  // Its number in the square, so that near ones are far apart.
  let x = u32(at.x ^ at.y);
  let y = u32(at.y);
  var nth = 0u;
  for (var i = 0u; i < 4; i++) {
    nth = (nth << 2) | (((x >> i) & 1) << 1) | ((y >> i) & 1);
  }
  let k = (f32(nth) + 0.5) / 256.0;
  let turn = (f32(reverseBits(nth) >> 24) + 0.5) / 256.0 * TURN;
  let side = normalize(select(cross(s.n, vec3f(0.0, 1.0, 0.0)), vec3f(1.0, 0.0, 0.0), abs(s.n.y) > 0.99));
  d = normalize(sqrt(k) * (cos(turn) * side + sin(turn) * cross(s.n, side)) + sqrt(1.0 - k) * s.n);
  let o = s.p + s.n * OFF;
  hit = trace(o, d, FAR, ${FUZZ}, false);
  let sees = beyond(hit, d);
  var light = sees.rgb;
  if (sees.w == 0.0) {
    let from_there = surface(hit, o, d);
    // (Its texture's mean: which texel a single ray meets says too little.)
    let color = unpack4x8unorm(table[u32(triangles[hit.which].w)].w).rgb;
    light = color * (ambient(from_there.group) + from_there.own
      + light_on(from_there, 0.01));
  }
  return Bounced(vec4f(light, 1.0), shape);
}

/** How much one of the bounced light's says of the light on another place. */
fn says(at: vec2i, p: vec3f, n: vec3f, far: f32) -> f32 {
  let shape = textureLoad(shapes, at, 0);
  if (shape.w == 0.0) { return 0.0; }
  let to = c.eye.xyz + shape.w * bounce_way(at) - p;
  let same = max(0.0, dot(shape.xyz, n));
  let flat = max(0.0, 1.0 - abs(dot(to, n)) / (0.5 + 0.004 * far));
  let near = max(0.0, 1.0 - length(to) / 160.0);
  return pow(same, 8.0) * flat * near;
}

struct Nth {
  @builtin(position) place: vec4f,
  @location(0) @interpolate(flat) nth: u32,
}
@vertex fn whole_nth(@builtin(vertex_index) i: u32, @builtin(instance_index) nth: u32) -> Nth {
  return Nth(over(i), nth);
}

@fragment fn smoothed(k: Nth) -> @location(0) vec4f {
  let at = vec2i(k.place.xy);
  let shape = textureLoad(shapes, at, 0);
  if (shape.w == 0.0) { return vec4f(0.0); }
  let p = c.eye.xyz + shape.w * bounce_way(at);
  let size = vec2i(textureDimensions(shapes));
  var sum = vec4f(0.0);
  if (k.nth < 4) {
    // Two each way, then two of those, and so on: a square of sixteen.
    let step = select(1 << k.nth, -8, k.nth == 3);
    for (var i = 0; i < 4; i++) {
      let from_there = at + vec2i(i & 1, i >> 1) * step;
      if (any(from_there < vec2i(0)) || any(from_there >= size)) { continue; }
      let much = select(says(from_there, p, shape.xyz, shape.w), 1.0, i == 0);
      sum += much * vec4f(textureLoad(bounced, from_there, 0).rgb, 1.0);
    }
  } else {
    let step = 1 << (k.nth - 3);
    var weights = array<f32, 3>(6.0, 4.0, 1.0);
    for (var y = -2; y <= 2; y++) {
      for (var x = -2; x <= 2; x++) {
        let from_there = at + vec2i(x, y) * step;
        if (any(from_there < vec2i(0)) || any(from_there >= size)) { continue; }
        let much = weights[abs(x)] * weights[abs(y)] * says(from_there, p, shape.xyz, shape.w);
        sum += much * vec4f(textureLoad(bounced, from_there, 0).rgb, 1.0);
      }
    }
  }
  return vec4f(sum.rgb / max(1e-6, sum.w), 1.0);
}

/** The light that's on a place without a lamp or the sun. */
fn around(place: vec2f, s: Surface) -> vec3f {
  let own = ambient(s.group);
  if (c.counts.w == 0.0) { return vec3f(own); }
  let at = place / c.bounce.x - 0.5;
  let low = vec2i(floor(at));
  let part = at - floor(at);
  let last = vec2i(textureDimensions(shapes)) - 1;
  let far = distance(s.p, c.eye.xyz);
  var sum = vec4f(0.0);
  for (var i = 0; i < 4; i++) {
    let k = vec2i(i & 1, i >> 1);
    let near = clamp(low + k, vec2i(0), last);
    let weight = select(1.0 - part, part, k == vec2i(1));
    let much = (weight.x * weight.y + 0.01) * (says(near, s.p, s.n, far) + 1e-4);
    sum += much * vec4f(textureLoad(bounced, near, 0).rgb, 1.0);
  }
  return own * KEPT + sum.rgb / sum.w;
}
/** How much of the light that's everywhere still is where there's also what's bounced, which is much of what it stands for. */
const KEPT = 0.6;

@fragment fn lit(@builtin(position) place: vec4f) -> @location(0) vec4f {
  begins(vec2i(place.xy));
  let direct = textureLoad(direct_light, vec2i(place.xy), 0);
  var sum = vec3f(0.0);
  if (direct.w == 0.0) { sum = direct.rgb; }
  for (var i = 0; i < SAMPLES; i++) {
    let d = way(place.xy + spot(i));
    let hit = found(vec2i(place.xy), i, d);
    let sees = beyond(hit, d);
    sum += sees.rgb;
    if (sees.w > 0.0) { continue; }
    let s = surface(hit, c.eye.xyz, d);
    sum += s.color * (1.0 - s.mirror) * (around(place.xy + spot(i), s) + s.own + direct.rgb * direct.w);
  }
  return vec4f(sum / f32(SAMPLES), 1.0);
}

/** Less than this of what's seen is a faint reflection. */
const FEW = 0.2;

/** Faint reflections, for every other pixel, as on lamplight's chessboard. */
@fragment fn faint_mirror(@builtin(position) halved: vec4f) -> @location(0) vec4f {
  let half = vec2i(halved.xy);
  let at = vec2i(half.x * 2 + (half.y & 1), half.y);
  if (at.x >= i32(c.part.z)) { discard; }
  let d = way(vec2f(at) + 0.5);
  let hit = found(at, 0, d);
  if (beyond(hit, d).w > 0.0) { discard; }
  let s = surface(hit, c.eye.xyz, d);
  // (A bit more, as it's for those around it as well.)
  if (s.mirror == 0.0 || s.mirror > FEW * 1.1) { discard; }
  begins(at);
  ray = share_of(half) & 3;
  return vec4f(mirrored(s, d), 1.0);
}

// What's reflected, added to that: a pass of its own, as most pixels have none.
@fragment fn reflected(@builtin(position) place: vec4f) -> @location(0) vec4f {
  begins(vec2i(place.xy));
  var met_there: array<Surface, SAMPLES>;
  var ways: array<vec3f, SAMPLES>;
  var one = SAMPLES > 1;
  var most = 0.0;
  for (var i = 0; i < SAMPLES; i++) {
    let d = way(place.xy + spot(i));
    let hit = found(vec2i(place.xy), i, d);
    ways[i] = d;
    if (beyond(hit, d).w > 0.0) {
      one = false;
      continue;
    }
    met_there[i] = surface(hit, c.eye.xyz, d);
    one = one && (i == 0 || alike(met_there[i], met_there[0]));
    most = max(most, met_there[i].mirror);
  }
  if (most == 0.0) { discard; }
  var sum = vec3f(0.0);
  if (one && most < FEW) {
    // What faint_mirror found for it and those around, on the same plane.
    var s = met_there[0];
    let at = vec2i(place.xy);
    var found_there = vec4f(0.0);
    for (var k = 0; k < 9; k++) {
      let q = at + vec2i(k % 3, k / 3) - 1;
      if (((q.x ^ q.y) & 1) != 0 || any(q < vec2i(0)) || any(q >= vec2i(c.part.zw))) { continue; }
      let light = textureLoad(faint_mirrors, vec2i(q.x >> 1, q.y), 0);
      if (light.w == 0.0) { continue; }
      let d = way(vec2f(q) + 0.5);
      let there = found(q, 0, d);
      let m = normalize(cross(triangles[there.which + 1].xyz, triangles[there.which + 2].xyz));
      if (abs(dot(m, s.n)) > 0.999 && abs(dot(c.eye.xyz + there.t * d - s.p, s.n)) < 0.1) { found_there += light; }
    }
    if (found_there.w > 0.0) { return vec4f(s.mirror * found_there.rgb / found_there.w, 0.0); }
  }
  for (ray = 0; ray < SAMPLES; ray++) {
    let s = met_there[ray];
    if (s.mirror == 0.0) { continue; }
    var share = 1.0;
    if (one) {
      // Two of four rays are enough where they're all of one mirror: the outer ones.
      if (ray == 1 || ray == 2) { continue; }
      share = 2.0;
    }
    sum += share * s.mirror * mirrored(s, ways[ray]);
  }
  return vec4f(sum / f32(SAMPLES), 0.0);
}
`;

const SHOW = `${COMMON}
@group(0) @binding(1) var seen: texture_2d<f32>;

@fragment fn show(@builtin(position) place: vec4f) -> @location(0) vec4f {
  let x = c.sun_color.w * textureLoad(seen, vec2i(place.xy - c.part.xy), 0).rgb;
  return vec4f(sqrt(x * (1.0 + x / 16.0) / (1.0 + x)), 1.0);
}
`;

/** What one such command of a frame has on the GPU: the next frame's has the same, but for what's another. */
class View {
  level: TriangleAccelerationStructure | null = null;
  levelVersion = 0;
  things: TriangleAccelerationStructure | null = null;
  thingsVersion = 0;
  textures: TextureTable | null = null;
  texelsVersion = 0;
  tableVersion = 0;
  /** How many texels are there already. */
  texels = 0;
  /** Textures' means, by where their texels begin. */
  readonly means = new Map<number, number>();
  /** The constants, nodes, triangles, texels, table and frame; and all of them, unless one is another. */
  readonly buffers: (GPUBuffer | null)[] = [null, null, null, null, null, null];
  scene: GPUBindGroup | null = null;
  /** Where in the target it is, and what that takes. */
  x = 0;
  y = 0;
  pictures: Pictures | null = null;
}
const [CONSTANTS, NODES, PRIMITIVES, TEXELS, TABLE, FRAME] = [0, 1, 2, 3, 4, 5];

type Pictures = {
  width: number;
  height: number;
  samples: 1 | 4;
  met: GPUTexture;
  depth: GPUTexture;
  seen: GPUTexture;
  lamps: GPUTexture;
  /** The lamps' light. */
  light: GPUTexture;
  /** What faint mirrors reflect. */
  mirrors: GPUTexture;
  /** The bounced light, twice, to smooth it from one to the other; a pixel each if there's none. */
  bounced: GPUTexture[];
  shapes: GPUTexture;
  bounce: number;
  metGroup: GPUBindGroup;
  lampsGroup: GPUBindGroup;
  lightGroup: GPUBindGroup;
  mirrorsGroup: GPUBindGroup;
  /** With one of bounced each. */
  bouncedGroups: GPUBindGroup[];
  seenGroup: GPUBindGroup;
};

/** What finds the first triangles, lights them, and adds what they reflect. */
type Pipelines = {
  met: GPUBindGroupLayout;
  lamps: GPUBindGroupLayout;
  light: GPUBindGroupLayout;
  bounced: GPUBindGroupLayout;
  mirrors: GPUBindGroupLayout;
  first: GPURenderPipeline;
  lamplight: GPURenderPipeline;
  direct: GPURenderPipeline;
  gather: GPURenderPipeline;
  smoothed: GPURenderPipeline;
  lit: GPURenderPipeline;
  faint: GPURenderPipeline;
  reflected: GPURenderPipeline;
};

/** What a texture is all in all, of its texels that are there, 0xBBGGRR: of light, so squared. */
function mean(
  known: Map<number, number>,
  textures: TextureTable,
  [start, width, height]: Uint32Array,
): number {
  let m = known.get(start);
  if (m === undefined) {
    const sum = [0, 0, 0];
    let there = 0;
    for (let i = start; i < start + width * height; i++) {
      const texel = textures.Texels[i];
      if (texel >>> 24 === 0) continue;
      there++;
      for (let a = 0; a < 3; a++)
        sum[a] += ((texel >> (16 - 8 * a)) & 255) ** 2;
    }
    const [r, g, b] = sum.map((x) => Math.round(x / 255 / Math.max(1, there)));
    m = r | (g << 8) | (b << 16);
    known.set(start, m);
  }
  return m;
}

export class TriangleRays {
  private readonly scene: GPUBindGroupLayout;
  private readonly show: GPURenderPipeline;
  private readonly pipelines: Partial<Record<1 | 4, Pipelines>> = {};
  /** By which of a frame's it is. */
  private readonly views: View[] = [];

  /** For a pass with targets like these. */
  constructor(
    private readonly device: GPUDevice,
    format: GPUTextureFormat,
    depth: GPUTextureFormat,
    samples: number,
  ) {
    this.scene = device.createBindGroupLayout({
      entries: [0, 1, 2, 3, 4, 5].map((binding) => ({
        binding,
        visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT,
        buffer: {
          type: binding === CONSTANTS ? "uniform" : "read-only-storage",
        },
      })),
    });
    const module = device.createShaderModule({ code: SHOW });
    this.show = device.createRenderPipeline({
      layout: "auto",
      multisample: { count: samples },
      vertex: { module, entryPoint: "whole" },
      fragment: { module, entryPoint: "show", targets: [{ format }] },
      depthStencil: {
        format: depth,
        depthWriteEnabled: false,
        depthCompare: "always",
      },
    });
  }

  private pipelinesFor(samples: 1 | 4): Pipelines {
    const made = this.pipelines[samples];
    if (made !== undefined) return made;
    const { device } = this;
    const module = device.createShaderModule({ code: shade(samples) });
    const textures = (...of: GPUTextureBindingLayout[]): GPUBindGroupLayout =>
      device.createBindGroupLayout({
        entries: of.map((texture, binding) => ({
          binding,
          visibility: GPUShaderStage.FRAGMENT,
          texture,
        })),
      });
    const met = textures({ sampleType: "uint", multisampled: samples > 1 });
    const lamps = textures({ sampleType: "uint" });
    const float: GPUTextureBindingLayout = { sampleType: "unfilterable-float" };
    const alone = (binding: number) =>
      device.createBindGroupLayout({
        entries: [
          { binding, visibility: GPUShaderStage.FRAGMENT, texture: float },
        ],
      });
    const direct = alone(1);
    const mirrors = alone(2);
    const bounced = textures(float, float);
    const full = (
      entryPoint: string,
      bindGroupLayouts: GPUBindGroupLayout[],
      targets: GPUColorTargetState[],
      vertex = "whole",
    ): GPURenderPipeline =>
      device.createRenderPipeline({
        layout: device.createPipelineLayout({ bindGroupLayouts }),
        vertex: { module, entryPoint: vertex },
        fragment: { module, entryPoint, targets },
      });
    const add: GPUBlendComponent = { srcFactor: "one", dstFactor: "one" };
    return (this.pipelines[samples] = {
      met,
      lamps,
      light: direct,
      bounced,
      mirrors,
      first: device.createRenderPipeline({
        layout: device.createPipelineLayout({ bindGroupLayouts: [this.scene] }),
        multisample: { count: samples },
        vertex: { module, entryPoint: "corner" },
        fragment: { module, entryPoint: "first", targets: [{ format: MET }] },
        // Reversed: 1 is near, 0 is as far as it goes.
        depthStencil: {
          format: "depth32float",
          depthWriteEnabled: true,
          depthCompare: "greater",
        },
      }),
      lamplight: full("lamplight", [this.scene, met], [{ format: LAMPS }]),
      direct: full("direct", [this.scene, met, lamps], [{ format: SEEN }]),
      gather: full(
        "gather",
        [this.scene, met, direct],
        [{ format: SEEN }, { format: SHAPE }],
      ),
      smoothed: full(
        "smoothed",
        [this.scene, met, direct, bounced],
        [{ format: SEEN }],
        "whole_nth",
      ),
      lit: full("lit", [this.scene, met, direct, bounced], [{ format: SEEN }]),
      faint: full(
        "faint_mirror",
        [this.scene, met, direct],
        [{ format: SEEN }],
      ),
      reflected: full(
        "reflected",
        [this.scene, met, direct, mirrors],
        [{ format: SEEN, blend: { color: add, alpha: add } }],
      ),
    });
  }

  private drop(v: View): void {
    const p = v.pictures;
    v.pictures = null;
    if (p === null) return;
    for (const t of [
      p.met,
      p.depth,
      p.lamps,
      p.light,
      p.mirrors,
      p.shapes,
      p.seen,
      ...p.bounced,
    ])
      t.destroy();
  }

  private picturesFor(
    v: View,
    width: number,
    height: number,
    samples: 1 | 4,
    bounce: number,
  ): Pictures {
    const p = v.pictures;
    if (
      p !== null &&
      p.width === width &&
      p.height === height &&
      p.samples === samples &&
      p.bounce === bounce
    )
      return p;
    this.drop(v);
    const texture = (
      format: GPUTextureFormat,
      sampleCount: number,
      across = width,
      down = height,
    ) =>
      this.device.createTexture({
        size: [across, down],
        format,
        sampleCount,
        usage:
          GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING,
      });
    const met = texture(MET, samples);
    const lamps = texture(LAMPS, 1, Math.ceil(width / 2));
    const light = texture(SEEN, 1);
    const mirrors = texture(SEEN, 1, Math.ceil(width / 2));
    const seen = texture(SEEN, 1);
    const few =
      bounce === 0 ? [1, 1] : [width, height].map((n) => Math.ceil(n / bounce));
    const shapes = texture(SHAPE, 1, ...few);
    const bounced = [0, 1].map(() => texture(SEEN, 1, ...few));
    const layouts = this.pipelinesFor(samples);
    const together = (
      layout: GPUBindGroupLayout,
      ...of: GPUTexture[]
    ): GPUBindGroup =>
      this.device.createBindGroup({
        layout,
        entries: of.map((t, binding) => ({
          binding,
          resource: t.createView(),
        })),
      });
    const alone = (
      layout: GPUBindGroupLayout,
      binding: number,
      t: GPUTexture,
    ): GPUBindGroup =>
      this.device.createBindGroup({
        layout,
        entries: [{ binding, resource: t.createView() }],
      });
    return (v.pictures = {
      width,
      height,
      samples,
      met,
      depth: texture("depth32float", samples),
      seen,
      lamps,
      light,
      mirrors,
      bounced,
      shapes,
      bounce,
      metGroup: together(layouts.met, met),
      lampsGroup: together(layouts.lamps, lamps),
      lightGroup: alone(layouts.light, 1, light),
      mirrorsGroup: alone(layouts.mirrors, 2, mirrors),
      bouncedGroups: bounced.map((b) => together(layouts.bounced, b, shapes)),
      seenGroup: this.device.createBindGroup({
        layout: this.show.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: { buffer: v.buffers[CONSTANTS]! } },
          { binding: 1, resource: seen.createView() },
        ],
      }),
    });
  }

  /** All that Trace and Draw draw such a one with, in that order. */
  PipelinesOf({ Constants }: Triangles): GPURenderPipeline[] {
    const samples = Constants[TRI_RIGHT + 3] > 1 ? 4 : 1;
    const bounces = Constants[TRI_COUNTS + 3] !== 0;
    const mirrors = Constants[TRI_EYE + 3] >= 1;
    const lines = this.pipelinesFor(samples);
    return [
      lines.first,
      lines.lamplight,
      lines.direct,
      ...(bounces ? [lines.gather, lines.smoothed] : []),
      ...(mirrors && samples > 1 ? [lines.faint] : []),
      lines.lit,
      ...(mirrors ? [lines.reflected] : []),
      this.show,
    ];
  }

  /** Traces a frame's nth, for a target of this size; before the pass it's drawn in. Whether there was anything to do. */
  Trace(
    encoder: GPUCommandEncoder,
    command: Triangles,
    nth: number,
    width: number,
    height: number,
    timestampWrites: GPURenderPassTimestampWrites | undefined,
  ): boolean {
    const v = (this.views[nth] ??= new View());
    const [x, y, w, h] = command.Constants.subarray(TRI_DEST);
    v.x = Math.max(0, Math.floor(x));
    v.y = Math.max(0, Math.floor(y));
    const across = Math.min(width, Math.ceil(x + w)) - v.x;
    const down = Math.min(height, Math.ceil(y + h)) - v.y;
    if (!(across > 0 && down > 0)) {
      this.drop(v);
      return false;
    }
    const bounce =
      command.Constants[TRI_COUNTS + 3] === 0
        ? 0
        : across * down < MANY
          ? 1
          : across * down < MOST
            ? 2
            : 3;
    this.upload(v, command, [v.x, v.y, across, down, bounce]);
    const samples = command.Constants[TRI_RIGHT + 3] > 1 ? 4 : 1;
    const lines = this.pipelinesFor(samples);
    const p = this.picturesFor(v, across, down, samples, bounce);
    v.scene ??= this.device.createBindGroup({
      layout: this.scene,
      entries: v.buffers.map((buffer, binding) => ({
        binding,
        resource: { buffer: buffer! },
      })),
    });
    const { scene } = v;
    const begin = (
      pipeline: GPURenderPipeline,
      to: GPUTexture[],
      groups: GPUBindGroup[],
      more: Partial<GPURenderPassDescriptor> = {},
    ): GPURenderPassEncoder => {
      const pass = encoder.beginRenderPass({
        colorAttachments: to.map((t) => ({
          view: t.createView(),
          loadOp: "clear",
          storeOp: "store",
        })),
        ...more,
      });
      pass.setPipeline(pipeline);
      [scene, ...groups].forEach((g, i) => pass.setBindGroup(i, g));
      return pass;
    };
    let pass = begin(lines.first, [p.met], [], {
      depthStencilAttachment: {
        view: p.depth.createView(),
        depthClearValue: 0,
        depthLoadOp: "clear",
        depthStoreOp: "discard",
      },
      timestampWrites,
    });
    pass.draw((command.Level.Count + command.Things.Count) * 3);
    pass.end();
    pass = begin(lines.lamplight, [p.lamps], [p.metGroup]);
    pass.draw(3);
    pass.end();
    pass = begin(lines.direct, [p.light], [p.metGroup, p.lampsGroup]);
    pass.draw(3);
    pass.end();
    const groups = [p.metGroup, p.lightGroup];
    let now = 0;
    if (bounce > 0) {
      pass = begin(lines.gather, [p.bounced[0], p.shapes], groups);
      pass.draw(3);
      pass.end();
      for (let i = 0; i < SMOOTHED; i++) {
        const last = p.bouncedGroups[now];
        now = 1 - now;
        pass = begin(lines.smoothed, [p.bounced[now]], [...groups, last]);
        pass.draw(3, 1, 0, i);
        pass.end();
      }
    }
    const mirrors = command.Constants[TRI_EYE + 3] >= 1;
    if (mirrors && samples > 1) {
      pass = begin(lines.faint, [p.mirrors], groups);
      pass.draw(3);
      pass.end();
    }
    pass = begin(lines.lit, [p.seen], [...groups, p.bouncedGroups[now]]);
    pass.draw(3);
    if (mirrors) {
      pass.setPipeline(lines.reflected);
      pass.setBindGroup(3, p.mirrorsGroup);
      pass.draw(3);
    }
    pass.end();
    return true;
  }

  /** Draws what Trace traced. */
  Draw(
    pass: GPURenderPassEncoder,
    nth: number,
    width: number,
    height: number,
  ): void {
    const { x, y, pictures: p } = this.views[nth];
    if (p === null) return;
    pass.setPipeline(this.show);
    pass.setBindGroup(0, p.seenGroup);
    pass.setScissorRect(x, y, p.width, p.height);
    pass.draw(3);
    pass.setScissorRect(0, 0, width, height);
  }

  /** Has one of a view's buffers be of `bytes` at least, with room to grow: whether it's another, with nothing in it. */
  private room(v: View, which: number, bytes: number): boolean {
    const b = v.buffers[which];
    if (b !== null && b.size >= bytes) return false;
    b?.destroy();
    v.buffers[which] = this.device.createBuffer({
      size: Math.max(1024, Math.ceil((bytes * 1.5) / 16) * 16),
      usage:
        (which === CONSTANTS
          ? GPUBufferUsage.UNIFORM
          : GPUBufferUsage.STORAGE) | GPUBufferUsage.COPY_DST,
    });
    v.scene = null;
    return true;
  }

  private write(
    v: View,
    which: number,
    data: Float32Array | Uint32Array,
    at = 0,
  ): void {
    this.device.queue.writeBuffer(v.buffers[which]!, at * 4, data);
  }

  /** A structure's nodes, in pairs: its root where it's told, and the nth of the others n after `base`. */
  private tree(
    v: View,
    s: TriangleAccelerationStructure,
    root: number,
    base: number,
    triangles: number,
  ): void {
    const nodes = s.Nodes.slice();
    for (let o = 0; o < nodes.length; o += NODE)
      nodes[o + 3] =
        nodes[o + 7] === 0
          ? (base + nodes[o + 3]) / 2
          : (triangles + nodes[o + 3]) * (TRIANGLE / 4);
    // (A box no ray gets to.)
    if (s.Count === 0) nodes.set([1e30, 1e30, 1e30, 0, 1e30, 1e30, 1e30, 1]);
    this.write(v, NODES, nodes.subarray(0, NODE), root * NODE);
    this.write(v, NODES, nodes.subarray(NODE), (base + 1) * NODE);
  }

  private upload(v: View, command: Triangles, part: number[]): void {
    const { Level, Things, Textures: t, Constants, Frame } = command;
    // Things' tree follows Level's, in the same buffers.
    const nodes = Level.Nodes.length / NODE;
    const { length: triangles } = Level.Primitives;
    const others = [
      this.room(v, NODES, (Level.Nodes.length + Things.Nodes.length) * 4),
      this.room(v, PRIMITIVES, (triangles + Things.Primitives.length) * 4),
      v.level !== Level || v.levelVersion !== Level.Version,
    ];
    const moved = others.includes(true);
    if (moved) {
      v.level = Level;
      v.levelVersion = Level.Version;
      this.tree(v, Level, 0, 1, 0);
      this.write(v, PRIMITIVES, Level.Primitives);
    }
    if (moved || v.things !== Things || v.thingsVersion !== Things.Version) {
      v.things = Things;
      v.thingsVersion = Things.Version;
      this.tree(v, Things, 1, nodes, triangles / TRIANGLE);
      this.write(v, PRIMITIVES, Things.Primitives, triangles);
    }

    const other = v.textures !== t;
    v.textures = t;
    if (this.room(v, TEXELS, t.Used * 4) || other) v.texels = 0;
    if (v.texels === 0 || v.texelsVersion !== t.Version) {
      // (What was added is after what there was.)
      this.write(v, TEXELS, t.Texels.subarray(v.texels, t.Used), v.texels);
      v.texels = t.Used;
      v.texelsVersion = t.Version;
    }
    if (other) v.means.clear();
    const table = t.Table.slice(0, t.Count * TEXTURE);
    if (
      this.room(v, TABLE, table.byteLength) ||
      other ||
      v.tableVersion !== t.TableVersion
    ) {
      for (let o = 0; o < table.length; o += TEXTURE)
        table[o + 3] = mean(v.means, t, table.subarray(o, o + TEXTURE));
      this.write(v, TABLE, table);
      v.tableVersion = t.TableVersion;
    }

    this.room(v, FRAME, Frame.byteLength);
    this.write(v, FRAME, Frame);
    const constants = new Float32Array(TRI_CONSTANTS + 8);
    constants.set(Constants);
    constants.set(part, TRI_CONSTANTS);
    this.room(v, CONSTANTS, constants.byteLength);
    this.write(v, CONSTANTS, constants);
  }
}
