// Takes out what nobody needs: from the end back, what's got there from
// what's needed so far.
import { argsOf, blocksOf, temps } from "../ir";
import type { Block, Cell, Node, Program, Stack, Temp, Value } from "../ir";
import { Sets } from "./sets";

type Loop = Extract<Node, { k: "loop" }>;
/** Of a loop: the cells that are set in it, those that are needed at the beginning of its turns, and whether it does anything. */
type Known = { sets: number; head: number; does: boolean };

/** True if there was anything to take out. */
export function dropUnneeded(p: Program): boolean {
  // At first nothing's needed but the end. What is, is found going backwards,
  // each loop again and again until its turns need no more: so a counter that
  // only counts itself is nobody's need. (A temp is only read after it's made,
  // so its readers have been looked at by then.)
  // Temps that are, by their ids: 2 if what the op that makes them takes is, too.
  const needed = new Uint8Array(p.next);
  const stacks = new Set<Stack>();
  const cells = new Sets(p);
  const loops = new Map<Loop, Known>();
  let more = true;
  let sweeping = false;
  let dropped = false;

  /** Finds all loops; `sets` gets the cells that are set in `block`. */
  const look = (block: Block, sets: number): void => {
    for (let i = 0; i < block.length; i++) {
      const n = block[i];
      if (n.k === "set") cells.add(sets, n.cell);
      else if (n.k === "if") {
        look(n.then, sets);
        look(n.else, sets);
      } else if (n.k === "loop") {
        const own = { sets: cells.make(), head: cells.make(), does: false };
        loops.set(n, own);
        look(n.body, own.sets);
        cells.join(sets, own.sets);
      }
    }
  };
  look(p.body, cells.make());

  const pokes = (block: Block): boolean =>
    block.some(
      (n) => (n.k === "poke" && stacks.has(n.stack)) || blocksOf(n).some(pokes),
    );
  const need = (args: readonly Value[]): void => {
    for (let i = 0; i < args.length; i++) {
      const v = args[i];
      if (v.k === "temp" && needed[v.id] === 0) needed[v.id] = 1;
    }
  };
  const gives = (n: Node): boolean => {
    for (const t of temps(n)) if (needed[t.id] !== 0) return true;
    return false;
  };

  /**
   * Has `live`, the cells that are needed after `block`, be those that are
   * before it, and says whether the block does anything. `after` and `head`
   * are of the innermost loop: what's needed after it, and at the beginning of
   * its turns. When it's sweeping, what isn't needed goes.
   */
  function walk(
    block: Block,
    live: number,
    after: number,
    head: number,
  ): boolean {
    let does = false;
    /** What stays is from here on. */
    let from = block.length;
    for (let i = block.length - 1; i >= 0; i--) {
      const n = block[i];
      let wanted = true;
      // (An op or the like is only needed for what it gives.)
      let acts = true;
      switch (n.k) {
        case "op": {
          acts = false;
          const { id } = n.dst;
          const how = needed[id];
          wanted = how !== 0;
          if (how !== 1) break;
          needed[id] = 2;
          need(n.args);
          break;
        }
        case "break":
          cells.copy(live, after);
          break;
        case "continue":
          cells.copy(live, head);
          break;
        case "finish":
          need(argsOf(n));
          break;
        case "get":
          acts = false;
          wanted = needed[n.dst.id] !== 0;
          if (wanted) cells.add(live, n.cell);
          break;
        case "set":
          wanted = cells.has(live, n.cell);
          if (!wanted) break;
          cells.delete(live, n.cell);
          if (n.value.k === "temp" && needed[n.value.id] === 0)
            needed[n.value.id] = 1;
          break;
        case "poke":
          wanted = stacks.has(n.stack);
          if (wanted) need(argsOf(n));
          break;
        case "if": {
          const mark = cells.mark();
          const yes = cells.copyOf(live);
          const no = cells.copyOf(live);
          const one = walk(n.then, yes, after, head);
          const other = walk(n.else, no, after, head);
          wanted = one || other;
          if (wanted) {
            cells.copy(live, yes);
            cells.join(live, no);
            need(argsOf(n));
          }
          cells.release(mark);
          break;
        }
        case "loop": {
          const known = loops.get(n)!;
          if (!known.does) {
            wanted = cells.meet(known.sets, live) || pokes(n.body);
            if (!wanted) break;
            known.does = true;
          }
          const mark = cells.mark();
          const first = cells.make();
          do {
            cells.copy(first, known.head);
            walk(n.body, first, live, known.head);
          } while (cells.join(known.head, first));
          cells.release(mark);
          cells.copy(live, known.head);
          break;
        }
        default:
          acts = false;
          wanted = gives(n);
          if (!wanted) break;
          // (What's put there may have been looked at already.)
          if (n.k === "peek" && !stacks.has(n.stack)) {
            stacks.add(n.stack);
            more = true;
          }
          need(argsOf(n));
          if (sweeping) trim(n);
      }
      if (!wanted) continue;
      does ||= acts;
      if (sweeping) block[--from] = n;
    }
    if (sweeping && from > 0) {
      block.splice(0, from);
      dropped = true;
    }
    return does;
  }

  /** Takes out results that nobody needs. */
  function trim(n: Node): void {
    if (!("dst" in n) || !Array.isArray(n.dst)) return;
    const dst: (Temp | null)[] = n.dst;
    dst.forEach((t, i) => {
      if (t === null || needed[t.id] !== 0) return;
      dst[i] = null;
      dropped = true;
    });
    if (n.k !== "load" && n.k !== "peek") return;
    let last = dst.length;
    while (dst[last - 1] === null) last--;
    while (last > 4 && (last & (last - 1)) !== 0) last++;
    dst.length = last;
  }

  // (The end needs no cells, and is in no loop.)
  const none = cells.make();
  while (more) {
    more = false;
    walk(p.body, cells.copyOf(none), none, none);
  }
  sweeping = true;
  walk(p.body, cells.copyOf(none), none, none);
  return dropped;
}

/** Takes out of the program's lists what its nodes don't have any more. */
export function tidy(p: Program): void {
  const [cells, stacks, bindings, inputs] = [
    new Set<Cell>(),
    new Set<Stack>(),
    new Set<unknown>(),
    new Set<number>(),
  ];
  const look = (block: Block): void => {
    for (const n of block) {
      if (n.k === "get" || n.k === "set") cells.add(n.cell);
      if (n.k === "peek" || n.k === "poke") stacks.add(n.stack);
      if (n.k === "load") bindings.add(n.binding);
      if (n.k === "sample" || n.k === "fetch" || n.k === "size")
        bindings.add(n.texture);
      if (n.k === "sample") bindings.add(n.sampler);
      if (n.k === "input") inputs.add(n.input);
      blocksOf(n).forEach(look);
    }
  };
  look(p.body);
  p.cells = p.cells.filter((c) => cells.has(c));
  p.bindings = p.bindings.filter((b) => bindings.has(b));

  // An attribute stays with all its components if one is needed.
  const attributes = new Set<number>();
  p.inputs.forEach((x, i) => {
    if (x.kind === "attribute" && inputs.has(i)) attributes.add(x.location);
  });
  const stays = p.inputs.map((x, i) =>
    x.kind === "attribute" ? attributes.has(x.location) : inputs.has(i),
  );
  const place = stays.map((_, i) => stays.slice(0, i).filter(Boolean).length);
  p.inputs = p.inputs.filter((_, i) => stays[i]);
  for (const n of p.body) if (n.k === "input") n.input = place[n.input];

  // A stack's number is its place in the list, and it's readonly in the nodes.
  const left = p.stacks.filter((s) => stacks.has(s));
  if (left.length === p.stacks.length) return;
  const numbered = new Map(left.map((s, id) => [s, { ...s, id }]));
  const renumber = (block: Block): void => {
    for (const n of block) {
      if (n.k === "peek" || n.k === "poke") n.stack = numbered.get(n.stack)!;
      blocksOf(n).forEach(renumber);
    }
  };
  renumber(p.body);
  p.stacks = [...numbered.values()];
}
