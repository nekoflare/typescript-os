// Shaders of the device's own (../device.ts), for what WebGPU has passes do
// that the hardware has no command for without compressed textures: clearing
// targets, and making one sample of four. They're WGSL as all the others are,
// and compiled as they are.

/** What a target that's cleared holds: "keep" for one that isn't. */
export type Clear = "float" | "uint" | "keep";

/** One triangle over everything, at the depth that's cleared to. */
export const CLEAR_VERTEX = "everywhere";
export const CLEAR_FRAGMENT = "clear";
/** Bytes of its uniform buffer: a depth and three nothings, and then a color for each target. */
export const clearSize = (targets: number): number => 16 + 16 * targets;
export function clearShader(targets: readonly Clear[]): string {
  const type = (t: Clear) => (t === "uint" ? "vec4u" : "vec4f");
  const all = targets.map((t, i) => ({ name: `c${i}`, type: type(t), i }));
  return `struct Values {
  depth: vec4f,
${all.map((t) => `  ${t.name}: ${t.type},`).join("\n")}
}
@group(0) @binding(0) var<uniform> values: Values;

@vertex fn ${CLEAR_VERTEX}(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let x = f32(i & 1u) * 4.0 - 1.0;
  let y = f32(i >> 1u) * 4.0 - 1.0;
  return vec4f(x, y, values.depth.x, 1.0);
}

struct Targets {
${all.map((t) => `  @location(${t.i}) ${t.name}: ${t.type},`).join("\n")}
}
@fragment fn ${CLEAR_FRAGMENT}() -> Targets {
  return Targets(${all.map((t) => `values.${t.name}`).join(", ")});
}
`;
}

export const RESOLVE_VERTEX = "everywhere";
export const RESOLVE_FRAGMENT = "resolve";
export const RESOLVE = `@group(0) @binding(0) var samples: texture_multisampled_2d<f32>;

@vertex fn ${RESOLVE_VERTEX}(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f {
  let x = f32(i & 1u) * 4.0 - 1.0;
  let y = f32(i >> 1u) * 4.0 - 1.0;
  return vec4f(x, y, 0.0, 1.0);
}

@fragment fn ${RESOLVE_FRAGMENT}(@builtin(position) at: vec4f) -> @location(0) vec4f {
  let p = vec2i(at.xy);
  let a = textureLoad(samples, p, 0) + textureLoad(samples, p, 1);
  let b = textureLoad(samples, p, 2) + textureLoad(samples, p, 3);
  return (a + b) * 0.25;
}
`;
