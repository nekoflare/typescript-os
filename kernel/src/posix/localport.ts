// A filesystem in this agent (where the POSIX kernel runs by itself: tests), asked as if
// by messages. What waits for a disk is answered "wait", or waited for here, as promise
// jobs are all there is to wait for.
import { runMicrotasks } from "jsos:intrinsics";
import { deserialize, serialize } from "@/clone";
import { FsError, codeOf } from "@/fs/errors";
import type { Answer } from "@/fs/protocol";
import { perform } from "@/fs/server";
import type { Client, FileServer } from "@/fs/server";
import { AtPortal } from "@/fs/vfs";
import { Wait } from "@/fs/vnode";
import type { HostMemory } from "./pool";
import { QueuedPort } from "./port";

export class LocalPort extends QueuedPort {
  private readonly client: Client;
  private tickets = 0;

  constructor(
    readonly server: FileServer,
    memory: HostMemory,
  ) {
    super(memory);
    this.client = server.connect(null, (n) => this.onNotice(n));
  }
  protected override ask(calls: unknown[][], now: boolean): Answer {
    let answer: Answer = ["ok", undefined];
    const all = deserialize(serialize(calls)) as [string, ...unknown[]][];
    for (const [i, [name, ...args]] of all.entries())
      answer = this.perform(name, args, now && i === all.length - 1);
    return deserialize(serialize(answer)) as Answer;
  }
  protected override say(calls: unknown[][]): void {
    this.ask(calls, false);
  }
  /** What's answered of something that takes long: at once, or when it's over. */
  private wait(what: Promise<Answer>, now: boolean): Answer {
    if (now) {
      const ticket = ++this.tickets;
      void what.then((a) => this.onReady(ticket, a[0] === "error" ? a[1] : ""));
      return ["wait", ticket];
    }
    let over: Answer | null = null;
    void what.then((a) => (over = a));
    while (over === null) runMicrotasks();
    return over;
  }
  private perform(name: string, args: unknown[], now: boolean): Answer {
    const failed = (e: unknown): Answer => ["error", codeOf(e), ""];
    for (;;) {
      try {
        const r = perform(this.server, this.client, name, args);
        if (!(r instanceof Promise)) return ["ok", r];
        return this.wait(
          r.then((v): Answer => ["ok", v], failed),
          now,
        );
      } catch (e) {
        if (e instanceof AtPortal) return ["portal", e.portal, e.rest];
        if (!(e instanceof Wait)) {
          if (codeOf(e) === "EIO" && !(e instanceof FsError)) throw e;
          return failed(e);
        }
        // (The call is made again, whatever came of that.)
        const ready = e.ready.then(
          (): Answer => ["ok", undefined],
          (): Answer => ["ok", undefined],
        );
        const a = this.wait(ready, now);
        if (now) return a;
      }
    }
  }
}
