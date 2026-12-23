// That every one of the desktop's shaders comes to its end on the simulated
// EU (eu/), whatever is in its buffers and textures: nothing, words at
// random, no numbers, a tree whose nodes are their own children. On the card
// one that doesn't hangs the GPU, and what's wrong with a buffer may be the
// state's fault, or an upload's. What it comes to doesn't matter; but it
// mustn't break any other rule, either.
//
//   node tests/xe2/endless.test.mjs [NAME...]     (from kernel/)
//
// NAME: only shaders whose name has it. SHOW=1 in the environment: the most
// instructions each took.
import { counting, load, random } from "./load.mjs";

const g = await load(
  `
  export { compileShader, OPTIONS, parseWgsl } from "./src/gfx/xe2/compile";
  export { runThread } from "./tests/xe2/eu";
  export { interfaceOf } from "./tests/xe2/judge";
  export { scenes } from "./tests/xe2/scenes";
  export { shaders } from "./tests/xe2/shaders";`,
  { machineInfo: () => ({ cpu: "" }) },
);
const { ok, done } = counting("endless");
const names = process.argv.slice(2);

/** Turns a thread may do here; and how long a turn may be, for the longest loops' bodies, with what's in them. */
const TURNS = 120;
const LONGEST = 400;

const bits = (x) => new Uint32Array(Float32Array.of(x).buffer)[0];
const next = random(5);
const word = () => Math.floor(next() * 2 ** 32) >>> 0;
/** What's put into buffers in place of what's there: a word each. */
const FILLS = {
  zeros: () => 0,
  "words at random": word,
  "small numbers at random": () =>
    next() < 0.5 ? Math.floor(next() * 9) : bits(next() * 40 - 8),
  "big numbers": () => bits(1e30 * (next() - 0.5)),
  "no numbers": () => 0x7fc00000,
  ones: () => 0xffffffff,
  // Boxes that every ray meets, and whose children are the first node again.
  "nodes in a circle": (i) =>
    i % 4 === 3 ? 0 : bits((i >> 2) % 2 === 0 ? -1e6 : 1e6),
};
/** `uniforms`: these, too, and what's in textures. */
function filled(world, fill, uniforms, isUniform) {
  const words = (all) => all.map((_, i) => fill(i));
  return {
    ...world,
    buffers: new Map(
      [...world.buffers].map(([key, all]) => [
        key,
        uniforms || !isUniform(key) ? words(all) : all,
      ]),
    ),
    textures: new Map(
      [...world.textures].map(([key, p]) => [
        key,
        uniforms ? { ...p, texels: words(p.texels) } : p,
      ]),
    ),
  };
}

ok(g.OPTIONS.turns !== null, "nobody counts turns, if it isn't asked for");
let endless = 0;
for (const s of g.shaders()) {
  if (names.length > 0 && !names.some((n) => s.name.includes(n))) continue;
  const { module, entryPoint, samples } = s;
  const compiled = (turns, more = {}) =>
    g.compileShader(module, entryPoint, {
      ...{ samples, turns, check: true, ...more },
    });
  const shader = compiled(TURNS);
  const plain = compiled(TURNS, { optimize: false });
  const without = compiled(null);
  const uniforms = new Set(
    shader.surfaces
      .filter((b) => b.kind === "uniform")
      .map((b) => `${b.group}.${b.binding}`),
  );
  const outputs = g
    .interfaceOf(module, entryPoint)
    .outputs.filter((o) => samples > 1 || o.kind !== "sample_mask");
  const loops = without.code.length !== shader.code.length;
  let longest = 0;
  for (const { world, given, name: of } of g.scenes(s, 1, {
    ...{ most: 2, threads: 1 },
  }))
    for (const [what, fill] of Object.entries(FILLS))
      for (const all of [false, true]) {
        const name = `${s.name} (${samples}), ${of}: ${what}${all ? ", everywhere" : ""}`;
        const around = filled(world, fill, all, (key) => uniforms.has(key));
        const run = (code, most) =>
          g.runThread(code, outputs, around, given.slice(0, 16), {
            ...{ samples, most },
          });
        for (const code of [shader, plain]) {
          const most = code.code.length / 4 + TURNS * LONGEST;
          try {
            const { steps, faults, hazards } = run(code, most);
            longest = Math.max(longest, steps);
            const [f] = [...faults, ...hazards];
            ok(f === undefined, () => `${name}: ${f.at}, ${f.what}`);
          } catch (e) {
            ok(false, `${name}: ${e.message}`);
          }
        }
        // (That it's the counting which ends it, and there's something to end.)
        if (loops && what === "nodes in a circle" && !all)
          try {
            run(without, 50000);
          } catch {
            endless++;
          }
      }
  if (process.env.SHOW)
    console.log(`${s.name} (${samples}): ${longest} instructions`);
}
if (names.length === 0)
  ok(endless > 0, "they all end without it: nothing was tried");
console.log(`(${endless} threads didn't end when nobody counted)`);

// Just so many turns, of all loops together, and then to the end.
const SOURCE = `
@fragment fn forever(@builtin(position) at: vec4f) -> @location(0) vec4f {
  var n = 0.0;
  var after = 0.0;
  loop {
    n += 1.0;
    for (var i = 0; i < 3; i++) { n += 1.0; }
    // (Never.)
    if (at.x < 0.0) { break; }
  }
  loop {
    after += 1.0;
    if (at.x < 0.0) { break; }
  }
  return vec4f(n, after, 5.0, 1.0);
}`;
for (const optimize of [true, false]) {
  const module = g.parseWgsl(SOURCE);
  // (Four turns of the inner loop to one of the outer, whose last one only finds that it's over.)
  const turns = 5 * 20;
  const shader = g.compileShader(module, "forever", {
    ...{ optimize, turns, check: true },
  });
  const { outputs } = g.interfaceOf(module, "forever");
  const world = {
    buffers: new Map(),
    textures: new Map(),
    samplers: new Map(),
  };
  const given = Array.from(
    { length: 16 },
    (_, i) => (x) =>
      bits(
        [(i >> 2) * 2 + (i & 1) + 0.5, ((i >> 1) & 1) + 0.5, 0.5, 1][x.comp],
      ),
  );
  const { results, faults, hazards } = g.runThread(
    shader,
    outputs,
    world,
    given,
    { most: 5000 },
  );
  ok(faults.length + hazards.length === 0, () => JSON.stringify(faults));
  for (const r of results)
    ok(
      JSON.stringify(r.outputs) === JSON.stringify([80, 0, 5, 1].map(bits)),
      () =>
        `${turns} turns: ${new Float32Array(Uint32Array.from(r.outputs).buffer)}`,
    );
}
done();
