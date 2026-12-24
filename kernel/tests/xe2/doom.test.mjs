// Doom's first level, ray traced, as the app has it drawn (../doom.mjs), by
// our compiler's code on the simulated EU: a whole picture, pass after pass,
// each of which goes by what the EU made of the one before (eu/device.ts).
// It has to be the picture that WGSL's text comes to (judge/), and, as far
// as so few rays go, the software rasterizer's. No thread may do anything it
// mustn't, or come anywhere near the turns it has (compile.ts): one that
// runs out ends with whatever it has, and nobody's told.
//
//   node tests/xe2/doom.test.mjs [WIDTH HEIGHT [TICS...]]     (from kernel/)
//
// It's slow: some ten pixels a second.
import { play } from "../doom.mjs";
import { counting, load } from "./load.mjs";

const g = await load(
  `
  export { OPTIONS } from "./src/gfx/xe2/compile";
  export { HalDevice } from "./src/gfx/hal";
  export { HelDevice } from "./src/gfx/hel";
  export { EuDevice } from "./tests/xe2/eu/device";
  export { JudgeDevice } from "./tests/xe2/judge/device";`,
  { machineInfo: () => ({ cpu: "" }) },
);
const { ok, done } = counting("doom");
const [width = 20, height = 14, ...when] = process.argv.slice(2).map(Number);

const drawing = (gpu) =>
  new g.HalDevice({ Id: "a test's" }, gpu, {
    async Submit(_, texture, __, to) {
      gpu.submit();
      to.set(gpu.pixels(texture));
      return null;
    },
  });
const eu = new g.EuDevice();
const devices = {
  hel: new g.HelDevice(),
  judge: drawing(new g.JudgeDevice()),
  eu: drawing(eu),
};
/** How far apart two pictures are, a color of a pixel's on average; and how many pixels are by more than a bit. */
function apart(a, b) {
  let [sum, far] = [0, 0];
  a.forEach((p, i) => {
    const each = [0, 8, 16].map((s) =>
      Math.abs(((p >> s) & 255) - ((b[i] >> s) & 255)),
    );
    sum += each.reduce((x, y) => x + y) / 3;
    if (Math.max(...each) > 8) far++;
  });
  return { mean: sum / a.length, far: far / a.length };
}

const game = await play();
game.begin();
for (const tics of when.length > 0 ? when : [5]) {
  let context = null;
  while (game.host.runtime.levelTime < tics)
    context = game.frame(width, height);
  const pictures = {};
  for (const [name, device] of Object.entries(devices)) {
    pictures[name] = new Uint32Array(width * height);
    const to = { width, height, pixels: pictures[name] };
    await device.Present(context, to);
  }
  const right = apart(pictures.eu, pictures.judge);
  const rough = apart(pictures.eu, pictures.hel);
  console.log(
    `${width}x${height}, ${tics} tics: ${right.mean.toFixed(2)} from the judge's, ${(right.far * 100).toFixed(1)} % of its pixels by more than a bit; ${rough.mean.toFixed(1)} from the HEL's`,
  );
  // (A ray may meet the other of two triangles that touch.)
  ok(right.mean < 0.5 && right.far < 0.02, "it isn't the picture it should be");
  // (That of another place in the level is 21 and more away.)
  ok(rough.mean < 16, "it isn't the software rasterizer's picture");
  ok(
    pictures.eu.some((p) => (p & 0xffffff) !== 0),
    "nothing's there",
  );
}
for (const f of [...eu.faults].slice(0, 10)) ok(false, f);
for (const [name, turns] of eu.turns)
  ok(
    turns < g.OPTIONS.turns / 4,
    `${name}: a thread does ${turns} turns, of ${g.OPTIONS.turns} it has`,
  );
console.log(
  `${eu.threads} threads; turns at the most: ${[...eu.turns].map(([name, n]) => `${name} ${n}`).join(", ")}`,
);
done();
