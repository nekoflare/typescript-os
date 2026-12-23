// The device's own shaders (src/gfx/xe2/state/internal.ts), which aren't
// among the desktop's: they have to get through the compiler as those do, for
// every set of targets that something of ours clears. As far as it's
// written: what isn't is said.
import { counting, load } from "../load.mjs";

const g = await load(`
  export * from "./src/gfx/xe2/state/internal";
  export { compileShader, parseWgsl } from "./src/gfx/xe2/compile";
  export { pipelines } from "./tests/xe2/yardstick/corpus";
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
let unwritten = "";
for (const [code, vertex, fragment, samples] of modules)
  for (const [entry, n] of [
    [vertex, 1],
    [fragment, samples],
  ])
    try {
      const s = g.compileShader(g.parseWgsl(code), entry, {
        samples: n,
        check: true,
      });
      const uses = s.surfaces.filter((x) => x.kind !== "target");
      ok(
        s.code.length > 0 && uses.length <= 1 && s.scratch === 0,
        `${entry} is odd`,
      );
    } catch (e) {
      if (/ (is|are)n't written/.test(e.message)) unwritten = e.message;
      else ok(false, `${entry} (${n}): ${e.stack}\n${code}`);
    }
if (unwritten !== "") console.log(`(So far: ${unwritten})`);
done();
