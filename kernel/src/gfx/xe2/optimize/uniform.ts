// What's the same for all lanes that run: `uniform` of temps, cells, ifs and
// loops. Such values take a sixteenth of the room and one instruction for one
// lane, and are what offsets of big loads have to be.
import { argsOf, temps } from "../ir";
import type { Block, Cell, Node, Program, Value } from "../ir";
import { cellsSet } from "./simplify";

/** Cells that not all lanes which run have the same in, though each set of them was of a uniform value. */
type Mixed = Set<Cell>;
/** The innermost loop, while its body is looked at. */
type Around = {
  /** How many `if`s that aren't uniform there are between it and here. */
  apart: number;
  /** Some lanes wait for the next turn already. */
  waiting: boolean;
  /** Lanes leave it at different turns. */
  uneven: boolean;
  /** At the beginning of its turns. */
  readonly head: Mixed;
  /** Where it's left. */
  readonly after: Mixed;
  readonly outer: Around | null;
};

/**
 * Says of everything whether it's uniform. At first all is, and what isn't is
 * found until nothing changes:
 *
 * - A temp isn't if one of its node's operands isn't; if it's an input
 *   (all of them are each lane's); a `get` of a cell that isn't; a `peek`, a
 *   `sample` or a `fetch` (always).
 * - An `if` isn't if its test isn't.
 * - A `loop` isn't if some lanes may leave it at another turn than others: by
 *   a break in an `if` of its body that isn't uniform, or after a `continue`
 *   in one.
 * - A cell isn't if a value it's set to isn't. Nor is it if it's got where not
 *   all lanes that run were there when it was set. As it would be one place
 *   for all of them, a set is seen at once by those that wait: by those on
 *   the other side of an `if`, by those that have left the loop, or wait for
 *   its next turn. So after an `if` that isn't uniform what either side set
 *   is mixed, and on its second side what the first one set; after a loop that
 *   isn't, all that's set in it; and at the beginning of a turn what was set
 *   after a `continue` that only some took. A cell isn't uniform if it's got
 *   while it's mixed; a set by all that run puts it right again.
 */
export function uniformity(program: Program): void {
  let changed = true;
  /** What was found of loops stays: there's only ever more of it. */
  const heads = new Map<Node, Mixed>();

  const begin = (block: Block): void => {
    for (const n of block) {
      for (const t of temps(n)) t.uniform = true;
      if (n.k === "if" || n.k === "loop") n.uniform = true;
      if (n.k === "if") {
        begin(n.then);
        begin(n.else);
      } else if (n.k === "loop") begin(n.body);
    }
  };
  begin(program.body);
  for (const c of program.cells) c.uniform = true;

  const not = (x: { uniform: boolean }): void => {
    if (x.uniform) changed = true;
    x.uniform = false;
  };
  const uniform = (v: Value): boolean => v.k === "const" || v.uniform;

  /** What's mixed after `block`, by what is before it; null if nobody comes there. */
  function walk(
    block: Block,
    mixed: Mixed,
    around: Around | null,
  ): Mixed | null {
    for (const n of block)
      switch (n.k) {
        case "get":
          if (mixed.has(n.cell)) not(n.cell);
          if (!n.cell.uniform) not(n.dst);
          break;
        case "set":
          if (!uniform(n.value)) not(n.cell);
          mixed.delete(n.cell);
          for (let a = around; a !== null; a = a.outer)
            if (a.waiting && !a.head.has(n.cell)) {
              a.head.add(n.cell);
              changed = true;
            }
          break;
        case "if": {
          if (!uniform(n.test)) not(n);
          if (n.uniform) {
            const yes = walk(n.then, new Set(mixed), around);
            const no = walk(n.else, new Set(mixed), around);
            if (yes === null && no === null) return null;
            mixed = new Set([...(yes ?? []), ...(no ?? [])]);
            break;
          }
          if (around !== null) around.apart++;
          const yes = walk(n.then, new Set(mixed), around);
          const second = new Set([...mixed, ...cellsSet(n.then)]);
          const no = walk(n.else, second, around);
          if (around !== null) around.apart--;
          if (yes === null && no === null) return null;
          mixed = new Set(no ?? []);
          if (yes !== null)
            for (const c of [...yes, ...cellsSet(n.else)]) mixed.add(c);
          break;
        }
        case "loop": {
          let head = heads.get(n);
          if (head === undefined) heads.set(n, (head = new Set()));
          for (const c of mixed) head.add(c);
          let a: Around;
          let before: number;
          do {
            before = head.size;
            a = {
              apart: 0,
              waiting: false,
              uneven: false,
              head,
              after: new Set(),
              outer: around,
            };
            const end = walk(n.body, new Set(head), a);
            for (const c of end ?? []) head.add(c);
          } while (head.size > before);
          mixed = a.after;
          if (!a.uneven) break;
          not(n);
          for (const c of cellsSet(n.body)) mixed.add(c);
          break;
        }
        case "break":
          if (around!.apart > 0 || around!.waiting) around!.uneven = true;
          for (const c of mixed) around!.after.add(c);
          return null;
        case "continue":
          if (around!.apart > 0) around!.waiting = true;
          for (const c of mixed) around!.head.add(c);
          return null;
        case "input":
        case "peek":
        case "sample":
        case "fetch":
          temps(n).forEach(not);
          break;
        default:
          if (!argsOf(n).every(uniform)) temps(n).forEach(not);
      }
    return mixed;
  }
  while (changed) {
    changed = false;
    walk(program.body, new Set(), null);
  }
}
