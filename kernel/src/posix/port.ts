// How this kernel asks the filesystem (fs/server.ts): by calls that are waited for (or,
// where they'd have to wait for a disk, aren't: Later), and by what's only said, which
// goes with the next call. Errors are the filesystem's, as this kernel's error numbers.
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

/** What attempt() throws of a call that would have to wait: onReady gets its number when it's worth being made again. */
export class Later {
  constructor(readonly ticket: number) {}
}

export interface FilePort {
  /** The memory files are kept in, and programs. */
  readonly memory: HostMemory;
  call<K extends CallName>(name: K, ...args: Args<K>): Awaited<Result<K>>;
  /** The same, but nothing that takes long is waited for. */
  attempt<K extends CallName>(name: K, ...args: Args<K>): Awaited<Result<K>>;
  /** Says something that isn't answered, sometime. */
  tell<K extends CallName>(name: K, ...args: Args<K>): void;
  /** What was to be said is, now. */
  flush(): void;
  /** Called with what the filesystem says by itself. */
  onNotice: (n: Notice) => void;
  /** Called with a Later's number, and what failed of the call ("": nothing), where it was the whole of it that was waited for. */
  onReady: (ticket: number, code: string) => void;
  /** Whether something was said that this agent hasn't heard yet. */
  readonly pending: boolean;
}

const numbers = new Map<string, number>();
for (const code of Object.keys(MESSAGES)) numbers.set(code, (ERRNO as Record<string, number>)[code]);

/** What a call gave, or throws what it failed with. */
export function result(a: Answer): unknown {
  if (a[0] === "ok") return a[1];
  if (a[0] === "portal") throw new Portal(a[1], a[2]);
  if (a[0] === "wait") throw new Later(a[1]);
  return fail(errnoOf(a[1]));
}
export const errnoOf = (code: string): number => numbers.get(code) ?? ERRNO.EIO;

/** Things said that wait for a call to go with, at the most. */
const WAITING_MAX = 256;

/** What's said goes with the next call that's waited for. */
export abstract class QueuedPort implements FilePort {
  /** What's to be said. */
  private waiting: unknown[][] = [];
  onNotice: (n: Notice) => void = () => {};
  onReady: (ticket: number, code: string) => void = () => {};

  constructor(readonly memory: HostMemory) {}
  get pending(): boolean {
    return false;
  }
  /** Makes calls: the last one's answer (null: there's nobody), at once if it's to be. */
  protected abstract ask(calls: unknown[][], now: boolean): Answer | null;
  /** Makes calls whose answers don't matter. */
  protected abstract say(calls: unknown[][]): void;

  call<K extends CallName>(name: K, ...args: Args<K>): Awaited<Result<K>> {
    return this.make(name, args, false);
  }
  attempt<K extends CallName>(name: K, ...args: Args<K>): Awaited<Result<K>> {
    return this.make(name, args, true);
  }
  private make<K extends CallName>(name: K, args: Args<K>, now: boolean): Awaited<Result<K>> {
    const calls = this.take();
    calls.push([name, ...args]);
    const answer = this.ask(calls, now);
    if (answer === null) return fail(ERRNO.EIO);
    return result(answer) as Awaited<Result<K>>;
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
  protected override ask(calls: unknown[][], _now: boolean): Answer {
    let answer: Answer = ["ok", undefined];
    for (const [name, ...args] of deserialize(serialize(calls)) as [string, ...unknown[]][]) answer = this.perform(name, args);
    return deserialize(serialize(answer)) as Answer;
  }
  protected override say(calls: unknown[][]): void {
    this.ask(calls, false);
  }
  private perform(name: string, args: unknown[]): Answer {
    try {
      const r = perform(this.server, this.client, name, args);
      return ["ok", r instanceof Promise ? undefined : r];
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
