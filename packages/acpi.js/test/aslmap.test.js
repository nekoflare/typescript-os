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
