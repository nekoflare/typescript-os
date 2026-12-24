// The compiler's parts, and the tests' own, for node: TypeScript put together
// by esbuild, as the kernel's is.
//
//   const { compileShader } = await load(`export * from "./src/gfx/xe2/compile"`);
//
// Paths are from kernel/, wherever it's called from.
import esbuild from "esbuild";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const KERNEL = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

let made = 0;
/** (What node hasn't got: modules that would hear of other agents. There are none.) */
globalThis.onPeer ??= () => {};
/**
 * `intrinsics`: those of "jsos:intrinsics" that are called; any other throws.
 * What the kernel has of globals is node's.
 */
export async function load(contents, intrinsics = {}) {
  const stand = `__xe2_${made}`;
  globalThis[stand] = new Proxy(intrinsics, {
    get(all, name) {
      if (name in all || typeof name !== "string") return all[name];
      if (name === "__esModule") return false;
      return () => {
        throw new Error(`jsos:intrinsics' ${name} isn't here`);
      };
    },
  });
  const out = path.join(os.tmpdir(), `xe2-${process.pid}-${made++}.mjs`);
  await esbuild.build({
    stdin: { contents, resolveDir: KERNEL, loader: "ts" },
    bundle: true,
    format: "esm",
    platform: "node",
    sourcemap: "inline",
    outfile: out,
    logLevel: "error",
    alias: { "@": path.join(KERNEL, "src") },
    define: { __JSOS_ARCH__: '"x86_64"', __JSOS_USER_ARCH__: '"x86_64"' },
    plugins: [
      {
        name: "stand-ins",
        setup(b) {
          const standsFor = (filter, name) =>
            b.onResolve({ filter }, () => ({ path: name, namespace: "stand" }));
          standsFor(/^jsos:intrinsics$/, stand);
          standsFor(/^@\/globals$/, "globalThis");
          b.onLoad({ filter: /.*/, namespace: "stand" }, (a) => ({
            contents:
              a.path === stand
                ? `module.exports = globalThis.${stand};`
                : "module.exports = globalThis;",
            loader: "js",
          }));
        },
      },
    ],
  });
  try {
    return await import(pathToFileURL(out).href);
  } finally {
    fs.unlinkSync(out);
  }
}

/** Numbers from 0 to 1 that are always the same for a seed. */
export function random(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}

/** What a test counts its checks and failures with; done() ends the process. */
export function counting(name) {
  let checks = 0;
  let failures = 0;
  return {
    ok(right, what) {
      checks++;
      if (right) return true;
      if (failures++ < 20)
        console.log(`FAIL: ${typeof what === "function" ? what() : what}`);
      return false;
    },
    done() {
      const all = failures === 0;
      console.log(
        `${name}: ${checks} checks, ${all ? "all right" : `${failures} failed`}`,
      );
      process.exit(all ? 0 : 1);
    },
  };
}
