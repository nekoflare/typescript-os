// The filesystem's vnodes this kernel has: programs' open files, working directories and
// mappings. Each is held there for as long as somebody here uses it. Regular files'
// pages are mapped from the very frames the filesystem keeps them in.
import { TRANSFER_BYTES, TRANSFER_FRAME } from "@/fs/frames";
import { OPEN_DIRECTORY, OPEN_EXEC, unpack } from "@/fs/protocol";
import type { Listing, Notice, Opened, PackedStat, Stat } from "@/fs/protocol";
import { ROOT } from "@/fs/vnode";
import type { Credentials } from "@/fs/vnode";
import { PAGE } from "./pool";
import type { Pool } from "./pool";
import { DISK } from "./abi";
import { EISDIR, ENOTTY, EOPNOTSUPP, SysError, fail } from "./errno";
import { Pipe, openFifo } from "./pipe";
import { Later, errnoOf } from "./port";
import type { Args, FilePort, Result } from "./port";
import type { CallName } from "@/fs/server";
import type { Kernel, Thread } from "./process";
import {
  Inode,
  O_APPEND,
  OpenFile,
  S_IFBLK,
  S_IFCHR,
  S_IFDIR,
  S_IFIFO,
  S_IFMT,
  S_IFREG,
} from "./vfs";
import type { PagedInode } from "./vfs";

/** Files nobody uses whose pages are remembered; of all memory, how much those pages may be. */
const IDLE_MAX = 256;
const IDLE_PART = 8;
/** Pages asked for at once. */
const CLUSTER = 16;

export class Node extends Inode {
  readonly type: number;
  readonly rdev: number;
  /** How often it's held, as the filesystem counts. */
  holds = 0;
  /** It has lost its last name: nobody will find it again. */
  gone = false;
  /** A FIFO's bytes; what a socket's name is bound to. */
  pipe: Pipe | null = null;
  bound: unknown = null;

  constructor(
    readonly nodes: Nodes,
    readonly id: number,
    s: PackedStat,
  ) {
    super();
    this.type = s[3] & S_IFMT;
    this.rdev = s[7];
  }
  stat(): Stat {
    return unpack(this.nodes.call("stat", 0, this.id, "", ROOT, true));
  }
  override released(): void {
    if (this.users === 0) this.nodes.drop(this);
  }
  open(t: Thread | null, flags: number): OpenFile {
    switch (this.type) {
      case S_IFDIR:
        return new DirectoryOpen(this, flags, this.nodes);
      case S_IFCHR:
        return this.nodes.kernel.openDevice(this, t, flags);
      case S_IFIFO:
        return openFifo(t, this, (this.pipe ??= new Pipe()), flags);
    }
    return fail(EOPNOTSUPP);
  }
}

/** A regular file, or a block device. */
export class FileNode extends Node implements PagedInode {
  /** Its pages' frames, as far as they're known, and all those it was ever told of. */
  private readonly frames = new Map<number, number>();
  private known: number[] = [];
  private version = 0;

  get pool(): Pool {
    return this.nodes.kernel.pool;
  }
  /** It's that version now: what was known of another one is forgotten. */
  renew(version: number): void {
    if (version !== this.version) this.forget();
    this.version = version;
  }
  /** It isn't what it was. */
  forget(): void {
    this.frames.clear();
    for (const f of this.known) this.pool.wrote(f);
  }
  /** Something of it is worth remembering. */
  get cached(): boolean {
    return !this.gone && this.type === S_IFREG && this.frames.size > 0;
  }
  /** Its frames are the filesystem's again. */
  unmap(): void {
    this.forget();
    if (this.known.length === 0) return;
    for (const f of this.known) this.pool.disown(f);
    this.known = [];
    this.nodes.port.tell("unmap", this.id);
  }

  override open(_t: Thread | null, flags: number): OpenFile {
    return new FileOpen(this, flags, this.nodes);
  }
  /** A page's frame: 0 past the end, -1 if there's no memory for it. */
  private load(index: number): number {
    const f = this.frames.get(index);
    if (f !== undefined) return f;
    const { frames, version } = this.nodes.call(
      "pages",
      this.id,
      index,
      CLUSTER - (index % CLUSTER),
      this.pool.floor === 0,
    );
    if (version !== this.version) this.forget();
    this.version = version;
    for (let i = 0; i < frames.length && frames[i] !== 0; i++) {
      this.frames.set(index + i, frames[i]);
      if (this.pool.own(frames[i])) this.known.push(frames[i]);
    }
    return frames.length === 0 ? 0 : frames[0] === 0 ? -1 : frames[0];
  }
  /** Its pages that are known, whoever uses them. */
  get pages(): number {
    return this.known.length;
  }
  pageFrame(index: number): number {
    let f: number;
    try {
      f = this.load(index);
    } catch (e) {
      return this.nodes.unavailable(e);
    }
    if (f > 0) this.pool.ref(f);
    return f;
  }
  frameAt(index: number): number {
    return Math.max(0, this.load(index));
  }
  mapped(delta: number): void {
    this.users += delta;
    if (delta < 0) this.released();
  }
  knownFrame(index: number): number {
    const f = this.frames.get(index);
    if (f === undefined) return 0;
    this.pool.ref(f);
    return f;
  }
  markDirty(index: number): number {
    try {
      this.nodes.call("touched", this.id, index);
      return 1;
    } catch (e) {
      return this.nodes.unavailable(e);
    }
  }
  /** Reads what's mapped anyway (programs' headers). */
  peek(out: Uint8Array, pos: number, size: number): number {
    const n = Math.max(0, Math.min(out.length, size - pos));
    for (let i = 0; i < n;) {
      const off = (pos + i) % PAGE;
      const k = Math.min(PAGE - off, n - i);
      const f = this.frameAt(Math.floor((pos + i) / PAGE));
      if (f === 0) return i;
      out.set(this.pool.u8.subarray(f * PAGE + off, f * PAGE + off + k), i);
      i += k;
    }
    return n;
  }
}

export class FileOpen extends OpenFile {
  constructor(
    readonly file: FileNode,
    flags: number,
    private readonly nodes: Nodes,
  ) {
    super(file, flags);
  }
  override get seekable(): boolean {
    return true;
  }
  read(_t: Thread, out: Uint8Array): number {
    const n = this.readAt(out, this.pos);
    this.pos += n;
    return n;
  }
  write(_t: Thread, data: Uint8Array): number {
    this.transfer(data.length).set(data);
    return this.put(data.length, this.flags & O_APPEND ? -1 : this.pos);
  }
  override readAt(out: Uint8Array, pos: number): number {
    const b = this.fetch(out.length, pos);
    out.set(b);
    return b.length;
  }
  override writeAt(data: Uint8Array, pos: number): number {
    this.transfer(data.length).set(data);
    return this.put(data.length, pos, false);
  }
  override control(t: Thread, request: number, data: Uint8Array): number {
    if (this.file.type !== S_IFBLK) return fail(ENOTTY);
    const d = new DataView(data.buffer);
    switch (request) {
      case DISK.DIOCGSECTORSIZE:
        d.setUint32(0, this.nodes.call("sectorSize", this.file.id), true);
        return 0;
      case DISK.DIOCGMEDIASIZE:
        d.setBigInt64(0, BigInt(this.file.size), true);
        return 0;
      case DISK.DIOCGFLUSH:
        return sync(t);
    }
    return fail(ENOTTY);
  }

  // What's read and written is in the transfer area, until the next call.

  /** Where data to be written is put. */
  transfer(length: number): Uint8Array {
    return this.nodes.port.memory.bytes.subarray(
      TRANSFER_FRAME * PAGE,
      TRANSFER_FRAME * PAGE + length,
    );
  }
  /** Reads: as much as there is of it. */
  fetch(length: number, pos: number): Uint8Array {
    return this.transfer(
      this.nodes.call(
        "read",
        this.file.id,
        pos,
        Math.min(length, TRANSFER_BYTES),
      ),
    );
  }
  /** Writes what's there: how much of it was; the position goes to the end of it. */
  put(length: number, pos: number, move = true): number {
    const [n, end] = this.nodes.call(
      "write",
      this.file.id,
      pos,
      length,
      this.file.pool.floor === 0,
    );
    if (move) this.pos = end;
    return n;
  }
}

class DirectoryOpen extends OpenFile {
  // The entries as they were when reading began (rewinding looks again).
  private listing: Listing | null = null;
  constructor(
    private readonly node: Node,
    flags: number,
    private readonly nodes: Nodes,
  ) {
    super(node, flags);
  }
  override get seekable(): boolean {
    return true;
  }
  read(): number {
    return fail(EISDIR);
  }
  write(): number {
    return fail(EISDIR);
  }
  override readdir(
    t: Thread,
    emit: (ino: number, next: number, type: number, name: string) => boolean,
  ): void {
    if (this.listing === null || this.pos === 0) {
      this.listing = this.nodes.call("list", this.node.id);
      if (this.listing.portal !== null) {
        // /dev/fd: whoever looks sees its own descriptors.
        for (const [fd, e] of t.proc.fds.fds.entries()) {
          if (e === null) continue;
          this.listing.names.push(String(fd));
          this.listing.inos.push(fd + 1);
          this.listing.types.push(e.file.inode.type);
        }
      }
    }
    const { names, inos, types, parent } = this.listing;
    while (this.pos < names.length + 2) {
      const i = this.pos;
      const ok =
        i === 0
          ? emit(this.node.stat().ino, 1, 4, ".")
          : i === 1
            ? emit(parent, 2, 4, "..")
            : emit(inos[i - 2], i + 1, types[i - 2] >> 12, names[i - 2]);
      if (!ok) return;
      this.pos++;
    }
  }
}

/** Everything there is to write goes to where it's kept: what's waited for is the whole of it. */
export function sync(t: Thread): number {
  if (t.call.synced === undefined) {
    t.call.synced = "";
    t.kernel.nodes.call("sync");
  }
  return t.call.synced === "" ? 0 : fail(errnoOf(t.call.synced));
}

/** All the nodes there are. */
export class Nodes {
  private readonly nodes = new Map<number, Node>();
  /** Files nobody uses, which are remembered: the one used longest ago first. */
  private readonly idle = new Set<FileNode>();
  /** A thread can wait: what it's for is done again once there's what it waits for. */
  mayWait = false;
  /** What a page that isn't there waits for. */
  private awaited: Later | null = null;

  constructor(
    readonly kernel: Kernel,
    readonly port: FilePort,
  ) {
    port.onNotice = (n) => this.notice(n);
  }
  /** Asks the filesystem: throws a Later where that takes a while, if a thread can wait, and else waits. */
  call<K extends CallName>(name: K, ...args: Args<K>): Awaited<Result<K>> {
    return this.mayWait
      ? this.port.attempt(name, ...args)
      : this.port.call(name, ...args);
  }
  /** Does something whole: what it asks is waited for. */
  whole<R>(f: () => R): R {
    const was = this.mayWait;
    this.mayWait = false;
    try {
      return f();
    } finally {
      this.mayWait = was;
    }
  }
  /** Why a page can't be had, as PageSource says it. */
  unavailable(e: unknown): number {
    if (e instanceof Later) {
      this.awaited = e;
      return -2;
    }
    if (e instanceof SysError) return 0;
    throw e;
  }
  /** What the page that wasn't there last waits for (null: nothing). */
  takeAwaited(): Later | null {
    const l = this.awaited;
    this.awaited = null;
    return l;
  }
  /** Guest memory couldn't be had: if that's because it isn't there yet, it's waited for. */
  orWait(): void {
    const l = this.takeAwaited();
    if (l !== null) throw l;
  }
  /** What the filesystem holds for us from now on, as a node: for somebody to use, or to be released(). */
  take(o: Pick<Opened, "stat" | "version">): Node {
    const id = o.stat[0];
    let n = this.nodes.get(id);
    if (n === undefined) {
      const type = o.stat[3] & S_IFMT;
      n =
        type === S_IFREG || type === S_IFBLK
          ? new FileNode(this, id, o.stat)
          : new Node(this, id, o.stat);
      this.nodes.set(id, n);
    }
    if (n instanceof FileNode) {
      n.renew(o.version);
      this.idle.delete(n);
    }
    n.holds++;
    return n;
  }
  find(id: number): Node | undefined {
    return this.nodes.get(id);
  }
  /** Nobody uses it. */
  drop(n: Node): void {
    if (n.holds > 0) this.port.tell("release", n.id, n.holds);
    n.holds = 0;
    if (n instanceof FileNode && n.cached) {
      this.idle.delete(n);
      this.idle.add(n);
      let pages = 0;
      for (const i of this.idle) pages += i.pages;
      for (const oldest of this.idle) {
        if (
          this.idle.size <= IDLE_MAX &&
          pages <= this.port.memory.bytes.length / PAGE / IDLE_PART
        )
          return;
        pages -= oldest.pages;
        this.forget(oldest);
      }
      return;
    }
    this.forget(n);
  }
  /** Files nobody uses are forgotten: whether there were any. */
  letGo(): boolean {
    const any = this.idle.size > 0;
    for (const n of [...this.idle]) this.forget(n);
    this.port.flush();
    return any;
  }
  private forget(n: Node): void {
    if (n instanceof FileNode) {
      this.idle.delete(n);
      n.unmap();
    }
    this.nodes.delete(n.id);
  }
  /** It has lost its last name. */
  gone(id: number): void {
    const n = this.nodes.get(id);
    if (n === undefined) return;
    n.gone = true;
    if (n.users === 0) this.forget(n);
  }
  private notice(n: Notice): void {
    if (n.type === "gone") this.gone(n.id);
    else if (n.type === "changed") {
      const node = this.nodes.get(n.id);
      if (node instanceof FileNode) node.forget();
    }
  }
  /** A directory that may be searched, to be used (and then released()). */
  directory(root: number, at: number, path: string, who: Credentials): Node {
    return this.take(
      this.call("open", root, at, path, who, OPEN_EXEC | OPEN_DIRECTORY, 0),
    );
  }
}
