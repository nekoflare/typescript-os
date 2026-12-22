// The disk the browser keeps for the system: a file of the origin's private
// file system, which only this site sees and nothing else is told of. Agent
// 0's worker has it open, before the kernel starts, and reads and writes it
// at once (a FileSystemSyncAccessHandle); one page at a time can.
//
// A page can end at any moment, as if the power went, and ext2 has no
// journal. So what's written is only in memory until the disk is flushed,
// and then all of it is there or none: it goes to a log first, with a
// checksum, and to its places after. A log that's whole when the disk is
// opened is what didn't get there; one that isn't never happened.

/** Bytes a block has, of the disk and of the log. */
export const BLOCK = 4096;
const SIZE = 256 << 20;
/** What's written without a flush is kept in memory up to so much; then it goes to the disk all the same. */
const PENDING_MAX = (32 << 20) / BLOCK;
const MAGIC = 0x4c4f4731;
/** Blocks' numbers in a log's block; its first has as many words for the log itself. */
const WORDS = BLOCK / 4;
/** How long another page (this one, before it was loaded again) may take to let go of it (ms). */
const PATIENCE = 3000;
const AGAIN = 100;

/** What's used of a FileSystemSyncAccessHandle. */
export type Handle = {
  read(into: Uint8Array, o: { at: number }): number;
  write(data: Uint8Array, o: { at: number }): number;
  truncate(size: number): void;
  getSize(): number;
  flush(): void;
};

function checksum(words: Uint32Array, from: number): number {
  let h = 0x811c9dc5;
  for (let i = from; i < words.length; i++) {
    h = Math.imul(h ^ words[i], 0x01000193);
    h ^= h >>> 15;
  }
  return h >>> 0;
}
function put(h: Handle, data: Uint8Array, at: number): void {
  const n = h.write(data, { at });
  if (n !== data.length)
    throw new Error(`${n} of ${data.length} bytes were written`);
}
/** Blocks the numbers of `count` blocks take, with the log's own words before them. */
const headBlocks = (count: number): number => Math.ceil((count + 3) / WORDS);

export class PageDisk {
  readonly blockSize = BLOCK;
  readonly blocks: number;
  private readonly pending = new Map<number, Uint8Array>();

  constructor(
    private readonly disk: Handle,
    private readonly log: Handle,
    size = SIZE,
  ) {
    if (disk.getSize() < size) disk.truncate(size);
    this.blocks = Math.floor(disk.getSize() / BLOCK);
    this.recover();
  }

  read(block: number, count: number, into: Uint8Array): void {
    const out = into.subarray(0, count * BLOCK);
    const n = this.disk.read(out, { at: block * BLOCK });
    if (n < out.length) throw new Error("the disk's file is too short");
    if (this.pending.size === 0) return;
    for (let i = 0; i < count; i++) {
      const p = this.pending.get(block + i);
      if (p !== undefined) out.set(p, i * BLOCK);
    }
  }
  write(block: number, count: number, data: Uint8Array): void {
    for (let i = 0; i < count; i++)
      this.pending.set(block + i, data.slice(i * BLOCK, (i + 1) * BLOCK));
    if (this.pending.size >= PENDING_MAX) this.flush();
  }
  /** What was written is there from now on, all of it. */
  flush(): void {
    const count = this.pending.size;
    if (count === 0) return;
    const blocks = [...this.pending].sort(([a], [b]) => a - b);
    const head = headBlocks(count);
    const bytes = new Uint8Array((head + count) * BLOCK);
    const words = new Uint32Array(bytes.buffer);
    words[0] = MAGIC;
    words[1] = count;
    for (const [i, [block, data]] of blocks.entries()) {
      words[3 + i] = block;
      bytes.set(data, (head + i) * BLOCK);
    }
    words[2] = checksum(words, 3);
    put(this.log, bytes, 0);
    this.log.flush();
    this.apply(words, bytes);
    this.pending.clear();
  }
  /** Puts a log's blocks where they belong; then there's no log. */
  private apply(words: Uint32Array, bytes: Uint8Array): void {
    const count = words[1];
    const head = headBlocks(count);
    for (let i = 0; i < count;) {
      let n = 1;
      while (i + n < count && words[3 + i + n] === words[3 + i] + n) n++;
      put(
        this.disk,
        bytes.subarray((head + i) * BLOCK, (head + i + n) * BLOCK),
        words[3 + i] * BLOCK,
      );
      i += n;
    }
    this.disk.flush();
    this.log.truncate(0);
    this.log.flush();
  }
  private recover(): void {
    const size = this.log.getSize();
    if (size === 0) return;
    if (size >= BLOCK) {
      const first = new Uint8Array(BLOCK);
      this.log.read(first, { at: 0 });
      const [magic, count] = new Uint32Array(first.buffer);
      const length = (headBlocks(count) + count) * BLOCK;
      if (magic === MAGIC && count <= this.blocks && length <= size) {
        const bytes = new Uint8Array(length);
        this.log.read(bytes, { at: 0 });
        const words = new Uint32Array(bytes.buffer);
        if (
          checksum(words, 3) === words[2] &&
          words.subarray(3, 3 + count).every((b) => b < this.blocks)
        )
          return this.apply(words, bytes);
      }
    }
    this.log.truncate(0);
    this.log.flush();
  }
}

type Opened = Handle & { close(): void };
type FileThere = { createSyncAccessHandle(): Promise<Opened> };
/** The browser's own, before the kernel's replaces it (agent.ts). */
const BrowserPromise = Promise;

const isTaken = (e: unknown): boolean =>
  (e as { name?: string } | null)?.name === "NoModificationAllowedError";

/**
 * The disk, or why there's none (the browser keeps nothing, as in a private
 * window, or another page has it). It's before the kernel runs its promises:
 * these are the browser's, so nothing here is async.
 */
export function openDisk(
  later: (f: () => void, ms: number) => unknown,
): Promise<PageDisk | string> {
  const storage = navigator.storage as StorageManager | undefined;
  if (storage?.getDirectory === undefined)
    return BrowserPromise.resolve("it has no place for one");
  const end = performance.now() + PATIENCE;
  /** Opens a file, once nobody else has it. */
  const open = (dir: FileSystemDirectoryHandle, name: string) =>
    new BrowserPromise<Opened>((resolve, reject) => {
      const attempt = (): void =>
        void dir
          .getFileHandle(name, { create: true })
          .then((f) => (f as unknown as FileThere).createSyncAccessHandle())
          .then(resolve, (e: unknown) => {
            if (isTaken(e) && performance.now() < end) later(attempt, AGAIN);
            else reject(e);
          });
      attempt();
    });
  return storage
    .getDirectory()
    .then((dir) =>
      open(dir, "disk").then((disk) =>
        open(dir, "disk.log").then((log) => new PageDisk(disk, log)),
      ),
    )
    .catch((e: unknown) =>
      isTaken(e)
        ? "another page of the system has it"
        : e instanceof Error
          ? e.message
          : String(e),
    );
}
