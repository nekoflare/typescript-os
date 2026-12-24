// How long each shader takes on the GPU. Before each pass a frame has, there's
// one more, of the same draws with the same things bound, onto targets of its
// own that nobody looks at: there each is drawn once, so that the caches have
// what it needs, and then many times over between two looks at the clock.
// The frame itself is drawn as ever, so that its picture says whether what
// was timed is right.
//
// Neither blending nor a test of depth is in what's timed: each draw does the
// same work as the one before it, whatever that has left there. A frame
// here is a few hundred pixels, which are less than the card draws at once:
// drawn so often, it's kept busy. How long one draw takes in a frame by
// itself is another matter, and so is what reading a large scene costs.
import { g, nameOf } from "./prove.mjs";

/** Pixels that are drawn between two looks, about; and draws, at the most. */
const PIXELS = 300000;
const MOST = 512;
/** Of draws with the same pipeline in a frame, so many are timed. */
const EACH = 2;
/** A pair of times is 16 bytes, and there's a page for them. */
const PAIRS = 256;

/**
 * Has a device time what's drawn with it from now on. Gives what's timed, in
 * order, for each batch to take: { address, shader, fragment, draws }.
 */
export function time(device) {
  const times = [];
  const { block } = device.createQuerySet();
  let used = 0;
  const about = new Map();
  const variants = new Map();
  const seen = new Map();
  const textures = new Map();

  const makes = device.createRenderPipeline.bind(device);
  device.createRenderPipeline = (d) => {
    const p = makes(d);
    about.set(p, d);
    return p;
  };
  /** One that draws the same, without a look at what's there. */
  const plain = (p) => {
    let v = variants.get(p);
    if (v !== undefined) return v;
    const { fragment, depthStencil: _, ...d } = about.get(p);
    const targets = fragment.targets.map(({ format }) => ({ format }));
    v = makes({ ...d, fragment: { ...fragment, targets } });
    variants.set(p, v);
    return v;
  };
  const target = ({ lay }, i) => {
    const { width, height, format, samples } = lay;
    const key = [i, width, height, format, samples].join();
    let t = textures.get(key);
    if (t === undefined) {
      const how = { size: [width, height], format, sampleCount: samples };
      textures.set(key, (t = device.createTexture({ ...how, usage: 0 })));
    }
    return t;
  };

  function timed(calls, views) {
    const { width, height } = views[0].lay;
    const n = Math.min(MOST, Math.ceil(PIXELS / (width * height)));
    let pass = null;
    // What's bound when a draw comes, by what binds it.
    const now = new Map();
    for (const [name, ...a] of calls) {
      if (!name.startsWith("draw")) {
        now.set(name === "setBindGroup" ? `${name} ${a[0]}` : name, [name, a]);
        continue;
      }
      const p = now.get("setPipeline")[1][0];
      const size = `${width} ${height}`;
      const before = seen.get(p) ?? new Map();
      seen.set(p, before);
      before.set(size, (before.get(size) ?? 0) + 1);
      if (before.get(size) > EACH || used === PAIRS) continue;
      pass ??= begins({
        colorAttachments: views.map((t, i) => ({
          ...{ view: target(t, i), loadOp: "load", storeOp: "store" },
        })),
      });
      for (const [set, all] of now.values())
        pass[set](...(set === "setPipeline" ? [plain(p)] : all));
      const { fragment, multisample } = about.get(p);
      const address = block.address + 16 * used++;
      device.uses(block);
      pass[name](...a);
      g.timeBefore(pass.r.commands, address);
      for (let i = 0; i < n; i++) pass[name](...a);
      g.timeAfter(pass.r.commands, address + 8);
      const { module, entryPoint } = fragment;
      times.push({
        ...{ address, draws: n, fragment: entryPoint },
        shader: nameOf(module.code, entryPoint, multisample?.count ?? 1),
      });
    }
    pass?.end();
  }

  const encodes = device.createCommandEncoder.bind(device);
  let begins = null;
  const CALLS =
    "setPipeline setBindGroup setVertexBuffer setIndexBuffer setScissorRect draw drawIndexed";
  device.createCommandEncoder = () => {
    const encoder = encodes();
    begins = encoder.beginRenderPass.bind(encoder);
    return {
      beginRenderPass(d) {
        const calls = [];
        const notes = CALLS.split(" ").map((name) => [
          name,
          (...a) => void calls.push([name, ...a]),
        ]);
        return {
          ...Object.fromEntries(notes),
          end() {
            timed(
              calls,
              d.colorAttachments.map((a) => a.view),
            );
            const pass = begins(d);
            for (const [name, ...a] of calls) pass[name](...a);
            pass.end();
          },
        };
      },
    };
  };
  return times;
}
