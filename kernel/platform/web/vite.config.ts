// The web platform's dev server: `npm install` and `npm run dev`, here. The kernel's
// TypeScript runs as it is in the browser's own engine, with
// jsos:intrinsics this directory's (intrinsics.ts), a Web Worker an agent
// (agent.ts), and __JSOS_ARCH__ "web".
//
// Async functions and generators are lowered to generators (Oxc's target
// es2016; Rolldown's for the npm packages), so that what they await goes
// through promise.ts's queue, which the kernel drains when it says.
// Agents block (Atomics.wait), which needs SharedArrayBuffer, which needs
// the page cross-origin isolated (the headers).
//
// What the kernel image embeds (kernel/platform/fontdata.c, fb.c's
// ICON_FILES, images.c, sounds.c, wad.c) is served at /@jsos/KIND/ID, in
// the order those files list it, for intrinsics.ts to fetch.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import type { Plugin } from "vite";

const here = path.dirname(fileURLToPath(import.meta.url));
const kernel = path.resolve(here, "../..");
const repo = path.resolve(kernel, "..");

/** The names in the X(...) list of C macro `name`, defined in `file`. */
function cList(file: string, name: string): string[] {
  const text = readFileSync(path.join(kernel, file), "utf8");
  const start = text.indexOf(`#define ${name}(X)`);
  if (start < 0) throw new Error(`${file}: no ${name}`);
  let end = start;
  // The definition: its lines, each but the last ending in a backslash.
  for (;;) {
    const nl = text.indexOf("\n", end);
    if (nl < 0 || text[nl - 1] !== "\\") {
      end = nl < 0 ? text.length : nl;
      break;
    }
    end = nl + 1;
  }
  const body = text.slice(start + `#define ${name}(X)`.length, end);
  return [...body.matchAll(/X\(\s*(\w+)\s*(?:,\s*"([^"]+)")?\s*\)/g)].map(
    (m) => m[2] ?? m[1],
  );
}

function embedded(): Plugin {
  const kinds: Record<string, () => string[]> = {
    font: () =>
      cList("platform/fonts.h", "FONT_FILES").map((f) => `fonts/${f}`),
    icon: () =>
      cList("platform/fb.c", "ICON_FILES").map((n) => `icons/${n}.ico`),
    image: () =>
      cList("platform/images.c", "IMAGE_FILES").map((f) => `images/${f}`),
    sound: () =>
      cList("platform/sounds.c", "SOUND_FILES").map((n) => `sounds/${n}.wav`),
  };
  return {
    name: "jsos-embedded",
    configureServer(server) {
      server.middlewares.use("/@jsos/", (req, res) => {
        const [kind, id] = (req.url ?? "").replace(/^\//, "").split(/[/?]/);
        let file: string | undefined;
        if (kind === "wad") file = "wads/doom1.wad";
        else if (kinds[kind]) file = kinds[kind]()[Number(id)];
        const full = file && path.join(kernel, file);
        if (!full || !existsSync(full)) {
          res.statusCode = 404;
          res.end();
          return;
        }
        res.setHeader("Content-Type", "application/octet-stream");
        res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
        res.end(readFileSync(full));
      });
    },
  };
}

export default defineConfig({
  root: here,
  plugins: [embedded()],
  resolve: {
    alias: [
      { find: /^@\//, replacement: `${path.join(kernel, "src")}/` },
      // Oxc's helpers, which the lowered kernel imports: this directory's.
      {
        find: /^@oxc-project\/runtime\//,
        replacement: `${path.join(here, "node_modules/@oxc-project/runtime")}/`,
      },
      {
        find: "jsos:intrinsics",
        replacement: path.join(here, "intrinsics.ts"),
      },
    ],
  },
  define: {
    __JSOS_ARCH__: JSON.stringify("web"),
    __JSOS_PACKAGES__: JSON.stringify({
      bundled: [],
      build: [],
      ownBytes: 0,
      totalBytes: 0,
    }),
  },
  oxc: { target: "es2016", jsx: { development: false } },
  optimizeDeps: {
    entries: [path.join(kernel, "src/**/*.{ts,tsx}")],
    // Packages' production builds, as the kernel has them.
    rolldownOptions: {
      transform: {
        target: "es2016",
        define: { "process.env.NODE_ENV": JSON.stringify("production") },
      },
    },
  },
  server: {
    headers: {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    },
    fs: { allow: [repo] },
  },
  worker: { format: "es" },
});
