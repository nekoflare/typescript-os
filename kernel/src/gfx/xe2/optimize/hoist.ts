// What's the same in every turn of a loop is worked out before it.
import { argsOf, temps } from "../ir";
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
  // Of each temp, by its id: the last loop that was looked at which makes it,
  // and the last that reads it, and how often. (Loops are numbered as they're
  // looked at: so there's nothing to clear for the next.)
  const inside = new Int32Array(p.next);
  const reader = new Int32Array(p.next);
  const read = new Int32Array(p.next);
  let now = 0;

  const fixed = (v: Value): boolean => v.k === "const" || inside[v.id] !== now;
  const allFixed = (args: readonly Value[]): boolean => {
    for (let i = 0; i < args.length; i++) if (!fixed(args[i])) return false;
    return true;
  };
  /** Notes what a block makes and reads. */
  function look(block: Block): void {
    for (let i = 0; i < block.length; i++) {
      const n = block[i];
      const args = argsOf(n);
      for (let j = 0; j < args.length; j++) {
        const v = args[j];
        if (v.k === "const") continue;
        if (reader[v.id] !== now) read[v.id] = 0;
        reader[v.id] = now;
        read[v.id]++;
      }
      if (n.k === "op") inside[n.dst.id] = now;
      else if (n.k === "if") {
        look(n.then);
        look(n.else);
      } else if (n.k === "loop") look(n.body);
      else for (const t of temps(n)) inside[t.id] = now;
    }
  }

  function out(loop: Loop): Block {
    now++;
    look(loop.body);
    const sets: Set<Cell> = cellsSet(loop.body);

    const worth = (n: Node): boolean => {
      switch (n.k) {
        case "get":
          return !sets.has(n.cell);
        case "op": {
          if (n.dst.uniform || costOf(n.op) > 2) return true;
          for (const v of n.args)
            if (v.k === "temp" && !v.uniform && read[v.id] === 1) return true;
          return false;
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
        const args = argsOf(n);
        if (
          allFixed(args) &&
          (always || (n.k === "op" && n.dst.uniform && costOf(n.op) <= 1)) &&
          worth(n)
        ) {
          block.splice(i--, 1);
          taken.push(n);
          for (const t of temps(n)) inside[t.id] = 0;
          for (const v of args) if (v.k === "temp") read[v.id]--;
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
      if (n.k === "if") {
        walk(n.then);
        walk(n.else);
      }
      if (n.k !== "loop") continue;
      walk(n.body);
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
