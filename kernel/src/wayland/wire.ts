// Wayland's wire format, and what speaks it: interfaces as data (the types of
// their requests' handlers and of their events follow from that), objects
// (Resource) and clients' connections.
//
// What a request isn't handled for does nothing; an event newer than the
// version a client bound isn't sent. A file descriptor is an OpenFile here,
// and a request's is its handler's to unref().
import type { Connection } from "@/posix/sockets";
import type { OpenFile } from "@/posix/vfs";

export type ArgType =
  | "int"
  | "uint"
  | "fixed"
  | "string"
  | "string?"
  | "object"
  | "object?"
  | "new_id"
  | "new"
  | "array"
  | "fd";
type ValueOf<T extends ArgType> = T extends "int" | "uint" | "fixed" | "new_id"
  ? number
  : T extends "string"
    ? string
    : T extends "string?"
      ? string | null
      : T extends "object"
        ? Resource
        : T extends "object?"
          ? Resource | null
          : T extends "new"
            ? { interface: string; version: number; id: number }
            : T extends "array"
              ? Uint8Array
              : OpenFile;
type Values<S extends readonly ArgType[]> = {
  -readonly [K in keyof S]: ValueOf<S[K]>;
};
type Messages = Record<string, readonly ArgType[]>;

/** An interface: its requests and events, in the order of their numbers. */
export type Interface<
  Q extends Messages = Messages,
  E extends Messages = Messages,
> = {
  readonly name: string;
  readonly version: number;
  readonly requests: Q;
  readonly events: E;
  /** The requests that end the object. */
  readonly destructors: readonly string[];
  /** The version an event came with, where that isn't 1. */
  readonly since: Partial<Record<keyof E & string, number>>;
  readonly requestList: [string, readonly ArgType[]][];
  readonly eventList: [string, readonly ArgType[]][];
};

export function define<const Q extends Messages, const E extends Messages>(
  name: string,
  version: number,
  requests: Q,
  events: E,
  destructors: readonly (keyof Q & string)[] = "destroy" in requests
    ? ["destroy"]
    : "release" in requests
      ? ["release"]
      : [],
  since: Partial<Record<keyof E & string, number>> = {},
): Interface<Q, E> {
  return {
    name,
    version,
    requests,
    events,
    destructors,
    since,
    requestList: Object.entries(requests),
    eventList: Object.entries(events),
  };
}

/** What's done on an object's requests. */
export type Handlers<I extends Interface> = {
  [K in keyof I["requests"]]?: (...args: Values<I["requests"][K]>) => void;
};

/** The client made a mistake that ends its connection: which object, the object's error code, and why. */
export class ProtocolError extends Error {
  constructor(
    readonly resource: Resource,
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}
/** wl_display's errors. */
const INVALID_OBJECT = 0;
const INVALID_METHOD = 1;
const NO_MEMORY = 2;
const IMPLEMENTATION = 3;

/** An object a client knows. */
export class Resource<I extends Interface = Interface> {
  alive = true;
  private handlers: Record<string, ((...args: never[]) => void) | undefined> =
    {};
  private readonly ends: (() => void)[] = [];

  constructor(
    readonly client: Client,
    readonly type: I,
    readonly version: number,
    readonly id: number,
    /** What it stands for. */
    public data: unknown = null,
  ) {}

  on(handlers: Handlers<I>): this {
    this.handlers = handlers as typeof this.handlers;
    return this;
  }
  /** It's gone (or its client is). */
  onEnd(f: () => void): this {
    this.ends.push(f);
    return this;
  }
  /** What it stands for, if that's one of those. */
  as<T>(type: abstract new (...args: never[]) => T): T {
    if (!(this.data instanceof type))
      throw new ProtocolError(
        this,
        INVALID_OBJECT,
        `${this.type.name}@${this.id} isn't a ${type.name}`,
      );
    return this.data;
  }
  send<K extends keyof I["events"] & string>(
    event: K,
    ...args: Values<I["events"][K]>
  ): void {
    if (this.alive && this.version >= (this.type.since[event] ?? 1))
      this.client.event(this, event, args);
  }
  error(code: number, message: string): never {
    throw new ProtocolError(this, code, message);
  }
  /** An object made by one of its requests. */
  make<T extends Interface>(
    type: T,
    id: number,
    data: unknown = null,
    version = Math.min(this.version, type.version),
  ): Resource<T> {
    return this.client.make(type, version, id, data);
  }
  /** Ends it, as a request that does so. */
  destroy(): void {
    if (!this.alive) return;
    this.end();
    this.client.forget(this);
  }
  /** For Client only. */
  end(): void {
    this.alive = false;
    for (const f of this.ends.splice(0)) f();
  }
  handle(request: string, args: unknown[]): void {
    const f = this.handlers[request];
    if (f !== undefined) f(...(args as never[]));
    else
      for (const [i, t] of this.type.requests[request].entries())
        if (t === "fd") (args[i] as OpenFile).unref();
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
/** Objects the server makes have numbers from here on. */
const SERVER_IDS = 0xff000000;
/** What a client may leave unread. */
const UNREAD = 4 << 20;
/** Objects a client may have, files it may send ahead of what they're for, and pixels kept for it, and for all, in bytes. */
const OBJECTS = 65536;
const FILES = 1024;
const BYTES = 256 << 20;
const ALL_BYTES = 512 << 20;
let allBytes = 0;

/** fixed: 24.8 */
const toFixed = (v: number): number => Math.round(v * 256) | 0;

/** The smallest thing a message could be longer than: nothing sane is. */
const LONGEST = 65536;

let scratch = new Uint8Array(4096);
let view = new DataView(scratch.buffer);
function room(n: number): void {
  if (n <= scratch.length) return;
  const bigger = new Uint8Array(Math.max(n, scratch.length * 2));
  bigger.set(scratch);
  scratch = bigger;
  view = new DataView(bigger.buffer);
}

/** A client, at the other end of its connection. */
export class Client {
  private readonly objects = new Map<number, Resource>();
  private nextId = SERVER_IDS;
  private pending: Uint8Array = new Uint8Array(0);
  private readonly files: OpenFile[] = [];
  private gone = false;
  private bytes = 0;
  readonly display: Resource;

  constructor(
    readonly connection: Connection,
    display: (c: Client) => Resource,
    private readonly onGone: (c: Client) => void,
    private readonly log: (line: string) => void,
  ) {
    this.display = display(this);
    this.objects.set(1, this.display);
    connection.onData = () => this.guard(() => this.receive());
    connection.onClose = () => this.disconnected();
  }

  make<I extends Interface>(
    type: I,
    version: number,
    id: number,
    data: unknown = null,
  ): Resource<I> {
    if (id === 0 || id >= SERVER_IDS || this.objects.has(id))
      throw new ProtocolError(
        this.display,
        INVALID_OBJECT,
        `invalid new object ${id}`,
      );
    if (this.objects.size >= OBJECTS) this.refuse("too many objects");
    return this.enter(type, version, id, data);
  }
  private enter<I extends Interface>(
    type: I,
    version: number,
    id: number,
    data: unknown,
  ): Resource<I> {
    const r = new Resource(this, type, version, id, data);
    this.objects.set(id, r as unknown as Resource);
    return r;
  }
  /** An object of the server's making. */
  makeOwn<I extends Interface>(
    type: I,
    version: number,
    data: unknown = null,
  ): Resource<I> {
    if (this.nextId > 0xffffffff) this.refuse("too many objects");
    return this.enter(type, version, this.nextId++, data);
  }
  /** It wants more than it can have. */
  refuse(why: string): never {
    throw new ProtocolError(this.display, NO_MEMORY, why);
  }
  /** So many more bytes are kept for it (or fewer). */
  charge(n: number): void {
    if (this.gone || n === 0) return;
    this.bytes += n;
    allBytes += n;
    if (n > 0 && (this.bytes > BYTES || allBytes > ALL_BYTES))
      this.refuse("too many pixels");
  }
  forget(r: Resource): void {
    if (this.objects.get(r.id) !== r) return;
    this.objects.delete(r.id);
    if (r.id < SERVER_IDS)
      this.display.client.event(this.display, "delete_id", [r.id]);
  }
  /** Its objects of a type. */
  *all<I extends Interface>(type: I): IterableIterator<Resource<I>> {
    for (const r of this.objects.values())
      if ((r.type as Interface) === type) yield r as unknown as Resource<I>;
  }

  // ------------------------------------------------------------ out

  event(r: Resource, name: string, args: readonly unknown[]): void {
    if (this.gone) return;
    const opcode = r.type.eventList.findIndex((e) => e[0] === name);
    const files: OpenFile[] = [];
    let n = 8;
    r.type.eventList[opcode][1].forEach((t, i) => {
      const v = args[i];
      if (t === "fd") {
        files.push(v as OpenFile);
        return;
      }
      if (t === "string" || t === "string?" || t === "array") {
        const b =
          t === "array"
            ? (v as Uint8Array)
            : v === null
              ? null
              : encoder.encode(`${v as string}\0`);
        const len = b === null ? 0 : b.length;
        room(n + len + 8);
        view.setUint32(n, len, true);
        n += 4;
        if (b !== null) scratch.set(b, n);
        for (n += len; n % 4 !== 0; n++) scratch[n] = 0;
        return;
      }
      room(n + 4);
      if (t === "object" || t === "object?")
        view.setUint32(n, v === null ? 0 : (v as Resource).id, true);
      else
        view.setInt32(
          n,
          t === "fixed" ? toFixed(v as number) : (v as number) | 0,
          true,
        );
      n += 4;
    });
    view.setUint32(0, r.id, true);
    view.setUint32(4, (n << 16) | opcode, true);
    this.connection.send(scratch.subarray(0, n), files);
    if (this.connection.unread > UNREAD) this.close();
  }

  // ------------------------------------------------------------ in

  private receive(): void {
    for (const f of this.connection.takeFiles()) this.files.push(f);
    if (this.files.length > FILES) return this.close();
    const b = this.connection.take();
    if (this.pending.length === 0) this.pending = b;
    else {
      const joined = new Uint8Array(this.pending.length + b.length);
      joined.set(this.pending);
      joined.set(b, this.pending.length);
      this.pending = joined;
    }
    const data = this.pending;
    const d = new DataView(data.buffer, data.byteOffset, data.length);
    let at = 0;
    while (!this.gone && at + 8 <= data.length) {
      const word = d.getUint32(at + 4, true);
      const size = word >>> 16;
      if (size < 8 || size > LONGEST) return this.close();
      if (at + size > data.length) break;
      this.request(d, data, at, size, d.getUint32(at, true), word & 0xffff);
      at += size;
    }
    this.pending = data.slice(at);
  }
  private request(
    d: DataView,
    data: Uint8Array,
    at: number,
    size: number,
    id: number,
    opcode: number,
  ): void {
    const r = this.objects.get(id);
    if (r === undefined)
      throw new ProtocolError(
        this.display,
        INVALID_OBJECT,
        `invalid object ${id}`,
      );
    const q = r.type.requestList[opcode];
    if (q === undefined)
      throw new ProtocolError(
        this.display,
        INVALID_METHOD,
        `invalid method ${opcode}, object ${r.type.name}@${id}`,
      );
    const end = at + size;
    let o = at + 8;
    const bad = (): never => {
      throw new ProtocolError(
        this.display,
        INVALID_METHOD,
        `invalid arguments for ${r.type.name}@${id}.${q[0]}`,
      );
    };
    const word = (): number => {
      if (o + 4 > end) bad();
      o += 4;
      return d.getUint32(o - 4, true);
    };
    const bytes = (): Uint8Array | null => {
      const n = word();
      if (n === 0) return null;
      if (o + n > end) bad();
      const b = data.subarray(o, o + n);
      o += Math.ceil(n / 4) * 4;
      return b;
    };
    const string = (): string | null => {
      const b = bytes();
      return b === null ? null : decoder.decode(b.subarray(0, b.length - 1));
    };
    const object = (): Resource | null => {
      const n = word();
      return n === 0 ? null : (this.objects.get(n) ?? bad());
    };
    const args = q[1].map((t): unknown => {
      switch (t) {
        case "int":
          return word() | 0;
        case "uint":
        case "new_id":
          return word();
        case "fixed":
          return (word() | 0) / 256;
        case "string":
          return string() ?? bad();
        case "string?":
          return string();
        case "object":
          return object() ?? bad();
        case "object?":
          return object();
        case "array":
          return (bytes() ?? new Uint8Array(0)).slice();
        case "fd":
          return this.files.shift() ?? bad();
        case "new":
          return { interface: string() ?? bad(), version: word(), id: word() };
      }
    });
    r.handle(q[0], args);
    if (r.type.destructors.includes(q[0])) r.destroy();
  }

  // ------------------------------------------------------------ the end

  /** Runs some of the server's code for the client, which goes if that fails. */
  guard(f: () => void): void {
    try {
      f();
    } catch (e) {
      if (e instanceof ProtocolError) {
        this.log(
          `${this.name}: ${e.resource.type.name}@${e.resource.id}: ${e.message}`,
        );
        this.event(this.display, "error", [e.resource, e.code, e.message]);
      } else {
        this.log(
          `${this.name}: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`,
        );
        this.event(this.display, "error", [
          this.display,
          IMPLEMENTATION,
          String(e),
        ]);
      }
      this.close();
    }
  }
  get name(): string {
    return `client ${this.connection.pid}`;
  }
  close(): void {
    if (this.gone) return;
    this.disconnected();
    this.connection.close();
  }
  private disconnected(): void {
    if (this.gone) return;
    this.gone = true;
    allBytes -= this.bytes;
    this.bytes = 0;
    for (const f of this.files.splice(0)) f.unref();
    // What was made last goes first: a role before its surface.
    for (const r of [...this.objects.values()].reverse()) {
      try {
        r.end();
      } catch (e) {
        this.log(
          `${this.name}: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`,
        );
      }
    }
    this.objects.clear();
    this.onGone(this);
  }
}
