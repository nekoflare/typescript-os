// The filesystem by itself (kernel/src/fs/): what's mounted where, whom it lets do what,
// and a driver for a disk whose blocks take their time: what drivers are told to throw
// where something isn't there yet, and calls made again after that, have to add up to
// the same as if everything were.
import { print } from "jsos:intrinsics";
import { digest, parse, verify } from "../../src/shacrypt";
import { BlockCache, BlockFile, VnodeCache } from "../../src/fs/block";
import type { Extent } from "../../src/fs/block";
import { startFiles } from "../../src/fs/boot";
import { diskNumber } from "../../src/fs/devices";
import { registerDriver } from "../../src/fs/driver";
import type { BlockDevice } from "../../src/fs/driver";
import { codeOf, fail } from "../../src/fs/errors";
import type { Frames } from "../../src/fs/frames";
import { join, toBytes, toText } from "../../src/fs/names";
import { OPEN_CREATE, OPEN_TRUNCATE, unpack } from "../../src/fs/protocol";
import { perform } from "../../src/fs/server";
import type { Client, FileServer } from "../../src/fs/server";
import {
  Directory,
  FileSystem,
  ROOT,
  S_IFDIR,
  S_IFREG,
  Wait,
} from "../../src/fs/vnode";
import type { Credentials, Entry, New, Vnode } from "../../src/fs/vnode";

// ------------------------------------------------------------ a disk, and a filesystem on it
//
// Block 0 is the directory: entries of 32 bytes, name (16), permissions, owner, size (32
// bits each), used. File n has the 16 blocks from 1 + 16 * n on.

const BLOCK = 512;
const FILE_BLOCKS = 16;
const ENTRY = 32;

export class Disk implements BlockDevice {
  readonly number = diskNumber("sda");
  readonly blockSize = BLOCK;
  readonly blocks = 1 + 16 * FILE_BLOCKS;
  readonly data = new Uint8Array(this.blocks * BLOCK);
  reads = 0;
  writes = 0;
  broken = false;
  onWrite = (): void => {};
  private async later(): Promise<void> {
    for (let i = 0; i < 3; i++) await null;
    if (this.broken) fail("EIO");
  }
  async read(block: number, count: number): Promise<Uint8Array> {
    this.reads++;
    await this.later();
    return this.data.slice(block * BLOCK, (block + count) * BLOCK);
  }
  async write(block: number, data: Uint8Array): Promise<void> {
    this.writes++;
    this.onWrite();
    await this.later();
    this.data.set(data, block * BLOCK);
  }
  flush(): Promise<void> {
    return this.later();
  }
}

class SlotFile extends BlockFile {
  constructor(
    readonly slot: SlotFs,
    readonly index: number,
  ) {
    const e = slot.entry(index);
    super(
      slot,
      slot.cache.device,
      S_IFREG | e.getUint32(16, true),
      e.getUint32(20, true),
      e.getUint32(20, true),
    );
  }
  override get ino(): number {
    return this.index + 2;
  }
  override get size(): number {
    return this.slot.entry(this.index).getUint32(24, true);
  }
  protected extents(pos: number, length: number): Extent[] {
    // (In pieces, as if they were somewhere else each.)
    const out: Extent[] = [];
    for (let i = 0; i < length; i += 3 * BLOCK)
      out.push({
        at: (1 + this.index * FILE_BLOCKS) * BLOCK + pos + i,
        length: Math.min(3 * BLOCK, length - i),
      });
    return out;
  }
  protected allocate(_first: number, _count: number, size: number): void {
    if (size > FILE_BLOCKS * BLOCK) fail("EFBIG");
  }
  protected resize(length: number): void {
    if (length > FILE_BLOCKS * BLOCK) fail("EFBIG");
    this.slot.entry(this.index).setUint32(24, length, true);
    this.slot.cache.changed(0);
  }
  override saveAttributes(): void {
    const e = this.slot.entry(this.index);
    e.setUint32(16, this.mode & 0o7777, true);
    e.setUint32(20, this.uid, true);
    this.slot.cache.changed(0);
  }
  protected override destroy(): void {
    super.destroy();
    this.slot.vnodes.delete(this.index);
  }
}

class SlotRoot extends Directory {
  constructor(private readonly slot: SlotFs) {
    super(slot, S_IFDIR | 0o755, 0, 0);
    this.nlink = 2;
  }
  private entries(): { name: string; index: number }[] {
    const b = this.slot.cache.get(0);
    const out: { name: string; index: number }[] = [];
    for (let i = 0; i < BLOCK / ENTRY; i++) {
      const e = b.subarray(i * ENTRY, (i + 1) * ENTRY);
      if (e[28] !== 0)
        out.push({
          name: String.fromCharCode(...e.subarray(0, 16)).replace(/\0+$/, ""),
          index: i,
        });
    }
    return out;
  }
  private vnode(index: number): Vnode {
    return this.slot.vnodes.get(index, () => new SlotFile(this.slot, index));
  }
  find(name: string): Vnode | undefined {
    const e = this.entries().find((x) => x.name === name);
    return e === undefined ? undefined : this.vnode(e.index);
  }
  list(): Entry[] {
    return this.entries().map((e) => ({
      name: e.name,
      node: this.vnode(e.index),
    }));
  }
  isEmpty(): boolean {
    return this.entries().length === 0;
  }
  private put(index: number, name: string): void {
    const b = this.slot.cache.get(0);
    for (let i = 0; i < 16; i++) b[index * ENTRY + i] = name.charCodeAt(i) || 0;
    b[index * ENTRY + 28] = name === "" ? 0 : 1;
    this.slot.cache.changed(0);
  }
  create(name: string, what: New, _who: Credentials): Vnode {
    if (what.type !== S_IFREG) fail("EPERM");
    if (name.length > 16) fail("ENAMETOOLONG");
    const used = this.entries().map((e) => e.index);
    let index = 0;
    while (used.includes(index)) index++;
    if (index >= BLOCK / ENTRY) fail("ENOSPC");
    const e = this.slot.entry(index);
    e.setUint32(16, what.mode, true);
    e.setUint32(20, what.uid, true);
    e.setUint32(24, 0, true);
    this.put(index, name);
    return this.vnode(index);
  }
  link(): void {
    fail("EPERM");
  }
  unlink(_name: string, node: Vnode): void {
    this.put((node as SlotFile).index, "");
    node.nlink--;
  }
  move(
    _name: string,
    node: Vnode,
    _to: Directory,
    toName: string,
    old: Vnode | undefined,
  ): void {
    if (toName.length > 16) fail("ENAMETOOLONG");
    if (old !== undefined) this.unlink(toName, old);
    this.put((node as SlotFile).index, toName);
  }
}

class SlotFs extends FileSystem {
  readonly cache: BlockCache;
  readonly vnodes = new VnodeCache(8);
  readonly root: Directory;
  constructor(device: BlockDevice, frames: Frames) {
    super("slotfs", frames);
    this.cache = new BlockCache(device);
    this.root = new SlotRoot(this);
  }
  entry(index: number): DataView {
    const b = this.cache.get(0);
    return new DataView(b.buffer, b.byteOffset + index * ENTRY, ENTRY);
  }
  override get unsynced(): boolean {
    return super.unsynced || this.cache.dirty;
  }
  protected override async flush(): Promise<void> {
    await this.cache.write();
  }
}
registerDriver({
  name: "slotfs",
  mount: (device, _options, frames) =>
    new SlotFs(device ?? fail("ENODEV"), frames),
});

// ------------------------------------------------------------ the test

const USER: Credentials = { uid: 1000, gid: 1000, groups: [] };
const bytes = (s: string): Uint8Array =>
  Uint8Array.from(s, (c) => c.charCodeAt(0));
const text = (b: Uint8Array): string => String.fromCharCode(...b);

/** A call, made again as often as it has to wait. */
async function call(
  s: FileServer,
  c: Client,
  name: string,
  ...args: unknown[]
): Promise<any> {
  for (let tries = 0; ; tries++) {
    try {
      return await perform(s, c, name, args);
    } catch (e) {
      if (!(e instanceof Wait) || tries > 1000) throw e;
      await e.ready;
    }
  }
}

export async function filesTest(memory: Uint8Array): Promise<void> {
  const disk = new Disk();
  const part: BlockDevice = {
    blockSize: BLOCK,
    blocks: 8,
    readOnly: true,
    read: (block, count) => disk.read(block, count),
    write: (block, data) => disk.write(block, data),
    flush: () => disk.flush(),
  };
  const s = await startFiles({
    memory: () => memory,
    root: null,
    clock: () => 1000,
    device: (source) =>
      source === "disk0" ? disk : source === "disk0p1" ? part : null,
  });
  const heard: string[] = [];
  const c = s.connect(
    null,
    (n) => void heard.push(n.type === "watch" ? `watch ${n.key}` : `${n.type}`),
  );
  const user = s.connect(USER, () => {});
  const at = (
    name: string,
    path: string,
    who: Credentials,
    ...rest: unknown[]
  ): Promise<any> => call(s, c, name, 0, 0, path, who, ...rest);
  /** Writes a file, making it if it isn't there: that's a call of its own, after which it's written (as client.ts does). */
  const save = async (
    path: string,
    who: Credentials,
    pos: number,
    data: Uint8Array,
    flags: number,
    mode: number,
    by = c,
  ): Promise<void> => {
    const put = (f: number): Promise<any> =>
      call(s, by, "save", 0, 0, path, who, pos, data, f, mode);
    if ((await put(flags)) === 0) await put(0);
  };
  const error = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p;
      return "done";
    } catch (e) {
      return codeOf(e);
    }
  };
  const load = async (path: string, who = ROOT): Promise<string> =>
    text((await at("load", path, who, 0, 1 << 16)).data);
  const names = async (path: string): Promise<string> =>
    (await at("entries", path, ROOT)).names.sort().join(" ");
  print("--- files");

  // What's mounted.
  print(
    (await call(s, c, "mounted"))
      .map((m: any) => `${m.path} ${m.type}`)
      .join(", "),
  );
  await at("mkdir", "/mnt", ROOT, 0o755);
  print(
    `mount: ${await error(at("mount", "/mnt", USER, "slotfs", "disk0", {}))}, ${await error(at("mount", "/mnt", ROOT, "slotfs", "disk1", {}))}, ${await error(at("mount", "/mnt", ROOT, "nofs", "disk0", {}))}, ${await error(at("mount", "/mnt", ROOT, "slotfs", "disk0", {}))}`,
  );

  // Files on the disk: written in pieces, read back, once in memory and once from the disk.
  const long = Array.from({ length: 700 }, (_, i) => `line ${i}`).join("\n");
  for (let i = 0; i < long.length; i += 999)
    await save(
      "/mnt/long",
      ROOT,
      i,
      bytes(long.slice(i, i + 999)),
      OPEN_CREATE,
      0o644,
    );
  await save("/mnt/note", ROOT, -1, bytes("one "), OPEN_CREATE, 0o600);
  await at("save", "/mnt/note", ROOT, -1, bytes("two"), 0, 0);
  print(
    `${await names("/mnt")}: ${(await load("/mnt/long")) === long}, ${await load("/mnt/note")}`,
  );
  await call(s, c, "sync");
  print(`written: ${disk.writes > 0}, ${text(disk.data).includes("line 699")}`);
  print(
    `too big: ${await error(at("save", "/mnt/long", ROOT, 8190, bytes("12345"), 0, 0))}, at ${unpack(await at("stat", "/mnt/long", ROOT, true)).size}`,
  );
  print(
    `busy: ${await error(at("open", "/mnt/note", ROOT, 1, 0))}, ${await error(at("umount", "/mnt", ROOT))}`,
  );
  const held = unpack(await at("stat", "/mnt/note", ROOT, true)).id;
  await call(s, c, "release", held, 1);
  print(
    `umount: ${await error(at("umount", "/mnt", USER))}, ${await error(at("umount", "/mnt", ROOT))}, ${await names("/mnt")}.`,
  );
  await at("mount", "/mnt", ROOT, "slotfs", "disk0", { ro: "" });
  print(
    `read-only: ${(await load("/mnt/long")) === long}, ${await load("/mnt/note")}, ${await error(at("save", "/mnt/note", ROOT, 0, bytes("x"), 0, 0))}, ${await error(at("unlink", "/mnt/note", ROOT, false))}`,
  );
  await at("umount", "/mnt", ROOT);
  await at("mount", "/mnt", ROOT, "slotfs", "disk0", {});
  disk.broken = true;
  print(`broken: ${await error(load("/mnt/long"))}`);
  disk.broken = false;
  print(`mended: ${(await load("/mnt/long")) === long}`);
  await load("/mnt/note");
  disk.broken = true;
  await at("save", "/mnt/note", ROOT, 0, bytes("ONE"), 0, 0);
  print(`broken: ${await error(call(s, c, "sync"))}`);
  disk.broken = false;
  print(`mended: ${await error(call(s, c, "sync"))}`);
  await at("save", "/mnt/note", ROOT, 0, bytes("one"), 0, 0);

  // Read and written where they're mapped, and what memory there is for them.
  {
    const o = unpack((await at("open", "/mnt/note", ROOT, 3, 0)).stat);
    const { frames } = await call(s, c, "pages", o.id, 0, 1, true);
    await call(s, c, "touched", o.id, 0);
    s.frames.bytes(frames[0])[0] = 79; // O
    await call(s, c, "sync");
    print(`mapped: ${text(disk.data).includes("One two")}`);
    s.frames.bytes(frames[0])[1] = 78; // N
    await call(s, c, "unmap", o.id);
    await call(s, c, "sync");
    print(
      `unmapped: ${text(disk.data).includes("ONe two")}, ${s.frames.dirty}`,
    );
    await call(s, c, "release", o.id, 1);
    const before = s.frames.available;
    const held = await call(s, c, "lend", 1 << 20, true);
    print(
      `lent: ${held.length === before}, ${s.frames.available}; read and written all the same: ${await error(at("save", "/mnt/note", ROOT, 0, bytes("one"), 0, 0))}, ${await error(load("/mnt/note"))}`,
    );
    await call(s, c, "give", held);
    print(
      `given back: ${await load("/mnt/note")}, ${s.frames.available === before}`,
    );
  }

  // Names: renamed over, taken away, linked; across filesystems.
  await at("rename", "/mnt/note", ROOT, 0, "/mnt/long");
  print(
    `renamed: ${await names("/mnt")}: ${await load("/mnt/long")}; ${await error(at("rename", "/mnt/long", ROOT, 0, "/tmp/long"))}, ${await error(at("link", "/mnt/long", ROOT, 0, "/mnt/again", false))}`,
  );
  print(
    `mounted on: ${await error(at("unlink", "/mnt", ROOT, true))}, ${await error(at("rename", "/mnt", ROOT, 0, "/mount"))}; ${await at("realpath", "/mnt/../mnt/./long", ROOT)}`,
  );

  // Whom it lets do what, and that a client that isn't trusted can't say it's somebody else.
  await save("/tmp/secret", ROOT, 0, bytes("root's"), OPEN_CREATE, 0o600);
  print(
    `permissions: ${await error(load("/tmp/secret", USER))}, ${await error(call(s, user, "load", 0, 0, "/tmp/secret", ROOT, 0, 10))}, ${await error(at("unlink", "/tmp/secret", USER, false))}, ${await error(call(s, user, "open", 0, 0, "/", ROOT, 1, 0))}`,
  );
  await save(
    "/tmp/mine",
    ROOT,
    0,
    bytes("user's"),
    OPEN_CREATE | OPEN_TRUNCATE,
    0o640,
    user,
  );
  print(
    `whose: ${unpack(await at("stat", "/tmp/mine", ROOT, true)).uid}, ${await error(call(s, user, "chown", 0, 0, "/tmp/mine", ROOT, true, 0, -1))}, ${await error(call(s, user, "mount", 0, 0, "/tmp", ROOT, "tmpfs", "none", {}))}`,
  );

  // Watching, and what has lost its last name while it's held.
  heard.length = 0;
  await at("watch", "/tmp", ROOT, 7);
  await at("save", "/tmp/mine", ROOT, 0, bytes("U"), 0, 0);
  await at("unlink", "/tmp/mine", ROOT, false);
  await call(s, c, "unwatch", 7);
  await save("/tmp/other", ROOT, 0, bytes("o"), OPEN_CREATE, 0o644);
  print(`heard: ${heard.join(", ")}`);
  const free = s.frames.available;
  const o = unpack((await at("open", "/tmp/other", ROOT, 3, 0)).stat);
  const { frames } = await call(s, c, "pages", o.id, 0, 8, true);
  await call(s, user, "stat", 0, 0, "/tmp/other", ROOT, true);
  print(
    `mapped: ${frames.length}, ${String.fromCharCode(s.frames.bytes(frames[0])[0])}; unlinked: ${(await at("unlink", "/tmp/other", ROOT, false)) === o.id}`,
  );
  await call(s, c, "release", o.id, 1);
  print(`its frame: ${s.frames.available === free}`);
  await call(s, c, "unmap", o.id);
  print(`and then: ${s.frames.available === free + 1}`);

  // The disk itself, as /dev has it, and a partition of it.
  {
    const about = {
      sectorSize: BLOCK,
      readOnly: false,
      partId: "",
      partScheme: "",
      parted: false,
      description: "",
      removable: false,
      disk: "disk0",
    };
    const whole = { ...about, name: "disk0", number: 1, sectors: disk.blocks };
    const part = {
      ...about,
      name: "disk0p1",
      number: 2,
      sectors: 8,
      readOnly: true,
    };
    const rewritten: string[] = [];
    s.devfs!.onWritten = (d) => void rewritten.push(d.name);
    disk.onWrite = () => s.devfs!.written("disk0", "disk0");
    s.setDisks([whole, part]);
    const dev = await names("/dev");
    const open = async (path: string, flags: number): Promise<number> =>
      unpack((await at("open", path, ROOT, flags, 0)).stat).id;
    const close = async (id: number): Promise<void> =>
      void (await call(s, c, "release", id, 1));
    print(
      `disks: ${dev.includes("disk0 ")}, ${dev.includes("disk0p1")}; mounted: ${await error(open("/dev/disk0", 2))}, ${await error(open("/dev/disk0p1", 2))}`,
    );
    // (The first two names in the directory.)
    const named = (b: Uint8Array): string =>
      text(b.filter((_, i) => i % ENTRY < 6)).replaceAll("\0", ".");
    const raw = async (): Promise<string> =>
      named((await at("load", "/dev/disk0", ROOT, 0, 2 * ENTRY)).data);
    const before = await raw();
    await at("rename", "/mnt/long", ROOT, 0, "/mnt/LONG");
    await call(s, c, "sync");
    print(`written where it's mounted: ${before}, ${await raw()}`);
    await at("umount", "/mnt", ROOT);
    const id = await open("/dev/disk0", 3);
    print(
      `written: ${await error(at("mount", "/mnt", ROOT, "slotfs", "disk0", {}))}, ${await error(at("mount", "/mnt", ROOT, "slotfs", "disk0p1", {}))}; ${rewritten.length}`,
    );
    await close(id);
    // (Nobody waits for it but who mounts it.)
    await at("save", "/dev/disk0", ROOT, 1, bytes("xx"), 0, 0);
    print(
      `mounted then: ${await error(at("mount", "/mnt", ROOT, "slotfs", "disk0", {}))}, ${await names("/mnt")}; ${rewritten.length > 0}, ${named(disk.data.subarray(0, 2 * ENTRY))}`,
    );
    await at("umount", "/mnt", ROOT);
    print(
      `its end: ${await error(at("save", "/dev/disk0", ROOT, disk.blocks * BLOCK, bytes("x"), 0, 0))}, ${await error(at("truncate", "/dev/disk0", ROOT, 0))}`,
    );
    disk.broken = true;
    await error(at("save", "/dev/disk0", ROOT, 0, bytes("Lo"), 0, 0));
    print(`broken: ${await error(call(s, c, "sync"))}`);
    disk.broken = false;
    const held = await open("/dev/disk0", 1);
    s.setDisks([part]);
    print(
      `gone: ${await error(load("/dev/disk0"))}, ${await error(call(s, c, "read", held, 0, 10))}, ${(await names("/dev")).includes("disk0 ")}`,
    );
    await close(held);
    s.setDisks([whole, part]);
    print(`back: ${await raw()}`);
    print(
      `memory: ${(await at("load", "/dev/zero", ROOT, 0, 5)).data.join("")}, ${(await at("load", "/dev/null", ROOT, 0, 5)).data.length}, ${await error(at("save", "/dev/full", ROOT, 0, bytes("x"), 0, 0))}, ${await error(at("save", "/dev/null", ROOT, 0, bytes("x"), 0, 0))}`,
    );
  }

  print(
    `names: ${toText(toBytes("naïve ☃ 😀")) === "naïve ☃ 😀"}, ${toBytes(toText("a\xff\xc3(")) === "a\xff\xc3("}, ${join("/a/b", "../c//./d")}`,
  );

  // Passwords, as `openssl passwd` has them.
  const kept = [
    "$6$abcdefgh$bp46WUxDu2cphMRE0PvVJlqas2imuSq186YS793XKfmqn9XUEL17HECskUTZInaNigNndLLYc7A6yWBmFEFn3/",
    "$5$saltstring$5B8vYYiY.CVt1RlTTf8KbXBH3hsxY/GNooZaBBGWEc5",
  ];
  print(
    `passwords: ${await verify("hello", kept[0])}, ${await verify("hello ", kept[0])}, ${await verify("Hello world!", kept[1])}`,
  );
  print(
    `${await digest("we have a short salt string but not a short password", { wide: true, rounds: 1400, salt: "short" })}`,
  );
  print(
    `${JSON.stringify(parse("$6$rounds=10$roundstoolow$x"))}, ${parse("$1$salt$x")}, ${parse("")}`,
  );
}
