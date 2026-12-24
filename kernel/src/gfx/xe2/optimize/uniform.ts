// What's the same for all lanes that run: `uniform` of temps, cells, ifs and
// loops. Such values take a sixteenth of the room and one instruction for one
// lane, and are what offsets of big loads have to be.
import { argsOf, temps } from "../ir";
import type { Block, Node, Program, Value } from "../ir";
import { Sets } from "./sets";

/** Cells (sets.ts) that not all lanes which run have the same in, though each set of them was of a uniform value. */
type Mixed = number;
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
  const cells = new Sets(program);
  /**
   * The cells that are set in an `if`'s sides; or in a loop, and which are
   * mixed at the beginning of its turns. What was found of loops stays:
   * there's only ever more of it.
   */
  const inside = new Map<Node, readonly [number, number]>();

  /** `sets` gets the cells that are set in `block`. */
  const begin = (block: Block, sets: number): void => {
    for (let i = 0; i < block.length; i++) {
      const n = block[i];
      if (n.k === "op") n.dst.uniform = true;
      else if (n.k === "set") cells.add(sets, n.cell);
      else if (n.k === "if" || n.k === "loop") {
        n.uniform = true;
        const own = [cells.make(), cells.make()] as const;
        inside.set(n, own);
        begin(n.k === "if" ? n.then : n.body, own[0]);
        if (n.k === "if") begin(n.else, own[1]);
        cells.join(sets, own[0]);
        if (n.k === "if") cells.join(sets, own[1]);
      } else for (const t of temps(n)) t.uniform = true;
    }
  };
  begin(program.body, cells.make());
  for (const c of program.cells) c.uniform = true;

  const not = (x: { uniform: boolean }): void => {
    if (x.uniform) changed = true;
    x.uniform = false;
  };
  const uniform = (args: readonly Value[]): boolean => {
    for (let i = 0; i < args.length; i++) {
      const v = args[i];
      if (v.k === "temp" && !v.uniform) return false;
    }
    return true;
  };

  /** Has `mixed`, what's mixed before `block`, be what is after it; false if nobody comes there. */
  function walk(block: Block, mixed: Mixed, around: Around | null): boolean {
    for (let i = 0; i < block.length; i++) {
      const n = block[i];
      switch (n.k) {
        case "op":
          if (n.dst.uniform && !uniform(n.args)) not(n.dst);
          break;
        case "get":
          if (cells.has(mixed, n.cell)) not(n.cell);
          if (!n.cell.uniform) not(n.dst);
          break;
        case "set":
          if (n.value.k === "temp" && !n.value.uniform) not(n.cell);
          cells.delete(mixed, n.cell);
          for (let a = around; a !== null; a = a.outer)
            if (a.waiting && !cells.has(a.head, n.cell)) {
              cells.add(a.head, n.cell);
              changed = true;
            }
          break;
        case "if": {
          if (n.test.k === "temp" && !n.test.uniform) not(n);
          const mark = cells.mark();
          const second = cells.copyOf(mixed);
          const apart = !n.uniform;
          const [one, other] = inside.get(n)!;
          if (apart) cells.join(second, one);
          if (apart && around !== null) around.apart++;
          const yes = walk(n.then, mixed, around);
          const no = walk(n.else, second, around);
          if (apart && around !== null) around.apart--;
          if (yes && apart) cells.join(mixed, other);
          if (yes && no) cells.join(mixed, second);
          else if (no) cells.copy(mixed, second);
          cells.release(mark);
          if (!yes && !no) return false;
          break;
        }
        case "loop": {
          const [sets, head] = inside.get(n)!;
          cells.join(head, mixed);
          const mark = cells.mark();
          const before = cells.make();
          const now = cells.make();
          const after = cells.make();
          let a: Around;
          do {
            cells.copy(before, head);
            cells.copy(now, head);
            cells.clear(after);
            a = {
              apart: 0,
              waiting: false,
              uneven: false,
              head,
              after,
              outer: around,
            };
            if (walk(n.body, now, a)) cells.join(head, now);
          } while (cells.join(before, head));
          cells.copy(mixed, after);
          cells.release(mark);
          if (!a.uneven) break;
          not(n);
          cells.join(mixed, sets);
          break;
        }
        case "break":
          if (around!.apart > 0 || around!.waiting) around!.uneven = true;
          cells.join(around!.after, mixed);
          return false;
        case "continue":
          if (around!.apart > 0) around!.waiting = true;
          cells.join(around!.head, mixed);
          return false;
        case "input":
        case "peek":
        case "sample":
        case "fetch":
          for (const t of temps(n)) not(t);
          break;
        default:
          if (!uniform(argsOf(n))) for (const t of temps(n)) not(t);
      }
    }
    return true;
  }
  const none = cells.make();
  while (changed) {
    changed = false;
    cells.clear(none);
    walk(program.body, none, null);
  }
}
