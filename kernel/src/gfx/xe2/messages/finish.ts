// The last message of a thread: vertices to the URB, or pixels to their
// targets.
import { targetsOf } from "../compiled";
import type { Emitter } from "../emit";
import type { Program } from "../ir";
import type { Flag, Operand, Predicate } from "../machine";
import { ARF, SFID, imm, lanes, nothing, operand, to } from "../machine";
import { factsOf } from "./payload";
import type { Start } from "./payload";
import {
  CACHE,
  SPACE,
  flatAt,
  gather,
  gatherHalves,
  memory,
  send,
  target,
  targetMore,
  wrong,
} from "./send";

/** f3.0: which lanes' pixels are drawn. (select/ has those before it.) */
const ALIVE: Flag = 6;
const FLAGS = operand({ nr: ARF.FLAG + (ALIVE >> 1), type: "uw" });
/** A shading rate of 1 by 1, two floats of 16 bits. */
const RATE = 0x3c003c00;

/** Vertices, 8 values of each at a time, which is the most there can be. */
function vertices(
  e: Emitter,
  start: Start,
  program: Program,
  outputs: readonly Operand[],
): void {
  const { outputs: locations, entrySlots } = factsOf(program).vertex!;
  const zero = imm("f", 0);
  const values: Operand[] = new Array(entrySlots * 4).fill(zero);
  values[0] = imm("ud", RATE);
  program.outputs.forEach((o, n) => {
    if (o.kind === "position") values[4 + o.comp] = outputs[n];
    else if (o.kind === "varying")
      values[(2 + locations.indexOf(o.location)) * 4 + o.comp] = outputs[n];
    else wrong(e, `a vertex has no ${o.kind}`);
  });
  const handles = lanes(start.handles!, "ud");
  for (let at = 0; at < values.length; at += 8) {
    const some = values.slice(at, at + 8);
    const last = at + 8 >= values.length;
    send(
      e,
      {
        sfid: SFID.URB,
        desc: memory(true, SPACE.FLAT, some.length, false, CACHE.NONE),
        ex: flatAt(at * 4),
        lengths: [1, some.length, 0],
        eot: last,
        what: `vertex ${at} x${some.length}`,
      },
      null,
      gather(e, "handles", [handles], last),
      gather(e, `vertex ${at}`, some, last),
    );
  }
}

/** Which lanes write, if not all that run. */
function drawn(e: Emitter, alive: Operand | null): Predicate | null {
  if (alive === null) return null;
  if (alive.file === "imm") {
    if (alive.bits !== 0) return null;
    e.emit("mov", to(FLAGS), [imm("uw", 0)], { exec: 1, noMask: true });
  } else
    e.emit("cmp", nothing("d"), [{ ...alive, type: "d" }, imm("d", 0)], {
      condition: "nz",
      flag: ALIVE,
    });
  return { flag: ALIVE, inverse: false, how: "normal" };
}

function pixels(
  e: Emitter,
  program: Program,
  alive: Operand | null,
  outputs: readonly Operand[],
): void {
  const targets = targetsOf(program);
  const zero = imm("f", 0);
  const colors = Array.from({ length: Math.max(1, targets) }, () =>
    new Array<Operand>(4).fill(zero),
  );
  let mask: Operand | null = null;
  program.outputs.forEach((o, n) => {
    if (o.kind === "color") colors[o.location][o.comp] = outputs[n];
    else if (o.kind === "sample_mask") mask = outputs[n];
    else wrong(e, `a pixel has no ${o.kind}`);
  });
  const predicate = drawn(e, alive);
  colors.forEach((color, index) => {
    const last = index === colors.length - 1;
    const what = `target ${index}`;
    // (As Mesa has it: with a mask it's a target all the same.)
    const none = targets === 0 && mask === null;
    const more = targetMore(index, mask !== null, none);
    const all = gather(e, what, color, last);
    const message = {
      sfid: SFID.RENDER,
      desc: target(index, last),
      ex: more,
      eot: last,
      what,
    };
    if (mask === null)
      send(e, { ...message, lengths: [4, 0, 0] }, null, all, null, {
        predicate,
      });
    else {
      const samples = gatherHalves(e, "sample mask", [mask], last);
      send(e, { ...message, lengths: [1, 4, 0] }, null, samples, all, {
        predicate,
      });
    }
  });
}

/**
 * Ends the thread with what the program's `outputs` are (operands as sources,
 * some uniform or immediates). `alive`: a bool that has to be true for a pixel
 * to be written, or null. The message ends the thread, whether any pixel's
 * written or not; its payload is in registers from HIGH on (`high`).
 */
export function finish(
  e: Emitter,
  start: Start,
  program: Program,
  alive: Operand | null,
  outputs: readonly Operand[],
): void {
  if (outputs.length !== program.outputs.length)
    wrong(e, `${outputs.length} outputs, not ${program.outputs.length}`);
  if (program.stage === "vertex") vertices(e, start, program, outputs);
  else pixels(e, program, alive, outputs);
}
