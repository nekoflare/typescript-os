// The agents self-test's worker (src/agents.ts): computes for 50 ms without
// ever giving the CPU up, so the main program only runs meanwhile if the
// scheduler preempts it.
import { print, timeNow } from "jsos:intrinsics";

const end = timeNow() + 50;
let spins = 0;
while (timeNow() < end) spins++;
print(`agents: a worker computed for 50 ms${spins > 0 ? "" : " (without spinning?)"}`);
