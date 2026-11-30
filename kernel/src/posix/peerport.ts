// The filesystem's agent, as the POSIX kernel asks it: by messages that are waited for.
import { deserialize } from "../clone";
import { callPeer, onPeer, postPeer } from "../globals";
import { ANSWER, CALL, NOTICE, TELL } from "../fs/protocol";
import type { Answer, Notice } from "../fs/protocol";
import type { CallName } from "../fs/server";
import type { HostMemory } from "../riscv/pool";
import { ERRNO } from "./abi";
import { fail } from "./errno";
import { result } from "./port";
import type { Args, FilePort, Result } from "./port";

/** Things said that wait for a call to go with, at the most. */
const WAITING_MAX = 256;

export class PeerPort implements FilePort {
  /** What's to be said. */
  private waiting: unknown[][] = [];
  onNotice: (n: Notice) => void = () => {};

  constructor(
    private readonly agent: number,
    readonly memory: HostMemory,
  ) {
    onPeer((from, kind, data) => void (from === agent && this.heard(kind, data)));
  }
  private heard(kind: number, data: Uint8Array): boolean {
    if (kind !== NOTICE) return false;
    this.onNotice(deserialize(data) as Notice);
    return true;
  }
  call<K extends CallName>(name: K, ...args: Args<K>): Result<K> {
    const calls = this.waiting;
    if (calls.length > 0) this.waiting = [];
    calls.push([name, ...args]);
    const answer = callPeer(this.agent, CALL, calls, ANSWER, (kind, data) => this.heard(kind, data));
    if (answer === null) return fail(ERRNO.EIO);
    return result(deserialize(answer) as Answer) as Result<K>;
  }
  tell<K extends CallName>(name: K, ...args: Args<K>): void {
    this.waiting.push([name, ...args]);
    if (this.waiting.length >= WAITING_MAX) this.flush();
  }
  flush(): void {
    if (this.waiting.length === 0) return;
    const calls = this.waiting;
    this.waiting = [];
    postPeer(this.agent, TELL, calls);
  }
}
