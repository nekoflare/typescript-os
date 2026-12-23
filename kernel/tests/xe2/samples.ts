// Programs made by hand, for the parts that come after front/ to begin with:
// each with what's in it that the desktop's shaders have as well.
import {
  Builder,
  FALSE,
  float,
  i32,
  TRUE,
  u32,
  verify,
} from "../../src/gfx/xe2/ir";
import type { Binding, Output, Program, Value } from "../../src/gfx/xe2/ir";

const program = (
  stage: Program["stage"],
  entryPoint: string,
  more: Partial<Program>,
): Program => ({
  stage,
  entryPoint,
  inputs: [],
  outputs: [],
  bindings: [],
  cells: [],
  stacks: [],
  body: [],
  next: 0,
  ...more,
});
const binding = (
  kind: Binding["kind"],
  group: number,
  n: number,
  more: Partial<Binding> = {},
): Binding => ({
  kind,
  group,
  binding: n,
  name: `${kind}${n}`,
  scalar: "f32",
  multisampled: false,
  size: 0,
  ...more,
});
const four = (
  kind: "color" | "varying",
  location: number,
  type: "f32" | "u32" = "f32",
): Output[] => [0, 1, 2, 3].map((comp) => ({ kind, location, comp, type }));
const position = [0, 1, 2, 3].map(
  (comp) => ({ kind: "position", comp, type: "f32" }) as const,
);
const varying = (location: number, comp: number) =>
  ({
    kind: "varying",
    location,
    comp,
    type: "f32",
    how: "perspective",
  }) as const;

/** The compositor's `whole`: a triangle over everything, by the vertex's number. */
function whole(): Program {
  const p = program("vertex", "whole", {
    inputs: [{ kind: "vertex_index", type: "u32" }],
    outputs: [
      ...position,
      { kind: "varying", location: 0, comp: 0, type: "f32" },
      { kind: "varying", location: 0, comp: 1, type: "f32" },
    ],
  });
  const b = new Builder(p, p.body);
  const i = b.temp("u32");
  b.push({ k: "input", dst: i, input: 0, line: 1 });
  b.line = 2;
  const x = b.op("fmul", [b.op("u2f", [b.op("and", [i, u32(1)])]), float(2)]);
  const y = b.op("fmul", [b.op("u2f", [b.op("shr", [i, u32(1)])]), float(2)]);
  b.line = 3;
  const outputs = [
    b.op("fmad", [x, float(2), float(-1)]),
    b.op("fmad", [y, float(-2), float(1)]),
    float(0),
    float(1),
    x,
    y,
  ];
  b.push({ k: "finish", alive: null, outputs, line: 4 });
  return p;
}

/** The compositor's `copy`: one sample of a texture. */
function copy(): Program {
  const [smoothly, source] = [
    binding("sampler", 1, 0),
    binding("texture", 1, 1),
  ];
  const p = program("fragment", "copy", {
    inputs: [varying(0, 0), varying(0, 1)],
    outputs: four("color", 0),
    bindings: [smoothly, source],
  });
  const b = new Builder(p, p.body);
  const [u, v] = [0, 1].map((input) => {
    const dst = b.temp("f32");
    b.push({ k: "input", dst, input, line: 1 });
    return dst;
  });
  const c = [0, 1, 2].map(() => b.temp("f32"));
  b.push({
    k: "sample",
    dst: [...c, null],
    texture: source,
    sampler: smoothly,
    u,
    v,
    level: float(0),
    line: 2,
  });
  b.push({ k: "finish", alive: null, outputs: [...c, float(1)], line: 3 });
  return p;
}

/**
 * As `blur` has it: a loop whose end a uniform buffer says; and in it, for
 * some pixels only, something added from a storage buffer, by each lane's own
 * index. Nothing is drawn where x is a multiple of 7.
 */
function sums(): Program {
  const uniform = binding("uniform", 0, 0, { size: 16 });
  const storage = binding("storage", 0, 1);
  const p = program("fragment", "sums", {
    inputs: [
      { kind: "position", comp: 0, type: "f32" },
      { kind: "position", comp: 1, type: "f32" },
    ],
    outputs: four("color", 0),
    bindings: [uniform, storage],
  });
  const b = new Builder(p, p.body);
  const [x, y] = [0, 1]
    .map((input) => {
      const dst = b.temp("f32");
      b.push({ k: "input", dst, input, line: 1 });
      return dst;
    })
    .map((place) => b.op("f2i", [place]));
  const seven = b.op("ieq", [b.op("irem", [x, i32(7)]), i32(0)]);
  const alive = b.op("bnot", [seven]);
  const n = b.temp("i32");
  b.push({ k: "load", dst: [n], binding: uniform, offset: u32(4), line: 2 });
  const [i, sum] = [b.cell("i32", "i"), b.cell("f32", "sum")];
  b.line = 3;
  b.set(i, i32(0));
  b.set(sum, float(0));
  b.loop(() => {
    b.line = 4;
    const now = b.get(i);
    b.if(b.op("ige", [now, n]), () => b.push({ k: "break", line: 4 }));
    const odd = b.op("and", [b.op("iadd", [x, now]), i32(1)]);
    b.if(b.op("ine", [odd, i32(0)]), () => {
      b.line = 5;
      const at = b.op("iadd", [b.op("imul", [y, i32(3)]), now]);
      const offset = b.op("shl", [b.op("bits", [at], "u32"), u32(4)]);
      const [r, w] = [b.temp("f32"), b.temp("f32")];
      b.push({
        k: "load",
        dst: [r, null, null, w],
        binding: storage,
        offset,
        line: 5,
      });
      b.set(sum, b.op("fmad", [r, w, b.get(sum)]));
      // Those that have enough leave, each when it does.
      b.if(b.op("flt", [float(100), b.get(sum)]), () =>
        b.push({ k: "break", line: 6 }),
      );
    });
    b.line = 7;
    b.set(i, b.op("iadd", [now, i32(1)]));
  });
  b.line = 8;
  const s = b.get(sum);
  const last = b.op("i2f", [b.get(i)]);
  const outputs: Value[] = [s, b.op("fsqrt", [s]), last, float(1)];
  b.push({ k: "finish", alive, outputs, line: 8 });
  return p;
}

/** As trace() has it: numbers are put on a stack and taken off again, by each lane as many as it has. */
function stacked(): Program {
  const p = program("fragment", "stacked", {
    inputs: [{ kind: "position", comp: 0, type: "f32" }],
    outputs: four("color", 0, "u32"),
  });
  const b = new Builder(p, p.body);
  const place = b.temp("f32");
  b.push({ k: "input", dst: place, input: 0, line: 1 });
  const n = b.op("and", [b.op("f2u", [place]), u32(31)]);
  const stack = b.stack(68, "stack");
  const [top, sum] = [b.cell("u32", "top"), b.cell("u32", "sum")];
  const down = b.cell("bool", "down");
  b.set(top, u32(0));
  b.set(sum, u32(0));
  b.set(down, FALSE);
  b.loop(() => {
    b.line = 2;
    const now = b.get(top);
    b.if(b.op("bnot", [b.get(down)]), () => {
      b.if(
        b.op("uge", [now, n]),
        () => b.set(down, TRUE),
        () => {
          const values = [b.op("imul", [now, now]), b.op("xor", [now, n])];
          const at = b.op("shl", [now, u32(1)]);
          b.push({ k: "poke", stack, at, values, line: 3 });
          b.set(top, b.op("iadd", [now, u32(1)]));
        },
      );
      b.push({ k: "continue", line: 4 });
    });
    b.line = 5;
    b.if(b.op("ieq", [now, u32(0)]), () => b.push({ k: "break", line: 5 }));
    const less = b.op("iadd", [now, u32(0xffffffff)]);
    b.set(top, less);
    const [square, other] = [b.temp("u32"), b.temp("u32")];
    const at = b.op("shl", [less, u32(1)]);
    b.push({ k: "peek", dst: [square, other], stack, at, line: 6 });
    b.set(sum, b.op("iadd", [b.op("shl", [b.get(sum), u32(1)]), square]));
    b.set(sum, b.op("xor", [b.get(sum), other]));
  });
  const outputs = [b.get(sum), n, u32(0), u32(1)];
  b.push({ k: "finish", alive: null, outputs, line: 7 });
  return p;
}

/** All of them, new each time, as passes change them. */
export function samples(): Program[] {
  const all = [whole(), copy(), sums(), stacked()];
  for (const p of all) verify(p, "samples");
  return all;
}
