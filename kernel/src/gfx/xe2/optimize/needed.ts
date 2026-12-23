// Takes out what nobody needs: from the end back, what's got there from
// what's needed so far.
import { argsOf, blocksOf, temps } from "../ir";
import type { Block, Cell, Node, Program, Stack, Temp } from "../ir";
import { cellsSet } from "./simplify";

type Loop = Extract<Node, { k: "loop" }>;
type Live = Set<Cell>;
/** Of the innermost loop: the cells that are needed after it, and at the beginning of its turns. */
type Around = { after: Live; head: Live } | null;

/** True if there was anything to take out. */
export function dropUnneeded(p: Program): boolean {
  // At first nothing's needed but the end. What is, is found going backwards,
  // again and again until there's no more: so a counter that only counts
  // itself is nobody's need.
  const needed = new Set<number>();
  const stacks = new Set<Stack>();
  /** Loops that do something, with what's needed at the beginning of a turn. */
  const loops = new Map<Loop, Live>();
  let more = true;
  let sweeping = false;
  let dropped = false;

  const add = <T>(to: Set<T>, x: T): void => {
    if (to.has(x)) return;
    to.add(x);
    more = true;
  };
  const pokes = (block: Block): boolean =>
    block.some(
      (n) => (n.k === "poke" && stacks.has(n.stack)) || blocksOf(n).some(pokes),
    );

  /**
   * What's needed of cells before `block`, by what is after it (`live`, which
   * is changed), and whether the block does anything. When it's sweeping, what
   * isn't needed goes.
   */
  function walk(block: Block, live: Live, around: Around): [Live, boolean] {
    const kept: Block = [];
    let does = false;
    for (let i = block.length - 1; i >= 0; i--) {
      const n = block[i];
      let wanted = true;
      switch (n.k) {
        case "break":
          live = new Set(around!.after);
          break;
        case "continue":
          live = new Set(around!.head);
          break;
        case "finish":
          break;
        case "set":
          wanted = live.has(n.cell);
          live.delete(n.cell);
          break;
        case "poke":
          wanted = stacks.has(n.stack);
          break;
        case "if": {
          const [yes, one] = walk(n.then, new Set(live), around);
          const [no, other] = walk(n.else, new Set(live), around);
          wanted = one || other;
          if (wanted) live = new Set([...yes, ...no]);
          break;
        }
        case "loop": {
          let head = loops.get(n);
          if (head === undefined) {
            const sets = [...cellsSet(n.body)];
            wanted = sets.some((c) => live.has(c)) || pokes(n.body);
            if (!wanted) break;
            loops.set(n, (head = new Set()));
            more = true;
          }
          const [first] = walk(n.body, new Set(head), { after: live, head });
          for (const c of first) add(head, c);
          live = new Set(head);
          break;
        }
        default:
          wanted = temps(n).some((t) => needed.has(t.id));
          if (!wanted) break;
          if (n.k === "get") live.add(n.cell);
          if (n.k === "peek") add(stacks, n.stack);
          for (const v of argsOf(n)) if (v.k === "temp") add(needed, v.id);
          if (sweeping) kept.push(trimmed(n));
          continue;
      }
      if (wanted) {
        does = true;
        for (const v of argsOf(n)) if (v.k === "temp") add(needed, v.id);
        kept.push(n);
      } else dropped ||= sweeping;
    }
    if (sweeping) {
      dropped ||= kept.length < block.length;
      block.splice(0, block.length, ...kept.reverse());
    }
    return [live, does];
  }

  /** Without results that nobody needs. */
  function trimmed(n: Node): Node {
    if (!("dst" in n) || !Array.isArray(n.dst)) return n;
    const dst: (Temp | null)[] = n.dst;
    dst.forEach((t, i) => {
      if (t === null || needed.has(t.id)) return;
      dst[i] = null;
      dropped = true;
    });
    if (n.k !== "load" && n.k !== "peek") return n;
    let last = dst.length;
    while (dst[last - 1] === null) last--;
    while (last > 4 && (last & (last - 1)) !== 0) last++;
    dst.length = last;
    return n;
  }

  while (more) {
    more = false;
    walk(p.body, new Set(), null);
  }
  sweeping = true;
  walk(p.body, new Set(), null);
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
