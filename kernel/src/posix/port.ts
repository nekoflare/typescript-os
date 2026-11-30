// How this kernel asks the filesystem (fs/server.ts): by calls that are waited for, and
// by what's only said, which goes with the next call. Errors are the filesystem's, as
// this kernel's error numbers.
import { deserialize, serialize } from "../clone";
import { MESSAGES, codeOf } from "../fs/errors";
import type { Code } from "../fs/errors";
import type { Answer, Notice } from "../fs/protocol";
import { perform } from "../fs/server";
import type { CallName, Client, FileServer } from "../fs/server";
import { AtPortal } from "../fs/vfs";
import { Wait } from "../fs/vnode";
import type { HostMemory } from "../riscv/pool";
import { ERRNO } from "./abi";
import { fail } from "./errno";

export type Args<K extends CallName> = FileServer[K] extends (c: Client, ...a: infer A) => unknown ? A : never;
export type Result<K extends CallName> = FileServer[K] extends (c: Client, ...a: never[]) => infer R ? R : never;

/** What a path's walk threw where the rest of the path is this kernel's to walk. */
export class Portal {
  constructor(
    readonly portal: string,
    readonly rest: string,
  ) {}
}

export interface FilePort {
  /** The memory files are kept in, and programs. */
  readonly memory: HostMemory;
  call<K extends CallName>(name: K, ...args: Args<K>): Result<K>;
  /** Says something that isn't answered, sometime. */
  tell<K extends CallName>(name: K, ...args: Args<K>): void;
  /** What was to be said is, now. */
  flush(): void;
  /** Called with what the filesystem says by itself. */
  onNotice: (n: Notice) => void;
}

const numbers = new Map<string, number>();
for (const code of Object.keys(MESSAGES)) numbers.set(code, (ERRNO as Record<string, number>)[code]);

/** What a call gave, or throws what it failed with. */
export function result(a: Answer): unknown {
  if (a[0] === "ok") return a[1];
  if (a[0] === "portal") throw new Portal(a[1], a[2]);
  return fail(numbers.get(a[1]) ?? ERRNO.EIO);
}

/** Things said that wait for a call to go with, at the most. */
const WAITING_MAX = 256;

/** What's said goes with the next call that's waited for. */
export abstract class QueuedPort implements FilePort {
  /** What's to be said. */
  private waiting: unknown[][] = [];
  onNotice: (n: Notice) => void = () => {};

  constructor(readonly memory: HostMemory) {}
  /** Makes calls: the last one's answer (null: there's nobody). */
  protected abstract ask(calls: unknown[][]): Answer | null;
  /** Makes calls whose answers don't matter. */
  protected abstract say(calls: unknown[][]): void;

  call<K extends CallName>(name: K, ...args: Args<K>): Result<K> {
    const calls = this.take();
    calls.push([name, ...args]);
    const answer = this.ask(calls);
    if (answer === null) return fail(ERRNO.EIO);
    return result(answer) as Result<K>;
  }
  tell<K extends CallName>(name: K, ...args: Args<K>): void {
    this.waiting.push([name, ...args]);
    if (this.waiting.length >= WAITING_MAX) this.flush();
  }
  flush(): void {
    if (this.waiting.length > 0) this.say(this.take());
  }
  private take(): unknown[][] {
    const calls = this.waiting;
    this.waiting = [];
    return calls;
  }
}

/** A filesystem in this agent (where the kernel runs by itself: tests), asked as by messages. */
export class LocalPort extends QueuedPort {
  private readonly client: Client;

  constructor(
    readonly server: FileServer,
    memory: HostMemory,
  ) {
    super(memory);
    this.client = server.connect(null, (n) => this.onNotice(n));
  }
  protected override ask(calls: unknown[][]): Answer {
    let answer: Answer = ["ok", undefined];
    for (const [name, ...args] of deserialize(serialize(calls)) as [string, ...unknown[]][]) answer = this.perform(name, args);
    return deserialize(serialize(answer)) as Answer;
  }
  protected override say(calls: unknown[][]): void {
    this.ask(calls);
  }
  private perform(name: string, args: unknown[]): Answer {
    try {
      return ["ok", perform(this.server, this.client, name, args)];
    } catch (e) {
      // (Nothing that would have to be waited for is mounted here.)
      if (e instanceof Wait) return ["error", "EIO", ""];
      if (e instanceof AtPortal) return ["portal", e.portal, e.rest];
      const code: Code = codeOf(e);
      if (code === "EIO") throw e;
      return ["error", code, ""];
    }
  }
}
