// Apps drawn by the card (gfx=arc), in agents of their own, on the whole
// driver and the simulated card (../desk.mjs): that all they give the GPU
// is there when it's drawn, however much it is, and that Doom's levels,
// ray traced, are the card's from the first frame on.
import { play } from "../../doom.mjs";
import { placesOf } from "../../xe2/state/tiles.mjs";
import { Desk } from "../desk.mjs";
import { test } from "../rig.mjs";

/** What's written to a device's buffers and textures is noted, and is looked for where they are when a frame's drawn. */
function watch(d, t) {
  const things = new Map();
  /** Which bytes of a texture were: what's between a picture's tiles and its edge is nobody's. */
  const written = new Map();
  let fresh = new Set();
  const note = (o, size) => {
    let bytes = things.get(o);
    if (bytes === undefined) things.set(o, (bytes = new Uint8Array(size)));
    fresh.add(o);
    return bytes;
  };
  const bytesOf = (a) => new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
  const spy = d.spy.bind(d);
  d.spy = (xe2) => {
    const { queue } = xe2.device;
    const { writeBuffer, writeTexture } = queue;
    queue.writeBuffer = (b, at, data) => {
      note(b, b.size).set(bytesOf(data), at);
      writeBuffer(b, at, data);
    };
    queue.writeTexture = (to, data, layout, [width, height]) => {
      const { lay } = to.texture;
      const [left, top] = to.origin ?? [0, 0];
      const all = note(to.texture, lay.size);
      const each = lay.format === "r8unorm" ? 1 : 4;
      const { across, down } = placesOf({ ...lay, bytes: each });
      const is = written.get(to.texture) ?? new Uint8Array(lay.size);
      written.set(to.texture, is);
      const from = bytesOf(data).subarray(layout.offset ?? 0);
      for (let y = 0; y < height; y++)
        for (let x = 0; x < width * each; x++) {
          const place = across[left * each + x] + down[top + y];
          all[place] = from[y * layout.bytesPerRow + x];
          is[place] = 1;
        }
      writeTexture(to, data, layout, [width, height]);
    };
    return spy(xe2);
  };
  const { draws } = d.card.engines;
  const seen = { most: 0 };
  d.card.engines.draws = (space, ...more) => {
    for (const o of fresh) {
      const is = things.get(o);
      const r = d.card.memory.spaceRead(
        space,
        o.block.address,
        is.length,
        "a watcher",
      );
      const only = written.get(o);
      const same =
        r.bytes !== undefined &&
        (only === undefined
          ? Buffer.compare(Buffer.from(r.bytes), Buffer.from(is.buffer)) === 0
          : is.every((v, at) => only[at] === 0 || r.bytes[at] === v));
      if (!same) t.check(`${is.length} bytes at ${o.block.address}`, false);
      seen.most = Math.max(seen.most, is.length);
    }
    fresh = new Set();
    return draws(space, ...more);
  };
  return seen;
}
const surface = (width, height) => ({
  ...{ width, height },
  pixels: new Uint32Array(width * height),
});

test("app: Doom's levels are traced by the card", async (t) => {
  const d = await Desk.boot();
  d.paint();
  const seen = watch(d, t);
  const { k } = await d.agent(7);
  const device = await d.m.run(k.CreateDevice());
  t.same("it's the card's", device.Adapter.Driver, "arc");
  const game = await play();
  let to = surface(960, 600);
  const present = async (n) => {
    for (let i = 0; i < n; i++) {
      const context = game.frame(to.width, to.height);
      t.same(
        `${game.level}: it's traced`,
        context.Commands.some((c) => c.Type === "TRIANGLES"),
        game.level !== null,
      );
      await d.m.run(device.Present(context, to));
      const { color } = d.frames.at(-1);
      t.check(
        `${game.level} at ${to.width}x${to.height}, ${i}: it's all there`,
        to.pixels.every((v) => v === color),
      );
    }
  };
  await present(1);
  game.begin();
  await present(3);
  for (const [w, h] of [
    [1920, 1040],
    [320, 200],
  ]) {
    to = surface(w, h);
    await present(2);
  }
  game.leave();
  t.same("the next level", game.level, "E1M2");
  await present(2);
  // (More than any command copies at once: its textures.)
  t.check("much was written", seen.most > 2 ** 20, String(seen.most));
  const cpu = d.said.filter((s) => s.includes("the CPU draws"));
  t.same("nobody went over to the CPU", cpu, []);
  t.check(
    "the card draws",
    d.said.some((s) => s.includes("Arc B580")),
  );
  device.Release();
  await d.m.pass(1000);
});
