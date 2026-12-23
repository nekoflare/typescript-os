// What's the same in every turn of a loop is worked out before it.
import { argsOf, blocksOf, temps } from "../ir";
import type { Block, Cell, Node, Program, Value } from "../ir";
import { costOf } from "./branches";
import { cellsSet } from "./simplify";

type Loop = Extract<Node, { k: "loop" }>;

/**
 * True if there was anything to do. What's taken out has a register in all of
 * the loop: it's worth that if it's uniform (then it's a sixteenth of one),
 * if it costs much, or if one of its operands isn't needed in the loop for
 * anything else, and so gives its own up. (`uniform` has to be right.)
 */
export function hoist(p: Program): boolean {
  let any = false;

  function out(loop: Loop): Block {
    const inside = new Set<number>();
    /** How often each temp is read in the loop. */
    const read = new Map<number, number>();
    const look = (block: Block): void => {
      for (const n of block) {
        for (const t of temps(n)) inside.add(t.id);
        for (const v of argsOf(n))
          if (v.k === "temp") read.set(v.id, (read.get(v.id) ?? 0) + 1);
        blocksOf(n).forEach(look);
      }
    };
    look(loop.body);
    const sets: Set<Cell> = cellsSet(loop.body);
    const fixed = (v: Value): boolean => v.k === "const" || !inside.has(v.id);

    const worth = (n: Node): boolean => {
      switch (n.k) {
        case "get":
          return !sets.has(n.cell);
        case "op": {
          if (n.dst.uniform || costOf(n.op) > 2) return true;
          const lanes = n.args.filter((v) => v.k === "temp" && !v.uniform);
          return lanes.some((v) => v.k === "temp" && read.get(v.id) === 1);
        }
        case "load":
        case "sample":
        case "fetch":
        case "size":
          return true;
      }
      return false;
    };
    const taken: Block = [];
    // (What's in an `if` may never be needed; only what's uniform isn't worth thinking of that.)
    const take = (block: Block, always: boolean): void => {
      for (let i = 0; i < block.length; i++) {
        const n = block[i];
        const cheap = n.k === "op" && n.dst.uniform && costOf(n.op) <= 1;
        if (argsOf(n).every(fixed) && (always || cheap) && worth(n)) {
          block.splice(i--, 1);
          taken.push(n);
          for (const t of temps(n)) inside.delete(t.id);
          for (const v of argsOf(n))
            if (v.k === "temp") read.set(v.id, read.get(v.id)! - 1);
        } else if (n.k === "if") {
          take(n.then, false);
          take(n.else, false);
        } else if (n.k === "loop") take(n.body, false);
      }
    };
    take(loop.body, true);
    return taken;
  }

  function walk(block: Block): void {
    for (let i = 0; i < block.length; i++) {
      const n = block[i];
      // (Inner ones first: what comes out of them may go on.)
      blocksOf(n).forEach(walk);
      if (n.k !== "loop") continue;
      const taken = out(n);
      if (taken.length === 0) continue;
      block.splice(i, 0, ...taken);
      i += taken.length;
      any = true;
    }
  }
  walk(p.body);
  return any;
}
