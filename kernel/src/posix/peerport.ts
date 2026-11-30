// The filesystem's agent, as the POSIX kernel asks it: by messages that are waited for.
import { deserialize } from "../clone";
import { callPeer, onPeer, postPeer } from "../globals";
import { ANSWER, CALL, NOTICE, TELL } from "../fs/protocol";
import type { Answer, Notice } from "../fs/protocol";
import type { HostMemory } from "../riscv/pool";
import { QueuedPort } from "./port";

export class PeerPort extends QueuedPort {
  constructor(
    private readonly agent: number,
    memory: HostMemory,
  ) {
    super(memory);
    onPeer((from, kind, data) => void (from === agent && this.heard(kind, data)));
  }
  private heard(kind: number, data: Uint8Array): boolean {
    if (kind !== NOTICE) return false;
    this.onNotice(deserialize(data) as Notice);
    return true;
  }
  protected override ask(calls: unknown[][]): Answer | null {
    const answer = callPeer(this.agent, CALL, calls, ANSWER, (kind, data) => this.heard(kind, data));
    return answer === null ? null : (deserialize(answer) as Answer);
  }
  protected override say(calls: unknown[][]): void {
    postPeer(this.agent, TELL, calls);
  }
}
