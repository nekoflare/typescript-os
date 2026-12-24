// The GPU's memory as the device (../device.ts) has it: blocks at addresses
// that are known at once, while their pages come later, as only the driver's
// agent has them to give. What's drawn from a block, or copied to it, waits
// for them (settled(), binds).
import type { NativeClient } from "@/gpu/native/client";
import type { Token } from "@/gpu/native/protocol";
import type { Reach } from "../device";

/** Pages' caching (PAT): written back; and that, but seeing what the CPU's caches have. */
const CACHED = 0;
const COHERENT = 1;
/** Video memory comes in pieces of this size, the machine's in pages. (Textures have to begin with a tile, and the biggest are as big as a piece: surfaces.ts.) */
const PIECE = { vram: 64 * 1024, system: 4096 } as const;
/** Addresses: from here on (what's below is nobody's, so that offsets taken for addresses are found), and below the end. */
const FIRST = 2 ** 32;
const END = 2 ** 46;

export class Block {
  /** The driver's number of it, and (of the machine's memory) its bytes: null until its pages are there. */
  buffer: number | null = null;
  bytes: Uint8Array | null = null;
  /** The last batch that uses it, or before which it's written to. */
  batch = 0;
  /** What was last copied to it. */
  written: Token | null = null;
  dropped = false;
  constructor(
    readonly address: number,
    readonly size: number,
    readonly where: "vram" | "system",
  ) {}
}

/** Tokens that aren't kept yet: only those are waited for. */
export class Undone {
  readonly tokens = new Set<Token>();
  constructor(private readonly failed: (why: string) => void) {}
  /** What's told when it's done. */
  follow(start: (done: (error: string | null) => void) => Token): Token {
    let token: Token | null = null;
    let over = false;
    token = start((error) => {
      over = true;
      if (token !== null) this.tokens.delete(token);
      if (error !== null) this.failed(error);
    });
    if (!over) this.tokens.add(token);
    return token;
  }
  /** Those of them that are still to be waited for. */
  of(tokens: Iterable<Token | null>): Token[] {
    const all = new Set<Token>();
    for (const t of tokens) if (t !== null && this.tokens.has(t)) all.add(t);
    return [...all];
  }
}

export class Memory {
  private readonly space: number;
  private next = FIRST;
  /** Addresses that nothing's at any more, by size. */
  private readonly free = new Map<number, number[]>();
  private readonly coming = new Set<Promise<void>>();
  private readonly all = new Set<Block>();
  private closed = false;

  constructor(
    private readonly client: NativeClient,
    private readonly reach: Reach,
    private readonly undone: Undone,
    private readonly failed: (why: string) => void,
  ) {
    // (Caches fetch ahead: what isn't there reads as 0, and is no fault.)
    this.space = client.space(true);
  }
  get number(): number {
    return this.space;
  }

  /** All zeroes. If there's no memory for it, the device is lost. */
  block(bytes: number, where: "vram" | "system"): Block {
    const piece = PIECE[where];
    const size = Math.max(1, Math.ceil(bytes / piece)) * piece;
    let address = this.free.get(size)?.pop();
    if (address === undefined) {
      // (With a gap after it, for what's fetched ahead.)
      address = this.next;
      this.next += Math.ceil(size / PIECE.vram + 1) * PIECE.vram;
      if (this.next > END) throw new Error("xe2: no addresses are left");
    }
    const b = new Block(address, size, where);
    this.all.add(b);
    const came = this.fill(b).catch((e: unknown) =>
      this.failed(e instanceof Error ? e.message : String(e)),
    );
    const known = came.then(() => void this.coming.delete(known));
    this.coming.add(known);
    return b;
  }
  private async fill(b: Block): Promise<void> {
    const { client } = this;
    const { buffer, ranges } = await client.make(b.size, b.where);
    if (this.closed) return;
    b.buffer = buffer;
    if (b.where === "system") b.bytes = this.reach.map(ranges, b.size);
    const pat = b.where === "system" ? COHERENT : CACHED;
    const { address: va, size } = b;
    const what = { buffer, offset: 0 };
    this.undone.follow((done) =>
      client.bind(this.space, [{ va, size, pat, write: true, what }], [], done),
    );
    if (b.dropped) this.release(b);
  }
  /** Everything that was asked for until now is there, or the device is lost. */
  async settled(): Promise<void> {
    while (this.coming.size > 0) await Promise.all(this.coming);
  }

  /** The GPU has no use for it any more. */
  drop(b: Block): void {
    if (b.dropped) return;
    b.dropped = true;
    if (b.buffer !== null) this.release(b);
  }
  private release(b: Block): void {
    if (this.closed) return;
    this.all.delete(b);
    if (b.bytes !== null) this.reach.unmap(b.bytes);
    b.bytes = null;
    this.client.free(b.buffer!, (error) => {
      if (error !== null) return;
      const at = this.free.get(b.size);
      if (at === undefined) this.free.set(b.size, [b.address]);
      else at.push(b.address);
    });
  }
  /** The client is being closed, which gives everything back. */
  close(): void {
    this.closed = true;
    for (const b of this.all)
      if (b.bytes !== null) {
        this.reach.unmap(b.bytes);
        b.bytes = null;
      }
    this.all.clear();
  }
}

/** Blocks of the machine's memory that are used again and again, each by one batch at a time. */
export class Pool {
  private readonly blocks: Block[] = [];
  constructor(
    private readonly memory: Memory,
    /** The least there is in one, and how many are kept that nobody uses. */
    private readonly least: number,
    private readonly kept: number,
    /** The last batch that's done. */
    private readonly drawn: () => number,
  ) {}
  /** One of `bytes` or more for a batch; its pages may be still to come. */
  take(bytes: number, batch: number): Block {
    const drawn = this.drawn();
    let b = this.blocks.find((x) => x.batch <= drawn && x.size >= bytes);
    if (b === undefined) {
      this.trim();
      b = this.memory.block(Math.max(this.least, bytes * 1.25), "system");
      this.blocks.push(b);
    }
    b.batch = batch;
    return b;
  }
  /** Those that are too many are given back. */
  trim(): void {
    const drawn = this.drawn();
    let idle = 0;
    for (let i = this.blocks.length - 1; i >= 0; i--) {
      const b = this.blocks[i];
      if (b.batch > drawn || idle++ < this.kept) continue;
      this.blocks.splice(i, 1);
      this.memory.drop(b);
    }
  }
}
