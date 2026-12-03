// An SMB1 client: a session with a server, over NetBIOS's session service (port 139),
// and a share there (a tree), whose files it opens, reads and writes, lists, renames and
// removes. It knows nothing of where its bytes go: whoever makes one gives it a Stream
// (fs/smb/net.ts's, in the filesystem's agent; socket.ts's, in agent 0's).
//
// It logs on as nobody (an anonymous session, which servers take as a guest), with no
// password for the share: as Windows 95 reached shares that have none. A connection
// that's lost is made again by the next call; a file open on it is opened again then
// (its number has a generation: Tree.open() says which).
//
// What the server says is checked before anything counts on it: lengths and offsets,
// and how much a listing can make us keep.
import {
  ACCESS_READ_ATTRIBUTES,
  ACCESS_READ_DATA,
  ACCESS_WRITE_ATTRIBUTES,
  ACCESS_WRITE_DATA,
  ACCESS_APPEND_DATA,
  ACCESS_SYNCHRONIZE,
  ACCESS_READ_EA,
  ACCESS_READ_CONTROL,
  ATTR_DIRECTORY,
  ATTR_READONLY,
  CAP_LARGE_FILES,
  CAP_LARGE_READX,
  CAP_LARGE_WRITEX,
  CAP_NT_FIND,
  CAP_NT_SMBS,
  CAP_STATUS32,
  CAP_UNICODE,
  DIALECT,
  DISPOSITION_CREATE,
  DISPOSITION_OPEN,
  FIND_BOTH_DIRECTORY_INFO,
  FIND_STANDARD,
  FS_ALLOCATION,
  FIND_CLOSE_AT_END,
  FIND_CONTINUE,
  FLAGS2_IS_LONG_NAME,
  FLAGS2_LONG_NAMES,
  FLAGS2_NT_STATUS,
  FLAGS2_UNICODE,
  FLAGS_CANONICAL,
  FLAGS_CASELESS,
  FLAGS_REPLY,
  FS_SIZE_INFO,
  In,
  INFO_ALL,
  NAME_SERVER,
  NAME_WORKSTATION,
  NBT_HEADER,
  NBT_KEEPALIVE,
  NBT_MAX,
  NBT_MESSAGE,
  NBT_NEGATIVE,
  NBT_POSITIVE,
  NBT_REQUEST,
  OPTION_DIRECTORY,
  OPTION_NON_DIRECTORY,
  Out,
  RAP_MORE_DATA,
  RAP_NET_SHARE_ENUM,
  RAP_OK,
  RAP_PIPE,
  SEARCH_ALL,
  SET_BASIC,
  SET_END_OF_FILE,
  SHARE_ALL,
  SMB_CLOSE,
  SMB_CREATE_DIRECTORY,
  SMB_DELETE,
  SMB_DELETE_DIRECTORY,
  SMB_ECHO,
  SMB_FIND_CLOSE2,
  SMB_HEADER,
  SMB_MAGIC,
  SMB_NEGOTIATE,
  SMB_NONE,
  SMB_NT_CREATE_ANDX,
  SMB_OPEN_ANDX,
  SMB_QUERY_INFORMATION,
  SMB_SET_INFORMATION,
  SMB_WRITE,
  SMB_READ_ANDX,
  SMB_RENAME,
  SMB_SESSION_SETUP_ANDX,
  SMB_TRANSACTION,
  SMB_TRANSACTION2,
  SMB_TREE_CONNECT_ANDX,
  SMB_TREE_DISCONNECT,
  SMB_WRITE_ANDX,
  STATUS_BUFFER_OVERFLOW,
  STATUS_NO_MORE_FILES,
  STATUS_NO_SUCH_FILE,
  STATUS_SUCCESS,
  TCONX_EXTENDED,
  TRANS2_FIND_FIRST2,
  TRANS2_FIND_NEXT2,
  TRANS2_QUERY_FS_INFORMATION,
  TRANS2_QUERY_PATH_INFORMATION,
  TRANS2_SET_FILE_INFORMATION,
  TRANS2_SET_PATH_INFORMATION,
  TRANS_REQUEST,
  TRANS_RESPONSE,
  WireError,
  block,
  bytesAt,
  closeRequest,
  encodeName,
  fromDosError,
  fromFileTime,
  fromUtime,
  message,
  nbtLength,
  nbtPacket,
  negotiateResponse,
  ntCreateRequest,
  ntCreateResponse,
  OPEN_CREATE,
  OPEN_EXISTS_OPEN,
  OPEN_READ,
  OPEN_READ_WRITE,
  openAndxRequest,
  openAndxResponse,
  params,
  queryInformationResponse,
  setInformationRequest,
  readRequest,
  readResponse,
  sessionSetupRequest,
  smbHeader,
  toFileTime,
  toUtime,
  transRequest,
  transResponse,
  treeConnectRequest,
  writeRequest,
  writeResponse,
} from "./wire";
import type { SmbHeader } from "./wire";

/** A byte stream to a server: what arrives is given to `receive`, and that it ended to `closed`. */
export interface Stream {
  write(data: Uint8Array): void;
  close(): void;
  receive: (data: Uint8Array) => void;
  closed: (why: string) => void;
}
/** Opens a stream to that port of that address (rejects with why it couldn't). */
export type Connect = (ip: number, port: number) => Promise<Stream>;

/** What went wrong: an NT status the server said (0: none; the connection, or something of ours, failed). */
export class SmbError extends Error {
  constructor(
    message: string,
    readonly status = 0,
  ) {
    super(message);
  }
}

/** How long a request may take to be answered (ms): after that the connection is given up. */
const REQUEST_TIMEOUT = 30000;
/** Requests on their way at once, at the most. */
const OUTSTANDING_MAX = 16;
/** What we can take in one message, and read or write in one request. */
const OUR_BUFFER = 65535;
const IO_MAX = 61440;
/** The most a listing may have (entries), and a share list. */
const LISTING_MAX = 65536;
const SHARES_MAX = 4096;
/** A server's answer, more than which isn't taken (bytes in one message). */
const MESSAGE_MAX = NBT_MAX;

/** A file or directory, as the server has it. */
export type Info = {
  name: string;
  size: number;
  /** Milliseconds since 1970 (0: not said). */
  mtime: number;
  atime: number;
  ctime: number;
  attributes: number;
  directory: boolean;
};
/** A share, as a server lists it. */
export type Share = { name: string; type: number; comment: string };

type Reply = { header: SmbHeader; raw: Uint8Array };
type Pending = {
  resolve(r: Reply): void;
  reject(e: unknown): void;
  timer: ReturnType<typeof setTimeout>;
};

/** A session with a server: requests go out and their answers come back by their MIDs. */
export class Session {
  private stream: Stream | null = null;
  private buffer = new Uint8Array(0);
  private readonly pending = new Map<number, Pending>();
  private readonly waiting: (() => void)[] = [];
  private nextMid = 1;
  private dead: string | null = null;
  private negotiated = false;
  uid = 0;
  capabilities = 0;
  maxBuffer = 4356;
  maxMpx = 1;
  /** The server's name, as it said it (or as we called it). */
  serverDomain = "";

  private constructor(readonly called: string) {}

  /** Opens a session with the server called `name` (its NetBIOS name, or "" to call it *SMBSERVER) at `ip`. */
  static async open(
    connect: Connect,
    ip: number,
    name: string,
    ours: string,
  ): Promise<Session> {
    const s = new Session(name || "*SMBSERVER");
    await s.start(connect, ip, ours);
    return s;
  }

  private async start(
    connect: Connect,
    ip: number,
    ours: string,
  ): Promise<void> {
    const stream = await connect(ip, 139);
    this.stream = stream;
    stream.receive = (data) => this.receive(data);
    stream.closed = (why) => this.fail(why);
    // The session service first: called by the name it has, or (if that's not one it answers to) as *SMBSERVER.
    const tried = [
      this.called,
      ...(this.called === "*SMBSERVER" ? [] : ["*SMBSERVER"]),
    ];
    let ok = false;
    for (const called of tried) {
      const answer = await this.sessionRequest(called, ours);
      if (answer === NBT_POSITIVE) {
        ok = true;
        break;
      }
      if (called !== tried[tried.length - 1]) {
        // (A negative answer closes the connection.)
        this.reset();
        const again = await connect(ip, 139);
        this.stream = again;
        again.receive = (data) => this.receive(data);
        again.closed = (why) => this.fail(why);
      }
    }
    if (!ok) throw new SmbError("The server doesn't take sessions");
    await this.negotiate();
    await this.sessionSetup();
  }

  private sessionAnswer: ((type: number) => void) | null = null;
  private sessionRequest(called: string, calling: string): Promise<number> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new SmbError("The server didn't answer")),
        REQUEST_TIMEOUT,
      );
      this.sessionAnswer = (type) => {
        clearTimeout(timer);
        resolve(type);
      };
      const body = new Uint8Array(68);
      body.set(encodeName(called, NAME_SERVER));
      body.set(encodeName(calling, NAME_WORKSTATION), 34);
      this.stream!.write(nbtPacket(NBT_REQUEST, body));
    });
  }

  private reset(): void {
    this.stream?.close();
    this.stream = null;
    this.buffer = new Uint8Array(0);
  }

  /** It's of no more use. */
  get closed(): boolean {
    return this.dead !== null;
  }
  close(): void {
    this.fail("closed");
  }
  private fail(why: string): void {
    if (this.dead !== null) return;
    this.dead = why;
    this.stream?.close();
    this.stream = null;
    const e = new SmbError(
      why === "closed" ? "The connection was closed" : why,
    );
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(e);
    }
    this.pending.clear();
    this.sessionAnswer?.(NBT_NEGATIVE);
    for (const w of this.waiting.splice(0)) w();
  }

  private receive(data: Uint8Array): void {
    if (this.dead !== null) return;
    const b = new Uint8Array(this.buffer.length + data.length);
    b.set(this.buffer);
    b.set(data, this.buffer.length);
    let at = 0;
    try {
      while (b.length - at >= NBT_HEADER) {
        const length = nbtLength(b.subarray(at, at + NBT_HEADER));
        if (length > MESSAGE_MAX) throw new WireError("message too long");
        if (b.length - at < NBT_HEADER + length) break;
        const type = b[at];
        const body = b.subarray(at + NBT_HEADER, at + NBT_HEADER + length);
        at += NBT_HEADER + length;
        if (type === NBT_MESSAGE) this.message(body);
        else if (type === NBT_POSITIVE || type === NBT_NEGATIVE) {
          const f = this.sessionAnswer;
          this.sessionAnswer = null;
          f?.(type);
        } else if (type !== NBT_KEEPALIVE)
          throw new WireError(`session packet ${type}`);
      }
    } catch (e) {
      return this.fail(
        `The server's answer was wrong (${e instanceof Error ? e.message : String(e)})`,
      );
    }
    this.buffer = b.slice(at);
  }
  private message(raw: Uint8Array): void {
    if (raw.length < SMB_HEADER) throw new WireError("short SMB");
    const header = smbHeader.fromBuffer(raw);
    if (header.protocol !== SMB_MAGIC || !(header.flags & FLAGS_REPLY))
      throw new WireError("not an SMB answer");
    // (A server that doesn't speak NT's statuses, Windows 95's, says DOS's errors: they're made NT's here.)
    if (!(header.flags2 & FLAGS2_NT_STATUS))
      header.status = fromDosError(header.status);
    const p = this.pending.get(header.mid);
    // (What nobody waits for, an oplock break or an answer too late, is ignored.)
    if (p === undefined) return;
    this.pending.delete(header.mid);
    clearTimeout(p.timer);
    p.resolve({ header, raw: raw.slice() });
    this.waiting.shift()?.();
  }

  /** Sends a request (blocks: words and bytes, an AndX chain), and settles with its answer. */
  async request(
    command: number,
    tid: number,
    words: Uint8Array,
    bytes: Uint8Array = new Uint8Array(0),
  ): Promise<Reply> {
    while (
      this.dead === null &&
      this.pending.size >= Math.min(OUTSTANDING_MAX, this.maxMpx)
    )
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    if (this.dead !== null || this.stream === null)
      throw new SmbError(
        this.dead === "closed" || this.dead === null
          ? "The connection was closed"
          : this.dead,
      );
    let mid = this.nextMid;
    while (this.pending.has(mid) || mid === 0xffff || mid === 0)
      mid = (mid + 1) & 0xffff;
    this.nextMid = (mid + 1) & 0xffff;
    const h: SmbHeader = {
      protocol: SMB_MAGIC,
      command,
      status: 0,
      flags: FLAGS_CASELESS | FLAGS_CANONICAL,
      flags2:
        FLAGS2_LONG_NAMES |
        FLAGS2_IS_LONG_NAME |
        FLAGS2_NT_STATUS |
        (this.unicode ? FLAGS2_UNICODE : 0),
      pidHigh: 0,
      signature: new Uint8Array(8),
      reserved: 0,
      tid,
      pidLow: 0xfeff,
      uid: this.uid,
      mid,
    };
    const msg = message(h, [{ words, bytes }]);
    return new Promise<Reply>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(mid);
        reject(new SmbError("The server didn't answer"));
        this.fail("The server didn't answer");
      }, REQUEST_TIMEOUT);
      this.pending.set(mid, { resolve, reject, timer });
      this.stream!.write(nbtPacket(NBT_MESSAGE, msg));
    });
  }
  /** The server has NT's commands (NT_CREATE_ANDX, the NT levels of TRANSACTION2): Windows 95's hasn't, and gets LANMAN's. */
  get nt(): boolean {
    return (this.capabilities & CAP_NT_SMBS) !== 0;
  }
  /** Strings are UTF-16 (the server said it can). */
  get unicode(): boolean {
    return !this.negotiated || (this.capabilities & CAP_UNICODE) !== 0;
  }

  /** A request whose answer must be a success (or one of `ok`): its block. */
  async call(
    command: number,
    tid: number,
    words: Uint8Array,
    bytes?: Uint8Array,
    ok: number[] = [],
  ): Promise<{
    status: number;
    words: Uint8Array;
    bytes: Uint8Array;
    bytesAt: number;
    raw: Uint8Array;
  }> {
    const r = await this.request(command, tid, words, bytes);
    const status = r.header.status >>> 0;
    if (status !== STATUS_SUCCESS && !ok.includes(status))
      throw new SmbError(describe(status), status);
    const b = block(r.raw, SMB_HEADER);
    return { status, ...b, raw: r.raw };
  }

  private async negotiate(): Promise<void> {
    const out = new Out().u8(2).str(DIALECT, false);
    const r = await this.call(SMB_NEGOTIATE, 0, new Uint8Array(0), out.done());
    if (r.words.length < 34)
      throw new SmbError("The server doesn't speak NT LM 0.12");
    const n = negotiateResponse.fromBuffer(r.words);
    if (n.dialect !== 0)
      throw new SmbError("The server doesn't speak NT LM 0.12");
    this.capabilities = n.capabilities >>> 0;
    this.maxBuffer = Math.max(1024, n.maxBuffer);
    this.maxMpx = Math.max(1, n.maxMpx);
    this.negotiated = true;
  }
  private async sessionSetup(): Promise<void> {
    const caps =
      CAP_UNICODE |
      CAP_LARGE_FILES |
      CAP_NT_SMBS |
      CAP_STATUS32 |
      CAP_NT_FIND |
      CAP_LARGE_READX |
      CAP_LARGE_WRITEX;
    const words = sessionSetupRequest.toBuffer({
      andxCommand: SMB_NONE,
      andxReserved: 0,
      andxOffset: 0,
      maxBuffer: OUR_BUFFER,
      maxMpx: OUTSTANDING_MAX,
      vcNumber: 0,
      sessionKey: 0,
      oemPasswordLength: 0,
      unicodePasswordLength: 0,
      reserved: 0,
      capabilities: caps,
    });
    // No passwords; account and domain empty: anonymous. Then what we are.
    const bytes = new Out(bytesAt(words.length), this.unicode)
      .str("")
      .str("")
      .str("TypeScriptOS")
      .str("TypeScriptOS")
      .done();
    const r = await this.request(SMB_SESSION_SETUP_ANDX, 0, words, bytes);
    const status = r.header.status >>> 0;
    if (status !== STATUS_SUCCESS)
      throw new SmbError(`The server refused us (${describe(status)})`, status);
    this.uid = r.header.uid;
  }

  /** Connects to a share (`\\SERVER\SHARE`): its TID. */
  async treeConnect(path: string): Promise<number> {
    const words = treeConnectRequest.toBuffer({
      andxCommand: SMB_NONE,
      andxReserved: 0,
      andxOffset: 0,
      flags: TCONX_EXTENDED,
      passwordLength: 1,
    });
    const bytes = new Out(bytesAt(words.length), this.unicode)
      .u8(0)
      .str(path)
      .str("?????", false)
      .done();
    const r = await this.request(SMB_TREE_CONNECT_ANDX, 0, words, bytes);
    const status = r.header.status >>> 0;
    if (status !== STATUS_SUCCESS) throw new SmbError(describe(status), status);
    return r.header.tid;
  }
  async treeDisconnect(tid: number): Promise<void> {
    await this.call(SMB_TREE_DISCONNECT, tid, new Uint8Array(0)).catch(
      () => {},
    );
  }

  /** A transaction (TRANSACTION2's subcommand, or TRANSACTION to a named pipe): its parameters and data, put together from as many answers as there are. */
  async transact(
    tid: number,
    setup: number[],
    name: string | null,
    parameters: Uint8Array,
    data: Uint8Array,
    maxParameters: number,
    maxData: number,
    ok: number[] = [],
  ): Promise<{ status: number; parameters: Uint8Array; data: Uint8Array }> {
    const command = name === null ? SMB_TRANSACTION2 : SMB_TRANSACTION;
    const wordBytes = TRANS_REQUEST + 2 * setup.length;
    const at = bytesAt(wordBytes);
    const head = new Out(at, this.unicode);
    if (name === null) head.zeros(1);
    else head.str(name);
    head.align(4);
    const parameterOffset = at + head.length;
    head.bytes(parameters).align(4);
    const dataOffset = at + head.length;
    head.bytes(data);
    if (SMB_HEADER + 1 + wordBytes + 2 + head.length > this.maxBuffer)
      throw new SmbError("The request is too long for the server");
    const w = new Out().bytes(
      transRequest.toBuffer({
        totalParameters: parameters.length,
        totalData: data.length,
        maxParameters,
        maxData,
        maxSetup: 0,
        reserved1: 0,
        flags: 0,
        timeout: 0,
        reserved2: 0,
        parameterCount: parameters.length,
        parameterOffset,
        dataCount: data.length,
        dataOffset: data.length === 0 ? 0 : dataOffset,
        setupCount: setup.length,
        reserved3: 0,
      }),
    );
    for (const s of setup) w.u16(s);
    // (An answer too long for one message comes in more, with the same MID: each is a request's answer here, so it's asked for again.)
    let r = await this.request(command, tid, w.done(), head.done());
    let gotParameters = new Uint8Array(0);
    let gotData = new Uint8Array(0);
    for (;;) {
      const status = r.header.status >>> 0;
      if (
        status !== STATUS_SUCCESS &&
        status !== STATUS_BUFFER_OVERFLOW &&
        !ok.includes(status)
      )
        throw new SmbError(describe(status), status);
      const b = block(r.raw, SMB_HEADER);
      if (b.words.length < TRANS_RESPONSE) {
        if (status !== STATUS_SUCCESS)
          return {
            status,
            parameters: new Uint8Array(0),
            data: new Uint8Array(0),
          };
        throw new SmbError("The server's answer was wrong");
      }
      const t = transResponse.fromBuffer(b.words);
      if (t.totalParameters > maxParameters || t.totalData > maxData)
        throw new SmbError("The server's answer was too long");
      if (gotParameters.length === 0 && t.totalParameters > 0)
        gotParameters = new Uint8Array(t.totalParameters);
      if (gotData.length === 0 && t.totalData > 0)
        gotData = new Uint8Array(t.totalData);
      const piece = (
        offset: number,
        count: number,
        displacement: number,
        into: Uint8Array,
      ): void => {
        if (count === 0) return;
        if (offset + count > r.raw.length || displacement + count > into.length)
          throw new SmbError("The server's answer was wrong");
        into.set(r.raw.subarray(offset, offset + count), displacement);
      };
      piece(
        t.parameterOffset,
        t.parameterCount,
        t.parameterDisplacement,
        gotParameters,
      );
      piece(t.dataOffset, t.dataCount, t.dataDisplacement, gotData);
      const done =
        t.parameterDisplacement + t.parameterCount >= t.totalParameters &&
        t.dataDisplacement + t.dataCount >= t.totalData;
      if (done) return { status, parameters: gotParameters, data: gotData };
      r = await this.more(r.header.mid);
    }
  }
  /** The next answer to a request already answered (a transaction's, in pieces). */
  private more(mid: number): Promise<Reply> {
    if (this.dead !== null) return Promise.reject(new SmbError(this.dead));
    return new Promise<Reply>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(mid);
        reject(new SmbError("The server didn't answer"));
        this.fail("The server didn't answer");
      }, REQUEST_TIMEOUT);
      this.pending.set(mid, { resolve, reject, timer });
    });
  }

  /** Asks whether it's there. */
  async echo(): Promise<void> {
    await this.call(
      SMB_ECHO,
      0,
      new Uint8Array([1, 0]),
      new Uint8Array([0x4a]),
    );
  }

  /** The shares the server has (RAP's NetShareEnum, on IPC$). */
  async shares(server: string): Promise<Share[]> {
    const tid = await this.treeConnect(`\\\\${server}\\IPC$`);
    try {
      const receive = 0xffff;
      const p = new Out(0, false)
        .u16(RAP_NET_SHARE_ENUM)
        .str("WrLeh", false)
        .str("B13BWz", false)
        .u16(1)
        .u16(receive)
        .done();
      const r = await this.transact(
        tid,
        [],
        RAP_PIPE,
        p,
        new Uint8Array(0),
        8,
        receive,
      );
      const pi = new In(r.parameters, 0, false);
      const status = pi.u16();
      const converter = pi.u16();
      const count = pi.u16();
      if (status !== RAP_OK && status !== RAP_MORE_DATA)
        throw new SmbError(`The server couldn't list its shares (${status})`);
      const out: Share[] = [];
      const d = new In(r.data, 0, false);
      for (let i = 0; i < Math.min(count, SHARES_MAX); i++) {
        const name = d.fixed(13, false);
        d.skip(1);
        const type = d.u16();
        const at = (d.u32() & 0xffff) - converter;
        let comment = "";
        if (at >= 0 && at < r.data.length) {
          let end = at;
          while (end < r.data.length && r.data[end] !== 0) end++;
          comment = String.fromCharCode(...r.data.subarray(at, end));
        }
        out.push({ name, type: type & 0xffff, comment });
      }
      return out;
    } finally {
      await this.treeDisconnect(tid);
    }
  }
}

/** Words of a sort: a number of bytes each. */
const words16 = (...v: number[]): Uint8Array => {
  const o = new Out();
  for (const x of v) o.u16(x);
  return o.done();
};

/** A share, connected to: its files. A connection that's lost is made again by the next call. */
export class Tree {
  private session: Session | null = null;
  private tid = 0;
  private connecting: Promise<Session> | null = null;
  /** Counts connections: a FID of an earlier one means nothing. */
  generation = 0;

  constructor(
    private readonly connect: Connect,
    readonly ip: number,
    /** The server's NetBIOS name, and the share's. */
    readonly server: string,
    readonly share: string,
    /** Ours. */
    private readonly ours: string,
  ) {}

  /** The session, made (again) if there's none. */
  async ready(): Promise<Session> {
    if (this.session !== null && !this.session.closed) return this.session;
    this.connecting ??= (async () => {
      try {
        const s = await Session.open(
          this.connect,
          this.ip,
          this.server,
          this.ours,
        );
        try {
          this.tid = await s.treeConnect(
            `\\\\${this.server || ipText(this.ip)}\\${this.share}`,
          );
        } catch (e) {
          s.close();
          throw e;
        }
        this.generation++;
        this.session = s;
        return s;
      } finally {
        this.connecting = null;
      }
    })();
    return this.connecting;
  }
  close(): void {
    const s = this.session;
    this.session = null;
    if (s === null) return;
    void s.treeDisconnect(this.tid).finally(() => s.close());
  }
  /** How much to read or write in one request. */
  private ioMax(s: Session, writing: boolean): number {
    if (s.capabilities & (writing ? CAP_LARGE_WRITEX : CAP_LARGE_READX))
      return IO_MAX;
    return Math.max(512, Math.min(IO_MAX, s.maxBuffer - 128) & ~511);
  }

  /** Whether something failed because the connection was lost (the next call makes it again). */
  lost(e: unknown): boolean {
    return (
      e instanceof SmbError &&
      e.status === 0 &&
      (this.session === null || this.session.closed)
    );
  }
  /** Does something, and once more on a new connection if the one it was done on was lost meanwhile (a server that restarted). */
  private async again<T>(f: (s: Session) => Promise<T>): Promise<T> {
    const s = await this.ready();
    try {
      return await f(s);
    } catch (e) {
      if (!this.lost(e)) throw e;
      return f(await this.ready());
    }
  }
  private call(
    command: number,
    words: Uint8Array,
    bytes?: (s: Session, at: number) => Uint8Array,
    ok?: number[],
  ): ReturnType<Session["call"]> {
    return this.again((s) =>
      s.call(command, this.tid, words, bytes?.(s, bytesAt(words.length)), ok),
    );
  }
  private trans2(
    sub: number,
    parameters: (s: Session) => Uint8Array,
    data: Uint8Array,
    maxParameters: number,
    maxData: number,
    ok?: number[],
  ): ReturnType<Session["transact"]> {
    return this.again((s) =>
      s.transact(
        this.tid,
        [sub],
        null,
        parameters(s),
        data,
        maxParameters,
        Math.min(maxData, OUR_BUFFER - 256),
        ok,
      ),
    );
  }

  /** What's in a directory (`\a\b`; the root is ""). */
  async list(dir: string): Promise<Info[]> {
    const s = await this.ready();
    if (!s.nt) return this.listLanman(dir);
    const out: Info[] = [];
    const pattern = `${dir}\\*`;
    let r = await this.trans2(
      TRANS2_FIND_FIRST2,
      (x) =>
        new Out(0, x.unicode)
          .u16(SEARCH_ALL)
          .u16(512)
          .u16(FIND_CLOSE_AT_END)
          .u16(FIND_BOTH_DIRECTORY_INFO)
          .u32(0)
          .str(pattern)
          .done(),
      new Uint8Array(0),
      10,
      0xffff,
      [STATUS_NO_SUCH_FILE, STATUS_NO_MORE_FILES],
    );
    if (r.status === STATUS_NO_SUCH_FILE || r.status === STATUS_NO_MORE_FILES)
      return out;
    let p = new In(r.parameters);
    const sid = p.u16();
    let count = p.u16();
    let end = p.u16() !== 0;
    for (;;) {
      let last = "";
      const d = new In(r.data, 0, s.unicode);
      let at = 0;
      for (let i = 0; i < count; i++) {
        d.pos = at;
        const next = d.u32();
        d.skip(4 + 8);
        const atime = fromFileTime(d.u64());
        const mtime = fromFileTime(d.u64());
        const ctime = fromFileTime(d.u64());
        const size = d.u64();
        d.skip(8);
        const attributes = d.u32();
        const nameLength = d.u32();
        d.skip(4 + 1 + 1 + 24);
        const name = d.fixed(nameLength, s.unicode);
        last = name;
        if (name !== "." && name !== "..")
          out.push({
            name,
            size,
            mtime: mtime ?? 0,
            atime: atime ?? 0,
            ctime: ctime ?? 0,
            attributes,
            directory: (attributes & ATTR_DIRECTORY) !== 0,
          });
        if (out.length > LISTING_MAX)
          throw new SmbError("The directory has too many entries");
        if (next === 0) break;
        if (next < 94) throw new SmbError("The server's answer was wrong");
        at += next;
      }
      if (end || count === 0) return out;
      r = await this.trans2(
        TRANS2_FIND_NEXT2,
        (x) =>
          new Out(0, x.unicode)
            .u16(sid)
            .u16(512)
            .u16(FIND_BOTH_DIRECTORY_INFO)
            .u32(0)
            .u16(FIND_CLOSE_AT_END | FIND_CONTINUE)
            .str(last)
            .done(),
        new Uint8Array(0),
        8,
        0xffff,
        [STATUS_NO_MORE_FILES],
      );
      if (r.status === STATUS_NO_MORE_FILES) return out;
      p = new In(r.parameters);
      count = p.u16();
      end = p.u16() !== 0;
      if (count === 0 && !end) {
        await this.call(SMB_FIND_CLOSE2, words16(sid)).catch(() => {});
        return out;
      }
    }
  }

  /** A listing at LANMAN's level (SMB_INFO_STANDARD), of servers without NT's. */
  private async listLanman(dir: string): Promise<Info[]> {
    const out: Info[] = [];
    let r = await this.trans2(
      TRANS2_FIND_FIRST2,
      (x) =>
        new Out(0, x.unicode)
          .u16(SEARCH_ALL)
          .u16(512)
          .u16(FIND_CLOSE_AT_END)
          .u16(FIND_STANDARD)
          .u32(0)
          .str(`${dir}\\*`)
          .done(),
      new Uint8Array(0),
      10,
      0xffff,
      [STATUS_NO_SUCH_FILE, STATUS_NO_MORE_FILES],
    );
    if (r.status === STATUS_NO_SUCH_FILE || r.status === STATUS_NO_MORE_FILES)
      return out;
    let p = new In(r.parameters);
    const sid = p.u16();
    let count = p.u16();
    let end = p.u16() !== 0;
    for (;;) {
      const unicode = (await this.ready()).unicode;
      const d = new In(r.data, 0, unicode);
      let last = "";
      for (let i = 0; i < count; i++) {
        d.skip(4);
        const atime = fromDosDateTime(d.u16(), d.u16());
        const mtime = fromDosDateTime(d.u16(), d.u16());
        const size = d.u32();
        d.skip(4);
        const attributes = d.u16();
        const length = d.u8();
        const name = d.fixed(length, unicode);
        d.skip(Math.min(d.left, unicode ? 2 : 1));
        last = name;
        if (name !== "." && name !== "..")
          out.push({
            name,
            size,
            mtime,
            atime,
            ctime: mtime,
            attributes,
            directory: (attributes & ATTR_DIRECTORY) !== 0,
          });
        if (out.length > LISTING_MAX)
          throw new SmbError("The directory has too many entries");
      }
      if (end || count === 0) return out;
      r = await this.trans2(
        TRANS2_FIND_NEXT2,
        (x) =>
          new Out(0, x.unicode)
            .u16(sid)
            .u16(512)
            .u16(FIND_STANDARD)
            .u32(0)
            .u16(FIND_CLOSE_AT_END | FIND_CONTINUE)
            .str(last)
            .done(),
        new Uint8Array(0),
        8,
        0xffff,
        [STATUS_NO_MORE_FILES],
      );
      if (r.status === STATUS_NO_MORE_FILES) return out;
      p = new In(r.parameters);
      count = p.u16();
      end = p.u16() !== 0;
      if (count === 0 && !end) {
        await this.call(SMB_FIND_CLOSE2, words16(sid)).catch(() => {});
        return out;
      }
    }
  }

  /** What's at a path (`\a\b`; the root is ""). */
  async stat(path: string): Promise<Info> {
    const s = await this.ready();
    if (!s.nt) {
      // (QUERY_INFORMATION, which every server has; the root's a directory, of no time.)
      const name = path.slice(path.lastIndexOf("\\") + 1);
      if (path === "" || path === "\\")
        return {
          name,
          size: 0,
          mtime: 0,
          atime: 0,
          ctime: 0,
          attributes: ATTR_DIRECTORY,
          directory: true,
        };
      const r = await this.call(
        SMB_QUERY_INFORMATION,
        new Uint8Array(0),
        (x, at) => new Out(at, x.unicode).u8(4).str(path).done(),
      );
      if (r.words.length < 20)
        throw new SmbError("The server's answer was wrong");
      const q = queryInformationResponse.fromBuffer(r.words);
      const mtime = fromUtime(q.written) ?? 0;
      return {
        name,
        size: q.size,
        mtime,
        atime: mtime,
        ctime: mtime,
        attributes: q.attributes,
        directory: (q.attributes & ATTR_DIRECTORY) !== 0,
      };
    }
    const r = await this.trans2(
      TRANS2_QUERY_PATH_INFORMATION,
      (x) =>
        new Out(0, x.unicode)
          .u16(INFO_ALL)
          .u32(0)
          .str(path || "\\")
          .done(),
      new Uint8Array(0),
      2,
      4096,
    );
    const d = new In(r.data, 0, s.unicode);
    d.skip(8);
    const atime = fromFileTime(d.u64());
    const mtime = fromFileTime(d.u64());
    const ctime = fromFileTime(d.u64());
    const attributes = d.u32();
    d.skip(4 + 8);
    const size = d.u64();
    d.skip(4);
    d.u8();
    const directory = d.u8() !== 0 || (attributes & ATTR_DIRECTORY) !== 0;
    return {
      name: path.slice(path.lastIndexOf("\\") + 1),
      size,
      mtime: mtime ?? 0,
      atime: atime ?? 0,
      ctime: ctime ?? 0,
      attributes,
      directory,
    };
  }

  /** Opens a file (to write, too, or not), or makes one (directory: a directory) that isn't there: its FID, and what it is. */
  async open(
    path: string,
    how: { write: boolean; create?: boolean; directory?: boolean },
  ): Promise<{ fid: number; generation: number; info: Info }> {
    const s = await this.ready();
    const generation = this.generation;
    const access =
      ACCESS_READ_DATA |
      ACCESS_READ_ATTRIBUTES |
      ACCESS_READ_EA |
      ACCESS_READ_CONTROL |
      ACCESS_SYNCHRONIZE |
      (how.write
        ? ACCESS_WRITE_DATA | ACCESS_APPEND_DATA | ACCESS_WRITE_ATTRIBUTES
        : 0);
    const name = path.replace(/^\\/, "");
    if (!s.nt && !how.directory) return this.openLanman(name, how, generation);
    const words = ntCreateRequest.toBuffer({
      andxCommand: SMB_NONE,
      andxReserved: 0,
      andxOffset: 0,
      reserved: 0,
      nameLength: s.unicode ? name.length * 2 : name.length,
      flags: 0,
      rootFid: 0,
      access: how.directory
        ? ACCESS_READ_ATTRIBUTES | ACCESS_SYNCHRONIZE
        : access,
      allocation: 0,
      attributes: how.directory ? ATTR_DIRECTORY : 0,
      share: SHARE_ALL,
      disposition: how.create ? DISPOSITION_CREATE : DISPOSITION_OPEN,
      options: how.directory
        ? OPTION_DIRECTORY
        : how.create
          ? OPTION_NON_DIRECTORY
          : 0,
      impersonation: 2,
      security: 0,
    });
    const r = await this.call(SMB_NT_CREATE_ANDX, words, (x, at) =>
      new Out(at, x.unicode).str(name).done(),
    );
    if (r.words.length < 68)
      throw new SmbError("The server's answer was wrong");
    const c = ntCreateResponse.fromBuffer(r.words);
    const info: Info = {
      name: name.slice(name.lastIndexOf("\\") + 1),
      size: c.size,
      mtime: fromFileTime(c.written) ?? 0,
      atime: fromFileTime(c.accessed) ?? 0,
      ctime: fromFileTime(c.changed) ?? 0,
      attributes: c.attributes,
      directory: c.directory !== 0,
    };
    return { fid: c.fid, generation, info };
  }
  /** OPEN_ANDX, for servers without NT_CREATE_ANDX: a file, to read or to write too, made if asked to and not there (and then not opened if it was). */
  private async openLanman(
    name: string,
    how: { write: boolean; create?: boolean },
    generation: number,
  ): Promise<{ fid: number; generation: number; info: Info }> {
    const words = openAndxRequest.toBuffer({
      andxCommand: SMB_NONE,
      andxReserved: 0,
      andxOffset: 0,
      flags: 0,
      // (Sharing: deny none.)
      accessMode: (how.write ? OPEN_READ_WRITE : OPEN_READ) | 0x40,
      searchAttributes: SEARCH_ALL & ~ATTR_DIRECTORY,
      fileAttributes: 0,
      creationTime: 0,
      openFunction: how.create ? OPEN_CREATE : OPEN_EXISTS_OPEN,
      allocation: 0,
      timeout: 0,
      reserved: 0,
    });
    const r = await this.call(SMB_OPEN_ANDX, words, (x, at) =>
      new Out(at, x.unicode).str(name).done(),
    );
    if (r.words.length < 30)
      throw new SmbError("The server's answer was wrong");
    const o = openAndxResponse.fromBuffer(r.words);
    const mtime = fromUtime(o.written) ?? 0;
    return {
      fid: o.fid,
      generation,
      info: {
        name: name.slice(name.lastIndexOf("\\") + 1),
        size: o.size,
        mtime,
        atime: mtime,
        ctime: mtime,
        attributes: o.attributes,
        directory: false,
      },
    };
  }
  async closeFile(fid: number, generation: number): Promise<void> {
    if (
      generation !== this.generation ||
      this.session === null ||
      this.session.closed
    )
      return;
    await this.call(
      SMB_CLOSE,
      closeRequest.toBuffer({ fid, written: 0xffffffff }),
    );
  }
  /** Makes a directory. */
  async mkdir(path: string): Promise<void> {
    await this.call(SMB_CREATE_DIRECTORY, new Uint8Array(0), (s, at) =>
      new Out(at, s.unicode).u8(4).str(path).done(),
    );
  }
  /** Takes away a file, or (an empty) directory. */
  async remove(path: string, directory: boolean): Promise<void> {
    if (directory)
      await this.call(SMB_DELETE_DIRECTORY, new Uint8Array(0), (s, at) =>
        new Out(at, s.unicode).u8(4).str(path).done(),
      );
    else
      await this.call(
        SMB_DELETE,
        words16(SEARCH_ALL & ~ATTR_DIRECTORY),
        (s, at) => new Out(at, s.unicode).u8(4).str(path).done(),
      );
  }
  async rename(from: string, to: string): Promise<void> {
    await this.call(SMB_RENAME, words16(SEARCH_ALL), (s, at) =>
      new Out(at, s.unicode).u8(4).str(from).u8(4).str(to).done(),
    );
  }

  /** Bytes of an open file from `pos` on: as many as there are, up to `length` (fewer at the end). */
  async read(
    fid: number,
    generation: number,
    pos: number,
    length: number,
  ): Promise<Uint8Array> {
    const s = await this.ready();
    if (generation !== this.generation)
      throw new SmbError("The file was closed");
    const max = this.ioMax(s, false);
    const out = new Uint8Array(length);
    let got = 0;
    const parts: Promise<void>[] = [];
    let short = Infinity;
    for (let at = 0; at < length; at += max) {
      const n = Math.min(max, length - at);
      const offset = pos + at;
      parts.push(
        s
          .call(
            SMB_READ_ANDX,
            this.tid,
            readRequest.toBuffer({
              andxCommand: SMB_NONE,
              andxReserved: 0,
              andxOffset: 0,
              fid,
              offset: offset % 2 ** 32,
              maxCount: n & 0xffff,
              minCount: 0,
              maxCountHigh: n >>> 16,
              remaining: 0,
              offsetHigh: Math.floor(offset / 2 ** 32),
            }),
          )
          .then((r) => {
            if (r.words.length < 24)
              throw new SmbError("The server's answer was wrong");
            const h = readResponse.fromBuffer(r.words);
            const count = h.dataLength + (h.dataLengthHigh << 16);
            if (count > n || h.dataOffset + count > r.raw.length)
              throw new SmbError("The server's answer was wrong");
            out.set(r.raw.subarray(h.dataOffset, h.dataOffset + count), at);
            got = Math.max(got, at + count);
            if (count < n) short = Math.min(short, at + count);
          }),
      );
    }
    await Promise.all(parts);
    return out.subarray(0, Math.min(got, short));
  }
  /** Writes into an open file from `pos` on. */
  async write(
    fid: number,
    generation: number,
    pos: number,
    data: Uint8Array,
  ): Promise<void> {
    const s = await this.ready();
    if (generation !== this.generation)
      throw new SmbError("The file was closed");
    const max = this.ioMax(s, true);
    const parts: Promise<void>[] = [];
    for (let at = 0; at < data.length; at += max) {
      const piece = data.subarray(at, Math.min(data.length, at + max));
      const offset = pos + at;
      const dataOffset = bytesAt(28) + 1;
      const words = writeRequest.toBuffer({
        andxCommand: SMB_NONE,
        andxReserved: 0,
        andxOffset: 0,
        fid,
        offset: offset % 2 ** 32,
        timeout: 0,
        mode: 0,
        remaining: 0,
        dataLengthHigh: piece.length >>> 16,
        dataLength: piece.length & 0xffff,
        dataOffset,
        offsetHigh: Math.floor(offset / 2 ** 32),
      });
      const bytes = new Uint8Array(1 + piece.length);
      bytes.set(piece, 1);
      parts.push(
        s.call(SMB_WRITE_ANDX, this.tid, words, bytes).then((r) => {
          if (r.words.length < 12)
            throw new SmbError("The server's answer was wrong");
          const w = writeResponse.fromBuffer(r.words);
          if (w.count + (w.countHigh << 16) < piece.length)
            throw new SmbError("The server's disk is full", 0xc000007f);
        }),
      );
    }
    await Promise.all(parts);
  }
  /** Makes an open file so long. */
  async setSize(fid: number, generation: number, size: number): Promise<void> {
    const s = await this.ready();
    if (generation !== this.generation)
      throw new SmbError("The file was closed");
    if (!s.nt) {
      // (Core's WRITE of nothing makes a file end where it says.)
      if (size > 0xffffffff)
        throw new SmbError("The file is too large for the server");
      await s.call(
        SMB_WRITE,
        this.tid,
        new Out().u16(fid).u16(0).u32(size).u16(0).done(),
        new Uint8Array([1, 0, 0]),
      );
      return;
    }
    await s.transact(
      this.tid,
      [TRANS2_SET_FILE_INFORMATION],
      null,
      words16(fid, SET_END_OF_FILE, 0),
      new Out().u64(size).done(),
      2,
      0,
    );
  }
  /** Gives a file other times (null: as they are), and makes it read-only or not. */
  async setInfo(
    path: string,
    mtime: number | null,
    atime: number | null,
    readOnly: boolean | null,
    directory: boolean,
  ): Promise<void> {
    const s = await this.ready();
    if (!s.nt) {
      // (SET_INFORMATION: attributes as they are unless they change; no time of access.)
      let attributes: number;
      if (readOnly !== null)
        attributes =
          (readOnly ? ATTR_READONLY : 0) | (directory ? ATTR_DIRECTORY : 0);
      else attributes = (await this.stat(path)).attributes;
      await this.call(
        SMB_SET_INFORMATION,
        setInformationRequest.toBuffer({
          attributes: attributes & ~ATTR_DIRECTORY & 0xffff,
          written: mtime === null ? 0 : toUtime(mtime),
          reserved: new Uint8Array(10),
        }),
        (x, at) => new Out(at, x.unicode).u8(4).str(path).done(),
      );
      return;
    }
    let attributes = 0;
    if (readOnly !== null)
      attributes =
        (readOnly ? ATTR_READONLY : 0) | (directory ? ATTR_DIRECTORY : 0x80);
    const data = new Out()
      .u64(0)
      .u64(atime === null ? 0 : toFileTime(atime))
      .u64(mtime === null ? 0 : toFileTime(mtime))
      .u64(0)
      .u32(attributes)
      .u32(0)
      .done();
    await this.trans2(
      TRANS2_SET_PATH_INFORMATION,
      (x) => new Out(0, x.unicode).u16(SET_BASIC).u32(0).str(path).done(),
      data,
      2,
      0,
    );
  }
  /** How big the share is, and how much of it is free, in bytes. */
  async space(): Promise<{ total: number; free: number }> {
    if (!(await this.ready()).nt) {
      const r = await this.trans2(
        TRANS2_QUERY_FS_INFORMATION,
        () => words16(FS_ALLOCATION),
        new Uint8Array(0),
        0,
        64,
      );
      const d = new In(r.data);
      d.skip(4);
      const sectors = d.u32();
      const units = d.u32();
      const available = d.u32();
      const unit = sectors * d.u16();
      return { total: units * unit, free: available * unit };
    }
    const r = await this.trans2(
      TRANS2_QUERY_FS_INFORMATION,
      () => words16(FS_SIZE_INFO),
      new Uint8Array(0),
      0,
      64,
    );
    const d = new In(r.data);
    const total = d.u64();
    const free = d.u64();
    const unit = d.u32() * d.u32();
    return { total: total * unit, free: free * unit };
  }
  /** Asks whether it's there (and so keeps the session). */
  async ping(): Promise<void> {
    await (await this.ready()).echo();
  }
}

const ipText = (ip: number): string =>
  `${ip >>> 24}.${(ip >>> 16) & 255}.${(ip >>> 8) & 255}.${ip & 255}`;

/** What a status means, in words. */
export function describe(status: number): string {
  switch (status >>> 0) {
    case 0xc0000022:
      return "Access is denied";
    case 0xc000000f:
    case 0xc0000034:
      return "The file isn't there";
    case 0xc000003a:
      return "The path isn't there";
    case 0xc0000035:
      return "The file is there already";
    case 0xc00000cc:
      return "The share isn't there";
    case 0xc000006d:
      return "The server refused the logon";
    case 0xc0000101:
      return "The directory isn't empty";
    case 0xc000007f:
      return "The server's disk is full";
    case 0xc00000a2:
      return "The share is read-only";
    case 0xc0000043:
      return "The file is in use";
    case 0xc00000bb:
    case 0xc0000002:
    case 0x00160002:
      return "The server can't do that";
    default:
      return `The server said 0x${(status >>> 0).toString(16).padStart(8, "0")}`;
  }
}

/** A DOS date and time (as SMB_INFO_STANDARD has them; UTC, as our server says them) in milliseconds since 1970 (0: none). */
function fromDosDateTime(date: number, time: number): number {
  if (date === 0) return 0;
  return Date.UTC(
    1980 + (date >> 9),
    ((date >> 5) & 15) - 1,
    date & 31,
    time >> 11,
    (time >> 5) & 63,
    (time & 31) * 2,
  );
}
