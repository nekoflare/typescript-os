// That the log says why the CPU draws where the card was to (gfx/log.ts, and
// who uses it), as it's all there is of a boot on a machine without a serial
// port: on the whole driver and the simulated card (../desk.mjs).
import { Desk } from "../desk.mjs";
import { test } from "../rig.mjs";

/** What an app has presented: a frame, and where to. */
const app = (k, width = 320, height = 200) => {
  const c = new k.DeviceContext(width, height);
  c.Clear(0x102040);
  c.ColorFill(10, 10, 60, 40, 0xff0000);
  const pixels = new Uint32Array(width * height);
  return [c, { width, height, pixels }];
};

test("cpu log: why the CPU draws, once for each reason", async (t) => {
  const d = await Desk.boot();
  d.paint();
  const { k } = await d.agent(7);
  k.drawsAs("doom-rt");
  const cpu = () => d.said.filter((s) => /the CPU draws/.test(s));
  const device = await d.m.run(k.CreateDevice());
  await d.m.run(device.Present(...app(k)));
  t.same("the card draws", cpu().length, 0);
  // A frame that never comes: it's said that it's late, before anybody gives up.
  d.hangs = true;
  await t.throws("it says so", () => d.m.run(device.Present(...app(k))));
  t.check(
    "who, with what, and why",
    /^gfx: doom-rt: the CPU draws, not Intel Arc B580 Graphics \(xe:.*\): .*hung/.test(
      cpu()[0],
    ),
    cpu()[0],
  );
  device.Release();
  d.hangs = false;
  // One that's let go of while it draws isn't the CPU's.
  const another = await d.m.run(k.CreateDevice());
  const late = another.Present(...app(k)).catch(() => {});
  another.Release();
  await d.m.run(late);
  t.same("no word of that", cpu().length, 1);
  // The driver goes: nothing's there to draw with, and that's the reason.
  d.m.atOnce(() => d.driver.remove());
  await d.m.pass(500);
  for (let i = 0; i < 3; i++) {
    const hel = await d.m.run(k.CreateDevice());
    t.same("the CPU's", hel.Adapter.DriverType, "HEL");
    t.check("it knows why", /GPU/.test(hel.Adapter.Problem), hel.Adapter);
  }
  t.same("once", cpu().length, 2);
  t.same(
    "why",
    cpu()[1],
    "gfx: doom-rt: the CPU draws: no driver has a GPU to draw with",
  );
  t.same(
    "who asks for it has it without a word",
    (await d.m.run(k.CreateDevice("hel"))).Adapter.Problem,
    null,
  );
  t.same("and no line", cpu().length, 2);
});

test("cpu log: without gfx=arc it's said, but not in the session", async (t) => {
  const d = await Desk.boot({ options: { gfx: undefined } });
  const { k } = d.agents.get(0);
  d.m.options.script = "1";
  d.said.length = 0;
  t.same("no compositor", await d.m.run(k.createCompositor()), null);
  await d.m.run(k.CreateDevice());
  t.same("not a word", d.said, []);
  // (Another agent's: what was said once isn't said again.)
  delete d.m.options.script;
  const { k: other } = await d.agent(7);
  const hel = await d.m.run(other.CreateDevice());
  await d.m.run(other.createCompositor());
  t.check("the screen has it", /gfx=arc/.test(hel.Adapter.Problem));
  t.same("two lines", d.said.length, 2);
  t.check(
    "why",
    d.said.every((s) => /^(gfx: agent 7|compositor): .*gfx=arc/.test(s)),
    d.said.join("; "),
  );
});
