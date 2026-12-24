// The device's memory (src/gfx/xe2/device.ts, state/memory.ts), at random, on
// a GPU that takes a while for everything (gpu.mjs): what's written to
// buffers and textures has to be there when what was recorded after it is
// drawn, and what's written later mustn't be; what's read back is what was
// there; and what's destroyed is given back, but not before the GPU is done
// with it. Textures are in tiles, whose copies are carried out, and looked
// into, by tiles.mjs. Shaders and Mesa's tools aren't needed.
//
//   node tests/xe2/state/device.test.mjs [SEED]     (from kernel/)
import { counting, load, random } from "../load.mjs";
import { Gpu } from "./gpu.mjs";
import { rowsOf } from "./tiles.mjs";

const { createDevice, Words, PIPE_CONTROL } = await load(`
  export { createDevice } from "./src/gfx/xe2/device";
  export { Words } from "./src/gfx/xe2/state/pack";
  export { PIPE_CONTROL } from "./src/gfx/xe2/state/packets";`);
const { ok, done } = counting("device");
const next = random(Number(process.argv[2] ?? 1));
const below = (n) => Math.floor(next() * n);
const bytes = (n) => Uint8Array.from({ length: n }, () => below(256));
const none = () => {
  throw new Error("nothing's compiled here");
};
const open = (gpu, tiles = true) =>
  createDevice(gpu, gpu.reach, { tiles }, none);

const PIXEL = {
  ...{ r8unorm: 1, bgra8unorm: 4, rg16uint: 4 },
  ...{ rgba16float: 8, rgba32uint: 16, rgba32float: 16 },
};
/** How often textures were in tiles of each kind. */
const tiled = { LINEAR: 0, TILE4: 0, TILE64: 0 };

// (Those from 14 on without tiles, and without anybody who'd copy them.)
for (let round = 0; round < 28; round++) {
  const tiles = round < 14;
  const gpu = new Gpu(() => below(round % 3 === 0 ? 2 : 9), tiles);
  const { device } = await open(gpu, tiles);
  const idle = gpu.buffers.size;
  /** What there is, and what's in it as was said last: rows without what's between them. */
  let things = [];
  /** For each batch, in the order they're given: what has to be there. */
  const expected = [];
  /** A thing's bytes in the GPU's memory. */
  const there = (t) => {
    const b = gpu.at(t.block.address);
    if (b === null) return null;
    if (t.w === undefined) return new Uint8Array(b.subarray(0, t.is.length));
    return rowsOf(b, { ...t.o.lay, bytes: t.pixel });
  };
  gpu.onBatch = () => {
    for (const { t, was } of expected.shift()) {
      const is = there(t);
      ok(
        is !== null && Buffer.compare(is, was) === 0,
        () => `round ${round}: ${t.name} isn't what was written to it`,
      );
    }
  };
  const make = () => {
    if (next() < 0.5) {
      const size = 4 * (1 + below(next() < 0.2 ? 60000 : 500));
      const o = device.createBuffer({ size, usage: 0 });
      things.push({
        o,
        name: `a buffer of ${size}`,
        block: o.block,
        is: new Uint8Array(size),
      });
    } else {
      const format = Object.keys(PIXEL)[below(6)];
      // (Some fill tiles of 64 KiB, which they're only in then.)
      const full = next() < 0.3;
      const side = (n) => (full ? 128 * (1 + below(2)) - below(4) : 1 + n);
      const [w, h] = [side(below(200)), side(below(150))];
      const o = device.createTexture({ size: [w, h], format, usage: 0 });
      const row = w * PIXEL[format];
      if (tiles) tiled[o.lay.tiling]++;
      else ok(o.lay.tiling === "LINEAR", `a ${format} is in tiles`);
      things.push({
        o,
        name: `a ${format} of ${w} by ${h}`,
        block: o.block,
        is: new Uint8Array(row * h),
        w,
        h,
        pixel: PIXEL[format],
      });
    }
  };
  const write = (t) => {
    if (t.w === undefined) {
      const at = 4 * below(t.is.length / 4);
      const data = bytes(4 * (1 + below((t.is.length - at) / 4)));
      device.queue.writeBuffer(t.o, at, data);
      t.is.set(data, at);
      // (It was taken as it was.)
      data.fill(0);
      return;
    }
    const [x, y] = [below(t.w), below(t.h)];
    const [w, h] = [1 + below(t.w - x), 1 + below(t.h - y)];
    const row = w * t.pixel;
    const bytesPerRow = row + 4 * below(8);
    const offset = 4 * below(4);
    const data = bytes(offset + bytesPerRow * h);
    device.queue.writeTexture(
      { texture: t.o, origin: [x, y] },
      data,
      { offset, bytesPerRow },
      [w, h],
    );
    for (let i = 0; i < h; i++) {
      const from = offset + i * bytesPerRow;
      t.is.set(
        data.subarray(from, from + row),
        (y + i) * t.w * t.pixel + x * t.pixel,
      );
    }
    data.fill(0);
  };

  const [width, height] = [70, 50];
  const target = () => {
    const o = device.createTexture({
      size: [width, height],
      format: "bgra8unorm",
      usage: 0x15,
    });
    const row = width * 4;
    return {
      o,
      name: "the target",
      block: o.block,
      is: new Uint8Array(row * height),
      w: width,
      h: height,
      pixel: 4,
    };
  };
  let shown = target();
  const frames = [];
  for (let step = 0; step < 120; step++) {
    const what = next();
    if (what < 0.25) make();
    else if (what < 0.75 && things.length > 0)
      write(things[below(things.length)]);
    else if (what < 0.8) write(shown);
    else if (what < 0.88 && things.length > 0) {
      const [t] = things.splice(below(things.length), 1);
      // (It's still looked at by what was given before.)
      t.o.destroy();
      if (next() < 0.1) t.o.destroy();
    } else if (what < 0.97) {
      const all = [...things, shown];
      // (As if it were drawn from.)
      for (const t of all) device.uses(t.block);
      expected.push(all.map((t) => ({ t, was: t.is.slice() })));
      const box = { x0: below(width), y0: below(height) };
      box.x1 = box.x0 + below(width - box.x0 + 1);
      box.y1 = box.y0 + below(height - box.y0 + 1);
      const pixels = new Uint32Array(width * height).fill(0x12345678);
      const was = new Uint32Array(shown.is.slice().buffer);
      const t = shown;
      frames.push(
        device
          .Submit(device.createCommandEncoder(), t.o, box, pixels, null)
          .then(() => {
            let right = true;
            for (let y = 0; y < height; y++)
              for (let x = 0; x < width; x++) {
                const i = y * width + x;
                const inside =
                  x >= box.x0 && x < box.x1 && y >= box.y0 && y < box.y1;
                if (pixels[i] !== (inside ? was[i] : 0x12345678)) right = false;
              }
            ok(right, `round ${round}: what's read back isn't what's there`);
          })
          .catch((e) => ok(false, `round ${round}: ${e.stack}`)),
      );
      if (next() < 0.3) await Promise.all(frames.splice(0));
      else if (next() < 0.5) {
        const old = shown;
        shown = target();
        frames.push(frames.pop().then(() => old.o.destroy()));
      }
    } else await new Promise((r) => setImmediate(r));
  }
  for (const t of things) t.o.destroy();
  things = [];
  await Promise.all(frames);
  expected.push([]);
  await device.Submit(
    device.createCommandEncoder(),
    shown.o,
    { x0: 0, y0: 0, x1: 0, y1: 0 },
    new Uint32Array(0),
    null,
  );
  shown.o.destroy();
  for (let i = 0; i < 300; i++) await new Promise((r) => setImmediate(r));
  ok(gpu.faults.length === 0, () => gpu.faults.join("\n"));
  ok(
    expected.length === 0,
    `round ${round}: ${expected.length} batches weren't run`,
  );
  // What the device keeps for itself: a few blocks for frames, for what's
  // written, and for what's read.
  ok(
    gpu.buffers.size <= idle + 8,
    `round ${round}: ${gpu.buffers.size} blocks are left, of ${idle} at first`,
  );
  device.destroy();
  ok(
    gpu.reach.mapped === 0,
    `round ${round}: ${gpu.reach.mapped} are still mapped`,
  );
  ok((await device.lost).reason === "destroyed", "it isn't lost");
}

for (const kind of ["TILE4", "TILE64"])
  ok(tiled[kind] > 20, `${tiled[kind]} textures were of ${kind}`);
ok(tiled.LINEAR === 0, "a texture is linear");
{
  // Without tiles there are some all the same: of depth and four samples.
  const { device } = await open(new Gpu(() => 1, false), false);
  for (const [format, sampleCount, tiling] of [
    ["depth32float", 1, "TILE4"],
    ["depth32float", 4, "TILE64"],
    ["bgra8unorm", 4, "TILE64"],
    ["rgba32uint", 4, "TILE64"],
  ]) {
    const size = [640, 480];
    const { lay } = device.createTexture({ size, format, sampleCount });
    ok(
      lay.tiling === tiling,
      `${format} of ${sampleCount} samples is ${lay.tiling}`,
    );
  }
  device.destroy();
}

// ---------------------------------------------------------------- much at once
{
  // Whole buffers, and shaders' code, are one row to the driver: more than
  // any of its commands copies (Doom's level is).
  const gpu = new Gpu();
  const { device } = await open(gpu);
  const [K, MIB] = [1024, 1024 * 1024];
  const sizes = [64 * K - 1, 64 * K, 64 * K + 1, 60 * K, 68 * K];
  const wrong = [];
  const look = [];
  gpu.onBatch = () => {
    for (const [name, at, was] of look.splice(0))
      if (Buffer.compare(gpu.at(at()).subarray(0, was.length), was) !== 0)
        wrong.push(name);
  };
  for (const [i, n] of [...sizes, 235520, 3 * MIB + 5, 20 * MIB].entries()) {
    const was = bytes(n);
    const at = i % 2 === 0 ? 0 : below(5000);
    const b = device.createBuffer({ size: at + n, usage: 0 });
    device.queue.writeBuffer(b, at, was);
    look.push([
      `a buffer's ${n} from ${at} on`,
      () => b.block.address + at,
      was,
    ]);
  }
  for (const n of [40000, 65536, 100000]) {
    const was = bytes(n);
    const code = new Uint32Array(was.buffer);
    const { at } = device.place({ code, scratch: 0 });
    look.push([`a shader of ${n}`, () => device.code.address + at, was]);
  }
  const t = device.createTexture({
    size: [16384, 3],
    format: "bgra8unorm",
    usage: 0x15,
  });
  const picture = bytes(16384 * 3 * 4);
  device.queue.writeTexture(
    { texture: t },
    picture,
    { bytesPerRow: 65536 },
    [16384, 3],
  );
  const pixels = new Uint32Array(16384 * 3);
  const box = { x0: 0, y0: 0, x1: 16384, y1: 3 };
  const e = await device
    .Submit(device.createCommandEncoder(), t, box, pixels, null)
    .catch((x) => x);
  ok(!(e instanceof Error), () => `much at once: ${e.message}`);
  ok(wrong.length === 0, () => `not as it was written: ${wrong.join(", ")}`);
  ok(
    Buffer.compare(Buffer.from(pixels.buffer), picture) === 0,
    "the widest picture isn't what's read back",
  );
  device.destroy();
}

// ---------------------------------------------------------------- the screen
{
  // What's shown is linear, as the display takes it, and what was drawn.
  const gpu = new Gpu();
  const { device, presenter } = await open(gpu);
  const [w, h] = [333, 77];
  const screen = presenter.CreateScreen(w, h);
  const data = bytes(w * h * 4);
  device.queue.writeTexture({ texture: screen }, data, { bytesPerRow: w * 4 }, [
    w,
    h,
  ]);
  let shown = 0;
  gpu.onShow = ({ address, width, height, stride }) => {
    shown++;
    const all = gpu.at(address);
    ok(width === w && height === h, `${width} by ${height} are shown`);
    for (let y = 0; y < h; y++)
      ok(
        all
          .subarray(y * stride, y * stride + w * 4)
          .equals(data.subarray(y * w * 4, (y + 1) * w * 4)),
        `row ${y} isn't what's shown`,
      );
  };
  const box = { x0: 0, y0: 0, x1: w, y1: h };
  await presenter.Show(device.createCommandEncoder(), screen, box, null);
  ok(shown === 1, `${shown} pictures were shown`);
  // And one in tiles is refused, by the display's own rules.
  const other = device.createTexture({
    size: [w, h],
    format: "bgra8unorm",
    usage: 0,
  });
  device.queue.writeTexture({ texture: other }, data, { bytesPerRow: w * 4 }, [
    w,
    h,
  ]);
  const e = await presenter
    .Show(device.createCommandEncoder(), other, box, null)
    .catch((x) => x.message);
  ok(/ lies as TILE/.test(e), `a picture in tiles is shown: ${e}`);
  device.destroy();
}

// ---------------------------------------------------------------- what goes wrong

/** One that has drawn a frame, and its Submit. */
async function drawing() {
  const gpu = new Gpu();
  const { device } = await open(gpu);
  const t = device.createTexture({
    size: [8, 8],
    format: "bgra8unorm",
    usage: 0x15,
  });
  const submit = () =>
    device
      .Submit(
        device.createCommandEncoder(),
        t,
        { x0: 0, y0: 0, x1: 8, y1: 8 },
        new Uint32Array(64),
        null,
      )
      .then(
        () => null,
        (e) => e.message,
      );
  ok((await submit()) === null, "a frame isn't drawn");
  return { gpu, device, submit };
}
{
  const { gpu, device, submit } = await drawing();
  gpu.onBatch = () => {
    throw new Error("it hung");
  };
  ok((await submit()) === "it hung", "a batch that fails is drawn");
  const l = await device.lost;
  ok(l.reason === "unknown" && l.message === "it hung", JSON.stringify(l));
  ok((await submit()) === "it hung", "a lost device draws");
  device.destroy();
}
{
  // Its queue was stopped for good: a batch hung, and the driver says so.
  const { gpu, device, submit } = await drawing();
  gpu.onBanned(1, "the batch hung");
  ok(
    (await device.lost).message === "the batch hung",
    "it isn't lost when its queue is stopped",
  );
  ok((await submit()) === "the batch hung", "it draws without a queue");
  device.destroy();
}
{
  const { gpu, device, submit } = await drawing();
  gpu.onLost("the card is gone");
  ok(
    (await device.lost).message === "the card is gone",
    "it isn't lost with its driver",
  );
  ok((await submit()) === "the card is gone", "it draws without its driver");
  device.destroy();
}
{
  // No memory for a texture: it's lost, and whoever waits is told.
  const { gpu, device, submit } = await drawing();
  gpu.make = async () => {
    throw new RangeError("there's no more memory");
  };
  device.createBuffer({ size: 100, usage: 0 });
  ok(
    (await submit()) === "there's no more memory",
    "a frame is drawn without memory",
  );
  device.destroy();
}
{
  const gpu = new Gpu();
  gpu.make = async () => {
    throw new RangeError("none at all");
  };
  const e = await open(gpu).catch((x) => x);
  ok(
    e.message === "none at all" && gpu.lost === "closed",
    `a device without memory: ${e}`,
  );
}
{
  // The screen: what's in a texture is shown as its rows are, whatever its
  // width, and until something else is.
  const gpu = new Gpu(() => below(4));
  const { device, presenter } = await open(gpu);
  let last = null;
  for (const [width, height] of [
    [1920, 1080],
    [1366, 768],
    [641, 479],
    [1, 1],
  ]) {
    const t = presenter.CreateScreen(width, height);
    const box = { x0: 0, y0: 0, x1: width, y1: height };
    const e = await presenter
      .Show(device.createCommandEncoder(), t, box, null)
      .then(
        () => null,
        (x) => x.message,
      );
    const { shown } = gpu;
    ok(
      e === null &&
        shown?.buffer === t.block.buffer &&
        ["width", "height"].every((k) => shown[k] === t[k]) &&
        shown.stride === t.lay.pitch,
      () => `${width} by ${height}: ${e}, ${JSON.stringify(shown)}`,
    );
    last?.destroy();
    last = t;
  }
  for (let i = 0; i < 9; i++) await new Promise((r) => setImmediate(r));
  ok(gpu.shown?.buffer === last.block.buffer, "another picture's end hides it");
  presenter.Hide();
  ok(gpu.shown === null, "it's still shown");
  ok(gpu.faults.length === 0, () => gpu.faults.join("\n"));
  device.destroy();
}
{
  // Times: from one to the other, over the clock's end, too.
  const { gpu, device } = await drawing();
  const q = device.createQuerySet();
  const t = device.createTexture({
    size: [8, 8],
    format: "bgra8unorm",
    usage: 0x15,
  });
  gpu.onBatch = () => {
    const b = gpu.at(q.block.address);
    b.writeBigUInt64LE(2n ** 36n - 19200n, 0);
    b.writeBigUInt64LE(19200n, 8);
  };
  const box = { x0: 0, y0: 0, x1: 0, y1: 0 };
  const ms = await device.Submit(
    device.createCommandEncoder(),
    t,
    box,
    new Uint32Array(64),
    q,
  );
  ok(Math.abs(ms - 2) < 1e-9, `2 ms are ${ms}`);
  device.destroy();
}
{
  // Words that come to be more than there was room for: none is lost.
  for (const room of [1, 7, 256]) {
    const b = new Words(room);
    for (let i = 1; i <= 500; i++) b.emit(PIPE_CONTROL, { ImmediateData: i });
    const n = b.view().filter((_, at) => at % 6 === 4);
    ok(
      n.length === 500 && n.every((x, i) => x === i + 1),
      `commands are lost where there was room for ${room} words`,
    );
  }
}
done();
