// front/: every entry point the desktop has is made a Program that verify()
// has nothing to say against, and what that comes to (program.ts, as ir.ts
// says it's meant) is what the shader's text says (judge/). They're given
// what they get when the desktop draws (scenes.ts).
//
//   node tests/xe2/front/front.test.mjs [SEEDS]     (from kernel/)
//
// SEEDS: how many times others of the pixels are tried (1).
import { counting, load } from "../load.mjs";

const { shaders, scenes, judge, differs, run, lower, verify } = await load(`
  export { shaders } from "./tests/xe2/shaders";
  export { scenes } from "./tests/xe2/scenes";
  export { judge } from "./tests/xe2/judge";
  export { differs } from "./tests/xe2/world";
  export { run } from "./tests/xe2/program";
  export { lower } from "./src/gfx/xe2/front";
  export { verify } from "./src/gfx/xe2/ir";`);
const { ok, done } = counting("front");
const SEEDS = Number(process.argv[2] ?? 1);
const WITHIN = 2e-3;

const all = shaders();
ok(new Set(all.map((s) => s.name)).size >= 27, `${all.length} shaders`);
let lanes = 0;
let open = 0;
for (const s of all) {
  const { module, entryPoint, samples } = s;
  const p = lower(module, entryPoint, samples);
  verify(p, "front");
  let drawn = 0;
  for (let seed = 1; seed <= SEEDS; seed++)
    for (const { name, world, given } of scenes(s, seed, {
      most: 12,
      threads: 4,
    }))
      given.forEach((g, n) => {
        if (g === null) return;
        const { outputs, result } = judge(module, entryPoint, world, g, {
          samples,
        });
        const own = run(p, world, g);
        lanes++;
        if (own.alive) drawn++;
        const what = () => `${s.name} (${samples}), ${name}, lane ${n}`;
        ok(
          JSON.stringify(p.outputs) === JSON.stringify(outputs),
          () => `${what()}: ${JSON.stringify(p.outputs)}`,
        );
        const apart = differs(outputs, own, result, WITHIN);
        // (Nobody can be blamed for what hangs on how numbers are rounded.)
        const shaken = [1, 2, 3, 4].some(
          (shaky) =>
            apart !== null &&
            differs(
              outputs,
              judge(module, entryPoint, world, g, { samples, shaky }).result,
              result,
              WITHIN,
            ) !== null,
        );
        if (shaken) open++;
        else ok(apart === null, () => `${what()}: ${apart}`);
      });
  ok(drawn > 0, `${s.name}: nothing was drawn`);
}
console.log(`${lanes} lanes, ${open} of them open`);
ok(open <= lanes / 200, `${open} of ${lanes} lanes hang on rounding`);
done();
