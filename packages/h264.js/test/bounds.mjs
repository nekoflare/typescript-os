// Makes a build of the decoder that sees every index: a typed array's
// element that isn't there is an exception, not undefined.
//
//   node test/bounds.mjs [FROM]     FROM: the build it's made of (H264_DIST,
//                                   or dist/); into tmp/bounds/
//   H264_DIST=../tmp/bounds node test/run.mjs
//   H264_DIST=../tmp/bounds node test/damage.mjs
//
// Every a[i] becomes a[$at(a, i)]. The parser is the compiler's (of this
// repository), so this isn't a part of `npm test`.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const { parseSync } = createRequire(
  join(here, "../../../compiler/package.json"),
)("oxc-parser");
const from = resolve(
  here,
  process.argv[2] ?? process.env.H264_DIST ?? "../dist",
);
const to = join(here, "../tmp/bounds");

const AT = `
function $at(a, i) {
  if (ArrayBuffer.isView(a) && !(i >= 0 && i < a.length && Number.isInteger(i)))
    throw new Error("index " + i + " of " + a.length);
  return i;
}
`;

/** Whether evaluating it twice is as once. */
const plain = (n) =>
  n.type === "Identifier" ||
  n.type === "ThisExpression" ||
  n.type === "Literal" ||
  (n.type === "MemberExpression" &&
    plain(n.object) &&
    (!n.computed || plain(n.property)));

let seen = 0;
let left = 0;
for (const name of readdirSync(from, { recursive: true })) {
  if (!name.endsWith(".js")) continue;
  const text = readFileSync(join(from, name), "utf8");
  const edits = [];
  const walk = (n) => {
    if (Array.isArray(n)) return n.forEach(walk);
    if (n === null || typeof n !== "object") return;
    if (n.type === "MemberExpression" && n.computed) {
      if (plain(n.object)) {
        const object = text.slice(n.object.start, n.object.end);
        edits.push(
          [n.property.start, `$at(${object}, `],
          [n.property.end, ")"],
        );
        seen++;
      } else left++;
    }
    for (const key in n) if (key !== "parent") walk(n[key]);
  };
  walk(parseSync(name, text).program);
  // From the end, so that places stay; at one place, what's opened last
  // stands innermost.
  let out = text;
  edits
    .map((e, i) => [...e, i])
    .sort((a, b) => b[0] - a[0] || b[2] - a[2])
    .forEach(([at, s]) => (out = out.slice(0, at) + s + out.slice(at)));
  const file = join(to, name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, out.replace(/\n\/\/# sourceMappingURL.*/, "") + AT);
}
console.log(
  `${to}: ${seen} indices are looked at${left ? `, ${left} aren't` : ""}`,
);
