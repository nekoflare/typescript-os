// Runs a Program (src/gfx/xe2/ir.ts) as it says it's meant, a lane at a time:
// what front/ and optimize/ make is tried with this, without machine code.
import { evaluate } from "../../src/gfx/xe2/ir";
import type { Block, Program, Value } from "../../src/gfx/xe2/ir";
import { key, sampled, texel, word } from "./world";
import type { Given, Result, World } from "./world";

/** What's in a stack where nothing was written. */
const NEVER = 0xdeadbeef;
type Way = "on" | "break" | "continue";

/** `most`: nodes it may take; it throws then (a loop that doesn't end). `exact`: of texture samples, as world.ts has it. */
export function run(
  p: Program,
  world: World,
  given: Given,
  { most = 5e6, exact = false } = {},
): Result {
  const known = new Map<number, number>();
  const stacks = p.stacks.map((s) => new Uint32Array(s.size).fill(NEVER));
  const of = (v: Value): number => {
    if (v.k === "const") return v.bits;
    const x = known.get(v.id);
    if (x === undefined) throw new Error(`%${v.id} has no value`);
    return x;
  };
  const float = new Float32Array(1);
  const bits = new Uint32Array(float.buffer);
  const asFloat = (v: Value): number => ((bits[0] = of(v)), float[0]);
  const from = <T>(map: Map<string, T>, b: Parameters<typeof key>[0]): T => {
    const x = map.get(key(b));
    if (x === undefined) throw new Error(`nothing's bound at ${key(b)}`);
    return x;
  };
  let steps = 0;
  let result: Result | null = null;

  const block = (nodes: Block): Way => {
    for (const n of nodes) {
      if (++steps > most) throw new Error(`more than ${most} steps`);
      const give = (values: ArrayLike<number>): void => {
        if ("dst" in n && Array.isArray(n.dst))
          n.dst.forEach((t, i) => t !== null && known.set(t.id, values[i]));
      };
      switch (n.k) {
        case "op":
          known.set(n.dst.id, evaluate(n.op, n.args.map(of)));
          break;
        case "input":
          known.set(n.dst.id, given(p.inputs[n.input]));
          break;
        case "get": {
          const x = known.get(n.cell.id);
          // (It may be got before it's set, if nothing comes of it.)
          known.set(n.dst.id, x ?? NEVER);
          break;
        }
        case "set":
          known.set(n.cell.id, of(n.value));
          break;
        case "load": {
          const buffer = from(world.buffers, n.binding);
          const at = of(n.offset);
          if (at % 4 !== 0) throw new Error(`a load at ${at}`);
          give(n.dst.map((_, i) => word(buffer, at + 4 * i)));
          break;
        }
        case "sample": {
          const { linear } = from(world.samplers, n.sampler);
          const picture = from(world.textures, n.texture);
          give(sampled(picture, linear, asFloat(n.u), asFloat(n.v), exact));
          break;
        }
        case "fetch": {
          const picture = from(world.textures, n.texture);
          const level = of(n.level);
          if (picture.samples === 1 && level !== 0) give([0, 0, 0, 0]);
          else give(texel(picture, of(n.x) | 0, of(n.y) | 0, level));
          break;
        }
        case "size": {
          const { width, height } = from(world.textures, n.texture);
          give([width, height]);
          break;
        }
        case "peek":
        case "poke": {
          const stack = stacks[n.stack.id];
          const at = of(n.at);
          const count = n.k === "peek" ? n.dst.length : n.values.length;
          if (at + count > stack.length)
            throw new Error(`${n.stack.name}[${at}] of ${stack.length}`);
          if (n.k === "peek") give(stack.subarray(at, at + count));
          else n.values.forEach((v, i) => (stack[at + i] = of(v)));
          break;
        }
        case "if": {
          const way = block(of(n.test) !== 0 ? n.then : n.else);
          if (way !== "on") return way;
          break;
        }
        case "loop":
          while (block(n.body) !== "break");
          break;
        case "break":
        case "continue":
          return n.k;
        case "finish": {
          const alive = n.alive === null || of(n.alive) !== 0;
          result = { alive, outputs: alive ? n.outputs.map(of) : [] };
        }
      }
    }
    return "on";
  };
  block(p.body);
  if (result === null) throw new Error("it had no end");
  return result;
}
