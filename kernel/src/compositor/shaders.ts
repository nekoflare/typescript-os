// The compositor's shaders (gpu.ts), in WGSL. Colors are blended as they
// are, as Windows 7 does it and as ./fb and ../glass.ts do in memory: the
// glass is the same as theirs, but for how a blur is rounded.
import { TAPS_MAX } from "./plan";

export const SHADERS = `
struct Draw {
  // From a layer's pixels (x, y, 1) to clip space.
  x: vec4f,
  y: vec4f,
  w: vec4f,
  size: vec4f, // the layer's, its texture's
  how: vec4f, // the screen's pixels in one of its, samples a side, opacity, whether it's opaque
  box: vec4f, // where glass is in it: x, y, width, height
  tint: vec4f, // color, alpha
  light: vec4f, // afterglow, saturation, streaks, radius
  screen: vec4f, // width, height, a cell's side, the glass's corners
}
@group(0) @binding(0) var<uniform> d: Draw;
@group(1) @binding(0) var smoothly: sampler;
@group(1) @binding(1) var own: texture_2d<f32>;
@group(1) @binding(2) var blurred: texture_2d<f32>;
@group(1) @binding(3) var streaks: texture_2d<f32>;

struct Corner {
  @builtin(position) place: vec4f,
  @location(0) at: vec2f,
}

// The layer's box, and a pixel of the screen around it: its edges are smoothed there.
@vertex fn layer(@builtin(vertex_index) i: u32) -> Corner {
  let corner = vec2f(f32(i & 1), f32(i >> 1));
  let at = mix(vec2f(-1.0 / d.how.x), d.size.xy + 1.0 / d.how.x, corner);
  let v = vec3f(at, 1.0);
  let w = dot(d.w.xyz, v);
  return Corner(vec4f(dot(d.x.xyz, v), dot(d.y.xyz, v), 0.5 * w, w), at);
}

fn texel(at: vec2f) -> vec4f {
  let inside = clamp(at, vec2f(0.5), d.size.xy - 0.5);
  return textureSampleLevel(own, smoothly, inside / d.size.zw, 0.0);
}

// The layer's own, at a pixel of the screen: enlarged, its pixels are squares
// whose edges are smoothed, and made smaller, all that a pixel has of them is
// averaged.
fn pixels(at: vec2f) -> vec4f {
  var c: vec4f;
  if (d.how.y <= 1.0) {
    let edge = floor(at + 0.5);
    let off = (at - edge) * max(d.how.x, 1.0);
    c = texel(edge + clamp(off, vec2f(-0.5), vec2f(0.5)));
  } else {
    let n = i32(d.how.y);
    var sum = vec4f(0.0);
    for (var y = 0; y < n; y++) {
      for (var x = 0; x < n; x++) {
        let part = (vec2f(f32(x), f32(y)) + 0.5) / d.how.y - 0.5;
        sum += texel(at + part / d.how.x);
      }
    }
    c = sum / (d.how.y * d.how.y);
  }
  return vec4f(c.rgb, max(c.a, d.how.w));
}

// How much of the screen's pixel is in the layer's rectangle.
fn inside(at: vec2f) -> f32 {
  let edge = min(at, d.size.xy - at) * d.how.x;
  return saturate(min(edge.x, edge.y) + 0.5);
}

@fragment fn plain(k: Corner) -> @location(0) vec4f {
  return pixels(k.at) * (d.how.z * inside(k.at));
}

// What's behind, between the cells: a cubic B-spline, by four samples.
fn behind(place: vec2f) -> vec3f {
  let cells = place / d.screen.z;
  let size = vec2f(textureDimensions(blurred));
  if (d.screen.z <= 1.0) {
    return textureSampleLevel(blurred, smoothly, cells / size, 0.0).rgb;
  }
  let u = cells - 0.5;
  let base = floor(u);
  let f = u - base;
  let g = 1.0 - f;
  let w0 = g * g * g / 6.0;
  let w1 = 2.0 / 3.0 - f * f * (2.0 - f) * 0.5;
  let w3 = f * f * f / 6.0;
  let low = w0 + w1;
  let high = 1.0 - low;
  let a = (base - 0.5 + w1 / low) / size;
  let b = (base + 1.5 + w3 / high) / size;
  let top = low.x * textureSampleLevel(blurred, smoothly, a, 0.0).rgb
    + high.x * textureSampleLevel(blurred, smoothly, vec2f(b.x, a.y), 0.0).rgb;
  let bottom = low.x * textureSampleLevel(blurred, smoothly, vec2f(a.x, b.y), 0.0).rgb
    + high.x * textureSampleLevel(blurred, smoothly, b, 0.0).rgb;
  return low.y * top + high.y * bottom;
}

fn glass(place: vec2f) -> vec3f {
  let seen = behind(place);
  let bright = dot(seen, vec3f(0.299, 0.587, 0.114));
  let kept = mix(vec3f(bright), seen, d.light.y);
  let c = d.tint.rgb * (d.tint.a + d.light.x * bright)
    + kept * (1.0 - d.tint.a - d.light.x);
  let along = (place.x + (d.screen.y - place.y) * 0.5625) / (d.screen.x + d.screen.y * 0.5625);
  let streak = d.light.z * textureSampleLevel(streaks, smoothly, vec2f(along, 0.5), 0.0).r;
  return mix(saturate(c), vec3f(1.0), saturate(streak));
}

@fragment fn frosted(k: Corner) -> @location(0) vec4f {
  // How far it is into the glass's box, whose corners are round.
  let q = abs(k.at - d.box.xy - d.box.zw * 0.5) - d.box.zw * 0.5 + d.light.w;
  let out = length(max(q, vec2f(0.0))) + min(max(q.x, q.y), 0.0) - d.light.w;
  let there = saturate(0.5 - out * d.how.x);
  let c = pixels(k.at);
  let under = vec4f(glass(k.place.xy), 1.0) * (there * (1.0 - c.a));
  return (c + under) * (d.how.z * inside(k.at));
}

// ---- What's behind the glass, blurred ----

struct Blur {
  from: vec4f, // the texture's width and height, how many of its pixels a cell has
  way: vec4f, // along what it's blurred, how many taps
  taps: array<vec4f, ${TAPS_MAX}>, // how far, how much
}
@group(0) @binding(0) var<uniform> b: Blur;
@group(1) @binding(1) var source: texture_2d<f32>;

struct Whole {
  @builtin(position) place: vec4f,
  @location(0) at: vec2f,
}
@vertex fn whole(@builtin(vertex_index) i: u32) -> Whole {
  let at = vec2f(f32(i & 1), f32(i >> 1)) * 2.0;
  return Whole(vec4f(at.x * 2.0 - 1.0, 1.0 - at.y * 2.0, 0.0, 1.0), at);
}

// A cell is the mean of 1, 2 x 2 or 4 x 4 pixels, four of which are one sample.
@fragment fn average(k: Whole) -> @location(0) vec4f {
  let f = b.from.z;
  let at = floor(k.place.xy) * f;
  if (f < 3.0) {
    return textureSampleLevel(source, smoothly, (at + f * 0.5) / b.from.xy, 0.0);
  }
  return 0.25 * (
    textureSampleLevel(source, smoothly, (at + vec2f(1.0, 1.0)) / b.from.xy, 0.0)
    + textureSampleLevel(source, smoothly, (at + vec2f(3.0, 1.0)) / b.from.xy, 0.0)
    + textureSampleLevel(source, smoothly, (at + vec2f(1.0, 3.0)) / b.from.xy, 0.0)
    + textureSampleLevel(source, smoothly, (at + vec2f(3.0, 3.0)) / b.from.xy, 0.0)
  );
}

@fragment fn blur(k: Whole) -> @location(0) vec4f {
  let at = k.place.xy;
  var sum = b.taps[0].y * textureSampleLevel(source, smoothly, at / b.from.xy, 0.0);
  let n = i32(b.way.z);
  for (var i = 1; i < n; i++) {
    let off = b.taps[i].x * b.way.xy;
    sum += b.taps[i].y * (
      textureSampleLevel(source, smoothly, (at + off) / b.from.xy, 0.0)
      + textureSampleLevel(source, smoothly, (at - off) / b.from.xy, 0.0)
    );
  }
  return sum;
}

// ---- What's done, onto the screen's picture ----

@fragment fn copy(k: Whole) -> @location(0) vec4f {
  return vec4f(textureSampleLevel(source, smoothly, k.at, 0.0).rgb, 1.0);
}
`;
