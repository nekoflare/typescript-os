// The filesystem's agent, as the POSIX kernel asks it: by messages that are waited for.
import { deserialize } from "@/clone";
import { callPeer, onPeer, postPeer } from "@/globals";
import { READY_WORD } from "@/fs/frames";
import { ANSWER, CALL, NOTICE, READY, TELL, TRY } from "@/fs/protocol";
import type { Answer, Notice } from "@/fs/protocol";
import type { HostMemory } from "./pool";
import { QueuedPort } from "./port";

export class PeerPort extends QueuedPort {
  private readonly words: Int32Array;
  /** READYs that came here. */
  private heardOf = 0;

  constructor(
    private readonly agent: number,
    memory: HostMemory,
    /** Something came for which there's something to do now. */
    private readonly wake: () => void,
  ) {
    super(memory);
    this.words = new Int32Array(
      memory.bytes.buffer,
      memory.bytes.byteOffset,
      1024,
    );
    this.heardOf = this.words[READY_WORD];
    onPeer((from, kind, data) => {
      if (from === agent && this.heard(kind, data)) wake();
    });
  }
  override get pending(): boolean {
    return this.words[READY_WORD] !== this.heardOf;
  }
  private heard(kind: number, data: Uint8Array): boolean {
    if (kind === NOTICE) this.onNotice(deserialize(data) as Notice);
    else if (kind === READY) {
      this.heardOf = (this.heardOf + 1) | 0;
      const [ticket, code] = deserialize(data) as [number, string];
      this.onReady(ticket, code);
    } else return false;
    return true;
  }
  protected override ask(calls: unknown[][], now: boolean): Answer | null {
    const answer = callPeer(
      this.agent,
      now ? TRY : CALL,
      calls,
      ANSWER,
      (kind, data) => this.heard(kind, data),
    );
    return answer === null ? null : (deserialize(answer) as Answer);
  }
  protected override say(calls: unknown[][]): void {
    postPeer(this.agent, TELL, calls);
  }
}
