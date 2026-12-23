// Makes src/samples16/ of src/samples/: the same code for planes of 16-bit
// samples. Every "Uint8Array" becomes "Uint16Array" (context.ts says what
// that asks of the files there), and nothing else.
//   node scripts/samples16.mjs [--check]
// --check only says whether they're as they should be.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const src = path.join(path.dirname(fileURLToPath(import.meta.url)), "../src");
const check = process.argv.includes("--check");
const files = fs.readdirSync(`${src}/samples`).filter((f) => f.endsWith(".ts"));
let stale = 0;
fs.mkdirSync(`${src}/samples16`, { recursive: true });
for (const f of files) {
  const text = `// Made from ../samples/${f} by scripts/samples16.mjs: change that instead.\n${fs
    .readFileSync(`${src}/samples/${f}`, "utf8")
    .replaceAll("Uint8Array", "Uint16Array")}`;
  const to = `${src}/samples16/${f}`;
  if (fs.existsSync(to) && fs.readFileSync(to, "utf8") === text) continue;
  stale++;
  if (check) console.log(`${to} isn't what ../samples/${f} makes`);
  else {
    // (Whole, by a rename: other processes may be reading it.)
    fs.writeFileSync(`${to}.${process.pid}.tmp`, text);
    fs.renameSync(`${to}.${process.pid}.tmp`, to);
  }
}
for (const f of fs.readdirSync(`${src}/samples16`)) {
  if (!f.endsWith(".ts") || files.includes(f)) continue;
  stale++;
  if (check) console.log(`${f} has no source any more`);
  else fs.rmSync(`${src}/samples16/${f}`);
}
if (check && stale) process.exit(1);
