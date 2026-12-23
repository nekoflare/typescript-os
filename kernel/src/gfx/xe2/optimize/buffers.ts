// What's read of uniform buffers at places that are known is read at the
// program's beginning, as much at once as can be: such a load is one message,
// and gives sixteen values to a register.
import { blocksOf, u32 } from "../ir";
import type { Binding, Block, Node, Program, Temp, Value } from "../ir";
import { rename } from "./simplify";

type Load = Extract<Node, { k: "load" }>;

/** How far apart two values may be, and still come with the same load. */
const NEAR = 8;
/** More than so many values for nobody, a register of them, and two loads are better. */
const WASTE = 16;

export function gather(p: Program): void {
  const places = new Map<Binding, Map<number, Temp>>();
  const lines = new Map<Binding, number>();
  const to = new Map<number, Value>();
  /** Where one place is got as another type. */
  const others: Block = [];
  const known = (n: Node): n is Load =>
    n.k === "load" && n.binding.kind === "uniform" && n.offset.k === "const";

  const take = (block: Block): void => {
    const kept: Block = [];
    for (const n of block) {
      blocksOf(n).forEach(take);
      if (!known(n)) {
        kept.push(n);
        continue;
      }
      let here = places.get(n.binding);
      if (here === undefined) places.set(n.binding, (here = new Map()));
      if (!lines.has(n.binding)) lines.set(n.binding, n.line);
      const from = (n.offset as { bits: number }).bits / 4;
      n.dst.forEach((t, i) => {
        if (t === null) return;
        const there = here.get(from + i);
        if (there === undefined) here.set(from + i, t);
        else if (there.type === t.type) to.set(t.id, there);
        else
          others.push({
            k: "op",
            op: "bits",
            dst: t,
            args: [there],
            line: n.line,
          });
      });
    }
    block.splice(0, block.length, ...kept);
  };
  take(p.body);
  if (places.size === 0) return;
  rename(p.body, to);

  const loads: Block = [];
  for (const [binding, here] of places) {
    const line = lines.get(binding)!;
    const load = (from: number, count: number): void => {
      const dst = Array.from({ length: count }, (_, i) => {
        const t = here.get(from + i) ?? null;
        here.delete(from + i);
        return t;
      });
      if (dst.every((t) => t === null)) return;
      loads.push({ k: "load", dst, binding, offset: u32(from * 4), line });
    };
    const all = [...here.keys()].sort((a, b) => a - b);
    // Nothing's read beyond what the shader says the buffer has, unless it does so itself.
    const end =
      binding.size === 0
        ? Infinity
        : Math.max(Math.ceil(binding.size / 4), all[all.length - 1] + 1);
    const cover = (from: number, to: number): void => {
      const count = to - from;
      if (count <= 4) return load(from, count);
      const more = 2 ** Math.ceil(Math.log2(count));
      if (more - count < WASTE && more <= end)
        return load(Math.min(from, end - more), more);
      load(from, more / 2);
      cover(from + more / 2, to);
    };
    let first = 0;
    for (let i = 1; i <= all.length; i++) {
      if (
        i < all.length &&
        all[i] - all[i - 1] <= NEAR &&
        all[i] - all[first] < 64
      )
        continue;
      cover(all[first], all[i - 1] + 1);
      first = i;
    }
  }
  const begin = p.body.findIndex((n) => n.k !== "input");
  p.body.splice(begin, 0, ...loads, ...others);
}
