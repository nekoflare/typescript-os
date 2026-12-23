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
// ICON_FILES, images.c, sounds.c, wad.c) is at @jsos/KIND/ID, in the order
// those files list it, for intrinsics.ts to fetch: served by the dev
// server, and files of the build's (`npm run build`, into dist/).
//
// An agent's module is named by its path in kernel/ (src/main.ts,
// src/shell/app-agent.ts): the kernel's `new Worker(new URL("./x.ts",
// import.meta.url))` is given that name instead of the URL, and every
// worker (agent.ts) imports it from the table virtual:jsos-entries, so
// that agents' modules are chunks of one build, with one
// jsos:intrinsics.
import {
  constants,
  cpSync,
  existsSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build, defineConfig } from "vite";
import type { Plugin, UserConfig } from "vite";

const here = path.dirname(fileURLToPath(import.meta.url));
const kernel = path.resolve(here, "../..");
const repo = path.resolve(kernel, "..");
/** The userland in pieces (`npm run userland`), if it was made: it goes with the build as it is. */
const userland = path.join(here, "userland");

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

/**
 * Windows' fonts are for this machine and aren't to be served by others: a
 * build has Selawik in place of Segoe UI, and no italics of it.
 */
const STAND_INS: Record<string, string> = {
  "fonts/windows/segoeui.ttf": "fonts/Selawik-Regular.ttf",
  "fonts/windows/seguisb.ttf": "fonts/Selawik-Semibold.ttf",
  "fonts/windows/segoeuii.ttf": "none",
  "fonts/windows/seguisbi.ttf": "none",
};

/** The embedded files: kind, then the files in their IDs' order (kernel/'s). */
function embeddedFiles(): Record<string, string[]> {
  return {
    font: cList("platform/fonts.h", "FONT_FILES").map((f) => `fonts/${f}`),
    icon: cList("platform/fb.c", "ICON_FILES").map((n) => `icons/${n}.ico`),
    image: cList("platform/images.c", "IMAGE_FILES").map((f) => `images/${f}`),
    sound: cList("platform/sounds.c", "SOUND_FILES").map(
      (n) => `sounds/${n}.wav`,
    ),
    wad: ["wads/doom1.wad"],
  };
}

function embedded(): Plugin {
  return {
    name: "jsos-embedded",
    configureServer(server) {
      server.middlewares.use("/@jsos/userland/", (req, res) => {
        const file = path.join(userland, (req.url ?? "").split("?")[0]);
        if (!file.startsWith(userland) || !existsSync(file)) {
          res.statusCode = 404;
          res.end();
          return;
        }
        res.setHeader("Content-Type", "application/octet-stream");
        res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
        res.setHeader(
          "Cache-Control",
          path.basename(file) === "index"
            ? "no-cache"
            : "public, max-age=31536000, immutable",
        );
        res.end(readFileSync(file));
      });
      server.middlewares.use("/@jsos/", (req, res) => {
        const [kind, id] = (req.url ?? "").replace(/^\//, "").split(/[/?]/);
        const file = embeddedFiles()[kind]?.[Number(id)];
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
    generateBundle() {
      for (const [kind, list] of Object.entries(embeddedFiles()))
        list.forEach((file, id) => {
          const full = path.join(kernel, STAND_INS[file] ?? file);
          if (existsSync(full))
            this.emitFile({
              type: "asset",
              fileName: `@jsos/${kind}/${id}`,
              source: readFileSync(full),
            });
        });
    },
  };
}

const WORKER =
  /new\s+Worker\(\s*new\s+URL\(\s*(["'])(\.[^"']+)\1\s*,\s*import\.meta\.url\s*\)/g;

/** Every module an agent runs, by name: src/main.ts, and what's given to `new Worker`. */
function agentEntries(): string[] {
  const out = new Set(["src/main.ts"]);
  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (/\.tsx?$/.test(e.name))
        for (const m of readFileSync(full, "utf8").matchAll(WORKER)) {
          const target = path.resolve(path.dirname(full), m[2]);
          if (existsSync(target)) out.add(path.relative(kernel, target));
        }
    }
  };
  walk(path.join(kernel, "src"));
  return [...out].sort();
}

function entries(): Plugin {
  const id = "virtual:jsos-entries";
  return {
    name: "jsos-entries",
    enforce: "pre",
    resolveId: (source) => (source === id ? `\0${id}` : undefined),
    load(source) {
      if (source !== `\0${id}`) return;
      const lines = agentEntries().map(
        (e) =>
          `  ${JSON.stringify(e)}: () => import(${JSON.stringify(path.join(kernel, e))}),`,
      );
      return `export default {\n${lines.join("\n")}\n};\n`;
    },
    transform(code, file) {
      if (
        !file.startsWith(path.join(kernel, "src")) ||
        !code.includes("new Worker")
      )
        return;
      const out = code.replace(WORKER, (whole, _q, rel: string) => {
        const target = path.resolve(path.dirname(file.split("?")[0]), rel);
        return `new Worker(${JSON.stringify(path.relative(kernel, target))}`;
      });
      return out === code ? undefined : { code: out, map: null };
    },
  };
}

const IMPORT = /\bimport\(\s*(["']\.[^"'\n]*["'])\s*\)/g;

/** The kernel's own import()s, whose promises are the browser's: ours are made of them (intrinsics.ts, given). */
function imports(): Plugin {
  return {
    name: "jsos-imports",
    // (After TypeScript's types are gone, which can have import() too.)
    transform(code, file) {
      if (!file.startsWith(path.join(kernel, "src"))) return;
      const out = code.replace(IMPORT, "__given(import($1))");
      return out === code
        ? undefined
        : {
            code: `${out}\nimport { given as __given } from "jsos:intrinsics";\n`,
            map: null,
          };
    },
  };
}

/**
 * What a web page's scripts run in (page-world.ts), as the text of one
 * script: where it runs nothing can be loaded. Its promises are the
 * browser's own, so nothing is lowered.
 */
function pageWorld(): Plugin {
  const id = "virtual:jsos-page-world";
  return {
    name: "jsos-page-world",
    resolveId: (source) => (source === id ? `\0${id}` : undefined),
    async load(source) {
      if (source !== `\0${id}`) return;
      const stub = path.join(here, "page-world-stubs.ts");
      const out = await build({
        configFile: false,
        root: here,
        logLevel: "warn",
        resolve: {
          alias: [
            { find: "@/shell/log", replacement: stub },
            { find: "jsos:intrinsics", replacement: stub },
            { find: /^@\//, replacement: `${path.join(kernel, "src")}/` },
          ],
        },
        build: {
          write: false,
          // (Pages see the classes' names.)
          minify: false,
          target: "es2022",
          copyPublicDir: false,
          lib: {
            entry: path.join(here, "page-world.ts"),
            formats: ["iife"],
            name: "pageWorld",
          },
        },
      });
      const chunk = [out]
        .flat()
        .flatMap((o) => ("output" in o ? o.output : []))[0];
      if (chunk?.type !== "chunk") throw new Error("page-world.ts: no bundle");
      for (const f of Object.keys(chunk.modules))
        if (existsSync(f)) this.addWatchFile(f);
      return `export default ${JSON.stringify(chunk.code)};\n`;
    },
  };
}

/** The embedded files a boot takes before there's a desktop (what else it does is counted as it comes). */
const EMBEDDED_AT_BOOT = new Set([
  ...["DejaVuSans", "DejaVuSans-Bold", "DejaVuSansMono"],
  ...[
    "NotoSansArabic",
    "NotoSansHebrew",
    "NotoSansDevanagari",
    "NotoSansThai",
  ].flatMap((f) => [`${f}-Regular`, `${f}-Bold`]),
  ...["SansSerif8-Regular", "SansSerif8-Bold", "Fixedsys-Regular"],
  ...["czapek", "qwinci", "catflare", "mintsuki"],
]);
/** The chunks agents' workers take at boot: the worker's, agent 0's module and the filesystem's, and what they import. */
const chunksAtBoot = new Set<string>();
function workerSizes(): Plugin {
  const first = [
    path.join(here, "agent.ts"),
    ...["src/main.ts", "src/fs/agent.ts"].map((f) => path.join(kernel, f)),
  ];
  return {
    name: "jsos-worker-sizes",
    generateBundle(_, bundle) {
      const add = (name: string): void => {
        const c = bundle[name];
        if (c?.type !== "chunk" || chunksAtBoot.has(name)) return;
        chunksAtBoot.add(name);
        c.imports.forEach(add);
      };
      for (const c of Object.values(bundle))
        if (c.type === "chunk" && first.includes(c.facadeModuleId ?? ""))
          add(c.fileName);
    },
  };
}
/** How the kernel's TypeScript is built, for modules and for the one script alike. */
const kernelCode = {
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
      // This repository's own: the one's sources, whose async functions are
      // lowered as the kernel's are; the other as tsc made it, which has its
      // enums' numbers in place.
      {
        find: "piecemeal.js",
        replacement: path.join(repo, "packages/piecemeal.js/src/index.ts"),
      },
      {
        find: "x86-64.js",
        replacement: path.join(repo, "packages/x86-64.js/dist/index.js"),
      },
    ],
  },
  define: {
    __JSOS_ARCH__: JSON.stringify("web"),
    __JSOS_USER_ARCH__: JSON.stringify("x86_64"),
    __JSOS_PACKAGES__: JSON.stringify({
      bundled: [],
      build: [],
      ownBytes: 0,
      totalBytes: 0,
    }),
  },
  oxc: { target: "es2016", jsx: { development: false } },
} satisfies UserConfig;

/**
 * Agents' workers as one script, not modules, for browsers whose workers
 * can't be modules (page.ts asks): all of agents' code, each module of it
 * run when it's first imported, as it would be.
 */
function classicAgent(): Plugin {
  const id = "virtual:jsos-classic-agent";
  let building = false;
  return {
    name: "jsos-classic-agent",
    configResolved: (config) => void (building = config.command === "build"),
    resolveId: (source) => (source === id ? `\0${id}` : undefined),
    async load(source) {
      if (source !== `\0${id}`) return;
      // (The dev server has modules only.)
      if (!building) return "export default null;";
      const out = await build({
        configFile: false,
        root: here,
        logLevel: "error",
        ...kernelCode,
        plugins: [entries(), imports()],
        build: {
          write: false,
          target: "es2016",
          copyPublicDir: false,
          rolldownOptions: {
            input: path.join(here, "agent.ts"),
            output: { format: "iife", codeSplitting: false },
          },
        },
      });
      const chunks = [out]
        .flat()
        .flatMap((o) => ("output" in o ? o.output : []))
        .filter((c) => c.type === "chunk");
      if (chunks.length !== 1) throw new Error("agent.ts: not one script");
      const code = chunks[0].code;
      const hash = createHash("sha256").update(code).digest("base64url");
      const file = `assets/agent-classic-${hash.slice(0, 8)}.js`;
      this.emitFile({ type: "asset", fileName: file, source: code });
      return `export default ${JSON.stringify(file)};`;
    },
  };
}

/** Tells the page (index.html's #sizes) how long the build's files are, and which a boot takes, for it to show how far along that is. */
function sizes(): Plugin {
  return {
    name: "jsos-sizes",
    apply: "build",
    writeBundle(options, bundle) {
      const dir = options.dir as string;
      const files: Record<string, [number, string?]> = {};
      const boot = new Set(chunksAtBoot);
      for (const f of Object.keys(bundle))
        if (f.endsWith(".js") || f.startsWith("@jsos/"))
          files[f] = [statSync(path.join(dir, f)).size];
      for (const [kind, list] of Object.entries(embeddedFiles()))
        list.forEach((file, id) => {
          const f = files[`@jsos/${kind}/${id}`];
          if (f === undefined) return;
          const name = path.basename(file);
          f.push(name);
          if (EMBEDDED_AT_BOOT.has(path.parse(name).name))
            boot.add(`@jsos/${kind}/${id}`);
        });
      const html = path.join(dir, "index.html");
      const text = readFileSync(html, "utf8");
      for (const m of text.matchAll(/src="\.\/([^"]+\.js)"/g)) boot.add(m[1]);
      writeFileSync(
        html,
        text.replace(
          /(<script type="application\/json" id="sizes">)/,
          (at) => at + JSON.stringify({ files, boot: [...boot] }),
        ),
      );
    },
  };
}

/** Cross-origin isolation, without which there's no SharedArrayBuffer. */
const isolated = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

/** The userland's pieces are part of what's built, though too many for Vite to look at. */
function userlandFiles(): Plugin {
  return {
    name: "jsos-userland",
    apply: "build",
    writeBundle(options) {
      if (existsSync(userland))
        cpSync(userland, path.join(options.dir as string, "@jsos/userland"), {
          recursive: true,
          // (Not twice on the disk, where that can be.)
          mode: constants.COPYFILE_FICLONE,
        });
    },
  };
}

export default defineConfig({
  root: here,
  // Wherever it's put on a server.
  base: "./",
  plugins: [
    embedded(),
    entries(),
    imports(),
    pageWorld(),
    classicAgent(),
    sizes(),
    userlandFiles(),
  ],
  ...kernelCode,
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
    headers: isolated,
    fs: { allow: [repo] },
    // Dial-Up Networking's access server (server/inf-eth0/): one running
    // here, or INF_ETH0's (wss://tsos.catfla.re).
    proxy: {
      "/inf-eth0": {
        target: process.env.INF_ETH0 ?? "ws://127.0.0.1:8601",
        ws: true,
        changeOrigin: true,
      },
    },
  },
  preview: { headers: isolated },
  build: { outDir: "dist", emptyOutDir: true, target: "es2016" },
  worker: {
    format: "es",
    plugins: () => [entries(), imports(), workerSizes()],
  },
});
