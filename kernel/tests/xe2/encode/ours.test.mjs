// The code our compiler makes of the desktop's shaders, read by Mesa's
// disassembler and Intel's, judged by Mesa's validator, and its text
// assembled again: that it's code the hardware has, not that it's right.
// MODES=all in the environment: also what it makes with few registers, without
// the optimizer, and with a wait after everything.
import { counting, load } from "../load.mjs";
import { assembled, disassembled, ofIntel, plain, there } from "./gentool.mjs";

const { shaders, compileShader, x } = await load(`
  export { shaders } from "./tests/xe2/shaders";
  export { compileShader } from "./src/gfx/xe2/compile";
  export * as x from "./src/gfx/xe2/encode";`);
const { ok, done } = counting("encode, ours");
if (!there) {
  console.log("(Mesa's gentool isn't here: nothing is tried)");
  done();
}
const modes = [{}];
if (process.env.MODES === "all")
  modes.push({ registers: 48 }, { optimize: false }, { waits: "all" });
let [total, without] = [0, 0];
for (const [s, mode] of shaders().flatMap((s) => modes.map((m) => [s, m]))) {
  const name = `${s.name} (${s.samples})${Object.entries(mode).join()}`;
  let made;
  try {
    made = compileShader(s.module, s.entryPoint, {
      ...{ samples: s.samples, text: true, ...mode },
    });
  } catch {
    // (../shaders.test.mjs says why.)
    without++;
    continue;
  }
  const { insts } = x.decode(made.code);
  disassembled(made.code).forEach(({ text, errors }, n) => {
    const ours = plain(x.shown(insts[n]));
    ok(ours === text, () => `${name}, ${n}: ${ours}\n   is to Mesa ${text}`);
    // (Of sync it misses a stride that it doesn't read.)
    if (insts[n].op !== "sync")
      ok(errors.length === 0, () => `${name}, ${n}: ${text}: ${errors}`);
  });
  for (const { at, error } of ofIntel(made.code))
    ok(false, () => `${name}, ${at}: ${x.shown(insts[at])}: ${error}`);
  // (Immediates of 16 bits we write twice, and Mesa's assembler once.)
  const again = assembled(made.text);
  const short = (n) =>
    n % 4 === 3 &&
    insts[n >> 2].src.some(
      (o) => o.file === "imm" && ["w", "uw", "hf"].includes(o.type),
    );
  const other = made.code.findIndex((w, n) =>
    short(n) ? (w ^ again[n]) << 16 !== 0 : w !== again[n],
  );
  ok(
    other < 0 && again.length === made.code.length,
    () => `${name}: its text is otherwise at ${other >> 2}`,
  );
  total += insts.length;
}
console.log(`${total} instructions; ${without} shaders didn't compile`);
done();
