/** What cabac.ts keeps between calls: its own, nobody else reads it. */
export class CabacState {
  /** The arithmetic decoder's registers, and what the residual blocks being read are, as cabac.ts lays them out (`Reg`). */
  readonly engine = new Int32Array(16);
  /** The context variables of each ctxIdx: pStateIdx * 2 + valMPS. */
  readonly states = new Uint8Array(1024);
}
