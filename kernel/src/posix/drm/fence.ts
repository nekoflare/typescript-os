// Something that will be done, or fail: a GPU's job or a change of an address
// space, or several of them. What sync objects (sync.ts) and sync files
// (syncfile.ts) have.
import type { Token } from "@/gpu/native/protocol";
import { WaitQueue } from "../vfs";

/** A GPU's job: what another of the same GPU's can wait for itself. Those of the same `order` are done one after the other. */
export type Job = { gpu: object; order: object; token: Token };

/** Pending until it's done, or failed: either way nobody waits for it any more. */
export class Fence {
  private is: "pending" | "done" | "failed" = "pending";
  job: Job | null = null;
  private readonly over = new WaitQueue();
  private then: (() => void)[] = [];

  get state(): "pending" | "done" | "failed" {
    return this.is;
  }
  get pending(): boolean {
    return this.is === "pending";
  }
  settle(failed = false): void {
    if (this.is !== "pending") return;
    this.is = failed ? "failed" : "done";
    this.over.wake();
    for (const f of this.then.splice(0)) f();
  }
  /** `f` when it's over: now, if it is. */
  whenOver(f: () => void): void {
    if (this.pending) this.then.push(f);
    else f();
  }
  /** What of it isn't over: itself, or its parts. */
  leaves(): Fence[] {
    return this.pending ? [this] : [];
  }
  /** What a thread that waits for it waits on; it looks again when one's woken. */
  queues(): WaitQueue[] {
    return this.leaves().map((f) => f.over);
  }
}

/** Several, none of which is several itself. (They're looked at when it is: they needn't know of it, however often somebody asks.) */
class Several extends Fence {
  constructor(private parts: Fence[]) {
    super();
  }
  private failed = false;
  override get state(): "pending" | "done" | "failed" {
    return this.pending ? "pending" : this.failed ? "failed" : "done";
  }
  override get pending(): boolean {
    return this.leaves().length > 0;
  }
  override leaves(): Fence[] {
    if (this.parts.every((f) => f.pending)) return this.parts;
    this.failed ||= this.parts.some((f) => f.state === "failed");
    return (this.parts = this.parts.filter((f) => f.pending));
  }
  override whenOver(f: () => void): void {
    const parts = this.leaves();
    let left = parts.length;
    if (left === 0) return f();
    for (const p of parts)
      p.whenOver(() => {
        if (--left === 0) f();
      });
  }
}

/** One that's done. */
export const DONE = new Fence();
DONE.settle();

/** All of them, which is over when each is. */
export function all(fences: Iterable<Fence>): Fence {
  const leaves = new Set<Fence>();
  for (const f of fences) for (const l of f.leaves()) leaves.add(l);
  if (leaves.size === 0) return DONE;
  if (leaves.size > 1) return new Several([...leaves]);
  const [one] = leaves;
  return one;
}
