// One fmad of an fmul and an fadd, if nobody else wants the product. fmad's
// constants have to be in registers, where the two have theirs in themselves:
// with two of them that's only worth it in a loop, which they're loaded before.
import { argsOf, blocksOf } from "../ir";
import type { Block, Program, Temp, Value } from "../ir";
import type { OpNode } from "./algebra";

export function fuse(p: Program): boolean {
  let any = false;
  const uses = new Map<number, number>();
  const count = (block: Block): void => {
    for (const n of block) {
      for (const v of argsOf(n))
        if (v.k === "temp") uses.set(v.id, (uses.get(v.id) ?? 0) + 1);
      blocksOf(n).forEach(count);
    }
  };
  count(p.body);

  const walk = (block: Block, inLoop: boolean): void => {
    /** The ops of this block only: a product from outside of a loop is worked out once. */
    const made = new Map<number, OpNode>();
    const by = (v: Value, op: OpNode["op"]): OpNode | null => {
      const n = v.k === "temp" ? made.get(v.id) : undefined;
      return n?.op === op && uses.get(n.dst.id) === 1 ? n : null;
    };
    const out: Block = [];
    for (const n of block) {
      blocksOf(n).forEach((b) => walk(b, inLoop || n.k === "loop"));
      if (n.k === "op") {
        if (n.op === "fadd") join(n, by, out, inLoop);
        made.set(n.dst.id, n);
      }
      out.push(n);
    }
    block.splice(0, block.length, ...out);
  };
  const join = (
    n: OpNode,
    by: (v: Value, op: OpNode["op"]) => OpNode | null,
    out: Block,
    inLoop: boolean,
  ): void => {
    // (The later of two products: the earlier one is there by then.)
    for (const side of [1, 0]) {
      const v = n.args[side];
      const minus = by(v, "fneg");
      const product = by(minus?.args[0] ?? v, "fmul");
      if (product === null) continue;
      let [a, b] = product.args;
      const other = n.args[1 - side];
      if (!inLoop && b.k === "const" && other.k === "const") return;
      if (minus !== null && b.k === "const")
        b = { ...b, bits: (b.bits ^ 0x80000000) >>> 0 };
      else if (minus !== null) {
        const node = negated(p, a, n.line);
        out.push(node);
        a = node.dst;
      }
      n.op = "fmad";
      n.args = [a, b, other];
      any = true;
      return;
    }
  };
  walk(p.body, false);
  return any;
}
function negated(p: Program, a: Value, line: number): OpNode {
  const dst: Temp = { k: "temp", id: p.next++, type: "f32", uniform: false };
  return { k: "op", op: "fneg", dst, args: [a], line };
}
