// src/font in node, for what uses it on the host (panicfont.mjs,
// tests/fonttest.mjs): bundled by esbuild, its jsos:intrinsics a fontFile that
// reads fonts/ in platform/fonts.h's order (from kernel/).
import esbuild from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";

/** The font files, in face order (platform/fonts.h's FONT_FILES). */
export function fontFiles() {
  const h = fs.readFileSync("platform/fonts.h", "utf8");
  return [...h.matchAll(/X\(\w+, "([^"]+)"\)/g)].map((m) => `fonts/${m[1]}`);
}

/** src/font's modules: fonts.ts, and segment.ts's firstStrongRtl, sfnt.ts's Face and Outline, raster.ts's rasterize. `without`: files as if they weren't there. */
export async function loadFontModules(without = /^$/) {
  const files = fontFiles().map((f) => (without.test(f) ? "none" : f));
  const intrinsics = `
    import fs from "fs";
    const files = ${JSON.stringify(files.map((f) => path.resolve(f)))};
    export function fontFile(i) {
      const f = files[i];
      if (f === undefined || !fs.existsSync(f)) return undefined;
      return new Uint8Array(fs.readFileSync(f));
    }
    export const print = (s) => console.log(s);`;
  const out = path.join(os.tmpdir(), `jsos-fonts-${process.pid}.mjs`);
  await esbuild.build({
    stdin: {
      contents: `
        export * from "./src/font/fonts";
        export { firstStrongRtl } from "./src/font/segment";
        export { Face, Outline } from "./src/font/sfnt";
        export { rasterize as rasterizeFace } from "./src/font/raster";`,
      resolveDir: process.cwd(),
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "node",
    outfile: out,
    logLevel: "error",
    plugins: [
      {
        name: "intrinsics",
        setup(b) {
          b.onResolve({ filter: /^jsos:intrinsics$/ }, () => ({
            path: "intrinsics",
            namespace: "shim",
          }));
          b.onLoad({ filter: /^intrinsics$/, namespace: "shim" }, () => ({
            contents: intrinsics,
            loader: "js",
          }));
        },
      },
    ],
  });
  const m = await import(out);
  fs.unlinkSync(out);
  return m;
}
