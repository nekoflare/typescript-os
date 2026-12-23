// The disk the browser keeps for the system: a file of the origin's private
// file system, which only this site sees and nothing else is told of. Agent
// 0's worker has it open, before the kernel starts, and reads and writes it
// at once (a FileSystemSyncAccessHandle); one page at a time can.
//
// A page can end at any moment, as if the power went, and ext2 has no
// journal. So what's written is only in memory until the disk is flushed,
// and then all of it is there or none: it goes to a log first, with a
// checksum, and to its places after. A log that's whole when the disk is
// opened is what didn't get there; one that isn't never happened. Where there's
// more than is kept in memory, the log is in parts, and whole with its last.

/** Bytes a block has, of the disk and of the log. */
export const BLOCK = 4096;
const SIZE = 256 << 20;
/** What's written without a flush is kept in memory up to so many blocks; then it goes to the log, as a part of it. */
const PENDING_MAX = (32 << 20) / BLOCK;
/** What a log's last part begins with (or its only one), and those before it. */
const MAGIC = 0x4c4f4731;
const MORE = 0x4c4f472b;
/** Blocks put in their places in one go. */
const RUN = 256;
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
function get(h: Handle, into: Uint8Array, at: number): void {
  const n = h.read(into, { at });
  if (n !== into.length)
    throw new Error(`${n} of ${into.length} bytes were read`);
}
/** Blocks the numbers of `count` blocks take, with the log's own words before them. */
const headBlocks = (count: number): number => Math.ceil((count + 3) / WORDS);

/** A part of a log: the numbers of its blocks, and where the first of those is there. */
type Part = { numbers: Uint32Array; data: number };

export class PageDisk {
  readonly blockSize = BLOCK;
  readonly blocks: number;
  private readonly pending = new Map<number, Uint8Array>();
  /** The log's parts, where it ends, and where in it blocks are that aren't in their places yet. */
  private parts: Part[] = [];
  private end = 0;
  private readonly logged = new Map<number, number>();
  /** The log is whole: it's to be put in its places before there's another. */
  private whole = false;

  constructor(
    private readonly disk: Handle,
    private readonly log: Handle,
    size = SIZE,
    private readonly most = PENDING_MAX,
  ) {
    if (disk.getSize() < size) disk.truncate(size);
    this.blocks = Math.floor(disk.getSize() / BLOCK);
    this.recover();
  }

  read(block: number, count: number, into: Uint8Array): void {
    const out = into.subarray(0, count * BLOCK);
    const n = this.disk.read(out, { at: block * BLOCK });
    if (n < out.length) throw new Error("the disk's file is too short");
    if (this.pending.size === 0 && this.logged.size === 0) return;
    for (let i = 0; i < count; i++) {
      const p = this.pending.get(block + i);
      const at = this.logged.get(block + i);
      if (p !== undefined) out.set(p, i * BLOCK);
      else if (at !== undefined)
        get(this.log, out.subarray(i * BLOCK, (i + 1) * BLOCK), at);
    }
  }
  write(block: number, count: number, data: Uint8Array): void {
    for (let i = 0; i < count; i++)
      this.pending.set(block + i, data.slice(i * BLOCK, (i + 1) * BLOCK));
    if (this.pending.size >= this.most) this.append(MORE);
  }
  /** What was written is there from now on, all of it. */
  flush(): void {
    if (this.pending.size > 0 || (this.parts.length > 0 && !this.whole)) {
      this.append(MAGIC);
      this.whole = true;
    }
    if (this.whole) this.apply();
  }
  /** Puts what's in memory into the log, as another part of it. */
  private append(magic: number): void {
    // (One that couldn't be put in its places is all there is of what's in it.)
    if (this.whole) this.apply();
    const blocks = [...this.pending].sort(([a], [b]) => a - b);
    const count = blocks.length;
    const head = headBlocks(count);
    const bytes = new Uint8Array((head + count) * BLOCK);
    const words = new Uint32Array(bytes.buffer);
    words[0] = magic;
    words[1] = count;
    for (const [i, [block, data]] of blocks.entries()) {
      words[3 + i] = block;
      bytes.set(data, (head + i) * BLOCK);
    }
    words[2] = checksum(words, 3);
    const at = this.end;
    // (What's after it could be of one that failed.)
    if (this.log.getSize() > at) this.log.truncate(at);
    put(this.log, bytes, at);
    this.add({
      numbers: words.slice(3, 3 + count),
      data: at + head * BLOCK,
    });
    this.pending.clear();
  }
  private add(p: Part): void {
    this.parts.push(p);
    for (const [i, block] of p.numbers.entries())
      this.logged.set(block, p.data + i * BLOCK);
    this.end = p.data + p.numbers.length * BLOCK;
  }
  /** Puts a whole log's blocks where they belong, the last part's last; then there's no log. */
  private apply(): void {
    this.log.flush();
    for (const { numbers, data } of this.parts)
      for (let i = 0; i < numbers.length;) {
        let n = 1;
        while (
          i + n < numbers.length &&
          n < RUN &&
          numbers[i + n] === numbers[i] + n
        )
          n++;
        const bytes = new Uint8Array(n * BLOCK);
        get(this.log, bytes, data + i * BLOCK);
        put(this.disk, bytes, numbers[i] * BLOCK);
        i += n;
      }
    this.disk.flush();
    this.drop();
  }
  private drop(): void {
    this.log.truncate(0);
    this.log.flush();
    this.parts = [];
    this.end = 0;
    this.logged.clear();
    this.whole = false;
  }
  private recover(): void {
    const size = this.log.getSize();
    if (size === 0) return;
    while (this.end + BLOCK <= size) {
      const at = this.end;
      const first = new Uint8Array(BLOCK);
      get(this.log, first, at);
      const [magic, count, sum] = new Uint32Array(first.buffer);
      const head = headBlocks(count);
      const length = (head + count) * BLOCK;
      if (
        (magic !== MAGIC && magic !== MORE) ||
        count > this.blocks ||
        at + length > size
      )
        break;
      const bytes = new Uint8Array(length);
      get(this.log, bytes, at);
      const words = new Uint32Array(bytes.buffer);
      const numbers = words.slice(3, 3 + count);
      if (checksum(words, 3) !== sum || !numbers.every((b) => b < this.blocks))
        break;
      this.add({ numbers, data: at + head * BLOCK });
      if (magic === MORE) continue;
      this.whole = true;
      return this.apply();
    }
    this.drop();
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
