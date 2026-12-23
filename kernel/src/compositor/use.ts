// When a compositor shows the screen (./index.ts): while the look is one
// that has a use for it, Windows 7's, and there's a GPU that can. The shell
// says the look it has whenever that's another; what comes of it react-fb
// says (hasCompositor, onCompositor).
//
// Making one takes a while, and the GPU's driver may start after the shell:
// until then, and without one, react-fb composites in memory. One that's
// lost isn't tried again until the look is chosen anew.
import { print } from "jsos:intrinsics";
import { onGpu } from "@/gpu/gpu";
import { setCompositor } from "@/react-fb";
import type { Compositor } from "@/scene";
import type { Look } from "@/shell/theme";
import { createCompositor } from ".";

let look: Look | null = null;
let there: Compositor | null = null;
/** One is being made. */
let making = false;
let lost = false;
let listening = false;

const wanted = (): boolean => look === "aero" && !lost;

/** The shell's look is this, from now on. */
export function compositeFor(now: Look): void {
  if (__JSOS_ARCH__ === "web" || now === look) return;
  look = now;
  lost = false;
  if (!listening) onGpu(() => void make());
  listening = true;
  if (wanted()) void make();
  else drop();
}

function drop(): void {
  if (there === null) return;
  there = null;
  setCompositor(null);
}

async function make(): Promise<void> {
  if (making || there !== null || !wanted()) return;
  making = true;
  let made: Compositor | null = null;
  let over = false;
  made = await createCompositor({
    lost(why) {
      print(`compositor: ${why}; the screen is composited in memory`);
      over = lost = true;
      if (there !== null && there === made) drop();
    },
  });
  making = false;
  if (made === null || over) return;
  // (The look may have changed meanwhile, there and back even.)
  if (!wanted()) return made.release();
  there = made;
  setCompositor(made);
}
