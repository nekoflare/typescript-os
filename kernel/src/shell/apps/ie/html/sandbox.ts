// The line to where a page's scripts are run (../dom/world), where there's
// somewhere: on the web, the platform's PageSandbox (platform/web), which
// makes a world out of everything's reach. Elsewhere there's none, and
// pages are shown as they came. What the world says comes between the event
// loop's turns, from the browser's: it's news this agent tells itself, so
// that it's dealt with in a turn, as a Dial-Up call's frames are.
import { agentId } from "jsos:intrinsics";
import { handle, tell } from "@/hw/link";
import type { ToWorld } from "@/shell/apps/ie/dom/protocol";

type Native = {
  post(m: unknown): void;
  close(): void;
};
type Maker = new (heard: (m: unknown) => void) => Native;
const maker = (): Maker | undefined =>
  (globalThis as { PageSandbox?: Maker }).PageSandbox;

/** Whether pages' scripts are run here. */
export const scriptsRun = (): boolean => maker() !== undefined;

/** What a world can say before it's heard; one that says more than this is ended. */
const QUEUE_MAX = 5000;

const inbox: { box: Sandbox; m: unknown }[] = [];
let told = false;

export class Sandbox {
  private native: Native | null;
  private waiting = 0;

  /** `hear` is given what the world says, `flooded` told if it says too much (it's closed then). */
  constructor(
    private readonly hear: (m: unknown) => void,
    private readonly flooded: () => void,
  ) {
    const M = maker();
    this.native = M === undefined ? null : new M((m) => this.came(m));
  }

  private came(m: unknown): void {
    if (this.native === null) return;
    if (++this.waiting > QUEUE_MAX) {
      this.close();
      m = null;
    }
    inbox.push({ box: this, m });
    if (told) return;
    told = true;
    tell(agentId(), "ie.world");
  }

  deliver(m: unknown): void {
    if (this.waiting > QUEUE_MAX) {
      if (m === null) this.flooded();
      return;
    }
    if (this.native === null) return;
    this.waiting--;
    this.hear(m);
  }

  post(m: ToWorld): void {
    this.native?.post(m);
  }

  /** Ends the world, whatever it's doing. */
  close(): void {
    this.native?.close();
    this.native = null;
  }
}

handle("ie.world", () => {
  told = false;
  for (const { box, m } of inbox.splice(0)) box.deliver(m);
});
