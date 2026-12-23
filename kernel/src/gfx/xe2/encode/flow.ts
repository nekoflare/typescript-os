// Where control flow goes: gen_control_flow.cpp's gen_finish_structured_cf,
// for instructions that are in order and nested as they should be.
import { CompilerError } from "../ir";
import type { Inst } from "../machine";

/** Bytes of an instruction: ours are never compacted. */
export const SIZE_OF_ONE = 16;
/** Those whose places aren't told by how things are nested. We make none. */
const FREE: ReadonlySet<string> = new Set(["halt", "goto", "join", "jmpi"]);

/**
 * Fills in jip and uip:
 *
 *             jip                            uip
 *   if        after its else, or its endif   its endif
 *   else      its endif                      its endif
 *   break     the end of what it's in        the loop's while
 *   cont      the same                       the same
 *   endif     the end of what it's in, or, if that's nothing, what's next
 *   while     where the loop begins
 *
 * The end of what something is in is the next else, endif or while that's
 * not of something that begins after it.
 *
 * Code that was decoded has no "do"; then a while's jip says where its loop
 * begins. If it has a halt or a goto (Mesa's may), it's left as it is.
 */
export function findTargets(insts: readonly Inst[]): void {
  if (insts.some((i) => FREE.has(i.op))) return;
  const fault = (i: Inst, what: string) =>
    new CompilerError(i.line, "encode", `${i.op}: ${what}`);
  const real = insts.filter((i) => i.op !== "do");
  /** How many loops begin before each of them. */
  const begins = real.map(() => 0);
  if (real.length < insts.length) {
    let at = 0;
    for (const i of insts) {
      if (i.op !== "do") at++;
      else if (at === real.length) throw fault(i, "it has no end");
      else begins[at]++;
    }
  } else
    real.forEach((i, at) => {
      if (i.op !== "while") return;
      const to = at + i.jip / SIZE_OF_ONE;
      if (!Number.isInteger(to) || to < 0 || to > at)
        throw fault(i, "it doesn't say where its loop begins");
      begins[to]++;
    });

  // From the last to the first: what's in something comes after its end then.
  type Open = {
    kind: "if" | "loop";
    /** Of all of it. */
    end: number;
    /** Of the part we're in: an if's else, once we're before it. */
    near: number;
    /** A loop's while, which has yet to hear where it begins. */
    while: Inst | null;
  };
  const open: Open[] = [];
  for (let at = real.length - 1; at >= 0; at--) {
    const i = real[at];
    const to = (target: number) => (target - at) * SIZE_OF_ONE;
    const inner = open.at(-1);
    if (i.op === "endif") {
      i.jip = to(inner === undefined ? at + 1 : inner.near);
      open.push({ kind: "if", end: at, near: at, while: null });
    } else if (i.op === "while") {
      open.push({ kind: "loop", end: at, near: at, while: i });
    } else if (i.op === "else") {
      if (inner?.kind !== "if" || inner.near !== inner.end)
        throw fault(i, "it's in no if");
      i.jip = i.uip = to(inner.end);
      inner.near = at;
    } else if (i.op === "if") {
      if (inner?.kind !== "if") throw fault(i, "it has no endif");
      i.uip = to(inner.end);
      i.jip = to(inner.near === inner.end ? inner.end : inner.near + 1);
      open.pop();
    } else if (i.op === "break" || i.op === "cont") {
      const loop = open.filter((o) => o.kind === "loop").at(-1);
      if (loop === undefined) throw fault(i, "it's in no loop");
      i.jip = to(inner!.near);
      i.uip = to(loop.end);
    }
    for (let n = begins[at]; n > 0; n--) {
      const loop = open.pop();
      if (loop?.kind !== "loop")
        throw fault(i, "a loop begins that has no end");
      loop.while!.jip = (at - loop.end) * SIZE_OF_ONE;
    }
  }
  if (open.length > 0)
    throw fault(real[open[0].end], "it ends what hasn't begun");
}
