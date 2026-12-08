// disassembleMapped() and compileMapped(): which bytes each statement is.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  compile,
  compileMapped,
  disassemble,
  disassembleMapped,
} from "../dist/index.js";
import { tableBytes } from "./aml.js";

const hex = (b) => Buffer.from(b).toString("hex");

const SOURCE = `DefinitionBlock ("", "DSDT", 2, "TEST", "TABLE", 1)
{
    Name (_S5_, Package (0x04) {0x07, 0x07, Zero, Zero})
    Name (BOOT, Zero)
    Method (\\A) { Return (\\B (1, 2)) }
    Method (\\B, 2) { Return (Arg0) }
    Scope (_SB)
    {
        Device (BAT0)
        {
            Name (_HID, EisaId ("PNP0C0A"))
            Method (_STA, 0, NotSerialized)
            {
                Local1 = 0
                Store (0x2A, BOOT)
                If (BOOT) { Return (0x0F) }
                ElseIf (Local1) { Return (1) }
                Else
                {
                    Local0 = 3
                    Return (Local0)
                }
            }
            Name (_CRS, ResourceTemplate ()
            {
                IO (Decode16, 0x62, 0x62, 0x00, 0x01)
                IO (Decode16, 0x66, 0x66, 0x00, 0x01)
            })
        }
    }
}
`;

/** The smallest span with line `n` (0-based) in it. */
function at(spans, n) {
  let best = null;
  for (const s of spans)
    if (s.first <= n && n < s.last)
      if (best === null || s.last - s.first < best.last - best.first) best = s;
  return best;
}

/** The outermost spans past the header: the bytes from 36 on, each once. */
function tiles(spans, length) {
  const sorted = [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
  let pc = 36;
  for (const s of sorted) {
    if (s.start < 36 || s.end <= pc) continue;
    assert.equal(s.start, pc, "spans overlap or leave a gap");
    pc = s.end;
  }
  assert.equal(pc, length);
}

const line = (text, s) => text.split("\n").findIndex((l) => l.includes(s));

for (const [what, mapped] of [
  [
    "disassembleMapped",
    () => {
      const table = compile(SOURCE);
      const { text, spans } = disassembleMapped(table);
      assert.equal(text, disassemble(table));
      return { table, text, spans };
    },
  ],
  [
    "compileMapped",
    () => {
      const { table, spans } = compileMapped(SOURCE);
      assert.equal(hex(table), hex(compile(SOURCE)));
      return { table, text: SOURCE, spans };
    },
  ],
]) {
  test(`${what}: a statement's bytes`, () => {
    const { table, text, spans } = mapped();
    const bytes = (s) => hex(table.subarray(s.start, s.end));
    assert.equal(
      bytes(at(spans, line(text, "Name (_S5_"))),
      "085f53355f1208040a070a070000",
    );
    assert.equal(
      bytes(at(spans, line(text, "Store (0x2A, BOOT)"))),
      "700a2a424f4f54",
    );
    const header = spans.find((s) => s.start === 0);
    assert.deepEqual(header, { start: 0, end: 36, first: 0, last: 2 });
  });

  test(`${what}: a block, from its line to its brace`, () => {
    const { table, text, spans } = mapped();
    const lines = text.split("\n");
    const n = line(text, "Device (BAT0)");
    const s = at(spans, n);
    assert.equal(s.first, n);
    assert.equal(lines[s.last - 1].trim(), "}");
    assert.equal(lines[s.last - 1].indexOf("}"), lines[n].indexOf("D"));
    assert.equal(hex(table.subarray(s.start, s.start + 2)), "5b82");
    // Its length is its PkgLength's (two bytes).
    assert.equal(table[s.start + 2] >> 6, 1);
    const length = (table[s.start + 2] & 0x0f) | (table[s.start + 3] << 4);
    assert.equal(s.end - s.start, 2 + length);
    // A ResourceTemplate's lines are its Name's.
    const io = lines.findLastIndex((l) => l.includes("IO (Decode16"));
    const crs = at(spans, io);
    assert.equal(lines[crs.first].trim().slice(0, 11), "Name (_CRS,");
    assert.equal(lines[crs.last - 1].trim(), "})");
  });

  test(`${what}: a call before its method, once`, () => {
    const { text, spans } = mapped();
    const n =
      line(text, "B___ (One") >= 0
        ? line(text, "B___ (One")
        : line(text, "\\B (1, 2)");
    const s = at(spans, n);
    assert.equal(
      spans.filter(
        (x) => x.start === s.start && x.end === s.end && x.first === s.first,
      ).length,
      1,
    );
    assert.equal(s.end - s.start, 8);
  });

  test(`${what}: the table's bytes, each once`, () => {
    const { table, spans } = mapped();
    tiles(spans, table.length);
  });
}

test("compileMapped: If, ElseIf and Else", () => {
  const { table, spans } = compileMapped(SOURCE);
  const n = line(SOURCE, "If (BOOT)");
  // Its Return is on its line too.
  const If = spans.find((x) => x.first === n && table[x.start] === 0xa0);
  assert.equal(hex(table.subarray(If.start, If.end)), "a008424f4f54a40a0f");
  const m = line(SOURCE, "ElseIf");
  const elseIf = spans.find((x) => x.first === m && table[x.start] === 0xa1);
  assert.equal(elseIf.start, If.end);
  assert.equal(table[elseIf.start], 0xa1);
  assert.equal(elseIf.last, line(SOURCE, "                }") + 1);
  const Else = at(
    spans,
    SOURCE.split("\n").findIndex((l) => l.trim() === "Else"),
  );
  assert.equal(hex(table.subarray(Else.start, Else.end)), "a107700a0360a460");
  assert.equal(Else.end, elseIf.end);
});

test("disassembleMapped: skipped bytes are the comments' span", () => {
  // Name (ABCD, Zero), then a Name of a name that isn't one.
  const body = [0x08, 0x41, 0x42, 0x43, 0x44, 0x00, 0x08, 0x31, 0x32];
  const table = tableBytes("SSDT", 2, body);
  const { text, spans } = disassembleMapped(table);
  assert.equal(text, disassemble(table));
  const lines = text.split("\n");
  const skipped = at(spans, line(text, "bytes skipped"));
  assert.deepEqual([skipped.start, skipped.end], [42, 45]);
  assert.equal(skipped.last - skipped.first, 2);
  assert.match(lines[skipped.first + 1], /0x08 0x31 0x32/);
  tiles(spans, table.length);
});

/** The text of a term's span on its line. */
const termText = (text, x) => {
  const lines = text.split("\n");
  if (x.last - x.first === 1)
    return lines[x.first].slice(x.column, x.endColumn);
  return lines[x.first].slice(x.column);
};

for (const [what, mapped] of [
  [
    "disassembleMapped",
    () => {
      const table = compile(SOURCE);
      return { table, ...disassembleMapped(table) };
    },
  ],
  ["compileMapped", () => ({ text: SOURCE, ...compileMapped(SOURCE) })],
]) {
  test(`${what}: terms' bytes and columns`, () => {
    const { table, text, terms } = mapped();
    const n = line(text, "Store (0x2A, BOOT)");
    const on = terms
      .filter((x) => x.first === n)
      .map((x) => [termText(text, x), hex(table.subarray(x.start, x.end))]);
    assert.deepEqual(on, [
      ["Store (0x2A, BOOT)", "700a2a424f4f54"],
      ["0x2A", "0a2a"],
      ["BOOT", "424f4f54"],
    ]);
    // Names declared are terms too.
    const s5 = terms.find((x) => termText(text, x) === "_S5_");
    assert.equal(hex(table.subarray(s5.start, s5.end)), "5f53355f");
    // A term on several lines.
    const rt = terms.find((x) =>
      termText(text, x).startsWith("ResourceTemplate"),
    );
    assert.ok(rt.last - rt.first > 1);
    assert.equal(table[rt.start], 0x11);
    // Every term is in a statement's span.
    const { spans } = mapped();
    for (const x of terms)
      assert.ok(
        spans.some(
          (s) =>
            s.start <= x.start &&
            x.end <= s.end &&
            s.first <= x.first &&
            x.last <= s.last,
        ),
      );
  });
}

test("compileMapped: ASL 2.0's operators' terms", () => {
  const source = SOURCE.replace(
    "Local1 = 0",
    "Local1 = 0\n                Local0 = (Local1 + 2) * BOOT",
  );
  const { table, terms } = compileMapped(source);
  const n = line(source, "Local0 = (Local1");
  const on = terms
    .filter((x) => x.first === n)
    .map((x) => [termText(source, x), hex(table.subarray(x.start, x.end))]);
  assert.deepEqual(on, [
    ["Local0 = (Local1 + 2) * BOOT", "7772610a0200424f4f5460"],
    ["Local1 + 2", "72610a0200"],
    ["Local1", "61"],
    ["2", "0a02"],
    ["BOOT", "424f4f54"],
    ["Local0", "60"],
  ]);
});

test("compileMapped: a Switch's Cases and Default, and Externals", () => {
  const source = `DefinitionBlock ("", "SSDT", 2, "TEST", "TABLE", 1)
{
    External (\\_SB.FOO, MethodObj)
    External (\\_SB.BAR, MethodObj)
    External (\\_SB.VAL, IntObj)
    Method (TEST, 1, Serialized)
    {
        Switch (ToInteger (Arg0))
        {
            Case (1)
            {
                \\_SB.FOO (2)
            }
            Default
            {
                Return (\\_SB.VAL)
            }
        }
    }
}
`;
  const { table, spans, terms } = compileMapped(source);
  const bytes = (s) => hex(table.subarray(s.start, s.end));
  const of = (s) => spans.filter((x) => x.first === line(source, s));
  // The Externals' entries in the If (Zero) of them; BAR's, never called, isn't there.
  const foo = of("External (\\_SB.FOO");
  assert.equal(foo.length, 1);
  assert.equal(bytes(foo[0]), "155c2e5f53425f464f4f5f0801");
  assert.equal(of("External (\\_SB.BAR").length, 0);
  const name = terms.find((x) => termText(source, x) === "\\_SB.VAL");
  assert.equal(bytes(name), "5c2e5f53425f56414c5f");
  // A Case is its If, the Default the last Else.
  const [c] = of("Case (1)");
  assert.equal(table[c.start], 0xa0);
  assert.equal(c.last, line(source, "            }") + 1);
  const [d] = of("Default");
  assert.equal(c.end, d.start);
  assert.equal(bytes(d), "a10ca45c2e5f53425f56414c5f");
  const sw = of("Switch (")[0];
  assert.ok(sw.start < c.start && d.end < sw.end);
});

test("compileMapped: lines the preprocessor changed have no terms", () => {
  const source = SOURCE.replace(
    "Store (0x2A, BOOT)",
    "Store (ANSWER, BOOT)",
  ).replace("{\n", "{\n#define ANSWER 0x2A\n");
  const { table, spans, terms } = compileMapped(source);
  assert.equal(hex(table), hex(compile(SOURCE)));
  const n = line(source, "Store (ANSWER");
  assert.equal(
    hex(table.subarray(at(spans, n).start, at(spans, n).end)),
    "700a2a424f4f54",
  );
  assert.equal(terms.filter((x) => x.first === n).length, 0);
  assert.ok(terms.some((x) => x.first === line(source, "Name (BOOT")));
});
