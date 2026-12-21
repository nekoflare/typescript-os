// Sockets: what all kinds have in common, the system calls, and AF_UNIX's
// streams, sequenced packets and datagrams, with file descriptors sent along
// (SCM_RIGHTS). AF_INET's and AF_INET6's are in inet.ts.
import {
  CMSGHDR,
  LINGER,
  MSG,
  MSGHDR,
  SO,
  SOCKET,
  SOCK_FLAGS,
  SOL_SOCKET,
} from "./abi";
import * as E from "./errno";
import { fail } from "./errno";
import { ByteQueue } from "./pipe";
import {
  fdFlags,
  fileOf,
  gatherBytes,
  install,
  int,
  iovecLength,
  iovecs,
  newFd,
  newFds,
  scatterBytes,
  ulong,
  withNames,
} from "./calls";
import type { CallState, Kernel, Thread } from "./process";
import { SIG } from "./signals";
import { Node } from "./nodes";
import {
  LocalInode,
  O_CLOEXEC,
  O_CLOFORK,
  O_NONBLOCK,
  OpenFile,
  POLLERR,
  POLLHUP,
  POLLIN,
  POLLOUT,
  POLLPRI,
  S_IFSOCK,
  W_OK,
  WaitQueue,
  bytesOf,
  stringOf,
} from "./vfs";

export const {
  AF_UNSPEC,
  AF_UNIX,
  AF_INET,
  AF_INET6,
  SOCK_STREAM,
  SOCK_DGRAM,
  SOCK_RAW,
  SOCK_SEQPACKET,
} = SOCKET;
/** Bytes a socket holds that weren't read. */
export const BUFFER = 212992;
/** What a packet takes of that besides its bytes, and for each file sent with it. */
const PACKET_COST = 64;
const FILE_COST = 256;
/** Files sent with one message, and on their way on a stream. */
const FILES_MAX = 253;
const FILES_QUEUED = 1024;
/** The longest control data of a message. */
const CONTROL_MAX = 16384;

const {
  MSG_OOB,
  MSG_PEEK,
  MSG_CTRUNC,
  MSG_TRUNC,
  MSG_DONTWAIT,
  MSG_WAITALL,
  MSG_NOSIGNAL,
} = MSG;

/** Options that are kept and given back. */
const KEPT: number[] = [
  SO.SO_BROADCAST,
  SO.SO_DEBUG,
  SO.SO_DONTROUTE,
  SO.SO_KEEPALIVE,
  SO.SO_OOBINLINE,
  SO.SO_RCVLOWAT,
  SO.SO_REUSEADDR,
  SO.SO_REUSEPORT,
];

/** A packet, or a datagram, and the address of who sent it (null: it has none). */
export type Packet = {
  data: Uint8Array;
  files: OpenFile[];
  from: Uint8Array | null;
};
const costOf = (p: Packet): number =>
  p.data.length + PACKET_COST + p.files.length * FILE_COST;
export type Received = {
  n: number;
  files: OpenFile[];
  from: Uint8Array | null;
  flags: number;
};

/** What was sent to a socket and not yet read. */
export class Inbox {
  readonly stream = new ByteQueue(BUFFER);
  /** How much of the stream was read. */
  taken = 0;
  /** The files sent with it: with which byte. */
  files: { at: number; files: OpenFile[] }[] = [];
  /** The stream's urgent byte. */
  urgent: { at: number; value: number; read: boolean } | null = null;
  packets: Packet[] = [];
  /** What the packets take. */
  queued = 0;
  /** Woken when something came, and when there's room again. */
  readonly canRead = new WaitQueue();
  readonly canWrite = new WaitQueue();

  /** Something was put there. */
  arrived(): void {
    this.canRead.wake();
  }
  fits(p: Packet): boolean {
    return this.queued === 0 || this.queued + costOf(p) <= BUFFER;
  }
  put(p: Packet): void {
    this.packets.push(p);
    this.queued += costOf(p);
    this.arrived();
  }
  next(): void {
    const p = this.packets.shift();
    if (p === undefined) return;
    this.queued -= costOf(p);
    this.canWrite.wake();
  }
  /** Whether as many more files may be on their way with the stream. */
  takesFiles(n: number): boolean {
    return (
      this.files.reduce((sum, f) => sum + f.files.length, n) <= FILES_QUEUED
    );
  }
  drop(): void {
    for (const f of this.files) for (const x of f.files) x.unref();
    for (const p of this.packets) for (const x of p.files) x.unref();
    this.files = [];
    this.packets = [];
    this.queued = 0;
    this.stream.clear();
  }
}

/** The other end of a connection, as a socket knows it. */
export interface Peer {
  readonly inbox: Inbox;
  /** We won't read any more, or won't write. */
  peerShut(read: boolean, write: boolean): void;
  /** We're gone; whether with something from it that we hadn't read. */
  peerClosed(unread: boolean): void;
  /** We read so many bytes of what it sent. */
  peerRead(n: number): void;
}

class SocketInode extends LocalInode {
  constructor() {
    super(S_IFSOCK | 0o777, 0, 0);
  }
  open(): OpenFile {
    return fail(E.ENXIO);
  }
}

export abstract class Socket extends OpenFile implements Peer {
  readonly inbox = new Inbox();
  peer: Peer | null = null;
  connected = false;
  /** How many connections may wait to be accepted (-1: it doesn't listen). */
  listening = -1;
  readonly backlog: Socket[] = [];
  shutRead = false;
  shutWrite = false;
  /** An error to report, with the next call. */
  error = 0;
  /** Connected, shut down, failed, or somebody connects. */
  readonly changed = new WaitQueue();
  protected readonly options = new Map<number, number>();
  private receiveTimeout = Infinity;
  private sendTimeout = Infinity;
  private linger: number | null = null;

  constructor(
    protected readonly kernel: Kernel,
    readonly family: number,
    readonly kind: number,
    readonly protocol: number,
    flags: number,
  ) {
    super(new SocketInode(), 2 | flags);
  }

  // ------------------------------------------------------------ what families differ in

  /** Addresses, as in memory (sockaddr_un, sockaddr_in, sockaddr_in6). */
  abstract localAddress(): Uint8Array;
  /** Throws where it's not connected (any more), except for accept(). */
  abstract remoteAddress(accepting: boolean): Uint8Array;
  abstract bind(t: Thread, address: Uint8Array): void;
  abstract listen(t: Thread, backlog: number): void;
  abstract connect(t: Thread, address: Uint8Array): void;
  /** A datagram. */
  protected abstract sendPacket(
    t: Thread,
    data: Uint8Array,
    files: OpenFile[],
    to: Uint8Array | null,
    flags: number,
  ): number;
  abstract peerShut(read: boolean, write: boolean): void;
  abstract peerClosed(unread: boolean): void;
  peerRead(_n: number): void {}
  /** Sending to a peer that's gone: what send() gives, or null where it's EPIPE. */
  protected sendToNobody(_n: number): number | null {
    return null;
  }

  // ------------------------------------------------------------ waiting

  protected nonblock(flags = 0): boolean {
    return (this.flags & O_NONBLOCK) !== 0 || (flags & MSG_DONTWAIT) !== 0;
  }
  /** Waits (and then the call is made again), or gives an error where it shouldn't, or did for long enough. */
  protected wait(
    t: Thread,
    queues: WaitQueue[],
    nonblock: boolean,
    timeout = Infinity,
    errno: number = E.EAGAIN,
  ): never {
    if (nonblock || t.timedOut) fail(errno);
    if (timeout === Infinity) return t.block(queues);
    t.call.noRestart = true;
    t.call.deadline ??= this.kernel.now() + timeout;
    return t.block(queues, t.call.deadline);
  }
  protected waitToSend(t: Thread, queues: WaitQueue[], flags: number): never {
    return this.wait(t, queues, this.nonblock(flags), this.sendTimeout);
  }
  protected waitToReceive(
    t: Thread,
    queues: WaitQueue[],
    flags: number,
  ): never {
    return this.wait(t, queues, this.nonblock(flags), this.receiveTimeout);
  }
  protected waitToConnect(t: Thread, errno: number): never {
    return this.wait(
      t,
      [this.changed],
      this.nonblock(),
      this.sendTimeout,
      errno,
    );
  }
  /** The error to report, reported. */
  protected takeError(): number {
    const e = this.error;
    this.error = 0;
    return e;
  }

  // ------------------------------------------------------------ connections

  static join(a: Socket, b: Socket): void {
    a.peer = b;
    b.peer = a;
    a.connected = b.connected = true;
  }
  accept(t: Thread): Socket {
    if (this.listening < 0)
      fail(this.kind === SOCK_DGRAM ? E.EOPNOTSUPP : E.EINVAL);
    const s = this.backlog.shift();
    if (s === undefined) return this.waitToReceive(t, [this.changed], 0);
    this.accepted();
    return s;
  }
  /** There's room for another to connect. */
  protected accepted(): void {
    this.changed.wake();
  }
  shutdown(how: number): void {
    if (how < 0 || how > 2) fail(E.EINVAL);
    const read = how !== 1;
    const write = how !== 0;
    if (!this.connected) fail(E.ENOTCONN);
    this.shut(read, write);
    this.peer?.peerShut(read, write);
  }
  protected shut(read: boolean, write: boolean): void {
    this.shutRead ||= read;
    this.shutWrite ||= write;
    this.changed.wake();
    this.inbox.canWrite.wake();
  }
  /** The connection is lost. */
  reset(errno: number): void {
    this.error = errno;
    this.peer = null;
    this.connected = false;
    this.shut(true, true);
  }
  protected override closed(): void {
    for (const s of this.backlog.splice(0)) {
      s.peer?.peerClosed(true);
      s.peer = null;
      s.ref().unref();
    }
    const unread =
      this.inbox.stream.length > 0 ||
      this.inbox.packets.length > 0 ||
      this.linger === 0;
    this.inbox.drop();
    const p = this.peer;
    this.peer = null;
    if (p !== null && this.connected) p.peerClosed(unread);
    this.connected = false;
    this.inbox.canWrite.wake();
    this.changed.wake();
  }

  // ------------------------------------------------------------ sending

  read(t: Thread, out: Uint8Array): number {
    return this.receive(t, out, 0).n;
  }
  write(t: Thread, data: Uint8Array): number {
    return this.send(t, data, [], null, 0);
  }

  protected pipe(t: Thread, flags: number, signal = true): never {
    if (signal && !(flags & MSG_NOSIGNAL))
      t.proc.signalThread(t, {
        signo: SIG.PIPE,
        code: 0,
        pid: t.proc.pid,
        uid: t.proc.ruid,
      });
    return fail(E.EPIPE);
  }
  send(
    t: Thread,
    data: Uint8Array,
    files: OpenFile[],
    to: Uint8Array | null,
    flags: number,
  ): number {
    if (this.kind === SOCK_DGRAM)
      return this.sendPacket(t, data, files, to, flags);
    if (this.kind === SOCK_STREAM)
      return this.sendStream(t, data, files, flags);
    if (this.error !== 0) fail(this.takeError());
    if (this.shutWrite || (this.connected && this.peer === null))
      return this.pipe(t, flags);
    if (this.peer === null) return fail(E.ENOTCONN);
    return this.deliver(
      t,
      this.peer.inbox,
      data,
      files,
      this.localAddress(),
      flags,
    );
  }
  /** Puts a packet there, once there's room. */
  protected deliver(
    t: Thread,
    to: Inbox,
    data: Uint8Array,
    files: OpenFile[],
    from: Uint8Array | null,
    flags: number,
  ): number {
    if (data.length > BUFFER) fail(E.EMSGSIZE);
    const p = { data: data.slice(), files, from };
    if (!to.fits(p)) this.waitToSend(t, [to.canWrite, this.changed], flags);
    for (const f of files) f.ref();
    to.put(p);
    return data.length;
  }
  /** Before anything is sent: not connected, or not any more. */
  protected checkSend(t: Thread, flags: number): void {
    if (this.error !== 0) {
      const e = this.takeError();
      if (e === E.EPIPE) this.pipe(t, flags);
      fail(e);
    }
    if (this.shutWrite) this.pipe(t, flags);
    if (!this.connected) fail(E.ENOTCONN);
  }
  private sendStream(
    t: Thread,
    data: Uint8Array,
    files: OpenFile[],
    flags: number,
  ): number {
    let done = t.call.done ?? 0;
    const stop =
      done > 0 && (this.error !== 0 || this.shutWrite || this.peer === null);
    if (stop) return done;
    this.checkSend(t, flags);
    const peer = this.peer;
    if (peer === null)
      return this.sendToNobody(data.length) ?? this.pipe(t, flags);
    const to = peer.inbox;
    if (files.length > 0 && done === 0 && !to.takesFiles(files.length))
      fail(E.ENOBUFS);
    if (files.length > 0 && done === 0)
      to.files.push({
        at: to.taken + to.stream.length,
        files: files.map((f) => f.ref()),
      });
    while (done < data.length) {
      const n = Math.min(data.length - done, to.stream.room);
      if (n === 0) {
        if (done > 0 && (this.nonblock(flags) || t.timedOut)) return done;
        this.waitToSend(t, [to.canWrite, this.changed], flags);
      }
      to.stream.push(data.subarray(done, done + n));
      done += n;
      t.call.done = done;
      if (flags & MSG_OOB && done === data.length)
        to.urgent = {
          at: to.taken + to.stream.length - 1,
          value: data[done - 1],
          read: false,
        };
      to.arrived();
    }
    return done;
  }

  // ------------------------------------------------------------ receiving

  receive(t: Thread, out: Uint8Array, flags: number): Received {
    return this.kind === SOCK_STREAM
      ? this.receiveStream(t, out, flags)
      : this.receivePacket(t, out, flags);
  }
  /** Nothing to receive, nor ever will be: the end, or an error. */
  protected nothing(t: Thread, flags: number): Received {
    if (this.error !== 0) fail(this.takeError());
    if (this.shutRead) return { n: 0, files: [], from: null, flags: 0 };
    if (!this.connected && this.kind !== SOCK_DGRAM) fail(E.ENOTCONN);
    return this.waitToReceive(t, [this.inbox.canRead, this.changed], flags);
  }
  protected receivePacket(t: Thread, out: Uint8Array, flags: number): Received {
    if (flags & MSG_OOB) fail(E.EOPNOTSUPP);
    const p = this.inbox.packets[0];
    if (p === undefined) return this.nothing(t, flags);
    const n = Math.min(out.length, p.data.length);
    out.set(p.data.subarray(0, n));
    const peek = (flags & MSG_PEEK) !== 0;
    if (!peek) this.inbox.next();
    return {
      n: flags & MSG_TRUNC ? p.data.length : n,
      files: peek ? [] : p.files,
      from: p.from,
      flags: n < p.data.length ? MSG_TRUNC : 0,
    };
  }
  private receiveUrgent(out: Uint8Array, flags: number): Received {
    const u = this.inbox.urgent;
    if (u === null || u.read || this.options.get(SO.SO_OOBINLINE))
      return fail(
        this.kind === SOCK_STREAM && this.connected ? E.EINVAL : E.ENOTCONN,
      );
    if (!(flags & MSG_PEEK)) u.read = true;
    if (out.length === 0)
      return { n: 0, files: [], from: null, flags: MSG_TRUNC };
    out[0] = u.value;
    return { n: 1, files: [], from: null, flags: MSG_OOB };
  }
  private receiveStream(t: Thread, out: Uint8Array, flags: number): Received {
    if (flags & MSG_OOB) return this.receiveUrgent(out, flags);
    const box = this.inbox;
    const peek = (flags & MSG_PEEK) !== 0;
    // Past the urgent byte: it's not part of what's read.
    if (
      box.urgent !== null &&
      box.urgent.at === box.taken &&
      box.stream.length > 0 &&
      !this.options.get(SO.SO_OOBINLINE)
    )
      this.take(new Uint8Array(1));
    let have = box.stream.length;
    if (have === 0) return this.nothing(t, flags);
    if (box.urgent !== null && box.urgent.at > box.taken)
      have = Math.min(have, box.urgent.at - box.taken);
    // Files come with the byte they were sent with, and don't mix with later ones.
    let files: OpenFile[] = [];
    const first = box.files[0];
    if (first !== undefined && first.at === box.taken && !peek) {
      files = first.files;
      box.files.shift();
    }
    const later = box.files.find((f) => f.at > box.taken);
    if (later !== undefined) have = Math.min(have, later.at - box.taken);
    const buf = out.subarray(0, Math.min(out.length, have));
    const n = peek ? box.stream.peek(buf) : this.take(buf);
    return { n, files, from: null, flags: 0 };
  }
  private take(out: Uint8Array): number {
    const box = this.inbox;
    const n = box.stream.take(out);
    box.taken += n;
    if (box.urgent !== null && box.urgent.at < box.taken) box.urgent = null;
    box.canWrite.wake();
    this.peer?.peerRead(n);
    return n;
  }

  // ------------------------------------------------------------ poll, ioctl, options

  override poll(t: Thread | null): number {
    t?.watch(this.inbox.canRead);
    t?.watch(this.changed);
    const peer = this.peer;
    if (peer !== null) t?.watch(peer.inbox.canWrite);
    if (this.listening >= 0) return this.backlog.length > 0 ? POLLIN : 0;
    let r = 0;
    if (this.error !== 0) r |= POLLERR;
    if (this.shutRead && this.shutWrite) r |= POLLHUP;
    if (
      this.shutRead ||
      this.inbox.stream.length > 0 ||
      this.inbox.packets.length > 0
    )
      r |= POLLIN;
    if (this.inbox.urgent !== null && !this.inbox.urgent.read) r |= POLLPRI;
    return r | this.pollWrite();
  }
  protected pollWrite(): number {
    if (this.kind === SOCK_DGRAM || this.shutWrite) return POLLOUT;
    if (!this.connected) return POLLOUT | POLLHUP;
    return this.peer === null ||
      (this.peer.inbox.stream.room > BUFFER / 3 &&
        this.peer.inbox.queued < BUFFER)
      ? POLLOUT
      : 0;
  }
  override available(): number {
    return this.kind === SOCK_STREAM
      ? this.inbox.stream.length
      : (this.inbox.packets[0]?.data.length ?? 0);
  }
  get atMark(): boolean {
    return (
      this.inbox.urgent !== null && this.inbox.urgent.at === this.inbox.taken
    );
  }

  setOption(
    t: Thread,
    level: number,
    name: number,
    addr: number,
    len: number,
  ): void {
    if (len < 4) fail(E.EINVAL);
    const v = t.readU32(addr) | 0;
    if (level !== SOL_SOCKET) return this.setProtocolOption(level, name, v);
    switch (name) {
      case SO.SO_SNDBUF:
      case SO.SO_RCVBUF:
        return void this.options.set(name, Math.max(4096, Math.min(BUFFER, v)));
      case SO.SO_LINGER: {
        if (len < LINGER.size) fail(E.EINVAL);
        const b = t.readBytes(addr, LINGER.size);
        this.linger =
          LINGER.get(b, "l_onoff") === 0 ? null : LINGER.get(b, "l_linger");
        return;
      }
      case SO.SO_RCVTIMEO:
      case SO.SO_SNDTIMEO: {
        if (len < 16) fail(E.EINVAL);
        const s = t.readI64(addr);
        const us = t.readI64(addr + 8);
        if (us < 0 || us >= 1e6) fail(E.EDOM);
        const ms = s * 1000 + us / 1000;
        const timeout = ms === 0 ? Infinity : Math.max(0, ms);
        if (name === SO.SO_RCVTIMEO) this.receiveTimeout = timeout;
        else this.sendTimeout = timeout;
        return;
      }
    }
    if (!KEPT.includes(name)) fail(E.ENOPROTOOPT);
    this.options.set(name, name === SO.SO_RCVLOWAT ? v : v === 0 ? 0 : 1);
  }
  protected setProtocolOption(_level: number, _name: number, _v: number): void {
    fail(E.ENOPROTOOPT);
  }
  /** Its value, in words. */
  option(level: number, name: number): number[] {
    if (level !== SOL_SOCKET) return this.protocolOption(level, name);
    const time = (ms: number): number[] =>
      ms === Infinity
        ? [0, 0, 0, 0]
        : [Math.floor(ms / 1000), 0, Math.floor((ms % 1000) * 1000), 0];
    switch (name) {
      case SO.SO_TYPE:
        return [this.kind];
      case SO.SO_ERROR:
        return [this.takeError()];
      case SO.SO_SNDBUF:
      case SO.SO_RCVBUF:
        return [this.options.get(name) ?? BUFFER];
      case SO.SO_LINGER:
        return this.linger === null ? [0, 0] : [1, this.linger];
      case SO.SO_RCVTIMEO:
        return time(this.receiveTimeout);
      case SO.SO_SNDTIMEO:
        return time(this.sendTimeout);
      case SO.SO_ACCEPTCONN:
        return [this.listening >= 0 ? 1 : 0];
      case SO.SO_PROTOCOL:
        return [this.protocol];
      case SO.SO_DOMAIN:
        return [this.family];
      case SO.SO_RCVLOWAT:
      case SO.SO_SNDLOWAT:
        return [this.options.get(name) ?? 1];
    }
    return KEPT.includes(name)
      ? [this.options.get(name) ?? 0]
      : fail(E.ENOPROTOOPT);
  }
  protected protocolOption(_level: number, _name: number): number[] {
    return fail(E.ENOPROTOOPT);
  }
}

// ------------------------------------------------------------ AF_UNIX

/** A name programs connect to whose other end is the kernel's: given each connection. */
export class Service {
  constructor(readonly connected: (c: Connection) => void) {}
}

/** The kernel's end of a program's connection to a service. */
export class Connection implements Peer {
  readonly inbox: Inbox;
  /** The program sent something; it's gone. */
  onData: () => void = () => {};
  onClose: () => void = () => {};

  constructor(
    private readonly socket: UnixSocket,
    readonly pid: number,
  ) {
    const inbox = new Inbox();
    inbox.arrived = () => this.onData();
    this.inbox = inbox;
  }
  /** Everything it sent, so far. */
  take(): Uint8Array {
    const b = new Uint8Array(this.inbox.stream.length);
    this.inbox.taken += this.inbox.stream.take(b);
    this.inbox.canWrite.wake();
    return b;
  }
  /** The files it sent, each with a reference. */
  takeFiles(): OpenFile[] {
    return this.inbox.files.splice(0).flatMap((f) => f.files);
  }
  send(data: Uint8Array, files: OpenFile[] = []): void {
    const box = this.socket.inbox;
    if (files.length > 0)
      box.files.push({
        at: box.taken + box.stream.length,
        files: files.map((f) => f.ref()),
      });
    box.stream.push(data);
    box.arrived();
  }
  /** How much of what was sent to it it hasn't read. */
  get unread(): number {
    return this.socket.inbox.stream.length;
  }
  close(): void {
    this.inbox.drop();
    this.onClose = this.onData = () => {};
    this.socket.peerClosed(false);
  }
  peerShut(_read: boolean, write: boolean): void {
    if (write) this.peerClosed();
  }
  peerClosed(): void {
    const gone = this.onClose;
    this.onClose = this.onData = () => {};
    gone();
    this.inbox.drop();
  }
  peerRead(): void {}
}

function unixAddress(name: string): Uint8Array {
  const b = new Uint8Array(2 + name.length + (name !== "" ? 1 : 0));
  b[0] = AF_UNIX;
  b.set(bytesOf(name), 2);
  return b;
}

/** Who somebody at the other end of a socket is (was, then). */
type Id = { readonly uid: number; readonly gid: number };
const idOf = (t: Thread): Id => ({ uid: t.proc.euid, gid: t.proc.egid });
const KERNEL: Id = { uid: 0, gid: 0 };

export class UnixSocket extends Socket {
  private name = "";
  private peerName = "";
  private node: Node | null = null;
  /** Where its datagrams go. */
  private target: UnixSocket | null = null;
  /** Who listened; and who its peer was when they connected (or listened). */
  private listener: Id = KERNEL;
  private peerId: Id | null = null;

  /** Whose the other end is. */
  get peerIs(): Id {
    if (this.kind === SOCK_DGRAM) return fail(E.EINVAL);
    return this.peerId ?? fail(E.ENOTCONN);
  }
  localAddress(): Uint8Array {
    return unixAddress(this.name);
  }
  remoteAddress(accepting: boolean): Uint8Array {
    if (!accepting && !this.connected) fail(E.ENOTCONN);
    return unixAddress(this.peerName);
  }
  static pair(a: UnixSocket, b: UnixSocket, t: Thread): void {
    if (a.kind === SOCK_DGRAM) {
      a.target = b;
      b.target = a;
      a.connected = b.connected = true;
    } else {
      Socket.join(a, b);
      a.peerId = b.peerId = idOf(t);
    }
  }

  private static nameIn(b: Uint8Array): string {
    if (b.length < 2 || b.length > 110) fail(E.EINVAL);
    if ((b[0] | (b[1] << 8)) !== AF_UNIX) fail(E.EINVAL);
    const s = stringOf(b.subarray(2));
    const nul = s.indexOf("\0");
    return nul >= 0 ? s.slice(0, nul) : s;
  }
  private static find(t: Thread, name: string): UnixSocket | Service {
    if (name === "") fail(E.ECONNREFUSED);
    const { nodes } = t.kernel;
    const p = t.proc;
    const s = withNames(() =>
      nodes.call("access", p.root.id, p.cwd.id, name, p.who, true, W_OK),
    );
    const bound = nodes.find(s[0])?.bound;
    return bound instanceof UnixSocket || bound instanceof Service
      ? bound
      : fail(E.ECONNREFUSED);
  }
  bind(t: Thread, address: Uint8Array): void {
    const name = UnixSocket.nameIn(address);
    if (name === "") fail(E.EINVAL);
    if (this.name !== "") fail(E.EINVAL);
    const { nodes } = t.kernel;
    const p = t.proc;
    try {
      const stat = withNames(() =>
        nodes.call(
          "mknod",
          p.root.id,
          p.cwd.id,
          name,
          p.who,
          S_IFSOCK | (0o777 & ~p.umask),
          0,
          true,
        ),
      );
      this.node = nodes.take({ stat, version: 0 });
    } catch (e) {
      if (e instanceof E.SysError && e.errno === E.EEXIST) fail(E.EADDRINUSE);
      throw e;
    }
    this.node.users++;
    this.node.bound = this;
    this.name = name;
  }
  listen(t: Thread, backlog: number): void {
    if (this.kind === SOCK_DGRAM) fail(E.EOPNOTSUPP);
    if (this.name === "" || this.connected) fail(E.EINVAL);
    this.listener = idOf(t);
    this.listening = backlog < 0 ? 4096 : Math.min(backlog, 4096);
  }
  connect(t: Thread, address: Uint8Array): void {
    if (
      this.kind === SOCK_DGRAM &&
      address.length >= 2 &&
      (address[0] | (address[1] << 8)) === AF_UNSPEC
    ) {
      this.target = null;
      this.peerName = "";
      this.connected = false;
      return;
    }
    const name = UnixSocket.nameIn(address);
    if (this.kind !== SOCK_DGRAM && this.connected) fail(E.EISCONN);
    if (this.listening >= 0) fail(E.EINVAL);
    const to = UnixSocket.find(t, name);
    if (to instanceof Service) {
      if (this.kind !== SOCK_STREAM) fail(E.EPROTOTYPE);
      const c = new Connection(this, t.proc.pid);
      this.peerName = name;
      this.peer = c;
      this.peerId = KERNEL;
      this.connected = true;
      to.connected(c);
      return;
    }
    if (to.kind !== this.kind) fail(E.EPROTOTYPE);
    if (this.kind === SOCK_DGRAM) {
      this.target = to;
      this.peerName = name;
      this.connected = true;
      return;
    }
    if (to.listening < 0) fail(E.ECONNREFUSED);
    if (to.backlog.length > to.listening) {
      if (this.nonblock()) fail(E.EAGAIN);
      t.block([to.changed]);
    }
    const s = new UnixSocket(this.kernel, AF_UNIX, this.kind, 0, 0);
    s.name = to.name;
    s.peerName = this.name;
    this.peerName = to.name;
    this.peerId = to.listener;
    s.peerId = idOf(t);
    Socket.join(this, s);
    to.backlog.push(s);
    to.changed.wake();
  }
  protected sendPacket(
    t: Thread,
    data: Uint8Array,
    files: OpenFile[],
    address: Uint8Array | null,
    flags: number,
  ): number {
    if (flags & MSG_OOB) fail(E.EOPNOTSUPP);
    if (this.shutWrite) this.pipe(t, flags);
    const to =
      address !== null
        ? UnixSocket.find(t, UnixSocket.nameIn(address))
        : this.target;
    if (to === null) return fail(E.ENOTCONN);
    if (to instanceof Service) return fail(E.EPROTOTYPE);
    if (to.refs === 0) return fail(E.ECONNREFUSED);
    if (to.kind !== this.kind) fail(E.EPROTOTYPE);
    if (to.shutRead) this.pipe(t, flags);
    return this.deliver(
      t,
      to.inbox,
      data,
      files,
      this.name === "" ? null : this.localAddress(),
      flags,
    );
  }
  override send(
    t: Thread,
    data: Uint8Array,
    files: OpenFile[],
    to: Uint8Array | null,
    flags: number,
  ): number {
    if (this.kind === SOCK_STREAM && to !== null)
      fail(this.connected ? E.EISCONN : E.EOPNOTSUPP);
    if (flags & MSG_OOB) fail(E.EOPNOTSUPP);
    return super.send(t, data, files, to, flags);
  }
  override shutdown(how: number): void {
    if (this.kind !== SOCK_DGRAM) return super.shutdown(how);
    if (how < 0 || how > 2) fail(E.EINVAL);
    this.shut(how !== 1, how !== 0);
  }
  override poll(t: Thread | null): number {
    if (this.target !== null) t?.watch(this.target.inbox.canWrite);
    const r = super.poll(t);
    return this.kind === SOCK_DGRAM &&
      this.target !== null &&
      this.target.inbox.queued >= BUFFER
      ? r & ~POLLOUT
      : r;
  }
  peerShut(read: boolean, write: boolean): void {
    this.shut(write, read);
  }
  peerClosed(unread: boolean): void {
    this.peer = null;
    if (unread) this.error = E.ECONNRESET;
    this.shut(true, true);
  }
  protected override closed(): void {
    const { node } = this;
    this.node = null;
    if (node !== null) {
      node.bound = null;
      node.users--;
      node.released();
    }
    this.target = null;
    super.closed();
  }
}

// ------------------------------------------------------------ system calls

export function socketOf(t: Thread, fd: number): Socket {
  const f = fileOf(t, fd);
  return f instanceof Socket ? f : fail(E.ENOTSOCK);
}
function readAddress(t: Thread, addr: number, len: number): Uint8Array {
  if (len < 0 || len > 128) fail(E.EINVAL);
  return t.readBytes(addr, len);
}
function writeAddress(
  t: Thread,
  address: Uint8Array,
  addr: number,
  lenAt: number,
): void {
  if (addr === 0) return;
  const room = t.readU32(lenAt) | 0;
  if (room < 0) fail(E.EINVAL);
  t.writeBytes(addr, address.subarray(0, Math.min(room, address.length)));
  t.writeU32(lenAt, address.length);
}
const NO_ADDRESS = new Uint8Array(0);

/** What open() has for the flags in a socket's type. */
const openFlags = (type: number): number =>
  (type & SOCK_FLAGS.SOCK_NONBLOCK ? O_NONBLOCK : 0) |
  (type & SOCK_FLAGS.SOCK_CLOEXEC ? O_CLOEXEC : 0) |
  (type & SOCK_FLAGS.SOCK_CLOFORK ? O_CLOFORK : 0);

export function socketCalls(k: Kernel): void {
  const FLAGS =
    SOCK_FLAGS.SOCK_NONBLOCK |
    SOCK_FLAGS.SOCK_CLOEXEC |
    SOCK_FLAGS.SOCK_CLOFORK;
  const make = (
    t: Thread,
    domain: number,
    type: number,
    protocol: number,
  ): Socket => {
    if (type & ~(15 | FLAGS)) fail(E.EINVAL);
    const kind = type & 15;
    const flags = openFlags(type) & O_NONBLOCK;
    if (domain === AF_INET || domain === AF_INET6)
      return k.inet.socket(domain, kind, protocol, flags, t.proc.euid);
    if (domain !== AF_UNIX) fail(E.EAFNOSUPPORT);
    if (protocol !== 0) fail(E.EPROTONOSUPPORT);
    if (kind !== SOCK_STREAM && kind !== SOCK_DGRAM && kind !== SOCK_SEQPACKET)
      fail(E.ESOCKTNOSUPPORT);
    return new UnixSocket(k, AF_UNIX, kind, 0, flags);
  };
  /** The files SCM_RIGHTS names. */
  const control = (t: Thread, addr: number, len: number): OpenFile[] => {
    const files: OpenFile[] = [];
    if (len > CONTROL_MAX) fail(E.ENOBUFS);
    const data = Math.ceil(CMSGHDR.size / 8) * 8;
    for (let o = 0; o + CMSGHDR.size <= len;) {
      const h = t.readBytes(addr + o, CMSGHDR.size);
      const n = CMSGHDR.get(h, "cmsg_len");
      if (n < CMSGHDR.size || o + n > len) fail(E.EINVAL);
      if (
        CMSGHDR.get(h, "cmsg_level") === SOL_SOCKET &&
        CMSGHDR.get(h, "cmsg_type") === SOCKET.SCM_RIGHTS
      )
        for (let i = o + data; i + 4 <= o + n; i += 4)
          files.push(fileOf(t, t.readU32(addr + i) | 0));
      o += Math.ceil(n / 8) * 8;
    }
    if (files.length > FILES_MAX) fail(E.EINVAL);
    return files;
  };
  /** Receives into what `place` puts bytes in (from where on): all of it with MSG_WAITALL, however often that has to wait. */
  const receive = (
    t: Thread,
    s: Socket,
    size: number,
    flags: number,
    place: (from: number, b: Uint8Array) => void,
  ): Received => {
    const b = new Uint8Array(size);
    if (
      !(flags & MSG_WAITALL) ||
      s.kind !== SOCK_STREAM ||
      flags & (MSG_PEEK | MSG_OOB)
    ) {
      const r = s.receive(t, b, flags);
      place(0, b.subarray(0, Math.min(r.n, size)));
      return r;
    }
    const call = t.call as CallState & { files?: OpenFile[] };
    let done = call.done ?? 0;
    while (done < size) {
      if (
        done > 0 &&
        (s.error !== 0 ||
          ((t.timedOut || s.flags & O_NONBLOCK || flags & MSG_DONTWAIT) &&
            s.inbox.stream.length === 0))
      )
        break;
      const r = s.receive(t, b.subarray(done), flags);
      if (r.n === 0) break;
      place(done, b.subarray(done, done + r.n));
      done += r.n;
      call.done = done;
      if (r.files.length > 0) return { ...r, n: done };
    }
    return { n: done, files: [], from: null, flags: 0 };
  };
  install(k, {
    socket: (t, c) =>
      newFd(
        t,
        make(t, int(c, 0), int(c, 1), int(c, 2)),
        fdFlags(openFlags(int(c, 1))),
      ),
    socketpair: (t, c) => {
      const a = make(t, int(c, 0), int(c, 1), int(c, 2));
      let b: Socket;
      try {
        b = make(t, int(c, 0), int(c, 1), int(c, 2));
      } catch (e) {
        a.ref().unref();
        throw e;
      }
      if (!(a instanceof UnixSocket) || !(b instanceof UnixSocket)) {
        for (const s of [a, b]) s.ref().unref();
        return fail(E.EOPNOTSUPP);
      }
      UnixSocket.pair(a, b, t);
      const [x, y] = newFds(t, [a, b], fdFlags(openFlags(int(c, 1))));
      t.writeU32(ulong(c, 3), x);
      t.writeU32(ulong(c, 3) + 4, y);
      return 0;
    },
    bind: (t, c) => {
      socketOf(t, int(c, 0)).bind(t, readAddress(t, ulong(c, 1), int(c, 2)));
      return 0;
    },
    listen: (t, c) => {
      socketOf(t, int(c, 0)).listen(t, int(c, 1));
      return 0;
    },
    accept: (t, c) => {
      const flags = int(c, 3);
      if (flags & ~FLAGS) fail(E.EINVAL);
      const s = socketOf(t, int(c, 0)).accept(t);
      s.flags |= openFlags(flags) & O_NONBLOCK;
      const fd = newFd(t, s, fdFlags(openFlags(flags)));
      writeAddress(t, s.remoteAddress(true), ulong(c, 1), ulong(c, 2));
      return fd;
    },
    connect: (t, c) => {
      socketOf(t, int(c, 0)).connect(t, readAddress(t, ulong(c, 1), int(c, 2)));
      return 0;
    },
    getsockname: (t, c) => {
      writeAddress(
        t,
        socketOf(t, int(c, 0)).localAddress(),
        ulong(c, 1),
        ulong(c, 2),
      );
      return 0;
    },
    getpeername: (t, c) => {
      writeAddress(
        t,
        socketOf(t, int(c, 0)).remoteAddress(false),
        ulong(c, 1),
        ulong(c, 2),
      );
      return 0;
    },
    getpeereid: (t, c) => {
      const s = socketOf(t, int(c, 0));
      const { uid, gid } = s instanceof UnixSocket ? s.peerIs : fail(E.EINVAL);
      t.writeU32(ulong(c, 1), uid);
      t.writeU32(ulong(c, 2), gid);
      return 0;
    },
    sendto: (t, c) => {
      const s = socketOf(t, int(c, 0));
      const to =
        ulong(c, 4) === 0 ? null : readAddress(t, ulong(c, 4), int(c, 5));
      return s.send(
        t,
        t.readBytes(ulong(c, 1), Math.min(ulong(c, 2), 1 << 20)),
        [],
        to,
        int(c, 3),
      );
    },
    recvfrom: (t, c) => {
      const s = socketOf(t, int(c, 0));
      const r = receive(
        t,
        s,
        Math.min(ulong(c, 2), 1 << 20),
        int(c, 3),
        (from, b) => t.writeBytes(ulong(c, 1) + from, b),
      );
      for (const f of r.files) f.unref();
      writeAddress(t, r.from ?? NO_ADDRESS, ulong(c, 4), ulong(c, 5));
      return r.n;
    },
    sendmsg: (t, c) => {
      const s = socketOf(t, int(c, 0));
      const m = t.readBytes(ulong(c, 1), MSGHDR.size);
      const nameAt = MSGHDR.get(m, "msg_name");
      const to =
        nameAt === 0
          ? null
          : readAddress(t, nameAt, MSGHDR.get(m, "msg_namelen") | 0);
      const v = iovecs(
        t,
        MSGHDR.get(m, "msg_iov"),
        MSGHDR.get(m, "msg_iovlen"),
      );
      const ctl = MSGHDR.get(m, "msg_control");
      const files =
        ctl === 0 ? [] : control(t, ctl, MSGHDR.get(m, "msg_controllen"));
      return s.send(t, gatherBytes(t, v), files, to, int(c, 2));
    },
    recvmsg: (t, c) => {
      const s = socketOf(t, int(c, 0));
      const flags = int(c, 2);
      const h = ulong(c, 1);
      const m = t.readBytes(h, MSGHDR.size);
      const v = iovecs(
        t,
        MSGHDR.get(m, "msg_iov"),
        MSGHDR.get(m, "msg_iovlen"),
      );
      const r = receive(t, s, iovecLength(v), flags, (from, b) => {
        // The part of the vector from there on.
        const rest: typeof v = [];
        for (const e of v) {
          if (from < e.len)
            rest.push({ base: e.base + from, len: e.len - from });
          from = Math.max(0, from - e.len);
        }
        scatterBytes(t, rest, b);
      });
      writeAddress(
        t,
        r.from ?? NO_ADDRESS,
        MSGHDR.get(m, "msg_name"),
        h + MSGHDR.offset("msg_namelen"),
      );
      const ctl = MSGHDR.get(m, "msg_control");
      const room = MSGHDR.get(m, "msg_controllen");
      let out = r.flags;
      let used = 0;
      if (r.files.length > 0) {
        const data = Math.ceil(CMSGHDR.size / 8) * 8;
        const most =
          ctl === 0
            ? 0
            : Math.min(
                r.files.length,
                Math.max(0, Math.floor((room - data) / 4)),
              );
        const fd =
          (flags & MSG.MSG_CMSG_CLOEXEC ? O_CLOEXEC : 0) |
          (flags & MSG.MSG_CMSG_CLOFORK ? O_CLOFORK : 0);
        let fit = 0;
        try {
          for (; fit < most; fit++) {
            const n = t.proc.fds.add(r.files[fit], fdFlags(fd));
            if (n < 0) break;
            t.writeU32(ctl + data + 4 * fit, n);
          }
        } finally {
          for (const f of r.files) f.unref();
        }
        if (fit < r.files.length) out |= MSG_CTRUNC;
        if (fit > 0) {
          t.writeBytes(
            ctl,
            CMSGHDR.encode({
              cmsg_len: data + 4 * fit,
              cmsg_level: SOL_SOCKET,
              cmsg_type: SOCKET.SCM_RIGHTS,
            }),
          );
          used = Math.min(room, Math.ceil((data + 4 * fit) / 8) * 8);
        }
      }
      t.writeU32(h + MSGHDR.offset("msg_controllen"), used);
      t.writeU32(h + MSGHDR.offset("msg_flags"), out);
      return r.n;
    },
    getsockopt: (t, c) => {
      const v = socketOf(t, int(c, 0)).option(int(c, 1), int(c, 2));
      const room = t.readU32(ulong(c, 4)) | 0;
      if (room < 0) fail(E.EINVAL);
      const b = new Uint8Array(Int32Array.from(v).buffer);
      const n = Math.min(room, b.length);
      t.writeBytes(ulong(c, 3), b.subarray(0, n));
      t.writeU32(ulong(c, 4), n);
      return 0;
    },
    setsockopt: (t, c) => {
      socketOf(t, int(c, 0)).setOption(
        t,
        int(c, 1),
        int(c, 2),
        ulong(c, 3),
        int(c, 4),
      );
      return 0;
    },
    shutdown: (t, c) => {
      socketOf(t, int(c, 0)).shutdown(int(c, 1));
      return 0;
    },
    sockatmark: (t, c) => (socketOf(t, int(c, 0)).atMark ? 1 : 0),
    interfaces: (t, c) => k.inet.interfaces(t, ulong(c, 0), int(c, 1)),
    interface_addresses: (t, c) =>
      k.inet.interfaceAddresses(t, ulong(c, 0), int(c, 1)),
  });
}
