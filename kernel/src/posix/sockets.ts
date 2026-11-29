// Sockets: AF_UNIX streams, sequenced packets and datagrams, with file
// descriptors sent along (SCM_RIGHTS). AF_INET isn't here yet.
import * as E from "./errno";
import { fail } from "./errno";
import { ByteQueue } from "./pipe";
import type { Cpu } from "../riscv/cpu";
import type { Kernel, Thread } from "./process";
import { SIG } from "./signals";
import { at, fileOf, gatherBytes, iovecLength, iovecs, newFd, scatterBytes } from "./syscalls";
import {
  FileSystem, Inode, O_CLOEXEC, O_NONBLOCK, OpenFile, POLLHUP, POLLIN, POLLOUT, S_IFSOCK, SocketNode, TmpDirectory, W_OK, WaitQueue, bytesOf, forCreation, resolve, stringOf,
} from "./vfs";

const AF_UNIX = 1;
const SOCK_STREAM = 1;
const SOCK_DGRAM = 2;
const SOCK_SEQPACKET = 5;
const BUFFER = 212992;

type Packet = { data: Uint8Array; files: OpenFile[]; from: string };

class SocketInode extends Inode {
  constructor(fs: FileSystem) {
    super(fs, S_IFSOCK | 0o777, 0, 0);
    this.nlink = 0;
  }
  open(): OpenFile {
    return fail(E.ENXIO);
  }
}

/** Names that aren't in a directory ("\0name"). */
const abstract = new Map<string, Socket>();

export class Socket extends OpenFile {
  /** A stream's bytes, and the files sent with them (at which byte). */
  private stream = new ByteQueue(BUFFER);
  private received = 0;
  private sentFiles: { at: number; files: OpenFile[] }[] = [];
  /** Datagrams and packets. */
  private packets: Packet[] = [];
  private queued = 0;
  peer: Socket | null = null;
  name = "";
  peerName = "";
  private node: SocketNode | null = null;
  listening = -1;
  private backlog: Socket[] = [];
  private readonly canRead = new WaitQueue();
  private readonly canWrite = new WaitQueue();
  private shutRead = false;
  private shutWrite = false;
  connected = false;
  private error = 0;
  creds = { pid: 0, uid: 0, gid: 0 };

  constructor(
    fs: FileSystem,
    readonly kind: number,
    flags: number,
  ) {
    super(new SocketInode(fs), 2 | flags);
  }
  static pair(a: Socket, b: Socket): void {
    a.peer = b;
    b.peer = a;
    a.connected = b.connected = true;
    a.peerName = b.name;
    b.peerName = a.name;
  }

  bind(t: Thread, name: string): void {
    if (this.name !== "") fail(E.EINVAL);
    if (name.charCodeAt(0) === 0) {
      if (abstract.has(name)) fail(E.EADDRINUSE);
      abstract.set(name, this);
    } else {
      let where;
      try {
        where = forCreation(t.walker, at(t, -100, name), name);
      } catch (e) {
        if (e instanceof E.SysError && e.errno === E.EEXIST) fail(E.EADDRINUSE);
        throw e;
      }
      if (!(where.dir instanceof TmpDirectory)) fail(E.EACCES);
      const node = new SocketNode(where.dir.fs, 0o777 & ~t.proc.umask, t.proc.euid, t.proc.egid);
      node.bound = this;
      where.dir.insert(where.name, node);
      this.node = node;
    }
    this.name = name;
  }
  private static find(t: Thread, name: string): Socket {
    if (name.charCodeAt(0) === 0) return abstract.get(name) ?? fail(E.ECONNREFUSED);
    const i = resolve(t.walker, at(t, -100, name), name);
    if (!(i instanceof SocketNode)) fail(E.ECONNREFUSED);
    i.check(t.proc, W_OK);
    return i.bound instanceof Socket ? i.bound : fail(E.ECONNREFUSED);
  }
  listen(t: Thread, backlog: number): void {
    if (this.kind === SOCK_DGRAM) fail(E.EOPNOTSUPP);
    if (this.name === "") fail(E.EINVAL);
    this.listening = Math.max(1, Math.min(backlog, 128));
    this.creds = { pid: t.proc.pid, uid: t.proc.euid, gid: t.proc.egid };
  }
  connect(t: Thread, name: string): void {
    if (this.kind !== SOCK_DGRAM && this.connected) fail(E.EISCONN);
    const to = Socket.find(t, name);
    if (to.kind !== this.kind) fail(E.EPROTOTYPE);
    if (this.kind === SOCK_DGRAM) {
      this.peer = to;
      this.peerName = name;
      return;
    }
    if (to.listening < 0) fail(E.ECONNREFUSED);
    if (to.backlog.length >= to.listening) {
      if (this.flags & O_NONBLOCK) fail(E.EAGAIN);
      t.block([to.canWrite]);
    }
    const s = new Socket(this.inode.fs, this.kind, 0);
    s.name = to.name;
    s.creds = { pid: t.proc.pid, uid: t.proc.euid, gid: t.proc.egid };
    this.creds = to.creds;
    Socket.pair(this, s);
    to.backlog.push(s);
    to.canRead.wake();
  }
  accept(t: Thread): Socket {
    if (this.listening < 0) fail(E.EINVAL);
    const s = this.backlog.shift();
    if (s === undefined) {
      if (this.flags & O_NONBLOCK) fail(E.EAGAIN);
      return t.block([this.canRead]);
    }
    this.canWrite.wake();
    return s;
  }

  read(t: Thread, out: Uint8Array): number {
    return this.receive(t, out, 0).n;
  }
  write(t: Thread, data: Uint8Array): number {
    return this.send(t, data, [], null, 0);
  }

  send(t: Thread, data: Uint8Array, files: OpenFile[], name: string | null, flags: number): number {
    const nonblock = (this.flags & O_NONBLOCK) !== 0 || (flags & 0x40) !== 0;
    const pipe = (): never => {
      if (!(flags & 0x4000)) t.proc.signalThread(t, { signo: SIG.PIPE, code: 0, pid: t.proc.pid, uid: t.proc.ruid });
      return fail(E.EPIPE);
    };
    if (this.shutWrite) return pipe();
    if (this.kind === SOCK_DGRAM) {
      const to = name !== null ? Socket.find(t, name) : this.peer;
      if (to === null) return fail(E.ENOTCONN);
      if (to.refs === 0) return fail(E.ECONNREFUSED);
      return to.deliver(t, data, files, this.name, nonblock);
    }
    const to = this.peer;
    if (!this.connected) return fail(E.ENOTCONN);
    if (to === null || to.shutRead) return pipe();
    if (this.kind === SOCK_SEQPACKET) return to.deliver(t, data, files, this.name, nonblock);
    let done = t.call.done ?? 0;
    if (files.length > 0 && done === 0) {
      to.sentFiles.push({ at: to.received + to.stream.length, files: files.map((f) => f.ref()) });
    }
    while (done < data.length) {
      if (this.peer === null) return done > 0 ? done : pipe();
      const n = Math.min(data.length - done, to.stream.room);
      if (n === 0) {
        if (nonblock) return done > 0 ? done : fail(E.EAGAIN);
        t.block([to.canWrite]);
      }
      to.stream.push(data.subarray(done, done + n));
      done += n;
      t.call.done = done;
      to.canRead.wake();
    }
    return done;
  }
  private deliver(t: Thread, data: Uint8Array, files: OpenFile[], from: string, nonblock: boolean): number {
    if (data.length > BUFFER) fail(E.EMSGSIZE);
    if (this.queued + data.length > BUFFER) {
      if (nonblock) fail(E.EAGAIN);
      t.block([this.canWrite]);
    }
    this.packets.push({ data: data.slice(), files: files.map((f) => f.ref()), from });
    this.queued += data.length;
    this.canRead.wake();
    return data.length;
  }

  receive(t: Thread, out: Uint8Array, flags: number): { n: number; files: OpenFile[]; from: string; truncated: boolean } {
    const nonblock = (this.flags & O_NONBLOCK) !== 0 || (flags & 0x40) !== 0;
    const peek = (flags & 2) !== 0;
    if (this.error !== 0) {
      const e = this.error;
      this.error = 0;
      fail(e);
    }
    if (this.kind !== SOCK_STREAM) {
      const p = this.packets[0];
      if (p === undefined) {
        if (this.shutRead || (this.kind === SOCK_SEQPACKET && this.peer === null)) {
          if (!this.connected && this.kind === SOCK_SEQPACKET) fail(E.ENOTCONN);
          return { n: 0, files: [], from: "", truncated: false };
        }
        if (nonblock) fail(E.EAGAIN);
        return t.block([this.canRead]);
      }
      const n = Math.min(out.length, p.data.length);
      out.set(p.data.subarray(0, n));
      if (!peek) {
        this.packets.shift();
        this.queued -= p.data.length;
        this.canWrite.wake();
      }
      return { n, files: peek ? [] : p.files, from: p.from, truncated: n < p.data.length };
    }
    if (!this.connected) fail(this.listening >= 0 ? E.EINVAL : E.ENOTCONN);
    if (out.length === 0) return { n: 0, files: [], from: "", truncated: false };
    let have = this.stream.length;
    if (have === 0) {
      if (this.shutRead || this.peer === null || this.peer.shutWrite) return { n: 0, files: [], from: "", truncated: false };
      if (nonblock) fail(E.EAGAIN);
      t.block([this.canRead]);
    }
    // MSG_WAITALL
    if (flags & 0x100 && have < out.length && this.peer !== null && !this.peer.shutWrite && !peek) t.block([this.canRead]);
    // Files come with the byte they were sent with, and don't mix with later ones.
    let files: OpenFile[] = [];
    const first = this.sentFiles[0];
    if (first !== undefined && first.at === this.received) {
      if (!peek) {
        files = first.files;
        this.sentFiles.shift();
      }
    }
    const next = this.sentFiles[0];
    if (next !== undefined) have = Math.min(have, next.at - this.received);
    const buf = out.subarray(0, Math.min(out.length, have));
    const n = peek ? this.stream.peek(buf) : this.stream.take(buf);
    if (!peek) {
      this.received += n;
      this.canWrite.wake();
    }
    return { n, files, from: this.peerName, truncated: false };
  }

  override poll(t: Thread | null): number {
    t?.watch(this.canRead);
    t?.watch(this.kind === SOCK_DGRAM ? this.canWrite : (this.peer ?? this).canWrite);
    if (this.listening >= 0) return this.backlog.length > 0 ? POLLIN : 0;
    let r = 0;
    const gone = this.kind !== SOCK_DGRAM && this.connected && this.peer === null;
    if (this.stream.length > 0 || this.packets.length > 0 || gone || this.shutRead || (this.peer !== null && this.kind !== SOCK_DGRAM && this.peer.shutWrite)) r |= POLLIN;
    if (gone) r |= POLLHUP | POLLOUT;
    else if (this.kind === SOCK_DGRAM || (this.connected && this.peer!.stream.room > 0 && this.peer!.queued < BUFFER)) r |= POLLOUT;
    return r;
  }
  override ioctl(t: Thread, request: number, arg: number): number {
    if (request === 0x541b) {
      t.writeU32(arg, this.kind === SOCK_STREAM ? this.stream.length : (this.packets[0]?.data.length ?? 0));
      return 0;
    }
    return fail(E.ENOTTY);
  }
  shutdown(how: number): void {
    if (!this.connected && this.kind !== SOCK_DGRAM) fail(E.ENOTCONN);
    if (how === 0 || how === 2) this.shutRead = true;
    if (how === 1 || how === 2) this.shutWrite = true;
    this.canRead.wake();
    this.canWrite.wake();
    this.peer?.canRead.wake();
    this.peer?.canWrite.wake();
  }
  protected override closed(): void {
    if (this.name.charCodeAt(0) === 0 && abstract.get(this.name) === this) abstract.delete(this.name);
    if (this.node !== null) this.node.bound = null;
    for (const s of this.backlog) s.ref().unref();
    for (const f of [...this.sentFiles.flatMap((x) => x.files), ...this.packets.flatMap((p) => p.files)]) f.unref();
    const p = this.peer;
    if (p !== null && this.kind !== SOCK_DGRAM) {
      p.peer = null;
      p.canRead.wake();
      p.canWrite.wake();
      this.canWrite.wake();
    }
  }
}

function socketOf(t: Thread, fd: number): Socket {
  const f = fileOf(t, fd);
  return f instanceof Socket ? f : fail(E.ENOTSOCK);
}
function readName(t: Thread, addr: number, len: number): string {
  if (len < 2 || len > 110) fail(E.EINVAL);
  const b = t.readBytes(addr, len);
  if ((b[0] | (b[1] << 8)) !== AF_UNIX) fail(E.EAFNOSUPPORT);
  let s = stringOf(b.subarray(2));
  if (s.charCodeAt(0) !== 0) {
    const nul = s.indexOf("\0");
    if (nul >= 0) s = s.slice(0, nul);
    if (s === "") fail(E.EINVAL);
  }
  return s;
}
function writeName(t: Thread, name: string, addr: number, lenAt: number): void {
  if (addr === 0) return;
  const b = new Uint8Array(2 + name.length + (name !== "" && name.charCodeAt(0) !== 0 ? 1 : 0));
  b[0] = AF_UNIX;
  b.set(bytesOf(name), 2);
  const room = t.readU32(lenAt);
  t.writeBytes(addr, b.subarray(0, Math.min(room, b.length)));
  t.writeU32(lenAt, b.length);
}

const int = (c: Cpu, i: number): number => c.x[2 * (10 + i)];
const ulong = (c: Cpu, i: number): number => c.reg(10 + i);

export function socketCalls(k: Kernel): [number, string, (t: Thread, c: Cpu) => number][] {
  const make = (domain: number, type: number): Socket => {
    if (domain !== AF_UNIX) fail(E.EAFNOSUPPORT);
    const kind = type & 15;
    if (kind !== SOCK_STREAM && kind !== SOCK_DGRAM && kind !== SOCK_SEQPACKET) fail(E.EPROTONOSUPPORT);
    return new Socket(k.anonymous, kind, type & O_NONBLOCK);
  };
  const accept = (t: Thread, c: Cpu, flags: number): number => {
    const s = socketOf(t, int(c, 0)).accept(t);
    s.flags |= flags & O_NONBLOCK;
    const fd = newFd(t, s, (flags & O_CLOEXEC) !== 0);
    writeName(t, s.peerName, ulong(c, 1), ulong(c, 2));
    return fd;
  };
  /** The files SCM_RIGHTS names. */
  const control = (t: Thread, addr: number, len: number): OpenFile[] => {
    const files: OpenFile[] = [];
    for (let o = 0; o + 16 <= len; ) {
      const n = t.readU64(addr + o);
      if (n < 16 || o + n > len) fail(E.EINVAL);
      if (t.readU32(addr + o + 8) === 1 && t.readU32(addr + o + 12) === 1) for (let i = o + 16; i + 4 <= o + n; i += 4) files.push(fileOf(t, t.readU32(addr + i) | 0));
      o += Math.ceil(n / 8) * 8;
    }
    return files;
  };
  return [
    [198, "socket", (t, c) => newFd(t, make(int(c, 0), int(c, 1)), (int(c, 1) & O_CLOEXEC) !== 0)],
    [199, "socketpair", (t, c) => {
      const a = make(int(c, 0), int(c, 1));
      const b = make(int(c, 0), int(c, 1));
      Socket.pair(a, b);
      const cloexec = (int(c, 1) & O_CLOEXEC) !== 0;
      const x = newFd(t, a, cloexec);
      const y = newFd(t, b, cloexec);
      t.writeU32(ulong(c, 3), x);
      t.writeU32(ulong(c, 3) + 4, y);
      return 0;
    }],
    [200, "bind", (t, c) => {
      socketOf(t, int(c, 0)).bind(t, readName(t, ulong(c, 1), int(c, 2)));
      return 0;
    }],
    [201, "listen", (t, c) => {
      socketOf(t, int(c, 0)).listen(t, int(c, 1));
      return 0;
    }],
    [202, "accept", (t, c) => accept(t, c, 0)],
    [242, "accept4", (t, c) => accept(t, c, int(c, 3))],
    [203, "connect", (t, c) => {
      socketOf(t, int(c, 0)).connect(t, readName(t, ulong(c, 1), int(c, 2)));
      return 0;
    }],
    [204, "getsockname", (t, c) => {
      writeName(t, socketOf(t, int(c, 0)).name, ulong(c, 1), ulong(c, 2));
      return 0;
    }],
    [205, "getpeername", (t, c) => {
      const s = socketOf(t, int(c, 0));
      if (s.peer === null) fail(E.ENOTCONN);
      writeName(t, s.peerName, ulong(c, 1), ulong(c, 2));
      return 0;
    }],
    [206, "sendto", (t, c) => {
      const s = socketOf(t, int(c, 0));
      const name = ulong(c, 4) === 0 ? null : readName(t, ulong(c, 4), int(c, 5));
      return s.send(t, t.readBytes(ulong(c, 1), Math.min(ulong(c, 2), 1 << 20)), [], name, int(c, 3));
    }],
    [207, "recvfrom", (t, c) => {
      const s = socketOf(t, int(c, 0));
      const b = new Uint8Array(Math.min(ulong(c, 2), 1 << 20));
      const r = s.receive(t, b, int(c, 3));
      for (const f of r.files) f.unref();
      t.writeBytes(ulong(c, 1), b.subarray(0, r.n));
      writeName(t, r.from, ulong(c, 4), ulong(c, 5));
      return r.n;
    }],
    [208, "setsockopt", (t, c) => (socketOf(t, int(c, 0)), 0)],
    [209, "getsockopt", (t, c) => {
      const s = socketOf(t, int(c, 0));
      const level = int(c, 1);
      const name = int(c, 2);
      if (level !== 1) fail(E.ENOPROTOOPT);
      const values: Record<number, number[]> = { 3: [s.kind], 4: [0], 7: [BUFFER], 8: [BUFFER], 30: [s.listening >= 0 ? 1 : 0], 17: [s.creds.pid, s.creds.uid, s.creds.gid], 39: [AF_UNIX], 38: [0] };
      const v = values[name] ?? fail(E.ENOPROTOOPT);
      const room = t.readU32(ulong(c, 4));
      const n = Math.min(room, 4 * v.length);
      const b = new Uint8Array(4 * v.length);
      const d = new DataView(b.buffer);
      v.forEach((x, i) => d.setInt32(4 * i, x, true));
      t.writeBytes(ulong(c, 3), b.subarray(0, n));
      t.writeU32(ulong(c, 4), n);
      return 0;
    }],
    [210, "shutdown", (t, c) => {
      socketOf(t, int(c, 0)).shutdown(int(c, 1));
      return 0;
    }],
    [211, "sendmsg", (t, c) => {
      const s = socketOf(t, int(c, 0));
      const h = ulong(c, 1);
      const nameAt = t.readU64(h);
      const name = nameAt === 0 ? null : readName(t, nameAt, t.readU32(h + 8));
      const v = iovecs(t, t.readU64(h + 16), t.readU64(h + 24));
      const ctl = t.readU64(h + 32);
      const files = ctl === 0 ? [] : control(t, ctl, t.readU64(h + 40));
      return s.send(t, gatherBytes(t, v), files, name, int(c, 2));
    }],
    [212, "recvmsg", (t, c) => {
      const s = socketOf(t, int(c, 0));
      const h = ulong(c, 1);
      const v = iovecs(t, t.readU64(h + 16), t.readU64(h + 24));
      const b = new Uint8Array(iovecLength(v));
      const r = s.receive(t, b, int(c, 2));
      scatterBytes(t, v, b.subarray(0, r.n));
      const nameAt = t.readU64(h);
      if (nameAt !== 0) writeName(t, r.from, nameAt, h + 8);
      const ctl = t.readU64(h + 32);
      const room = t.readU64(h + 40);
      let out = r.truncated ? 0x20 : 0;
      let used = 0;
      if (r.files.length > 0) {
        const fit = ctl === 0 ? 0 : Math.min(r.files.length, Math.max(0, Math.floor((room - 16) / 4)));
        if (fit < r.files.length) out |= 8;
        r.files.forEach((f, i) => {
          if (i < fit) t.writeU32(ctl + 16 + 4 * i, newFd(t, f, (int(c, 2) & 0x40000000) !== 0));
          f.unref();
        });
        if (fit > 0) {
          t.writeU64(ctl, 16 + 4 * fit);
          t.writeU32(ctl + 8, 1);
          t.writeU32(ctl + 12, 1);
          used = Math.ceil((16 + 4 * fit) / 8) * 8;
        }
      }
      t.writeU64(h + 40, used);
      t.writeU32(h + 48, out);
      return r.n;
    }],
  ];
}
