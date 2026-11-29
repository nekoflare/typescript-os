// Agents: a self-test at boot that the scheduler (platform/agent.c) runs a
// worker in an agent of its own and preempts it for the main program.
import { timeNow } from "jsos:intrinsics";
import { sleep, waitFor } from "./hw/wait";

/** Starts a worker that computes for 50 ms; the main program sleeps 5 ms meanwhile and must wake while the worker still computes. */
export function agentSelfTest(): string {
  const worker = new Worker(new URL("./workers/selftest.ts", import.meta.url)) as unknown as { running: boolean };
  const start = timeNow();
  waitFor(sleep(5), 1000);
  const preempted = worker.running;
  while (worker.running && timeNow() < start + 2000) waitFor(sleep(5), 1000);
  if (worker.running) return "agents: the worker never finished";
  return preempted ? "agents: the main program ran while the worker computed" : "agents: the worker wasn't preempted";
}
