// Takes the handbook's code and commands out of its pages, and runs them: what
// a page shows is what happened.
//
//   node check.mjs [--image FILE] [--sdk DIR] [PAGE...]
//
// Each page has a folder outside of the repository, with the SDK (DIR: this
// one's) as npm would install it there. In that, a page's blocks are, by what's
// after the language in their first line:
//
//   ```ts NAME/src/main.ts     the file's next piece: a page's pieces, one
//                              after another, are the file
//   ```json NAME/package.json  what the driver's package.json says besides
//   ```ini NAME/dist/X.inf     has to be what the build made
//   ```ts                      a piece of a driver's start, with its `dev` and
//                              `regs` (dev.bar(0)); built with the page's others
//   ```console                 commands ("$ ..."), run in the page's folder
//                              (what "cd" is in), and all they print. A line
//                              "..." is any lines; numbers may be others
//   ```console image           the same, for which a system is started: only
//                              with --image, or TSOS_IMAGE
//   ```console fails           the same, and the last command fails (also
//                              "image fails"). "with THIS => THAT" after it:
//                              the driver's src/main.ts has that for the while
//   anything else              isn't looked at
//
// "npm install NAME" takes NAME from the repository's own node_modules, and so
// does the rest that npm would install: nothing is downloaded.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { exportsOf } from "./reference.mjs";

const here = import.meta.dirname;
const args = process.argv.slice(2);
const option = (name) => {
  const i = args.indexOf(name);
  return i < 0 ? undefined : path.resolve(args.splice(i, 2)[1]);
};
const image = option("--image") ?? process.env.TSOS_IMAGE;
const sdk = option("--sdk") ?? path.join(here, "..");
const repository = path.join(here, "../../..");
const pages = args.length
  ? args.map((a) => path.basename(a))
  : fs.readdirSync(here).filter((f) => f.endsWith(".md"));

/** Where a package is that npm would install. */
function installed(name) {
  for (const dir of [sdk, "kernel", "compiler"]) {
    const at = path.resolve(repository, dir, "node_modules", name);
    if (fs.existsSync(at)) return at;
  }
  throw new Error(`no ${name} in the repository's node_modules`);
}

function run(command, cwd, env = {}) {
  const r = spawnSync("bash", ["-c", `${command} 2>&1`], {
    cwd,
    encoding: "utf8",
    maxBuffer: 1 << 28,
    // (Nothing is to be downloaded, whatever a page says.)
    env: { ...process.env, npm_config_offline: "true", ...env },
  });
  // (npm says which script it runs.)
  const output = plain(r.stdout)
    .replace(/^npm notice .*\n/gm, "")
    .replace(/^\n> .*\n> .*\n\n/, "");
  return { status: r.status, output };
}

function link(target, at) {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.rmSync(at, { recursive: true, force: true });
  fs.symlinkSync(target, at);
}

/** A page's folder, with the SDK in its node_modules, where node finds it from every folder in it. */
function folder() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "handbook-"));
  const at = path.join(dir, "node_modules/tsos-driver");
  fs.mkdirSync(at, { recursive: true });
  const { files, dependencies } = JSON.parse(
    fs.readFileSync(path.join(sdk, "package.json"), "utf8"),
  );
  for (const f of ["package.json", ...files])
    if (fs.existsSync(path.join(sdk, f)))
      fs.cpSync(path.join(sdk, f), path.join(at, f), { recursive: true });
  for (const d of Object.keys(dependencies))
    link(installed(d), path.join(dir, "node_modules", d));
  link(
    "../tsos-driver/dist/cli.js",
    path.join(dir, "node_modules/.bin/tsos-driver"),
  );
  fs.chmodSync(path.join(at, "dist/cli.js"), 0o755);
  return dir;
}

function blocks(text) {
  const out = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = /^```(\w+) ?(.*)$/.exec(lines[i]);
    if (m === null) continue;
    const from = i + 1;
    while (lines[++i] !== "```")
      if (i >= lines.length)
        throw new Error(`line ${from}: \`\`\` isn't closed`);
    out.push({
      line: from,
      language: m[1],
      what: m[2],
      text: `${lines.slice(from, i).join("\n")}\n`,
    });
  }
  return out;
}

/**
 * What `text`, as a page has it, matches. Numbers may be others (sizes,
 * addresses, a device's place), but in errors, which say the line; and so may
 * what a file hashes to, but not what a driver worked out. "..." is any lines.
 */
function pattern(text) {
  const quoted = (l) => l.trimEnd().replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
  const line = (l) => {
    if (l === "...") return "(?:.*\\n)*?";
    if (/^\S+:\d+:\d+: error: /.test(l) || /: .*\b[0-9a-f]{64}$/.test(l))
      return `${quoted(l)} *\\n`;
    const any = quoted(l).replace(/^Sha256=.*|0x[0-9a-f]+|\d+/g, (m) =>
      m.startsWith("Sha")
        ? "Sha256=[0-9a-f]{64}"
        : m.startsWith("0x")
          ? "0x[0-9a-f]+"
          : "\\d+",
    );
    return `${any} *\\n`;
  };
  return new RegExp(`^${text.split("\n").slice(0, -1).map(line).join("")}$`);
}
const plain = (s) => s.replace(/\x1b\[[\d;?]*[A-Za-z]/g, "").replace(/\r/g, "");

const merge = (a, b) =>
  typeof a === "object" && typeof b === "object" && a && b && !Array.isArray(b)
    ? Object.fromEntries(
        [...new Set([...Object.keys(a), ...Object.keys(b)])].map((k) => [
          k,
          k in b ? merge(a[k], b[k]) : a[k],
        ]),
      )
    : b;

/** A driver of the pieces of code a page has besides its drivers. */
function fragments(pieces) {
  const imports = [];
  const bodies = pieces.map((p) => {
    const [, first, rest] = /^((?:import .*\n)*)([^]*)$/.exec(p.text);
    imports.push(first);
    return `  // line ${p.line}\n  {\n${rest}  }\n`;
  });
  const all = bodies.join("");
  const used = exportsOf(path.join(sdk, "api/1.d.ts")).filter(
    ({ name }) =>
      name !== "defineDriver" &&
      new RegExp(`(?<![.\\w])${name}\\b`).test(all) &&
      !imports.join("").includes(name),
  );
  const names = used.map((e) => (e.type ? `type ${e.name}` : e.name));
  return `import { ${["defineDriver", ...names].join(", ")} } from "tsos:driver";
${imports.join("")}
defineDriver({
  name: "pieces",
  title: "Pieces",
  manufacturer: "Nobody",
  class: "System",
  matches: [{ vendor: 0x1234, device: 0x11e8 }],
  async start(dev) {
  const regs = dev.bar(0);
${all}  return {};
  },
});
`;
}

let failures = 0;
let skipped = 0;
function check(page) {
  const all = blocks(fs.readFileSync(path.join(here, page), "utf8"));
  const dir = folder();
  let ok = true;
  const fail = (b, why) => {
    ok = false;
    failures++;
    console.error(`${page}:${b.line}: ${why.trimEnd()}`);
  };
  const example = (f) =>
    fs.readFileSync(path.join(sdk, "examples/edu", f), "utf8");
  /** A driver's folder, as the first page has it made. */
  const project = (name) => {
    const at = path.join(dir, name);
    if (fs.existsSync(at)) return;
    const made = run(`npx --no-install tsos-driver new ${name}`, dir);
    if (made.status !== 0 && !fs.existsSync(at)) {
      // (An SDK that has no `new` yet.)
      fs.mkdirSync(path.join(at, "src"), { recursive: true });
      const json = { ...JSON.parse(example("package.json")), name };
      fs.writeFileSync(path.join(at, "package.json"), JSON.stringify(json));
      fs.writeFileSync(
        path.join(at, "tsconfig.json"),
        example("tsconfig.json"),
      );
    }
    link("../node_modules", path.join(at, "node_modules"));
  };

  const files = new Map();
  const pieces = [];
  for (const b of all) {
    if (b.language === "ts" && b.what === "") pieces.push(b);
    else if (b.language === "ts")
      files.set(b.what, (files.get(b.what) ?? "") + b.text);
  }
  if (pieces.length) files.set("pieces/src/main.ts", fragments(pieces));

  const write = () => {
    for (const [f, text] of files) {
      project(f.split("/")[0]);
      fs.writeFileSync(path.join(dir, f), text);
    }
    files.clear();
    for (const b of all)
      if (b.language === "json" && b.what.endsWith("package.json")) {
        project(b.what.split("/")[0]);
        const at = path.join(dir, b.what);
        const had = JSON.parse(fs.readFileSync(at, "utf8"));
        const now = merge(had, JSON.parse(b.text));
        fs.writeFileSync(at, JSON.stringify(now, null, 2));
      }
  };

  const built = new Set();
  let cwd = dir;
  const written = new Set([...files.keys()].map((f) => f.split("/")[0]));
  // (A page that has its folder made by a command writes into it after that.)
  if (!all.some((b) => b.language === "console" && / new /.test(b.text)))
    write();
  for (const b of all) {
    if (b.language === "ini") {
      const at = path.join(dir, b.what);
      const got = fs.existsSync(at) ? fs.readFileSync(at, "utf8") : "nothing\n";
      if (!pattern(b.text).test(got)) fail(b, `${b.what} is\n${got}`);
    }
    if (b.language !== "console") continue;
    if (/^image\b/.test(b.what) && image === undefined) {
      skipped++;
      continue;
    }
    const [, from, to] = /with (.*) => (.*)$/.exec(b.what) ?? [];
    if (from !== undefined) write();
    const main = path.join(cwd, "src/main.ts");
    const whole = from === undefined ? "" : fs.readFileSync(main, "utf8");
    if (from !== undefined) {
      if (!whole.includes(from)) fail(b, `the driver has no ${from}`);
      fs.writeFileSync(main, whole.replace(from, to));
    }
    const steps = b.text.split(/^(?=\$ )/m);
    steps.forEach((step, i) => {
      const [, command, expected] = /^\$ (.*)\n([^]*)$/.exec(step) ?? [];
      if (command === undefined)
        return fail(b, "it doesn't begin with a command");
      const install = /^npm install ?(.*)$/.exec(command);
      if (install !== null) {
        for (const name of install[1].split(" ").filter(Boolean))
          if (!fs.existsSync(path.join(dir, "node_modules", name)))
            link(installed(name), path.join(dir, "node_modules", name));
        return;
      }
      const cd = /^cd (.*)$/.exec(command);
      if (cd !== null) {
        cwd = path.join(dir, cd[1]);
        if (!fs.existsSync(cwd)) fail(b, `there's no folder ${cd[1]}`);
        return;
      }
      if (/tsos-driver new /.test(command)) {
        const r = run(command, cwd);
        if (r.status !== 0 || !pattern(expected).test(r.output))
          return fail(b, `${command}: ${r.status}\n${r.output}`);
        for (const n of fs.readdirSync(dir))
          if (
            n !== "node_modules" &&
            !fs.existsSync(path.join(dir, n, "node_modules"))
          )
            link("../node_modules", path.join(dir, n, "node_modules"));
        return;
      }
      write();
      const r = run(command, cwd, image ? { TSOS_IMAGE: image } : {});
      if (r.status === 0 && /run build|tsos-driver build/.test(command))
        built.add(path.basename(cwd));
      const good = !(/\bfails\b/.test(b.what) && i === steps.length - 1);
      if ((r.status === 0) !== good)
        return fail(b, `${command}: exit ${r.status}\n${r.output}`);
      if (!pattern(expected).test(r.output))
        fail(b, `${command}: what it printed is\n${r.output}`);
    });
    if (from !== undefined) fs.writeFileSync(main, whole);
  }
  write();
  for (const name of written) {
    if (built.has(name)) continue;
    const r = run("npx --no-install tsos-driver build", path.join(dir, name));
    if (r.status !== 0) {
      ok = false;
      failures++;
      console.error(`${page}: ${name}:\n${r.output}`);
    }
  }
  for (const m of fs
    .readFileSync(path.join(here, page), "utf8")
    .matchAll(/\]\((?!https?:)([^)#]*)(?:#([^)]*))?\)/g)) {
    const to = path.join(here, m[1] || page);
    if (!fs.existsSync(to)) fail({ line: "link" }, `there's no ${m[1]}`);
    else if (m[2] !== undefined && !anchors(to).has(m[2]))
      fail({ line: "link" }, `${m[1]} has no #${m[2]}`);
  }
  if (ok && !process.env.KEEP) fs.rmSync(dir, { recursive: true });
  console.log(
    `${page}: ${ok ? "right" + (process.env.KEEP ? ` (${dir})` : "") : `wrong (${dir})`}`,
  );
}

/** The names a page's headings have in links, as GitHub makes them. */
function anchors(file) {
  const out = new Set();
  for (const m of fs.readFileSync(file, "utf8").matchAll(/^#+ (.*)$/gm))
    out.add(
      m[1]
        .toLowerCase()
        .replace(/[^\w\- ]/g, "")
        .replaceAll(" ", "-"),
    );
  return out;
}

const made = spawnSync(
  process.execPath,
  [path.join(here, "reference.mjs"), "--check"],
  { stdio: "inherit" },
);
if (made.status !== 0) failures++;
if (!fs.existsSync(path.join(sdk, "dist/cli.js"))) {
  const r = spawnSync(process.execPath, ["build.mjs"], {
    cwd: sdk,
    stdio: "inherit",
  });
  if (r.status !== 0) process.exit(1);
}
for (const p of pages) check(p);
if (skipped)
  console.log(`${skipped} blocks need a system to start: --image FILE`);
process.exit(failures ? 1 : 0);
