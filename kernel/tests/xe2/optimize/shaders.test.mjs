// optimize/ on the desktop's shaders, with what they get when it draws
// (scenes.ts). With only what's exact, a lane comes to the same, to the last
// bit (but for pow, which the hardware hasn't); with all that WGSL allows, to what its text says (judge/), or it hangs
// on how numbers are rounded there, too. And lanes that go together, as
// they do in a thread, come to what each comes to alone (lanes.ts): so what's
// said to be uniform is.
//
//   node tests/xe2/optimize/shaders.test.mjs [NAME]     (from kernel/)
//
// SHOW=1 in the environment prints what the shader becomes.
import { counting, load } from "../load.mjs";

const { differs, ir, judge, lower, optimize, run, runLanes, scenes, ...more } =
  await load(`
  export * as ir from "./src/gfx/xe2/ir";
  export { shaders } from "./tests/xe2/shaders";
  export { scenes } from "./tests/xe2/scenes";
  export { judge } from "./tests/xe2/judge";
  export { differs } from "./tests/xe2/world";
  export { run } from "./tests/xe2/program";
  export { runLanes } from "./tests/xe2/optimize/lanes";
  export { lower } from "./src/gfx/xe2/front";
  export { optimize } from "./src/gfx/xe2/optimize";
  export { uniformity } from "./src/gfx/xe2/optimize/uniform";`);
const { ok, done } = counting("optimize, the shaders");
const WITHIN = 2e-3;

const count = (p) => {
  const c = { nodes: 0, uniform: 0, loops: 0 };
  ir.each(p.body, (n) => {
    c.nodes++;
    if (n.k === "loop") c.loops++;
    if (ir.temps(n).some((t) => t.uniform)) c.uniform++;
  });
  return c;
};
const [, , only = ""] = process.argv;
let lanes = 0;
let open = 0;
console.log("shader                       nodes  after  uniform  loops");
for (const s of more.shaders()) {
  if (!s.name.includes(only)) continue;
  const { module, entryPoint, samples } = s;
  const what = `${s.name} (${samples})`;
  const [before, exact, all] = [0, 1, 2].map(() =>
    lower(module, entryPoint, samples),
  );
  for (const [p, how] of [
    [exact, { exact: true }],
    [all, {}],
  ]) {
    optimize(p, how);
    ir.verify(p, "optimize");
    more.uniformity(p);
  }
  let pow = false;
  ir.each(before.body, (n) => (pow ||= n.k === "op" && n.op === "fpow"));
  const [a, b] = [count(before), count(all)];
  console.log(
    what.padEnd(28),
    ...[a.nodes, b.nodes, b.uniform].map((x) => String(x).padStart(6)),
    `  ${a.loops} > ${b.loops}`,
  );
  if (process.env.SHOW) console.log(ir.print(all));
  ok(b.nodes <= a.nodes, `${what} has ${b.nodes} nodes, and had ${a.nodes}`);
  for (const { name, world, given } of scenes(s, 1, { most: 6, threads: 2 }))
    for (let first = 0; first < given.length; first += 16) {
      const thread = given.slice(first, first + 16).filter((g) => g !== null);
      if (thread.length === 0) continue;
      let together = [];
      try {
        together = runLanes(all, world, thread);
      } catch (e) {
        ok(false, `${what}, ${name}: ${e.message}`);
        continue;
      }
      thread.forEach((g, n) => {
        const where = `${what}, ${name}, lane ${first + n}`;
        lanes++;
        const same = differs(
          before.outputs,
          run(before, world, g),
          run(exact, world, g),
          pow ? 1e-6 : 0,
        );
        ok(same === null, () => `${where}, exactly: ${same}`);
        const own = run(all, world, g);
        const apart = differs(all.outputs, own, together[n], 0);
        ok(apart === null, () => `${where}, together: ${apart}`);

        const right = (shaky) =>
          judge(module, entryPoint, world, g, { samples, shaky }).result;
        const is = right(0);
        const off = differs(all.outputs, own, is, WITHIN);
        const shaken =
          off !== null &&
          [1, 2, 3, 4, 5, 6].some(
            (n) => differs(all.outputs, right(n), is, WITHIN) !== null,
          );
        if (shaken) open++;
        else ok(off === null, () => `${where}: ${off}`);
      });
    }
}
console.log(`${lanes} lanes, ${open} of them open`);
ok(open <= lanes / 100, `${open} of ${lanes} lanes hang on rounding`);
done();
