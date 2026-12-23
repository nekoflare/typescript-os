// Runs a Program for several lanes at once, as the hardware does: they go
// through every block together, and those that aren't in it wait. What's said
// to be uniform is in one place for all of them, which whoever runs writes:
// so it's found out if it isn't (src/gfx/xe2/optimize/uniform.ts).
import { evaluate } from "../../../src/gfx/xe2/ir";
import type {
  Block,
  Cell,
  Node,
  Program,
  Temp,
  Value,
} from "../../../src/gfx/xe2/ir";
import { key, sampled, texel, word } from "../world";
import type { Given, Result, World } from "../world";

const NEVER = 0xdeadbeef;
/** Which lanes. */
type Mask = readonly number[];
type Turn = { left: number[]; again: number[] };

export function runLanes(
  p: Program,
  world: World,
  given: readonly Given[],
  most = 5e6,
): Result[] {
  const all = given.map((_, i) => i);
  /** By a temp's or cell's number: one for all, or one for each. */
  const places = new Map<number, number[]>();
  const stacks = given.map(() =>
    p.stacks.map((s) => new Uint32Array(s.size).fill(NEVER)),
  );
  const results: Result[] = given.map(() => ({ alive: false, outputs: [] }));
  let steps = 0;

  const read = (v: Value | Cell, lane: number): number => {
    if ("k" in v && v.k === "const") return v.bits;
    return places.get(v.id)?.[v.uniform ? 0 : lane] ?? NEVER;
  };
  const write = (
    n: Node,
    x: Temp | Cell,
    mask: Mask,
    of: (lane: number) => number,
  ) => {
    const values = mask.map(of);
    if (!places.has(x.id))
      places.set(
        x.id,
        given.map(() => NEVER),
      );
    const place = places.get(x.id)!;
    if (!x.uniform) {
      mask.forEach((lane, i) => (place[lane] = values[i]));
      return;
    }
    if (values.some((v) => v !== values[0]))
      throw new Error(`line ${n.line}: ${x.id} isn't uniform: ${values}`);
    place[0] = values[0];
  };

  /** Gives back who comes to the end. */
  function run(block: Block, begin: Mask, turn: Turn | null): Mask {
    let mask = begin;
    for (const n of block) {
      if (mask.length === 0) break;
      if (++steps > most) throw new Error(`more than ${most} steps`);
      const of = (v: Value) => (lane: number) => read(v, lane);
      const several = (values: (lane: number) => ArrayLike<number>): void => {
        const got = new Map(mask.map((lane) => [lane, values(lane)]));
        if ("dst" in n && Array.isArray(n.dst))
          n.dst.forEach((t, i) => {
            if (t !== null) write(n, t, mask, (lane) => got.get(lane)![i]);
          });
      };
      const same = (v: Value, said: boolean): void => {
        const values = new Set(mask.map(of(v)));
        if (said && values.size > 1)
          throw new Error(`line ${n.line}: lanes go different ways`);
      };
      switch (n.k) {
        case "op":
          write(n, n.dst, mask, (lane) =>
            evaluate(
              n.op,
              n.args.map((v) => read(v, lane)),
            ),
          );
          break;
        case "input":
          write(n, n.dst, mask, (lane) => given[lane](p.inputs[n.input]));
          break;
        case "get":
          write(n, n.dst, mask, (lane) => read(n.cell, lane));
          break;
        case "set":
          write(n, n.cell, mask, of(n.value));
          break;
        case "load": {
          const buffer = world.buffers.get(key(n.binding))!;
          same(n.offset, n.dst.length > 4);
          several((lane) =>
            n.dst.map((_, i) => word(buffer, read(n.offset, lane) + 4 * i)),
          );
          break;
        }
        case "sample": {
          const picture = world.textures.get(key(n.texture))!;
          const { linear } = world.samplers.get(key(n.sampler))!;
          several((lane) => {
            const at = Uint32Array.of(read(n.u, lane), read(n.v, lane));
            const [u, v] = new Float32Array(at.buffer);
            return sampled(picture, linear, u, v);
          });
          break;
        }
        case "fetch": {
          const picture = world.textures.get(key(n.texture))!;
          several((lane) => {
            const level = read(n.level, lane);
            if (picture.samples === 1 && level !== 0) return [0, 0, 0, 0];
            return texel(
              picture,
              read(n.x, lane) | 0,
              read(n.y, lane) | 0,
              level,
            );
          });
          break;
        }
        case "size": {
          const { width, height } = world.textures.get(key(n.texture))!;
          several(() => [width, height]);
          break;
        }
        case "peek":
          several((lane) =>
            stacks[lane][n.stack.id].subarray(read(n.at, lane)),
          );
          break;
        case "poke":
          for (const lane of mask)
            stacks[lane][n.stack.id].set(
              n.values.map((v) => read(v, lane)),
              read(n.at, lane),
            );
          break;
        case "if": {
          same(n.test, n.uniform);
          const yes = mask.filter((lane) => read(n.test, lane) !== 0);
          const no = mask.filter((lane) => read(n.test, lane) === 0);
          mask = [...run(n.then, yes, turn), ...run(n.else, no, turn)];
          break;
        }
        case "loop": {
          const mine: Turn = { left: [], again: [] };
          let going = mask;
          for (let turns = 0; going.length > 0; turns++) {
            mine.again = [];
            going = [...run(n.body, going, mine), ...mine.again];
            if (n.uniform && going.length > 0 && mine.left.length > 0)
              throw new Error(`line ${n.line}: some have left the loop`);
          }
          mask = mine.left;
          break;
        }
        case "break":
          turn!.left.push(...mask);
          return [];
        case "continue":
          turn!.again.push(...mask);
          return [];
        case "finish":
          for (const lane of mask) {
            const alive = n.alive === null || read(n.alive, lane) !== 0;
            const outputs = alive ? n.outputs.map((v) => read(v, lane)) : [];
            results[lane] = { alive, outputs };
          }
      }
    }
    return mask;
  }
  run(p.body, all, null);
  return results;
}
