// devfs: /dev. It's a tmpfs (pseudo-terminals, and whatever else root makes there), that
// has a block device for each disk and partition there is, as they come and go. What's in
// one is the disk's bytes, in pages like any file's: read ahead, written back, mapped.
//
// What a filesystem on the same disk has in memory is its own. So a disk isn't written
// through its device while it (or what it's a part of, or a part of it) is mounted or is
// written as another device, and isn't mounted while it's written; what was read of it
// is read again once somebody else has written it.
import { BlockFile } from "./block";
import type { Extent } from "./block";
import { diskNumber } from "./devices";
import { registerDriver } from "./driver";
import type { BlockDevice } from "./driver";
import { fail } from "./errors";
import type { Frames } from "./frames";
import type { DiskInfo } from "./protocol";
import { Tmpfs } from "./tmpfs";
import { S_IFBLK, Wait } from "./vnode";
import type { Mount } from "./vnode";

/** Where devices are. */
const PLACE = "/dev/";

export class DiskFile extends BlockFile {
  /** Somebody has it open for writing, or had, and it isn't all written. */
  private writing = false;
  /** Somebody else wrote what may be here. */
  stale = false;
  /** There's no such disk any more. */
  private gone = false;
  /** Written since the disk was last told to keep it. */
  unkept = false;
  /** It couldn't: only who syncs has it told again. */
  refused = false;

  constructor(
    private readonly devfs: DevFs,
    readonly disk: DiskInfo,
    private readonly under: BlockDevice,
    rdev: number,
  ) {
    super(
      devfs,
      {
        blockSize: under.blockSize,
        blocks: under.blocks,
        readOnly: under.readOnly ?? false,
        read: (block, count) => under.read(block, count),
        write: (block, data) =>
          devfs.write(disk, () => under.write(block, data)),
        flush: () => under.flush(),
      },
      S_IFBLK | 0o600,
      0,
      0,
    );
    this.rdev = rdev;
  }
  override get size(): number {
    return this.device.blocks * this.device.blockSize;
  }
  override get blocks(): number {
    return 0;
  }
  protected extents(pos: number, length: number): Extent[] {
    return [{ at: pos, length: Math.min(length, this.size - pos) }];
  }
  protected allocate(): void {}
  protected resize(): void {}
  override truncate(): void {
    fail("EINVAL");
  }
  /** It's about to be used: it's there, and what's here of it is what's there. */
  private look(): void {
    if (this.gone) fail("ENXIO");
    if (!this.stale || this.mapped > 0 || this.busy) return;
    this.stale = false;
    this.refetch();
  }
  protected override bring(first: number, count: number, need: number): number {
    this.look();
    return super.bring(first, count, need);
  }
  override write(data: Uint8Array, pos: number, root: boolean): number {
    this.look();
    if (data.length > 0 && pos >= this.size) fail("ENOSPC");
    this.writing = true;
    return super.write(data.subarray(0, this.size - pos), pos, root);
  }

  /** Whether some of it is the same as of another. */
  overlaps(other: DiskInfo): boolean {
    const { name, disk } = this.disk;
    return (
      disk === other.disk &&
      (name === other.name || name === disk || other.name === disk)
    );
  }
  /** Nobody may be writing it, and what was written is there first. */
  private settled(): void {
    if (!this.writing) return;
    if (this.holds > 0) fail("EBUSY");
    throw new Wait(this.writeBack());
  }
  /** It's about to be opened for writing, which nothing may be in the way of. */
  claim(mounts: readonly Mount[]): void {
    if (this.gone) fail("ENXIO");
    if (this.device.readOnly) fail("EROFS");
    for (const o of this.devfs.others(this)) o.settled();
    for (const m of mounts) {
      const on = m.source.startsWith(PLACE)
        ? this.devfs.find(m.source.slice(PLACE.length))
        : undefined;
      if (on !== undefined && this.overlaps(on.disk)) fail("EBUSY");
    }
    this.writing = true;
  }
  /** It's about to be mounted. */
  settle(): void {
    for (const d of [this, ...this.devfs.others(this)]) d.settled();
  }

  override released(): void {
    super.released();
    // (As nobody has it open any more, what was written goes there.)
    if (this.holds === 0 && this.writing && !this.gone)
      void this.writeBack().catch(() => {});
  }
  protected override async after(): Promise<void> {
    if (this.holds > 0 || !this.writing) return;
    // (What was written meanwhile is to be there, too.)
    if (this.fs.changedFiles.has(this))
      return this.afterWrites(() => void this.writeBack().catch(() => {}));
    this.writing = false;
    this.devfs.onWritten(this.disk);
  }
  /** The disk went. */
  remove(): void {
    this.gone = true;
    this.destroy();
  }
}

export class DevFs extends Tmpfs {
  private readonly disks = new Map<string, DiskFile>();
  /** Whose writing it is that a device is asked for. */
  private writer: DiskInfo | null = null;
  /** Called when what's written of a disk is there, and nobody writes it any more. */
  onWritten: (disk: DiskInfo) => void = () => {};

  constructor(frames: Frames) {
    super(frames, 0o755, "devfs");
  }
  find(name: string): DiskFile | undefined {
    return this.disks.get(name);
  }
  others(of: DiskFile): DiskFile[] {
    return [...this.disks.values()].filter(
      (d) => d !== of && d.overlaps(of.disk),
    );
  }
  /** These are the disks there are. */
  update(
    disks: readonly DiskInfo[],
    open: (name: string) => BlockDevice | null,
  ): void {
    let changed = false;
    const now = new Map(disks.map((d) => [d.name, d]));
    for (const [name, node] of [...this.disks]) {
      const d = now.get(name);
      if (
        d !== undefined &&
        d.sectors === node.disk.sectors &&
        d.sectorSize === node.disk.sectorSize &&
        d.readOnly === node.disk.readOnly &&
        node.nlink > 0
      )
        continue;
      this.disks.delete(name);
      if (this.root.find(name) === node) this.root.unlink(name, node);
      node.remove();
      node.released();
      changed = true;
    }
    for (const d of disks) {
      if (this.disks.has(d.name) || this.root.find(d.name) !== undefined)
        continue;
      const on = open(d.name);
      if (on === null) continue;
      const node = new DiskFile(this, d, on, diskNumber(d.name));
      this.disks.set(d.name, node);
      this.root.adopt(d.name, node);
      changed = true;
    }
    if (changed) this.root.notify();
  }
  /** (Its own devices' writing.) */
  write(by: DiskInfo, write: () => Promise<void>): Promise<void> {
    const node = this.disks.get(by.name);
    if (node !== undefined) {
      node.unkept = true;
      node.refused = false;
    }
    this.writer = by;
    try {
      return write();
    } finally {
      this.writer = null;
    }
  }
  /** Something is written to a disk: what others have of that isn't what it was. */
  written(name: string, disk: string): void {
    for (const d of this.disks.values())
      if (
        d.disk.name !== this.writer?.name &&
        d.overlaps({ ...d.disk, name, disk })
      )
        d.stale = true;
  }
  protected override async flush(): Promise<void> {
    let failure: unknown = null;
    for (const d of this.disks.values()) {
      if (!d.unkept) continue;
      d.unkept = false;
      try {
        await d.device.flush();
      } catch (e) {
        d.unkept = d.refused = true;
        failure ??= e;
      }
    }
    if (failure !== null) throw failure;
  }
  override get unsynced(): boolean {
    return (
      super.unsynced ||
      [...this.disks.values()].some((d) => d.unkept && !d.refused)
    );
  }
}

registerDriver({
  name: "devfs",
  mount: (_device, _options, frames) => new DevFs(frames),
});
