// Makes src/gfx/xe2/state/packets.ts: how the commands and states that we
// give an Xe2 GPU are laid out, from Mesa's description of them (genxml's
// xe2.xml, and those it imports: gen125.xml and so on). With --check, says
// whether what's there is what it would make.
//
//   node tools/genxml.mjs [--check] [MESA]     (from kernel/)
//
// MESA: its sources; by default those of the ports. What's taken is in WANTED:
// what isn't named there isn't made.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import prettier from "prettier";

const WANTED = `
  MI_BATCH_BUFFER_END MI_FLUSH_DW MI_STORE_REGISTER_MEM
  PIPE_CONTROL XY_BLOCK_COPY_BLT
  STATE_BASE_ADDRESS STATE_SYSTEM_MEM_FENCE_ADDRESS
  3DSTATE_3D_MODE 3DSTATE_AA_LINE_PARAMETERS 3DSTATE_BINDING_TABLE_POINTERS_DS
  3DSTATE_BINDING_TABLE_POOL_ALLOC
  3DSTATE_BINDING_TABLE_POINTERS_GS 3DSTATE_BINDING_TABLE_POINTERS_HS
  3DSTATE_BINDING_TABLE_POINTERS_PS 3DSTATE_BINDING_TABLE_POINTERS_VS
  3DSTATE_BLEND_STATE_POINTERS 3DSTATE_CC_STATE_POINTERS 3DSTATE_CLIP
  3DSTATE_CONSTANT_ALL
  3DSTATE_DEPTH_BOUNDS 3DSTATE_DEPTH_BUFFER 3DSTATE_DRAWING_RECTANGLE_FAST
  3DSTATE_DS 3DSTATE_GS 3DSTATE_HIER_DEPTH_BUFFER 3DSTATE_HS
  3DSTATE_INDEX_BUFFER 3DSTATE_LINE_STIPPLE 3DSTATE_MESH_CONTROL
  3DSTATE_MULTISAMPLE 3DSTATE_POLY_STIPPLE_OFFSET
  3DSTATE_PRIMITIVE_REPLICATION 3DSTATE_PS 3DSTATE_PS_BLEND 3DSTATE_PS_EXTRA
  3DSTATE_PUSH_CONSTANT_ALLOC_DS 3DSTATE_PUSH_CONSTANT_ALLOC_GS
  3DSTATE_PUSH_CONSTANT_ALLOC_HS 3DSTATE_PUSH_CONSTANT_ALLOC_VS
  3DSTATE_RASTER 3DSTATE_SAMPLER_STATE_POINTERS_PS
  3DSTATE_SAMPLER_STATE_POINTERS_VS 3DSTATE_SAMPLE_MASK 3DSTATE_SAMPLE_PATTERN
  3DSTATE_SBE 3DSTATE_SBE_SWIZ 3DSTATE_SCISSOR_STATE_POINTERS 3DSTATE_SF
  3DSTATE_STENCIL_BUFFER 3DSTATE_STREAMOUT 3DSTATE_TASK_CONTROL 3DSTATE_TE
  3DSTATE_URB_ALLOC_DS 3DSTATE_URB_ALLOC_GS 3DSTATE_URB_ALLOC_HS
  3DSTATE_URB_ALLOC_VS 3DSTATE_VERTEX_BUFFERS 3DSTATE_VERTEX_ELEMENTS
  3DSTATE_VF 3DSTATE_VFG 3DSTATE_VF_INSTANCING 3DSTATE_VF_SGVS
  3DSTATE_VF_SGVS_2 3DSTATE_VF_STATISTICS 3DSTATE_VF_TOPOLOGY
  3DSTATE_VIEWPORT_STATE_POINTERS_CC 3DSTATE_VIEWPORT_STATE_POINTERS_SF_CLIP
  3DSTATE_VS 3DSTATE_WM 3DSTATE_WM_CHROMAKEY 3DSTATE_WM_DEPTH_STENCIL
  3DSTATE_WM_HZ_OP 3DPRIMITIVE_EXTENDED
  BLEND_STATE BLEND_STATE_ENTRY CC_VIEWPORT COLOR_CALC_STATE
  RENDER_SURFACE_STATE SAMPLER_STATE SCISSOR_RECT SF_CLIP_VIEWPORT
  VERTEX_BUFFER_STATE VERTEX_ELEMENT_STATE
`
  .trim()
  .split(/\s+/);

const kernel = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const mesa =
  args.find((a) => !a.startsWith("--")) ??
  join(kernel, "../ports/sources/mesa");
if (!existsSync(join(mesa, "src/intel/genxml"))) {
  console.error(`genxml: Mesa's sources aren't in ${mesa}`);
  process.exit(2);
}

// ---------------------------------------------------------------- reading

/** An XML file's elements: { tag, attributes, children }. Genxml has no text and nothing fancy. */
function parse(text) {
  const root = { tag: "", attributes: {}, children: [] };
  const open = [root];
  const plain = text.replace(/<!--[\s\S]*?-->/g, "").replace(/<\?.*?\?>/g, "");
  for (const [, end, tag, more, single] of plain.matchAll(
    /<(\/?)(\w+)((?:\s+\w+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g,
  )) {
    if (end) {
      if (open.pop().tag !== tag) throw new Error(`</${tag}> closes nothing`);
      continue;
    }
    const attributes = {};
    for (const [, name, a, b] of more.matchAll(
      /(\w+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g,
    ))
      attributes[name] = (a ?? b)
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, "&");
    const element = { tag, attributes, children: [] };
    open.at(-1).children.push(element);
    if (!single) open.push(element);
  }
  if (open.length !== 1) throw new Error(`<${open.at(-1).tag}> isn't closed`);
  return root.children[0];
}
/** A file's items by tag and name, with those it imports that it hasn't itself. */
function itemsOf(file) {
  const all = new Map();
  const { children } = parse(
    readFileSync(join(mesa, "src/intel/genxml", file), "utf8"),
  );
  for (const c of children)
    if (c.tag === "import") {
      const without = new Set(c.children.map((x) => x.attributes.name));
      for (const [key, item] of itemsOf(c.attributes.name))
        if (!without.has(item.attributes.name) && !all.has(key))
          all.set(key, item);
    }
  for (const c of children)
    if (c.tag !== "import") all.set(`${c.tag} ${c.attributes.name}`, c);
  return all;
}

const items = itemsOf("xe2.xml");
const find = (name, ...tags) =>
  tags.map((t) => items.get(`${t} ${name}`)).find((x) => x !== undefined);

/** A name as Mesa's C has it. */
const safe = (name) => {
  const s = name.replace(/[ /[\]()\-:.,=>#&*'"+\\]+/g, "");
  return /^[a-z]/i.test(s) ? s : `_${s}`;
};

// ---------------------------------------------------------------- layouts

/** Enums that fields have, as they're needed: by name. */
const enums = new Map();
const valuesOf = (element) =>
  Object.fromEntries(
    element.children
      // (Some are there, but nobody may use them.)
      .filter((v) => v.tag === "value" && v.attributes.dont_use === undefined)
      .map((v) => [v.attributes.name, Number(v.attributes.value)]),
  );

/** All fields of an item, those of groups and structures in it as their own: [name, first bit, last bit, kind, more]. */
function fieldsOf(element, base = 0, prefix = "", suffix = "") {
  const out = [];
  for (const c of element.children) {
    const a = c.attributes;
    if (c.tag === "group") {
      const n = Number(a.count);
      // (0: as many as there are, which are structures of their own.)
      for (let i = 0; i < n; i++)
        out.push(
          ...fieldsOf(
            c,
            base +
              Number(a.dword) * 32 +
              Number(a.offset_bits ?? 0) +
              i * Number(a.size),
            prefix,
            `${suffix}${i}`,
          ),
        );
      continue;
    }
    if (c.tag !== "field") continue;
    const [last, first] = a.bits
      .split(":")
      .map((b) => base + Number(a.dword) * 32 + Number(b));
    const name = `${prefix}${safe(a.name)}${suffix}`;
    const inside = find(a.type, "struct");
    if (inside !== undefined) {
      out.push(...fieldsOf(inside, first, name));
      continue;
    }
    const field = { name, first, last, kind: a.type, scale: 0, values: null };
    const fixed = /^([us])\d+\.(\d+)$/.exec(a.type);
    if (fixed !== null) {
      field.kind = fixed[1] === "u" ? "ufixed" : "sfixed";
      field.scale = Number(fixed[2]);
    }
    const named = find(a.type, "enum");
    if (named !== undefined) {
      field.kind = "uint";
      enums.set(a.type, valuesOf(named));
      field.values = a.type;
    } else if (c.children.length > 0) field.values = valuesOf(c);
    if (
      !/^(uint|int|bool|float|address|offset|ufixed|sfixed|mbo|mbz)$/.test(
        field.kind,
      )
    )
      throw new Error(`${name} is of a type nobody knows: ${a.type}`);
    if (a.default !== undefined) field.default = Number(a.default);
    // (Or its 0 is a value that nobody may use.)
    const unwanted = [c, ...(named === undefined ? [] : [named])].some((e) =>
      e.children.some(
        (v) =>
          v.attributes.dont_use !== undefined &&
          Number(v.attributes.value) === 0,
      ),
    );
    if (a.nonzero === "true" || unwanted) field.nonzero = true;
    out.push(field);
  }
  return out;
}

const KINDS = {
  uint: "UINT",
  int: "INT",
  bool: "BOOL",
  float: "FLOAT",
  address: "ADDRESS",
  offset: "ADDRESS",
  ufixed: "UFIXED",
  sfixed: "SFIXED",
};
const nameOfEnum = (name) => `ENUM_${safe(name).replace(/^_/, "")}`;
const nameOf = (name) => (/^\d/.test(name) ? `_${name}` : name);

const out = [];
for (const name of WANTED) {
  const element = find(name, "instruction", "struct", "register");
  if (element === undefined) throw new Error(`there's no ${name}`);
  const fields = fieldsOf(element);
  const { length, bias, num } = element.attributes;
  // (One that isn't always as long has its fixed part first, and then
  // structures that are packed by themselves.)
  const dwords =
    length !== undefined
      ? Number(length)
      : Math.floor(Math.max(...fields.map((f) => f.last)) / 32) + 1;
  const first = new Array(dwords).fill(0);
  const lines = [];
  const seen = new Set();
  for (const f of fields) {
    const put = (value) => {
      for (let b = f.first; b <= f.last; b++)
        if ((value / 2 ** (b - f.first)) & 1)
          first[b >> 5] = (first[b >> 5] | (1 << (b & 31))) >>> 0;
    };
    if (f.kind === "mbo") put(2 ** (f.last - f.first + 1) - 1);
    if (f.kind === "mbo" || f.kind === "mbz") continue;
    if (seen.has(f.name)) throw new Error(`${name} has two of ${f.name}`);
    seen.add(f.name);
    // What a command is isn't anybody's to say.
    if (f.default !== undefined) {
      put(f.default);
      if (f.name !== "DWordLength") continue;
    }
    const more = [];
    if (f.values !== null)
      more.push(
        typeof f.values === "string"
          ? nameOfEnum(f.values)
          : JSON.stringify(f.values),
      );
    if (f.scale !== 0 || more.length > 0 || f.nonzero) more.unshift(f.scale);
    if (f.nonzero) {
      if (more.length === 1) more.push("null");
      more.push("true");
    }
    lines.push(
      `${f.name}: [${[f.first, f.last, KINDS[f.kind], ...more].join(", ")}]`,
    );
  }
  const what = [`name: ${JSON.stringify(name)}`];
  if (bias !== undefined && length === undefined)
    what.push(`bias: ${Number(bias)}`);
  if (num !== undefined) what.push(`register: ${num}`);
  out.push(
    `export const ${nameOf(name)} = {
      ${what.join(", ")},
      first: [${first.map((w) => (w === 0 ? "0" : `0x${w.toString(16)}`)).join(", ")}],
      fields: { ${lines.join(",\n")} },
    } as const;`,
  );
}

const version = readFileSync(join(mesa, "VERSION"), "utf8").trim();
const text = await prettier.format(
  `// Made by tools/genxml.mjs of Mesa ${version}'s src/intel/genxml/xe2.xml, which is
  // Copyright © 2016-2026 Intel Corporation, under the MIT license (../NOTICES.md).
  // Not to be changed by hand.
  //
  // How commands and states are laid out: \`first\` is their words with nothing
  // given (what a command is, and what must be ones), and each field is its
  // first and last bit, what kind of number it takes, that one's bits after the
  // point, its values that have names, and whether it can't be 0. Fields of
  // groups have their number after their name. pack.ts makes words of them.
  import { ADDRESS, BOOL, FLOAT, INT, SFIXED, UFIXED, UINT } from "./kinds";

  ${[...enums]
    .map(
      ([name, values]) =>
        `const ${nameOfEnum(name)} = ${JSON.stringify(values)} as const;`,
    )
    .join("\n")}

  ${out.join("\n")}
  `,
  { parser: "typescript" },
);
const path = join(kernel, "src/gfx/xe2/state/packets.ts");
if (args.includes("--check")) {
  const same = existsSync(path) && readFileSync(path, "utf8") === text;
  console.log(
    `packets.ts is ${same ? "as it's made" : "another than it's made"}`,
  );
  process.exit(same ? 0 : 1);
}
writeFileSync(path, text);
console.log(`packets.ts: ${WANTED.length} layouts, ${text.length} bytes`);
