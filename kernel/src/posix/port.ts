// How this kernel asks the filesystem (fs/server.ts): by calls that are waited for, and
// by what's only said, which goes with the next call. Errors are the filesystem's, as
// this kernel's error numbers.
import { MESSAGES, codeOf } from "../fs/errors";
import type { Code } from "../fs/errors";
import type { Answer, Notice } from "../fs/protocol";
import { perform } from "../fs/server";
import type { CallName, Client, FileServer } from "../fs/server";
import { AtPortal } from "../fs/vfs";
import { Wait } from "../fs/vnode";
import type { HostMemory } from "../riscv/pool";
import { ERRNO } from "./abi";
import { SysError, fail } from "./errno";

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

/** A filesystem in this agent (where the kernel runs by itself: tests). */
export class LocalPort implements FilePort {
  private readonly client: Client;
  onNotice: (n: Notice) => void = () => {};

  constructor(
    readonly server: FileServer,
    readonly memory: HostMemory,
  ) {
    this.client = server.connect(null, (n) => this.onNotice(n));
  }
  call<K extends CallName>(name: K, ...args: Args<K>): Result<K> {
    try {
      return perform(this.server, this.client, name, args) as Result<K>;
    } catch (e) {
      // (Nothing that would have to be waited for is mounted here.)
      if (e instanceof Wait) fail(ERRNO.EIO);
      if (e instanceof AtPortal) throw new Portal(e.portal, e.rest);
      const code: Code = codeOf(e);
      if (code === "EIO") throw e;
      return fail(numbers.get(code) ?? ERRNO.EIO);
    }
  }
  tell<K extends CallName>(name: K, ...args: Args<K>): void {
    try {
      this.call(name, ...args);
    } catch (e) {
      if (!(e instanceof SysError)) throw e;
    }
  }
  flush(): void {}
}
