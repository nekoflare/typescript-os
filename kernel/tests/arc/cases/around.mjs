// What the kernel does with the card besides its driver: its command
// registers (hw/pci/pci.ts), and its sound (drivers/hda).
import esbuild from "esbuild";
import path from "path";
import { KERNEL, test } from "../rig.mjs";

/** One module of the kernel's by itself: whatever it imports is there, and can't be used, but `bootOption`. */
async function alone(file) {
  const entry = path.resolve(KERNEL, file);
  const out = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: "cjs",
    logLevel: "silent",
    plugins: [
      {
        name: "nothing below it",
        setup(b) {
          b.onResolve({ filter: /./ }, (a) =>
            a.kind === "entry-point" ? null : { path: a.path, namespace: "no" },
          );
          b.onLoad({ filter: /./, namespace: "no" }, () => ({
            contents:
              "exports.bootOption = (name) => globalThis.__around[name];",
          }));
        },
      },
    ],
  });
  const module = { exports: {} };
  new Function("module", "exports", out.outputFiles[0].text)(
    module,
    module.exports,
  );
  return module.exports;
}

test("around: a command register is written only to change it", async (t) => {
  const { pciCommand } = await alone("src/hw/pci/pci.ts");
  let command = 0x0407;
  const writes = [];
  const f = {
    config: {
      u16: () => command,
      w16: (at, v) => void writes.push([at, (command = v)]),
    },
  };
  // (What `look` asks agent 0 of the bridges: hw/agent.ts.)
  t.same("before", pciCommand(f, 0), 0x0407);
  t.same("and one that's on", pciCommand(f, 4), 0x0407);
  t.same("nothing is written", writes, []);
  t.same("off", pciCommand(f, 0, 4), 0x0407);
  t.same("on", pciCommand(f, 4), 0x0403);
  t.same("each once", writes, [
    [4, 0x0403],
    [4, 0x0407],
  ]);
});

test("around: the card's sound is left alone, but with arc=off", async (t) => {
  const { hdaDriver } = await alone("../drivers/hda/hda.ts");
  const card = { pci: { vendorId: 0x8086, deviceId: 0xe2f7 } };
  const other = { pci: { vendorId: 0x1022, deviceId: 0x1487 } };
  for (const [arc, taken] of [
    [undefined, false],
    ["look", false],
    ["display", false],
    ["gpu", false],
    [" GPU ", false],
    ["gpux", false],
    ["", false],
    ["off", true],
    ["Off ", true],
  ]) {
    globalThis.__around = { arc };
    t.same(`arc=${arc}`, hdaDriver.accepts(card), taken);
    t.same(`arc=${arc}, another's`, hdaDriver.accepts(other), true);
  }
  delete globalThis.__around;
});
