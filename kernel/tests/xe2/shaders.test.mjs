// Which shaders the desktop has (shaders.ts), and, for as far as the compiler
// is written, whether each of them gets through all of its parts. PART=front
// in the environment stops after that one.
import { counting, load } from "./load.mjs";

const { shaders, compileShader, print } = await load(`
  export { shaders } from "./tests/xe2/shaders";
  export { compileShader } from "./src/gfx/xe2/compile";
  export { print } from "./src/gfx/xe2/ir";`);
const { ok, done } = counting("shaders");

const all = shaders();
const entries = (stage) =>
  new Set(
    all
      .filter((s) => s.stage === stage)
      .map((s) => s.name.replace(/^triangles\d/, "triangles")),
  );
const [v, f] = [entries("vertex"), entries("fragment")];
v.delete("show-whole"); // (It's the triangles' own.)
ok(v.size === 9 && f.size === 18, `${v.size} vertex, ${f.size} fragment`);

const until = process.env.PART ?? "";
let unwritten = "";
for (const s of all) {
  let last = "";
  let program = null;
  const stop = new Error("far enough");
  try {
    compileShader(s.module, s.entryPoint, {
      samples: s.samples,
      check: true,
      watch(part, made) {
        last = part;
        if (part === "front") program = made;
        if (part === until) throw stop;
      },
    });
  } catch (e) {
    if (e === stop) continue;
    if (/ (is|are)n't written/.test(e.message)) {
      unwritten = e.message;
      if (until === "") continue;
    }
    ok(false, `${s.name} (${s.samples}), after ${last || "nothing"}: ${e}`);
    if (process.env.SHOW && program !== null) console.log(print(program));
  }
  ok(true);
}
if (unwritten !== "") console.log(`(So far: ${unwritten})`);
done();
