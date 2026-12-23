// Makes reference.md of the interface's own declarations and what's said there
// (../api/N.d.ts), and, with --check, says whether it's still that.
//
//   node reference.mjs [--check]
//
// The sections are the file's ("// ---- network cards"). Each function,
// constant and interface has its declaration and its comment, each member a row.
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = import.meta.dirname;
const root = path.join(here, "..");
function load(name) {
  for (const dir of [root, path.join(root, "../../compiler")])
    if (fs.existsSync(path.join(dir, "node_modules", name)))
      return createRequire(path.join(dir, "package.json"))(name);
  throw new Error(`${name} isn't installed`);
}

/** What the module of a file of declarations exports, in its order. */
export function exportsOf(file) {
  const text = fs.readFileSync(file, "utf8");
  const { program, comments, errors } = load("oxc-parser").parseSync(
    file,
    text,
  );
  if (errors.length) throw new Error(`${file}: ${errors[0].message}`);
  const module = program.body.find((n) => n.type === "TSModuleDeclaration");
  const docs = comments.filter(
    (c) => c.type === "Block" && c.value.startsWith("*"),
  );
  /** The comment that ends right before `at`. */
  const doc = (at) => {
    const c = docs.findLast((d) => d.end <= at);
    if (c === undefined || text.slice(c.end, at).trim() !== "") return "";
    return c.value
      .replace(/^\*/, "")
      .replace(/\n\s*\*/g, "\n")
      .split(/\n\s*\n/)
      .map((p) => p.trim().replace(/\s*\n\s*/g, " "))
      .join("\n\n");
  };
  const sections = comments.filter(
    (c) => c.type === "Line" && /^ ---- /.test(c.value),
  );
  return module.body.body.map((n) => {
    const d = n.declaration;
    const id = d.id ?? d.declarations[0].id;
    const source = text.slice(n.start, n.end).replace(/^ {2}/gm, "");
    return {
      name: d.type === "VariableDeclaration" ? id.name : id.name,
      type: /^TS(Interface|TypeAlias)Declaration$/.test(d.type),
      doc: doc(n.start),
      section:
        sections
          .findLast((s) => s.end <= n.start)
          ?.value.replace(/^ ---- /, "") ?? "",
      source,
      members:
        d.type === "TSInterfaceDeclaration"
          ? d.body.body.map((m) => ({
              name: text.slice(m.key.start, m.key.end),
              optional: m.optional === true,
              type: text
                .slice(m.typeAnnotation.start, m.typeAnnotation.end)
                .replace(/^:\s*/, "")
                .replace(/\s+/g, " "),
              doc: doc(m.start),
            }))
          : null,
    };
  });
}

const capital = (s) => s[0].toUpperCase() + s.slice(1);
const cell = (s) => s.replace(/\n+/g, " ").replaceAll("|", "\\|");

/** What there is of ECMAScript's (../api/builtins.txt: "SINCE NAME PROPERTY..."). */
function builtins(version) {
  const file = path.join(root, "api/builtins.txt");
  if (!fs.existsSync(file)) return "";
  const rows = new Map();
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const [since, name, ...of] = line.split(" ");
    if (!/^\d+$/.test(since) || Number(since) > version) continue;
    rows.set(name, [...(rows.get(name) ?? []), ...of]);
  }
  return `
## Built-ins

What there is of ECMAScript's built-ins. \`@@iterator\` is \`Symbol.iterator\`, and so on; \`%TypedArray%\` is what the typed arrays have in common.

| | |
| --- | --- |
${[...rows].map(([name, of]) => `| \`${name}\` | ${of.map((p) => `\`${p}\``).join(" ")} |`).join("\n")}
`;
}

function page(version, file) {
  const all = exportsOf(file);
  const names = new Set(all.map((e) => e.name));
  /** A type, with links to the interfaces it names. */
  const typed = (t) => {
    const uses = [...new Set(t.match(/\b[A-Z]\w*/g) ?? [])].filter((n) =>
      names.has(n),
    );
    const links = uses.map((n) => `[${n}](#${n.toLowerCase()})`).join(", ");
    return `\`${cell(t)}\`${links ? ` (${links})` : ""}`;
  };
  let section = "";
  const out = [];
  for (const e of all) {
    if (e.section !== section) {
      section = e.section;
      out.push(`## ${capital(section)}`);
    }
    out.push(`### ${e.name}`);
    if (e.members === null)
      out.push(`\`\`\`typescript\n${e.source.replace(/^export /, "")}\n\`\`\``);
    if (e.doc) out.push(e.doc);
    if (e.members !== null)
      out.push(
        [
          "| | Type | |",
          "| --- | --- | --- |",
          ...e.members.map(
            (m) =>
              `| \`${m.name}${m.optional ? "?" : ""}\` | ${typed(m.type)} | ${cell(m.doc)} |`,
          ),
        ].join("\n"),
      );
  }
  return `<!-- Made by reference.mjs of ../api/${version}.d.ts: change that. -->

# Reference: driver interface ${version}

All there is of \`tsos:driver\`. A \`?\` after a name: it may be left out; a number in brackets is what it is then. Options with other names than these are refused.

${out.join("\n\n")}
${builtins(version)}`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const newest = Math.max(
    ...fs
      .readdirSync(path.join(root, "api"))
      .map((f) => Number(/^(\d+)\.d\.ts$/.exec(f)?.[1] ?? 0)),
  );
  const at = path.join(here, "reference.md");
  const text = page(newest, path.join(root, "api", `${newest}.d.ts`));
  if (!process.argv.includes("--check")) fs.writeFileSync(at, text);
  else if (!fs.existsSync(at) || fs.readFileSync(at, "utf8") !== text) {
    console.error(
      "reference.md isn't what the interface says: node reference.mjs",
    );
    process.exit(1);
  }
}
