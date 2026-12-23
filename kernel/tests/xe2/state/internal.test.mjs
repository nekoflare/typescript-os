// The device's own shaders (src/gfx/xe2/state/internal.ts), which aren't
// among the desktop's: they have to get through the compiler as those do, for
// every set of targets that something of ours clears, and compute on the
// simulated EU (../eu/) what their text says (../judge/).
import { counting, load } from "../load.mjs";

const g = await load(`
  export * from "./src/gfx/xe2/state/internal";
  export { compileShader, parseWgsl } from "./src/gfx/xe2/compile";
  export { pipelines } from "./tests/xe2/yardstick/corpus";
  export { runThread } from "./tests/xe2/eu";
  export { compared } from "./tests/xe2/compared";
  export { FORMATS } from "./src/gfx/xe2/state/surfaces";`);
const { ok, done } = counting("internal");

const modules = [[g.RESOLVE, g.RESOLVE_VERTEX, g.RESOLVE_FRAGMENT, 1]];
const seen = new Set();
for (const p of g.pipelines()) {
  // Each of its targets cleared, or not.
  const { targets } = p.descriptor;
  for (let which = 0; which < 2 ** targets.length; which++) {
    const kinds = targets.map((t, i) =>
      (which >> i) & 1
        ? "keep"
        : g.FORMATS[t.format].integers
          ? "uint"
          : "float",
    );
    const key = `${kinds.join()} ${p.samples}`;
    if (seen.has(key)) continue;
    seen.add(key);
    modules.push([
      g.clearShader(kinds),
      g.CLEAR_VERTEX,
      g.CLEAR_FRAGMENT,
      p.samples,
    ]);
  }
}
const float = new Float32Array(1);
const word = new Uint32Array(float.buffer);
const bits = (x) => ((float[0] = x), word[0]);
// What's cleared to, and a picture of 6 by 5 texels with four samples each.
const world = {
  buffers: new Map([
    ["0.0", Uint32Array.from({ length: 24 }, (_, n) => bits(n * 0.37 + 0.1))],
  ]),
  textures: new Map([
    [
      "0.0",
      {
        ...{ width: 6, height: 5, samples: 4, scalar: "f32" },
        texels: Uint32Array.from({ length: 480 }, (_, n) =>
          bits(((n * 73) % 101) / 100),
        ),
      },
    ],
  ]),
  samplers: new Map(),
};
/** Vertices 0 to 2, or sixteen pixels in squares of two by two. */
const given = (stage) =>
  Array.from({ length: 16 }, (_, lane) => {
    if (stage === "vertex")
      return lane < 3 ? (i) => (i.kind === "vertex_index" ? lane : 0) : null;
    const x = 1 + (lane & 1) + 2 * ((lane >> 2) & 1);
    const y = 1 + ((lane >> 1) & 1) + 2 * (lane >> 3);
    return ({ kind, comp }) =>
      kind === "position" ? bits([x + 0.5, y + 0.5, 0, 1][comp]) : 0;
  });

for (const [code, vertex, fragment, samples] of modules)
  for (const [entry, n] of [
    [vertex, 1],
    [fragment, samples],
  ])
    try {
      const module = g.parseWgsl(code);
      const s = g.compileShader(module, entry, { samples: n, check: true });
      const uses = s.surfaces.filter((x) => x.kind !== "target");
      ok(
        s.code.length > 0 && uses.length <= 1 && s.scratch === 0,
        `${entry} is odd`,
      );
      const some = given(s.stage);
      const c = g.compared(
        { module, entryPoint: entry, samples: n },
        world,
        some,
        (outputs) =>
          g.runThread(s, outputs, world, some, { samples: n, exact: true }),
      );
      const { faults, hazards, unwritten } = c.ran;
      const wrong = [...faults, ...hazards, ...unwritten].map((f) => f.what);
      wrong.push(...c.wrong);
      ok(wrong.length === 0, `${entry} (${n}): ${wrong[0]}\n${code}`);
      ok(
        c.alive === (s.stage === "vertex" ? 3 : 16) && c.hanging === 0,
        `${entry} (${n}): only ${c.alive} lanes live`,
      );
    } catch (e) {
      ok(false, `${entry} (${n}): ${e.stack}\n${code}`);
    }
done();
