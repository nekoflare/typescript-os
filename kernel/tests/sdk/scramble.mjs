// Makes a runtime that keeps things in another way than the kernel's does, for a
// test that a driver made with the driver SDK knows nothing of the usual one: in
// a copy of its sources, the numbers and orders that compiled code of the
// kernel's has built in are changed. It goes with -DJSOS_SCRAMBLE, which has the
// headers do the same to objects, handlers and coroutines (object.h,
// exception.h, coro.h).
//
//   node tests/sdk/scramble.mjs DIR    a copy of runtime/src
//
// The kernel itself runs with it (all of its C takes these from the headers), so
// a whole one can be made in a copy of the repository:
//
//   node kernel/tests/sdk/scramble.mjs COPY/kernel/runtime/src
//   make CPPFLAGS=-DJSOS_SCRAMBLE      (in COPY)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const other = (n) => `${Number(n) + 40}`;
/** [file, what's there, what's there instead, how many of them at least]. */
const CHANGES = [
  // What tags a value that's no number.
  ["value.h", /JS_TAG_CELL 0xFFFCull/g, "JS_TAG_CELL 0xFFFEull", 1],
  // Classes of objects, but plain ones (0).
  [
    "object.h",
    /\b(JSOS_CLASS_\w+ = )([1-9]\d*)/g,
    (_, name, n) => name + other(n),
    20,
  ],
  // Kinds of cells, but those that jsosc writes itself (strings, BigInts).
  [
    "gc.h",
    /\b(JSOS_CELL_(?:VALUES|BYTES|OBJECT|SYMBOL|FRAME) = )(\d+)/g,
    (_, name, n) => name + other(n),
    5,
  ],
  // Typed arrays' slots.
  ["object.h", /TA_BUFFER = OBJ_SLOTS,/g, "TA_KIND = OBJ_SLOTS,", 1],
  ["object.h", /^ {2}TA_KIND, /gm, "  TA_BUFFER, ", 1],
  // Inline caches (the other words are for more than one thing).
  ["object.h", /^ {2}JSOS_IC_PROTO, /gm, "  JSOS_IC_first, ", 1],
  ["object.h", /^ {2}JSOS_IC_PROTO_SHAPE, /gm, "  JSOS_IC_PROTO, ", 1],
  ["object.h", /^ {2}JSOS_IC_first, /gm, "  JSOS_IC_PROTO_SHAPE, ", 1],
];

export function scramble(dir) {
  for (const [name, from, to, count] of CHANGES) {
    const file = path.join(dir, name);
    const text = fs.readFileSync(file, "utf8");
    const found = text.match(from)?.length ?? 0;
    if (found < count)
      throw new Error(
        `${name} has ${found} of ${from}, not ${count}: scramble.mjs is out of date`,
      );
    fs.writeFileSync(file, text.replace(from, to));
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url))
  scramble(process.argv[2]);
