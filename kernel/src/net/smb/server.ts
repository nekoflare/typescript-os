// An SMB1 server (the NT LM 0.12 dialect), on NetBIOS's session port (139) and SMB's
// own (445): it serves the folders somebody shares, as them, to whoever on the network
// asks. Who asks is a guest, whatever account it names: what it can do is what the
// share allows (reading, or everything) and what the one who shared it could do there,
// nothing outside the share, symbolic links or not. RAP's NetShareEnum (\PIPE\LANMAN,
// on IPC$) says which shares there are; named pipes for RPC aren't there.
//
// Files are reached by path through the filesystem's client (fs/client.ts): a FID is a
// path that was opened. Names are looked for without regard to case, as Windows does.
//
// What comes from the network isn't trusted: every message is checked before anything
// counts on it, and how much one client can make us keep (connections, trees, open
// files, searches) is limited.
import { print, wallClock } from "jsos:intrinsics";
import { Files, FsError } from "@/fs/client";
import type { Entry } from "@/fs/client";
import type { Stat } from "@/fs/protocol";
import { TIME_OMIT } from "@/fs/protocol";
import type { Credentials } from "@/fs/vnode";
import { formatIp } from "@/net/addr";
import { TcpServer } from "@/net/socket";
import type { TcpSocket } from "@/net/socket";
import { WORKGROUP, ourName } from "./netbios";
import {
  ACCESS_APPEND_DATA,
  ACCESS_DELETE,
  ACCESS_MAXIMUM,
  ACCESS_WRITE_ATTRIBUTES,
  ACCESS_WRITE_DATA,
  ACCESS_WRITE_EA,
  GENERIC_ALL,
  GENERIC_WRITE,
  ACTION_CREATED,
  ACTION_OPENED,
  ACTION_OVERWRITTEN,
  ACTION_SUPERSEDED,
  ATTR_ARCHIVE,
  ATTR_DIRECTORY,
  ATTR_HIDDEN,
  ATTR_READONLY,
  CAP_EXTENDED_SECURITY,
  CAP_INFOLEVEL_PASSTHRU,
  CAP_LARGE_FILES,
  CAP_LARGE_READX,
  CAP_LARGE_WRITEX,
  CAP_NT_FIND,
  CAP_NT_SMBS,
  CAP_RPC_REMOTE_APIS,
  CAP_STATUS32,
  CAP_UNICODE,
  DIALECT,
  DISPOSITION_CREATE,
  DISPOSITION_OPEN,
  DISPOSITION_OPEN_IF,
  DISPOSITION_OVERWRITE,
  DISPOSITION_OVERWRITE_IF,
  DISPOSITION_SUPERSEDE,
  FIND_BOTH_DIRECTORY_INFO,
  FIND_CLOSE_AFTER,
  FIND_CLOSE_AT_END,
  FIND_CONTINUE,
  FIND_DIRECTORY_INFO,
  FIND_EA_SIZE,
  FIND_RESUME_KEYS,
  FIND_STANDARD,
  FIND_FULL_DIRECTORY_INFO,
  FIND_ID_BOTH_DIRECTORY_INFO,
  FIND_ID_FULL_DIRECTORY_INFO,
  FIND_NAMES_INFO,
  FLAGS2_IS_LONG_NAME,
  FLAGS2_LONG_NAMES,
  FLAGS2_NT_STATUS,
  FLAGS2_UNICODE,
  FLAGS_REPLY,
  FS_ALLOCATION,
  FS_ATTRIBUTE_INFO,
  FS_DEVICE_INFO,
  FS_SIZE_INFO,
  FS_VOLUME,
  FS_VOLUME_INFO,
  In,
  INFO_ALL,
  INFO_ALT_NAME,
  INFO_BASIC,
  INFO_EA,
  INFO_NAME,
  INFO_STANDARD,
  INFO_STREAM,
  NBT_HEADER,
  NBT_KEEPALIVE,
  NBT_MAX,
  NBT_MESSAGE,
  NBT_NEGATIVE,
  NBT_NOT_PRESENT,
  NBT_POSITIVE,
  NBT_REQUEST,
  NBT_PORT,
  OPTION_DELETE_ON_CLOSE,
  OPTION_DIRECTORY,
  OPTION_NON_DIRECTORY,
  Out,
  PASS_ALL,
  PASS_ALLOCATION,
  PASS_ALT_NAME,
  PASS_ATTRIBUTE_TAG,
  PASS_BASIC,
  PASS_DISPOSITION,
  PASS_EA,
  PASS_END_OF_FILE,
  PASS_FS_ATTRIBUTE,
  PASS_FS_DEVICE,
  PASS_FS_FULL_SIZE,
  PASS_FS_SIZE,
  PASS_FS_VOLUME,
  PASS_INTERNAL,
  PASS_NAME,
  PASS_NETWORK_OPEN,
  PASS_RENAME,
  PASS_STANDARD,
  PASS_STREAM,
  RAP_NET_SHARE_ENUM,
  RAP_OK,
  RAP_PIPE,
  SECURITY_ENCRYPT,
  SECURITY_USER,
  SET_ALLOCATION,
  SET_BASIC,
  SET_DISPOSITION,
  SET_END_OF_FILE,
  SHARE_DISK,
  SHARE_IPC,
  SMB_CHECK_DIRECTORY,
  SMB_CLOSE,
  SMB_CREATE_DIRECTORY,
  SMB_DELETE,
  SMB_DELETE_DIRECTORY,
  SMB_DIRECT_PORT,
  SMB_ECHO,
  SMB_FIND_CLOSE2,
  SMB_FLUSH,
  SMB_HEADER,
  SMB_LOCKING_ANDX,
  SMB_LOGOFF_ANDX,
  SMB_MAGIC,
  SMB_NEGOTIATE,
  SMB_NONE,
  SMB_NT_CANCEL,
  SMB_NT_CREATE_ANDX,
  SMB_OPEN_ANDX,
  SMB_QUERY_INFORMATION,
  SMB_READ_ANDX,
  SMB_RENAME,
  SMB_SESSION_SETUP_ANDX,
  SMB_SET_INFORMATION,
  SMB_TRANSACTION,
  SMB_TRANSACTION2,
  SMB_TREE_CONNECT_ANDX,
  SMB_TREE_DISCONNECT,
  SMB_WRITE_ANDX,
  STATUS_ACCESS_DENIED,
  STATUS_BAD_NETWORK_NAME,
  STATUS_DIRECTORY_NOT_EMPTY,
  STATUS_DISK_FULL,
  STATUS_FILE_IS_A_DIRECTORY,
  STATUS_INSUFFICIENT_RESOURCES,
  STATUS_INVALID_DEVICE_REQUEST,
  STATUS_INVALID_HANDLE,
  STATUS_INVALID_INFO_CLASS,
  STATUS_INVALID_PARAMETER,
  STATUS_INVALID_SMB,
  STATUS_IO_DEVICE_ERROR,
  STATUS_MEDIA_WRITE_PROTECTED,
  STATUS_NAME_TOO_LONG,
  STATUS_NOT_A_DIRECTORY,
  STATUS_NOT_SAME_DEVICE,
  STATUS_NOT_SUPPORTED,
  STATUS_NO_MORE_FILES,
  STATUS_NO_SUCH_FILE,
  STATUS_OBJECT_NAME_COLLISION,
  STATUS_OBJECT_NAME_INVALID,
  STATUS_OBJECT_NAME_NOT_FOUND,
  STATUS_OBJECT_PATH_NOT_FOUND,
  STATUS_SHARING_VIOLATION,
  STATUS_SMB_BAD_COMMAND,
  STATUS_SMB_BAD_TID,
  STATUS_SMB_BAD_UID,
  STATUS_SUCCESS,
  STATUS_TOO_MANY_OPENED_FILES,
  TCONX_EXTENDED,
  TRANS2_FIND_FIRST2,
  TRANS2_FIND_NEXT2,
  TRANS2_QUERY_FILE_INFORMATION,
  TRANS2_QUERY_FS_INFORMATION,
  TRANS2_QUERY_PATH_INFORMATION,
  TRANS2_SET_FILE_INFORMATION,
  TRANS2_SET_PATH_INFORMATION,
  TRANS_REQUEST,
  U64_UNSET,
  WireError,
  andxOnly,
  block,
  bytesAt,
  closeRequest,
  decodeName,
  fidOnly,
  fromFileTime,
  fromUtime,
  message,
  nbtLength,
  nbtPacket,
  negotiateResponse,
  ntCreateRequest,
  ntCreateResponse,
  openAndxRequest,
  openAndxResponse,
  OPEN_CREATE,
  OPEN_EXECUTE,
  OPEN_EXISTS_FAIL,
  OPEN_EXISTS_TRUNCATE,
  OPEN_IF_EXISTS,
  OPEN_READ_WRITE,
  OPEN_WRITE,
  params,
  queryInformationResponse,
  readRequest,
  readResponse,
  sessionSetupRequest,
  sessionSetupResponse,
  setInformationRequest,
  smbHeader,
  toFileTime,
  toDosError,
  toUtime,
  transRequest,
  transResponse,
  treeConnectExtended,
  treeConnectRequest,
  treeConnectResponse,
  writeRequest,
  writeResponse,
} from "./wire";
import type { Block, SmbHeader } from "./wire";

/** A folder that's shared: its name on the network, where it is, and whether it can only be read. */
export type ShareSpec = {
  name: string;
  path: string;
  readOnly: boolean;
  comment: string;
};
/** Share names are 12 characters at the most (RAP lists no longer ones), of what Windows allows. */
export const SHARE_NAME = /^[^\\/:*?"<>|\x00-\x1f]{1,12}$/;

/** Clients at once, and what one may have open: trees, files, searches. */
const CONNECTIONS_MAX = 16;
const TREES_MAX = 32;
const FILES_MAX = 256;
const SEARCHES_MAX = 32;
/** What we take in one message (without large reads and writes), and read or write at once (with them: a message is 128 KiB at the most). */
const BUFFER = 65535;
const IO_MAX = 0x1ff00;
/** Entries a search may have (the rest isn't listed). */
const SEARCH_ENTRIES_MAX = 65536;
/** Names' longest (bytes of UTF-16), and paths' (characters). */
const NAME_MAX = 255;
const PATH_MAX = 1024;
/** A client that says nothing for this long is let go (ms). */
const IDLE = 15 * 60 * 1000;
const PAGE = 4096;

type Tree = { share: ShareSpec | null; root: string; real: string };
type Opened = {
  path: string;
  tree: Tree;
  directory: boolean;
  write: boolean;
  deleteOnClose: boolean;
  name: string;
};
type Search = {
  entries: { name: string; stat: Stat }[];
  pos: number;
  tree: Tree;
};
type Reply = { status: number; words: Uint8Array; bytes: Uint8Array };

/** An answer of nothing but a status. */
class Refusal extends Error {
  constructor(readonly status: number) {
    super(`0x${status.toString(16)}`);
  }
}
const refuse = (status: number): never => {
  throw new Refusal(status);
};

/** What a filesystem error is, as a status. */
function statusOf(e: unknown): number {
  if (e instanceof Refusal) return e.status;
  if (e instanceof WireError) return STATUS_INVALID_SMB;
  if (!(e instanceof FsError)) return STATUS_IO_DEVICE_ERROR;
  switch (e.code) {
    case "ENOENT":
      return STATUS_OBJECT_NAME_NOT_FOUND;
    case "ENOTDIR":
      return STATUS_OBJECT_PATH_NOT_FOUND;
    case "EEXIST":
      return STATUS_OBJECT_NAME_COLLISION;
    case "EACCES":
    case "EPERM":
      return STATUS_ACCESS_DENIED;
    case "EISDIR":
      return STATUS_FILE_IS_A_DIRECTORY;
    case "ENOTEMPTY":
      return STATUS_DIRECTORY_NOT_EMPTY;
    case "ENOSPC":
    case "EFBIG":
      return STATUS_DISK_FULL;
    case "EROFS":
      return STATUS_MEDIA_WRITE_PROTECTED;
    case "ENAMETOOLONG":
      return STATUS_NAME_TOO_LONG;
    case "EBUSY":
      return STATUS_SHARING_VIOLATION;
    case "EXDEV":
      return STATUS_NOT_SAME_DEVICE;
    case "EINVAL":
      return STATUS_INVALID_PARAMETER;
    default:
      return STATUS_IO_DEVICE_ERROR;
  }
}

const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const isDir = (s: Stat): boolean => (s.mode & S_IFMT) === S_IFDIR;

/** Windows' attributes of a file. */
function attributesOf(name: string, s: Stat): number {
  let a = isDir(s) ? ATTR_DIRECTORY : ATTR_ARCHIVE;
  if (!(s.mode & 0o200)) a |= ATTR_READONLY;
  if (name.startsWith(".") && name !== "." && name !== "..") a |= ATTR_HIDDEN;
  return a;
}
const allocation = (s: Stat): number =>
  isDir(s) ? 0 : Math.ceil(s.size / PAGE) * PAGE;

/** Whether a name matches a pattern of DOS's wildcards (* ?, and < > " as NT has them), without regard to case. */
function matcher(pattern: string): (name: string) => boolean {
  if (pattern === "*" || pattern === "*.*" || pattern === "<.*")
    return () => true;
  let re = "";
  for (const c of pattern) {
    if (c === "*" || c === "<") re += ".*";
    else if (c === "?" || c === ">") re += ".";
    else if (c === '"') re += "\\.?";
    else re += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  const r = new RegExp(`^${re}$`, "is");
  return (name) => r.test(name);
}
const wild = (s: string): boolean => /[*?<>"]/.test(s);

export class SmbServer {
  private readonly files: Files;
  private readonly listeners: TcpServer[] = [];
  private readonly connections = new Set<Connection>();
  private stopped = false;

  constructor(
    who: Credentials,
    /** The shares there are now. */
    readonly shares: () => ShareSpec[],
  ) {
    this.files = new Files(who);
  }

  /** Takes connections, on both ports (whichever can be had). */
  start(): void {
    for (const port of [NBT_PORT, SMB_DIRECT_PORT]) {
      try {
        const l = new TcpServer(port, 0, 8);
        this.listeners.push(l);
        void this.accept(l, port === NBT_PORT);
      } catch (e) {
        print(
          `smb: port ${port}: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
  }
  private async accept(l: TcpServer, nbt: boolean): Promise<void> {
    for (;;) {
      const s = await l.accept();
      if (s === null) return;
      if (this.stopped || this.connections.size >= CONNECTIONS_MAX) {
        s.abort();
        continue;
      }
      const c = new Connection(this, this.files, s, nbt);
      this.connections.add(c);
      void c.serve().finally(() => this.connections.delete(c));
    }
  }
  /** Takes no more, and lets go of every client. */
  stop(): void {
    this.stopped = true;
    for (const l of this.listeners) l.close();
    for (const c of this.connections) c.end();
  }
  /** A share by its name, without regard to case. */
  share(name: string): ShareSpec | null {
    const n = name.toUpperCase();
    return this.shares().find((s) => s.name.toUpperCase() === n) ?? null;
  }
}

/** A client: its sessions, trees, open files and searches. */
class Connection {
  private buffer = new Uint8Array(0);
  private negotiated = false;
  private readonly users = new Set<number>();
  private readonly trees = new Map<number, Tree>();
  private readonly opened = new Map<number, Opened>();
  private readonly searches = new Map<number, Search>();
  private nextUid = 100;
  private nextTid = 1;
  private nextFid = 1;
  private nextSid = 1;
  /** What the client takes in one message. */
  private clientBuffer = 4356;
  private clientCaps = 0;
  private ended = false;

  constructor(
    private readonly server: SmbServer,
    private readonly files: Files,
    private readonly socket: TcpSocket,
    /** Whether the session service (port 139) comes first. */
    private nbt: boolean,
  ) {}

  end(): void {
    if (this.ended) return;
    this.ended = true;
    this.socket.abort();
  }

  async serve(): Promise<void> {
    const who = `${formatIp(this.socket.remoteAddress)}:${this.socket.remotePort}`;
    try {
      let idle = setTimeout(() => this.end(), IDLE);
      for (;;) {
        const chunk = await this.socket.read();
        if (chunk === null || this.ended) break;
        clearTimeout(idle);
        idle = setTimeout(() => this.end(), IDLE);
        const b = new Uint8Array(this.buffer.length + chunk.length);
        b.set(this.buffer);
        b.set(chunk, this.buffer.length);
        let at = 0;
        while (b.length - at >= NBT_HEADER) {
          // (Lengths over 17 bits, which direct TCP could say, aren't taken.)
          if (b[at + 1] & 0xfe) throw new WireError("message too long");
          const length = nbtLength(b.subarray(at, at + NBT_HEADER));
          if (b.length - at < NBT_HEADER + length) break;
          const type = b[at];
          const body = b.slice(at + NBT_HEADER, at + NBT_HEADER + length);
          at += NBT_HEADER + length;
          await this.packet(type, body);
          if (this.ended) break;
        }
        this.buffer = b.slice(at);
        if (this.buffer.length > NBT_MAX + NBT_HEADER)
          throw new WireError("message too long");
      }
      clearTimeout(idle);
    } catch (e) {
      print(
        `smb: ${who}: ${e instanceof WireError ? e.message : e instanceof Error ? (e.stack ?? e.message) : String(e)}`,
      );
    } finally {
      this.ended = true;
      this.socket.close();
    }
  }

  private send(type: number, body: Uint8Array): void {
    void this.socket.write(nbtPacket(type, body)).catch(() => this.end());
  }

  private async packet(type: number, body: Uint8Array): Promise<void> {
    if (type === NBT_KEEPALIVE) return;
    if (type === NBT_REQUEST) {
      // Called as us, as *SMBSERVER, or by an address (*): yes; another name: no.
      let ok = false;
      try {
        const called = decodeName(body, 0);
        ok =
          called.name === ourName() ||
          called.name === "*SMBSERVER" ||
          called.name.startsWith("*");
      } catch {
        ok = false;
      }
      if (ok) this.send(NBT_POSITIVE, new Uint8Array(0));
      else {
        this.send(NBT_NEGATIVE, new Uint8Array([NBT_NOT_PRESENT]));
        this.end();
      }
      this.nbt = false;
      return;
    }
    if (type !== NBT_MESSAGE || this.nbt)
      throw new WireError(`session packet ${type}`);
    if (body.length < SMB_HEADER) throw new WireError("short SMB");
    const h = smbHeader.fromBuffer(body);
    if (h.protocol !== SMB_MAGIC) throw new WireError("not SMB");
    if (h.flags & FLAGS_REPLY) return;
    // (A cancel isn't answered; nothing's long enough here to cancel.)
    if (h.command === SMB_NT_CANCEL) return;
    const replies = await this.chain(h, body);
    if (replies === null) return;
    // (Clients that don't ask for NT's statuses, Windows 95's, get DOS's errors.)
    const nt = (h.flags2 & FLAGS2_NT_STATUS) !== 0;
    const out: SmbHeader = {
      ...h,
      flags: (h.flags | FLAGS_REPLY) & 0xff,
      flags2:
        (h.flags2 & (FLAGS2_UNICODE | FLAGS2_IS_LONG_NAME)) |
        (nt ? FLAGS2_NT_STATUS : 0) |
        FLAGS2_LONG_NAMES,
      status: nt ? replies.status >>> 0 : toDosError(replies.status),
      tid: replies.tid,
      uid: replies.uid,
    };
    this.send(NBT_MESSAGE, message(out, replies.blocks));
    for (const extra of replies.more)
      this.send(NBT_MESSAGE, message({ ...out, status: 0 }, [extra]));
  }

  /** A message's commands, an AndX chain of them: the blocks of the answer (null: none is sent). */
  private async chain(
    h: SmbHeader,
    msg: Uint8Array,
  ): Promise<{
    status: number;
    tid: number;
    uid: number;
    blocks: { words: Uint8Array; bytes: Uint8Array }[];
    more: { words: Uint8Array; bytes: Uint8Array }[];
  } | null> {
    const blocks: { words: Uint8Array; bytes: Uint8Array }[] = [];
    let command = h.command;
    let at = SMB_HEADER;
    const ctx = {
      tid: h.tid,
      uid: h.uid,
      unicode: (h.flags2 & FLAGS2_UNICODE) !== 0,
      more: [] as { words: Uint8Array; bytes: Uint8Array }[],
    };
    for (let n = 0; n < 8; n++) {
      let reply: Reply;
      let b: Block | null = null;
      try {
        b = block(msg, at);
        reply = await this.command(command, b, msg, ctx);
      } catch (e) {
        reply = {
          status: statusOf(e),
          words: new Uint8Array(0),
          bytes: new Uint8Array(0),
        };
      }
      blocks.push({ words: reply.words, bytes: reply.bytes });
      const isAndx = ANDX.has(command) && b !== null && b.words.length >= 4;
      if (
        reply.status !== STATUS_SUCCESS &&
        !(reply.status === STATUS_NO_MORE_FILES)
      )
        return {
          status: reply.status,
          tid: ctx.tid,
          uid: ctx.uid,
          blocks,
          more: [],
        };
      if (!isAndx || b === null)
        return {
          status: reply.status,
          tid: ctx.tid,
          uid: ctx.uid,
          blocks,
          more: ctx.more,
        };
      const next = b.words[0];
      const offset = b.words[2] | (b.words[3] << 8);
      if (reply.words.length >= 4)
        reply.words[0] = next === SMB_NONE ? SMB_NONE : next;
      if (next === SMB_NONE)
        return {
          status: reply.status,
          tid: ctx.tid,
          uid: ctx.uid,
          blocks,
          more: [],
        };
      if (offset <= at || offset >= msg.length)
        throw new WireError("bad AndX offset");
      command = next;
      at = offset;
    }
    throw new WireError("AndX chain too long");
  }

  /** One command: its answer's block. */
  private async command(
    command: number,
    b: Block,
    msg: Uint8Array,
    ctx: {
      tid: number;
      uid: number;
      unicode: boolean;
      more: { words: Uint8Array; bytes: Uint8Array }[];
    },
  ): Promise<Reply> {
    if (command === SMB_NEGOTIATE) return this.negotiate(b, ctx.unicode);
    if (!this.negotiated) return refuse(STATUS_INVALID_SMB);
    if (command === SMB_ECHO) {
      const count = Math.min(
        4,
        b.words.length >= 2 ? b.words[0] | (b.words[1] << 8) : 1,
      );
      for (let i = 2; i <= count; i++)
        ctx.more.push({
          words: new Out().u16(i).done(),
          bytes: b.bytes.slice(),
        });
      return ok(new Out().u16(1).done(), b.bytes.slice());
    }
    if (command === SMB_SESSION_SETUP_ANDX) {
      const r = this.sessionSetup(b, ctx.unicode);
      ctx.uid = this.nextUid - 1;
      return r;
    }
    if (!this.users.has(ctx.uid)) return refuse(STATUS_SMB_BAD_UID);
    if (command === SMB_LOGOFF_ANDX) {
      this.users.delete(ctx.uid);
      return ok(andx());
    }
    if (command === SMB_TREE_CONNECT_ANDX) {
      const r = await this.treeConnect(b, msg, ctx.unicode);
      ctx.tid = r.tid;
      return r.reply;
    }
    const tree = this.trees.get(ctx.tid);
    if (tree === undefined) return refuse(STATUS_SMB_BAD_TID);
    const s = new In(b.bytes, b.bytesAt, ctx.unicode);
    switch (command) {
      case SMB_TREE_DISCONNECT:
        this.trees.delete(ctx.tid);
        for (const [fid, f] of this.opened)
          if (f.tree === tree) await this.close(fid, null);
        for (const [sid, x] of this.searches)
          if (x.tree === tree) this.searches.delete(sid);
        return ok();
      case SMB_TRANSACTION:
        return this.transaction(tree, b, msg, ctx.unicode);
      case SMB_TRANSACTION2:
        return this.trans2(tree, b, msg, ctx.unicode);
    }
    if (tree.share === null) return refuse(STATUS_ACCESS_DENIED);
    switch (command) {
      case SMB_NT_CREATE_ANDX:
        return this.create(tree, b, ctx.unicode);
      case SMB_OPEN_ANDX:
        return this.openAndx(tree, b, ctx.unicode);
      case SMB_READ_ANDX:
        return this.read(b);
      case SMB_WRITE_ANDX:
        return this.write(b, msg);
      case SMB_CLOSE: {
        const c = params(closeRequest, b.words);
        await this.close(c.fid, fromUtime(c.written));
        return ok();
      }
      case SMB_FLUSH:
        return ok();
      case SMB_FIND_CLOSE2:
        this.searches.delete(params(fidOnly, b.words).fid);
        return ok();
      case SMB_LOCKING_ANDX:
        // (Nothing's locked: but it's said to be, and no oplocks are given, so no breaks come.)
        return ok(andx());
      case SMB_CREATE_DIRECTORY: {
        s.u8();
        const p = await this.resolve(tree, s.str(), false);
        if (p.stat !== null) return refuse(STATUS_OBJECT_NAME_COLLISION);
        this.writable(tree);
        await this.files.mkdir(p.host);
        return ok();
      }
      case SMB_DELETE_DIRECTORY: {
        s.u8();
        const p = await this.resolve(tree, s.str(), true);
        if (!isDir(p.stat!)) return refuse(STATUS_NOT_A_DIRECTORY);
        if (p.host === tree.root) return refuse(STATUS_ACCESS_DENIED);
        this.writable(tree);
        await this.files.rmdir(p.host);
        return ok();
      }
      case SMB_CHECK_DIRECTORY: {
        s.u8();
        const p = await this.resolve(tree, s.str(), false);
        if (p.stat === null) return refuse(STATUS_OBJECT_PATH_NOT_FOUND);
        if (!isDir(p.stat)) return refuse(STATUS_NOT_A_DIRECTORY);
        return ok();
      }
      case SMB_DELETE: {
        s.u8();
        return this.delete(tree, s.str());
      }
      case SMB_RENAME: {
        s.u8();
        const from = s.str();
        s.u8();
        const to = s.str();
        await this.rename(tree, from, to, false);
        return ok();
      }
      case SMB_QUERY_INFORMATION: {
        s.u8();
        const p = await this.resolve(tree, s.str(), true);
        const st = p.stat!;
        return ok(
          queryInformationResponse.toBuffer({
            attributes: attributesOf(p.name, st),
            written: toUtime(st.mtime),
            size: isDir(st) ? 0 : Math.min(st.size, 0xffffffff),
            reserved: new Uint8Array(10),
          }),
        );
      }
      case SMB_SET_INFORMATION: {
        const r = params(setInformationRequest, b.words);
        s.u8();
        const p = await this.resolve(tree, s.str(), true);
        this.writable(tree);
        await this.setTimes(p.host, null, fromUtime(r.written));
        if (r.attributes !== 0)
          await this.setReadOnly(
            p.host,
            p.stat!,
            (r.attributes & ATTR_READONLY) !== 0,
          );
        return ok();
      }
    }
    return refuse(STATUS_SMB_BAD_COMMAND);
  }

  // ------------------------------------------------------------ sessions and trees

  private negotiate(b: Block, unicode: boolean): Reply {
    const s = new In(b.bytes, b.bytesAt, false);
    let index = -1;
    for (let i = 0; s.left > 0; i++) {
      if (s.u8() !== 2) throw new WireError("bad dialect");
      if (s.str(false) === DIALECT) index = i;
    }
    if (index < 0) return ok(new Out().u16(0xffff).done());
    if (this.negotiated) return refuse(STATUS_INVALID_SMB);
    this.negotiated = true;
    const caps =
      CAP_UNICODE |
      CAP_LARGE_FILES |
      CAP_NT_SMBS |
      CAP_RPC_REMOTE_APIS |
      CAP_STATUS32 |
      CAP_NT_FIND |
      CAP_INFOLEVEL_PASSTHRU |
      CAP_LARGE_READX |
      CAP_LARGE_WRITEX;
    const words = negotiateResponse.toBuffer({
      dialect: index,
      securityMode: SECURITY_USER | SECURITY_ENCRYPT,
      maxMpx: 16,
      maxVcs: 1,
      maxBuffer: BUFFER,
      maxRaw: 65536,
      sessionKey: 0,
      capabilities: caps & ~CAP_EXTENDED_SECURITY,
      systemTime: toFileTime(wallClock()),
      timeZone: 0,
      challengeLength: 8,
    });
    const challenge = crypto.getRandomValues(new Uint8Array(8));
    // (The names come right after the challenge, unaligned.)
    const bytes = new Out(0, unicode)
      .bytes(challenge)
      .raw(WORKGROUP)
      .zeros(unicode ? 2 : 1)
      .raw(ourName())
      .zeros(unicode ? 2 : 1)
      .done();
    return ok(words, bytes);
  }

  private sessionSetup(b: Block, unicode: boolean): Reply {
    // Whoever it is (the passwords aren't looked at), it's a guest.
    if (b.words.length === 26) {
      const r = sessionSetupRequest.fromBuffer(b.words);
      this.clientBuffer = Math.max(1024, Math.min(BUFFER, r.maxBuffer));
      this.clientCaps = r.capabilities >>> 0;
    } else if (b.words.length !== 20) return refuse(STATUS_NOT_SUPPORTED);
    if (this.users.size >= 4) return refuse(STATUS_INSUFFICIENT_RESOURCES);
    const uid = this.nextUid++;
    this.users.add(uid);
    const words = sessionSetupResponse.toBuffer({
      andxCommand: SMB_NONE,
      andxReserved: 0,
      andxOffset: 0,
      action: 1,
    });
    const bytes = new Out(bytesAt(words.length), unicode)
      .str("TypeScriptOS")
      .str("TypeScriptOS")
      .str(WORKGROUP)
      .done();
    return ok(words, bytes);
  }

  private async treeConnect(
    b: Block,
    _msg: Uint8Array,
    unicode: boolean,
  ): Promise<{ tid: number; reply: Reply }> {
    const r = params(treeConnectRequest, b.words);
    const s = new In(b.bytes, b.bytesAt, unicode);
    s.skip(r.passwordLength);
    const path = s.str();
    const name = path.slice(path.lastIndexOf("\\") + 1);
    if (this.trees.size >= TREES_MAX)
      return refuse(STATUS_INSUFFICIENT_RESOURCES);
    let tree: Tree;
    if (name.toUpperCase() === "IPC$")
      tree = { share: null, root: "", real: "" };
    else {
      const share = this.server.share(name);
      if (share === null) return refuse(STATUS_BAD_NETWORK_NAME);
      let real: string;
      try {
        real = await this.files.realpath(share.path);
        const st = await this.files.stat(real);
        if (!isDir(st)) return refuse(STATUS_BAD_NETWORK_NAME);
      } catch {
        return refuse(STATUS_BAD_NETWORK_NAME);
      }
      tree = { share, root: real, real };
    }
    const tid = this.nextTid++ & 0xffff || this.nextTid++;
    this.trees.set(tid, tree);
    const service = tree.share === null ? "IPC" : "A:";
    const writable = tree.share !== null && !tree.share.readOnly;
    const words =
      r.flags & TCONX_EXTENDED
        ? treeConnectExtended.toBuffer({
            andxCommand: SMB_NONE,
            andxReserved: 0,
            andxOffset: 0,
            optionalSupport: 1,
            maximalAccess: writable ? 0x1f01ff : 0x1200a9,
            guestMaximalAccess: writable ? 0x1f01ff : 0x1200a9,
          })
        : treeConnectResponse.toBuffer({
            andxCommand: SMB_NONE,
            andxReserved: 0,
            andxOffset: 0,
            optionalSupport: 1,
          });
    const bytes = new Out(bytesAt(words.length), unicode).str(service, false);
    if (tree.share !== null) bytes.str("NTFS");
    else bytes.str("");
    return { tid, reply: ok(words, bytes.done()) };
  }

  // ------------------------------------------------------------ paths

  private writable(tree: Tree): void {
    if (tree.share === null || tree.share.readOnly)
      refuse(STATUS_ACCESS_DENIED);
  }

  /**
   * Where a path of a share is (without regard to case, as far as that's needed): its
   * path here, its parent's, its last name, and what's there (null: nothing; must: that's
   * an error). Nothing outside the share is reached, through links or not.
   */
  private async resolve(
    tree: Tree,
    smbPath: string,
    must: boolean,
  ): Promise<{
    host: string;
    parent: string;
    name: string;
    stat: Stat | null;
  }> {
    if (smbPath.length > PATH_MAX) refuse(STATUS_NAME_TOO_LONG);
    const parts = smbPath.split(/[\\/]+/).filter((p) => p !== "");
    for (const p of parts) {
      if (p === "." || p === ".." || /[\x00-\x1f:*?"<>|]/.test(p))
        refuse(STATUS_OBJECT_NAME_INVALID);
      if (p.length * 2 > NAME_MAX * 2) refuse(STATUS_NAME_TOO_LONG);
    }
    let host = tree.root;
    for (let i = 0; i < parts.length - 1; i++) {
      host = await this.child(host, parts[i]);
      const st = await this.files.find(host);
      if (st === null) refuse(STATUS_OBJECT_PATH_NOT_FOUND);
      if (!isDir(st!)) refuse(STATUS_OBJECT_PATH_NOT_FOUND);
    }
    const parent = host;
    await this.inside(tree, parent);
    if (parts.length === 0) {
      const st = await this.files.stat(host);
      return { host, parent: host, name: "", stat: st };
    }
    const last = parts[parts.length - 1];
    const path = await this.child(parent, last);
    const stat = await this.files.find(path);
    if (stat === null && must) refuse(STATUS_OBJECT_NAME_NOT_FOUND);
    if (stat !== null) await this.inside(tree, path);
    return {
      host: path,
      parent,
      name: path.slice(path.lastIndexOf("/") + 1),
      stat,
    };
  }
  /** A name in a directory: as it is there, if there's one like it but for case. */
  private async child(dir: string, name: string): Promise<string> {
    const exact = `${dir}/${name}`;
    if ((await this.files.find(exact, false)) !== null) return exact;
    let entries: Entry[];
    try {
      entries = await this.files.list(dir);
    } catch {
      return exact;
    }
    const lower = name.toLowerCase();
    const found = entries.find((e) => e.name.toLowerCase() === lower);
    return found === undefined ? exact : `${dir}/${found.name}`;
  }
  /** Refuses what isn't in the share once links are followed. */
  private async inside(tree: Tree, path: string): Promise<void> {
    const real = await this.files.realpath(path).catch(() => null);
    if (real === null) return;
    if (
      real !== tree.real &&
      !real.startsWith(tree.real === "/" ? "/" : `${tree.real}/`)
    )
      refuse(STATUS_ACCESS_DENIED);
  }

  // ------------------------------------------------------------ files

  private async create(tree: Tree, b: Block, unicode: boolean): Promise<Reply> {
    const r = params(ntCreateRequest, b.words);
    if (r.rootFid !== 0) return refuse(STATUS_NOT_SUPPORTED);
    const s = new In(b.bytes, b.bytesAt, unicode);
    const name = s.str();
    if (this.opened.size >= FILES_MAX)
      return refuse(STATUS_TOO_MANY_OPENED_FILES);
    const p = await this.resolve(tree, name, false);
    const writeAccess = (r.access & WRITE_BITS) !== 0;
    const canWrite = !tree.share!.readOnly;
    const changes =
      (r.options & OPTION_DELETE_ON_CLOSE) !== 0 ||
      r.disposition === DISPOSITION_SUPERSEDE ||
      r.disposition === DISPOSITION_OVERWRITE ||
      r.disposition === DISPOSITION_OVERWRITE_IF ||
      (p.stat === null && r.disposition !== DISPOSITION_OPEN);
    if (!canWrite && (writeAccess || changes))
      return refuse(STATUS_ACCESS_DENIED);
    const wantsWrite =
      canWrite && (writeAccess || (r.access & ACCESS_MAXIMUM) !== 0);
    const wantDir = (r.options & OPTION_DIRECTORY) !== 0;
    let stat = p.stat;
    let action = ACTION_OPENED;
    if (stat !== null) {
      if (r.disposition === DISPOSITION_CREATE)
        return refuse(STATUS_OBJECT_NAME_COLLISION);
      if (wantDir && !isDir(stat)) return refuse(STATUS_NOT_A_DIRECTORY);
      if (r.options & OPTION_NON_DIRECTORY && isDir(stat))
        return refuse(STATUS_FILE_IS_A_DIRECTORY);
      if (
        r.disposition === DISPOSITION_OVERWRITE ||
        r.disposition === DISPOSITION_OVERWRITE_IF ||
        r.disposition === DISPOSITION_SUPERSEDE
      ) {
        if (isDir(stat)) return refuse(STATUS_FILE_IS_A_DIRECTORY);
        await this.files.truncate(p.host, 0);
        action =
          r.disposition === DISPOSITION_SUPERSEDE
            ? ACTION_SUPERSEDED
            : ACTION_OVERWRITTEN;
        stat = await this.files.stat(p.host);
      } else if (
        writeAccess &&
        !isDir(stat) &&
        !(await this.files.access(p.host, 2))
      )
        return refuse(STATUS_ACCESS_DENIED);
    } else {
      if (
        r.disposition === DISPOSITION_OPEN ||
        r.disposition === DISPOSITION_OVERWRITE
      )
        return refuse(
          p.name === ""
            ? STATUS_OBJECT_PATH_NOT_FOUND
            : STATUS_OBJECT_NAME_NOT_FOUND,
        );
      if (!canWrite) return refuse(STATUS_ACCESS_DENIED);
      if (wantDir) await this.files.mkdir(p.host);
      else
        await this.files.writeFile(p.host, new Uint8Array(0), {
          exclusive: true,
          mode: r.attributes & ATTR_READONLY ? 0o444 : 0o644,
        });
      action = ACTION_CREATED;
      stat = await this.files.stat(p.host);
    }
    const fid = this.fid();
    this.opened.set(fid, {
      path: p.host,
      tree,
      directory: isDir(stat),
      write: wantsWrite,
      deleteOnClose: canWrite && (r.options & OPTION_DELETE_ON_CLOSE) !== 0,
      name: p.name,
    });
    const words = ntCreateResponse.toBuffer({
      andxCommand: SMB_NONE,
      andxReserved: 0,
      andxOffset: 0,
      oplock: 0,
      fid,
      action,
      created: toFileTime(stat.ctime),
      accessed: toFileTime(stat.atime),
      written: toFileTime(stat.mtime),
      changed: toFileTime(stat.ctime),
      attributes: attributesOf(p.name, stat),
      allocation: allocation(stat),
      size: isDir(stat) ? 0 : stat.size,
      resourceType: 0,
      pipeState: 0,
      directory: isDir(stat) ? 1 : 0,
    });
    return ok(words);
  }
  /** OPEN_ANDX, LANMAN's open (Windows 95's): files only, as DOS opened them. */
  private async openAndx(
    tree: Tree,
    b: Block,
    unicode: boolean,
  ): Promise<Reply> {
    if (b.words.length < 30) return refuse(STATUS_INVALID_SMB);
    const r = params(openAndxRequest, b.words);
    const name = new In(b.bytes, b.bytesAt, unicode).str();
    if (this.opened.size >= FILES_MAX)
      return refuse(STATUS_TOO_MANY_OPENED_FILES);
    const access = r.accessMode & 7;
    if (access > OPEN_EXECUTE) return refuse(STATUS_INVALID_PARAMETER);
    const wantsWrite = access === OPEN_WRITE || access === OPEN_READ_WRITE;
    const ifExists = r.openFunction & OPEN_IF_EXISTS;
    const canWrite = !tree.share!.readOnly;
    const p = await this.resolve(tree, name, false);
    let stat = p.stat;
    let action: number;
    if (stat !== null) {
      if (ifExists === OPEN_EXISTS_FAIL)
        return refuse(STATUS_OBJECT_NAME_COLLISION);
      if (isDir(stat)) return refuse(STATUS_FILE_IS_A_DIRECTORY);
      if (wantsWrite || ifExists === OPEN_EXISTS_TRUNCATE) {
        if (!canWrite || !(await this.files.access(p.host, 2)))
          return refuse(STATUS_ACCESS_DENIED);
      }
      if (ifExists === OPEN_EXISTS_TRUNCATE) {
        await this.files.truncate(p.host, 0);
        stat = await this.files.stat(p.host);
        action = 3;
      } else action = 1;
    } else {
      if (!(r.openFunction & OPEN_CREATE))
        return refuse(
          p.name === ""
            ? STATUS_OBJECT_PATH_NOT_FOUND
            : STATUS_OBJECT_NAME_NOT_FOUND,
        );
      if (!canWrite) return refuse(STATUS_ACCESS_DENIED);
      await this.files.writeFile(p.host, new Uint8Array(0), {
        exclusive: true,
        mode: r.fileAttributes & ATTR_READONLY ? 0o444 : 0o644,
      });
      stat = await this.files.stat(p.host);
      action = 2;
    }
    const fid = this.fid();
    this.opened.set(fid, {
      path: p.host,
      tree,
      directory: false,
      write: canWrite && wantsWrite,
      deleteOnClose: false,
      name: p.name,
    });
    return ok(
      openAndxResponse.toBuffer({
        andxCommand: SMB_NONE,
        andxReserved: 0,
        andxOffset: 0,
        fid,
        attributes: attributesOf(p.name, stat),
        written: toUtime(stat.mtime),
        size: Math.min(stat.size, 0xffffffff),
        access,
        resourceType: 0,
        pipeState: 0,
        action,
        serverFid: 0,
        reserved: 0,
      }),
    );
  }
  private fid(): number {
    for (;;) {
      const fid = this.nextFid;
      this.nextFid = (this.nextFid % 0xfffe) + 1;
      if (!this.opened.has(fid)) return fid;
    }
  }
  private file(fid: number): Opened {
    return this.opened.get(fid) ?? refuse(STATUS_INVALID_HANDLE);
  }
  private async close(fid: number, written: number | null): Promise<void> {
    const f = this.file(fid);
    this.opened.delete(fid);
    if (written !== null && f.write)
      await this.setTimes(f.path, null, written).catch(() => {});
    if (f.deleteOnClose) {
      if (f.directory) await this.files.rmdir(f.path);
      else await this.files.unlink(f.path);
    }
  }

  private async read(b: Block): Promise<Reply> {
    if (b.words.length !== 20 && b.words.length !== 24)
      return refuse(STATUS_INVALID_SMB);
    const r = params(readRequest, b.words);
    const f = this.file(r.fid);
    if (f.directory) return refuse(STATUS_INVALID_DEVICE_REQUEST);
    let count = r.maxCount;
    if (this.clientCaps & CAP_LARGE_READX && r.maxCountHigh !== 0xffffffff)
      count += (r.maxCountHigh & 0xffff) * 65536;
    count = Math.min(count, IO_MAX);
    const offset =
      r.offset + (b.words.length === 24 ? r.offsetHigh * 2 ** 32 : 0);
    const { data } = await this.files.read(f.path, offset, count);
    const words = readResponse.toBuffer({
      andxCommand: SMB_NONE,
      andxReserved: 0,
      andxOffset: 0,
      available: 0xffff,
      compaction: 0,
      reserved1: 0,
      dataLength: data.length & 0xffff,
      dataOffset: bytesAt(24) + 1,
      dataLengthHigh: data.length >>> 16,
      reserved2: new Uint8Array(8),
    });
    const bytes = new Uint8Array(1 + data.length);
    bytes.set(data, 1);
    return ok(words, bytes);
  }

  private async write(b: Block, msg: Uint8Array): Promise<Reply> {
    if (b.words.length !== 24 && b.words.length !== 28)
      return refuse(STATUS_INVALID_SMB);
    const r = params(writeRequest, b.words);
    const f = this.file(r.fid);
    if (f.directory) return refuse(STATUS_INVALID_DEVICE_REQUEST);
    if (!f.write) return refuse(STATUS_ACCESS_DENIED);
    const length =
      r.dataLength +
      (this.clientCaps & CAP_LARGE_WRITEX ? r.dataLengthHigh * 65536 : 0);
    if (
      length > IO_MAX ||
      r.dataOffset + length > msg.length ||
      r.dataOffset < SMB_HEADER
    )
      return refuse(STATUS_INVALID_PARAMETER);
    const offset =
      r.offset + (b.words.length === 28 ? r.offsetHigh * 2 ** 32 : 0);
    let done = 0;
    const data = msg.subarray(r.dataOffset, r.dataOffset + length);
    while (done < data.length) {
      const n = await this.files.write(
        f.path,
        offset + done,
        data.subarray(done),
      );
      if (n <= 0) break;
      done += n;
    }
    if (done < data.length && done === 0) return refuse(STATUS_DISK_FULL);
    return ok(
      writeResponse.toBuffer({
        andxCommand: SMB_NONE,
        andxReserved: 0,
        andxOffset: 0,
        count: done & 0xffff,
        available: 0xffff,
        countHigh: done >>> 16,
        reserved: 0,
      }),
    );
  }

  private async delete(tree: Tree, pattern: string): Promise<Reply> {
    this.writable(tree);
    const at = Math.max(pattern.lastIndexOf("\\"), pattern.lastIndexOf("/"));
    const last = pattern.slice(at + 1);
    if (!wild(last)) {
      const p = await this.resolve(tree, pattern, true);
      if (isDir(p.stat!)) return refuse(STATUS_FILE_IS_A_DIRECTORY);
      if (!(p.stat!.mode & 0o200)) return refuse(STATUS_ACCESS_DENIED);
      await this.files.unlink(p.host);
      return ok();
    }
    const dir = await this.resolve(
      tree,
      pattern.slice(0, Math.max(0, at)),
      true,
    );
    if (!isDir(dir.stat!)) return refuse(STATUS_OBJECT_PATH_NOT_FOUND);
    const match = matcher(last);
    let any = false;
    for (const e of await this.files.list(dir.host)) {
      if (!match(e.name) || isDir(e.stat)) continue;
      await this.files.unlink(`${dir.host}/${e.name}`);
      any = true;
    }
    return any ? ok() : refuse(STATUS_NO_SUCH_FILE);
  }

  private async rename(
    tree: Tree,
    from: string,
    to: string,
    replace: boolean,
  ): Promise<void> {
    this.writable(tree);
    if (wild(from) || wild(to)) refuse(STATUS_OBJECT_NAME_INVALID);
    const a = await this.resolve(tree, from, true);
    if (a.host === tree.root) refuse(STATUS_ACCESS_DENIED);
    const b = await this.resolve(tree, to, false);
    if (b.stat !== null) {
      // (The same file in another case is no other file.)
      const same = b.stat.ino === a.stat!.ino && b.stat.dev === a.stat!.dev;
      if (!same && !replace) refuse(STATUS_OBJECT_NAME_COLLISION);
      if (!same && isDir(b.stat)) refuse(STATUS_ACCESS_DENIED);
    }
    const target =
      b.stat !== null && b.stat.ino === a.stat!.ino
        ? `${b.parent}/${to.slice(Math.max(to.lastIndexOf("\\"), to.lastIndexOf("/")) + 1)}`
        : b.host;
    await this.files.rename(a.host, target);
  }

  private async setTimes(
    path: string,
    atime: number | null,
    mtime: number | null,
  ): Promise<void> {
    if (atime === null && mtime === null) return;
    await this.files.utimes(path, atime ?? TIME_OMIT, mtime ?? TIME_OMIT);
  }
  private async setReadOnly(
    path: string,
    st: Stat,
    readOnly: boolean,
  ): Promise<void> {
    const mode = st.mode & 0o7777;
    const want = readOnly ? mode & ~0o222 : mode | 0o200;
    if (want !== mode) await this.files.chmod(path, want);
  }

  // ------------------------------------------------------------ transactions

  /** A transaction's parameters, data and setup, from where the request says they are. */
  private transIn(
    b: Block,
    msg: Uint8Array,
  ): {
    t: ReturnType<typeof transRequest.fromBuffer>;
    setup: number[];
    parameters: Uint8Array;
    data: Uint8Array;
  } {
    if (b.words.length < TRANS_REQUEST)
      throw new WireError("short transaction");
    const t = transRequest.fromBuffer(b.words);
    if (b.words.length < TRANS_REQUEST + 2 * t.setupCount)
      throw new WireError("short transaction");
    const setup: number[] = [];
    for (let i = 0; i < t.setupCount; i++)
      setup.push(
        b.words[TRANS_REQUEST + 2 * i] |
          (b.words[TRANS_REQUEST + 2 * i + 1] << 8),
      );
    // (Everything in one message: no secondary requests.)
    if (t.totalParameters !== t.parameterCount || t.totalData !== t.dataCount)
      refuse(STATUS_NOT_SUPPORTED);
    const cut = (offset: number, count: number): Uint8Array => {
      if (count === 0) return new Uint8Array(0);
      if (offset < SMB_HEADER || offset + count > msg.length)
        throw new WireError("bad transaction offsets");
      return msg.subarray(offset, offset + count);
    };
    return {
      t,
      setup,
      parameters: cut(t.parameterOffset, t.parameterCount),
      data: cut(t.dataOffset, t.dataCount),
    };
  }
  /** A transaction's answer: parameters and data, in one message (as much data as the client takes). */
  private transOut(
    parameters: Uint8Array,
    data: Uint8Array,
    status = STATUS_SUCCESS,
  ): Reply {
    const wordBytes = 20;
    const at = bytesAt(wordBytes);
    const out = new Out(at).align(4);
    const parameterOffset = at + out.length;
    out.bytes(parameters).align(4);
    const dataOffset = at + out.length;
    out.bytes(data);
    const words = transResponse.toBuffer({
      totalParameters: parameters.length,
      totalData: data.length,
      reserved1: 0,
      parameterCount: parameters.length,
      parameterOffset,
      parameterDisplacement: 0,
      dataCount: data.length,
      dataOffset,
      dataDisplacement: 0,
      setupCount: 0,
      reserved2: 0,
    });
    return { status, words, bytes: out.done() };
  }
  /** How much data an answer can have: what the client said, and what fits in one of its messages. */
  private room(t: { maxData: number }, parameters: number): number {
    return Math.max(
      0,
      Math.min(t.maxData, this.clientBuffer - SMB_HEADER - 64 - parameters),
    );
  }

  private async transaction(
    tree: Tree,
    b: Block,
    msg: Uint8Array,
    unicode: boolean,
  ): Promise<Reply> {
    const { t, parameters } = this.transIn(b, msg);
    const name = new In(b.bytes, b.bytesAt, unicode).str();
    if (tree.share !== null || name.toUpperCase() !== RAP_PIPE)
      return refuse(STATUS_NOT_SUPPORTED);
    const p = new In(parameters, 0, false);
    const opcode = p.u16();
    if (opcode !== RAP_NET_SHARE_ENUM)
      return this.transOut(new Out().u16(50).u16(0).done(), new Uint8Array(0));
    const shares: [string, number, string][] = [
      ...this.server
        .shares()
        .map((s): [string, number, string] => [s.name, SHARE_DISK, s.comment]),
      ["IPC$", SHARE_IPC, "Remote IPC"],
    ];
    const room = this.room(t, 8);
    const entries = new Out(0, false);
    const strings = new Out(0, false);
    let n = 0;
    const fixed = 20;
    for (const [name, type, comment] of shares) {
      if (name.length > 12) continue;
      const c = comment.slice(0, 64);
      if (fixed * (n + 1) + strings.length + c.length + 1 > room) break;
      n++;
    }
    const base = fixed * n;
    for (const [name, type, comment] of shares.slice(0, n)) {
      const c = comment.slice(0, 64);
      const nm = new Uint8Array(13);
      nm.set(new TextEncoder().encode(name).subarray(0, 12));
      entries
        .bytes(nm)
        .u8(0)
        .u16(type)
        .u32(base + strings.length);
      strings.str(c, false);
    }
    const data = new Out(0, false)
      .bytes(entries.done())
      .bytes(strings.done())
      .done();
    return this.transOut(
      new Out()
        .u16(n < shares.length ? 234 : RAP_OK)
        .u16(0)
        .u16(n)
        .u16(shares.length)
        .done(),
      data,
    );
  }

  private async trans2(
    tree: Tree,
    b: Block,
    msg: Uint8Array,
    unicode: boolean,
  ): Promise<Reply> {
    const { t, setup, parameters, data } = this.transIn(b, msg);
    if (setup.length < 1) return refuse(STATUS_INVALID_PARAMETER);
    if (tree.share === null) return refuse(STATUS_ACCESS_DENIED);
    const p = new In(parameters, 0, unicode);
    switch (setup[0]) {
      case TRANS2_FIND_FIRST2: {
        const attributes = p.u16();
        const count = p.u16();
        const flags = p.u16();
        const level = p.u16();
        p.skip(4);
        const pattern = p.str();
        return this.findFirst(
          tree,
          t,
          attributes,
          count,
          flags,
          level,
          pattern,
          unicode,
        );
      }
      case TRANS2_FIND_NEXT2: {
        const sid = p.u16();
        const count = p.u16();
        const level = p.u16();
        p.skip(4);
        const flags = p.u16();
        const resume = p.str();
        return this.findNext(t, sid, count, level, flags, resume, unicode);
      }
      case TRANS2_QUERY_FS_INFORMATION:
        return this.fsInfo(tree, t, p.u16(), unicode);
      case TRANS2_QUERY_PATH_INFORMATION: {
        const level = p.u16();
        p.skip(4);
        const r = await this.resolve(tree, p.str(), true);
        return this.fileInfo(
          t,
          level,
          r.name || tree.share.name,
          r.stat!,
          unicode,
        );
      }
      case TRANS2_QUERY_FILE_INFORMATION: {
        const f = this.file(p.u16());
        const level = p.u16();
        return this.fileInfo(
          t,
          level,
          f.name || tree.share.name,
          await this.files.stat(f.path),
          unicode,
        );
      }
      case TRANS2_SET_PATH_INFORMATION: {
        const level = p.u16();
        p.skip(4);
        const r = await this.resolve(tree, p.str(), true);
        await this.setInfo(
          tree,
          level,
          data,
          { path: r.host, stat: r.stat!, fid: null },
          unicode,
        );
        return this.transOut(new Out().u16(0).done(), new Uint8Array(0));
      }
      case TRANS2_SET_FILE_INFORMATION: {
        const fid = p.u16();
        const f = this.file(fid);
        const level = p.u16();
        await this.setInfo(
          tree,
          level,
          data,
          { path: f.path, stat: await this.files.stat(f.path), fid },
          unicode,
        );
        return this.transOut(new Out().u16(0).done(), new Uint8Array(0));
      }
    }
    return refuse(STATUS_NOT_SUPPORTED);
  }

  private async findFirst(
    tree: Tree,
    t: { maxData: number },
    attributes: number,
    count: number,
    flags: number,
    level: number,
    pattern: string,
    unicode: boolean,
  ): Promise<Reply> {
    if (!FIND_LEVELS.has(level)) return refuse(STATUS_INVALID_INFO_CLASS);
    const at = Math.max(pattern.lastIndexOf("\\"), pattern.lastIndexOf("/"));
    const last = pattern.slice(at + 1) || "*";
    const dir = await this.resolve(
      tree,
      pattern.slice(0, Math.max(0, at)),
      true,
    );
    if (!isDir(dir.stat!)) return refuse(STATUS_OBJECT_PATH_NOT_FOUND);
    let entries: { name: string; stat: Stat }[];
    if (!wild(last)) {
      const p = await this.resolve(tree, pattern, false);
      entries = p.stat === null ? [] : [{ name: p.name, stat: p.stat }];
    } else {
      const match = matcher(last);
      const all = await this.files.list(dir.host);
      const parent =
        dir.host === tree.root
          ? dir.stat!
          : await this.files.stat(
              dir.host.slice(0, dir.host.lastIndexOf("/")) || "/",
            );
      entries = [
        { name: ".", stat: dir.stat! },
        { name: "..", stat: parent },
        ...all.map((e) => ({ name: e.name, stat: e.stat })),
      ]
        .filter((e) => match(e.name))
        .filter(
          (e) =>
            (attributes & ATTR_HIDDEN) !== 0 ||
            !(attributesOf(e.name, e.stat) & ATTR_HIDDEN),
        )
        .filter((e) => (attributes & ATTR_DIRECTORY) !== 0 || !isDir(e.stat))
        .slice(0, SEARCH_ENTRIES_MAX);
    }
    if (entries.length === 0) return refuse(STATUS_NO_SUCH_FILE);
    const search: Search = { entries, pos: 0, tree };
    const { data, n, lastAt } = this.entries(
      search,
      count,
      level,
      this.room(t, 12),
      unicode,
      flags,
    );
    search.pos = n;
    const end = search.pos >= entries.length;
    let sid = 0;
    if (!(flags & FIND_CLOSE_AFTER) && !(end && flags & FIND_CLOSE_AT_END)) {
      if (this.searches.size >= SEARCHES_MAX)
        this.searches.delete(this.searches.keys().next().value!);
      sid = this.nextSid++ & 0xffff || this.nextSid++;
      this.searches.set(sid, search);
    }
    return this.transOut(
      new Out()
        .u16(sid)
        .u16(n)
        .u16(end ? 1 : 0)
        .u16(0)
        .u16(lastAt)
        .done(),
      data,
    );
  }
  private findNext(
    t: { maxData: number },
    sid: number,
    count: number,
    level: number,
    flags: number,
    resume: string,
    unicode: boolean,
  ): Reply {
    const search = this.searches.get(sid) ?? refuse(STATUS_INVALID_HANDLE);
    if (!FIND_LEVELS.has(level)) return refuse(STATUS_INVALID_INFO_CLASS);
    if (!(flags & FIND_CONTINUE) && resume !== "") {
      const i = search.entries.findIndex((e) => e.name === resume);
      if (i >= 0) search.pos = i + 1;
    }
    const { data, n, lastAt } = this.entries(
      search,
      count,
      level,
      this.room(t, 8),
      unicode,
      flags,
    );
    search.pos += n;
    const end = search.pos >= search.entries.length;
    if (flags & FIND_CLOSE_AFTER || (end && flags & FIND_CLOSE_AT_END))
      this.searches.delete(sid);
    if (n === 0 && end)
      return {
        ...this.transOut(
          new Out().u16(0).u16(1).u16(0).u16(0).done(),
          new Uint8Array(0),
        ),
        status: STATUS_NO_MORE_FILES,
      };
    return this.transOut(
      new Out()
        .u16(n)
        .u16(end ? 1 : 0)
        .u16(0)
        .u16(lastAt)
        .done(),
      data,
    );
  }
  /** As many of a search's entries (from where it is) as fit: their bytes, how many, and where the last is. */
  private entries(
    search: Search,
    count: number,
    level: number,
    room: number,
    unicode: boolean,
    flags: number,
  ): { data: Uint8Array; n: number; lastAt: number } {
    if (level === FIND_STANDARD || level === FIND_EA_SIZE)
      return this.lanmanEntries(search, count, level, room, unicode, flags);
    const parts: Uint8Array[] = [];
    let length = 0;
    let lastAt = 0;
    let n = 0;
    for (
      let i = search.pos;
      i < search.entries.length && n < Math.max(1, count);
      i++
    ) {
      const e = this.entry(search.entries[i], level, unicode);
      const padded = (e.length + 7) & ~7;
      if (length + e.length > room) break;
      // The previous one says where this is.
      if (parts.length > 0) {
        const prev = parts[parts.length - 1];
        new DataView(prev.buffer, prev.byteOffset).setUint32(
          0,
          prev.length,
          true,
        );
      }
      const b = new Uint8Array(padded);
      b.set(e);
      parts.push(b);
      lastAt = length;
      length += padded;
      n++;
    }
    const data = new Uint8Array(length);
    let at = 0;
    for (const p of parts) {
      data.set(p, at);
      at += p.length;
    }
    // (The last isn't padded.)
    const last =
      parts.length === 0
        ? 0
        : lastAt +
          this.entry(search.entries[search.pos + n - 1], level, unicode).length;
    return { data: data.subarray(0, last), n, lastAt };
  }
  /** LANMAN's entries: one after the other (a resume key first, if asked for), no offsets, no padding. */
  private lanmanEntries(
    search: Search,
    count: number,
    level: number,
    room: number,
    unicode: boolean,
    flags: number,
  ): { data: Uint8Array; n: number; lastAt: number } {
    const o = new Out(0, unicode);
    let lastAt = 0;
    let n = 0;
    for (
      let i = search.pos;
      i < search.entries.length && n < Math.max(1, count);
      i++
    ) {
      const { name, stat: s } = search.entries[i];
      const nameBytes = new Out(0, unicode).raw(name).done();
      if (nameBytes.length > 255) continue;
      const e = new Out(0, unicode);
      if (flags & FIND_RESUME_KEYS) e.u32(i + 1);
      e.bytes(dosDateTime(s.ctime))
        .bytes(dosDateTime(s.atime))
        .bytes(dosDateTime(s.mtime))
        .u32(isDir(s) ? 0 : Math.min(s.size, 0xffffffff))
        .u32(Math.min(allocation(s), 0xffffffff))
        .u16(attributesOf(name, s));
      if (level === FIND_EA_SIZE) e.u32(0);
      e.u8(nameBytes.length)
        .bytes(nameBytes)
        .zeros(unicode ? 2 : 1);
      if (o.length + e.length > room) break;
      lastAt = o.length;
      o.bytes(e.done());
      n++;
    }
    return { data: o.done(), n, lastAt };
  }
  private entry(
    e: { name: string; stat: Stat },
    level: number,
    unicode: boolean,
  ): Uint8Array {
    const name = new Out(0, unicode).raw(e.name).done();
    const s = e.stat;
    const o = new Out(0, unicode).u32(0).u32(0);
    if (level === FIND_NAMES_INFO) return o.u32(name.length).bytes(name).done();
    o.u64(toFileTime(s.ctime))
      .u64(toFileTime(s.atime))
      .u64(toFileTime(s.mtime))
      .u64(toFileTime(s.ctime))
      .u64(isDir(s) ? 0 : s.size)
      .u64(allocation(s))
      .u32(attributesOf(e.name, s))
      .u32(name.length);
    if (level === FIND_DIRECTORY_INFO) return o.bytes(name).done();
    o.u32(0); // EA size
    if (level === FIND_FULL_DIRECTORY_INFO) return o.bytes(name).done();
    if (level === FIND_ID_FULL_DIRECTORY_INFO)
      return o.u32(0).u64(s.ino).bytes(name).done();
    o.u8(0).u8(0).zeros(24); // no short name
    if (level === FIND_ID_BOTH_DIRECTORY_INFO) o.u16(0).u64(s.ino);
    return o.bytes(name).done();
  }

  private async fsInfo(
    tree: Tree,
    _t: { maxData: number },
    level: number,
    unicode: boolean,
  ): Promise<Reply> {
    const space = await this.files.space(tree.root);
    const label = tree.share!.name;
    const serial = [...label].reduce(
      (h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) >>> 0,
      0x54534f53,
    );
    const o = new Out(0, unicode);
    switch (level) {
      case FS_ALLOCATION:
        o.u32(0)
          .u32(8)
          .u32(Math.min(space.total, 0xffffffff))
          .u32(Math.min(space.available, 0xffffffff))
          .u16(512);
        break;
      case FS_VOLUME: {
        const l = new Out(0, false).raw(label.slice(0, 12), false).done();
        o.u32(serial).u8(l.length).bytes(l).u8(0);
        break;
      }
      case FS_VOLUME_INFO:
      case PASS_FS_VOLUME: {
        const l = new Out(0, unicode).raw(label).done();
        o.u64(0).u32(serial).u32(l.length).u16(0).bytes(l);
        break;
      }
      case FS_SIZE_INFO:
      case PASS_FS_SIZE:
        o.u64(space.total).u64(space.available).u32(8).u32(512);
        break;
      case PASS_FS_FULL_SIZE:
        o.u64(space.total).u64(space.available).u64(space.free).u32(8).u32(512);
        break;
      case FS_DEVICE_INFO:
      case PASS_FS_DEVICE:
        o.u32(7).u32(0);
        break;
      case FS_ATTRIBUTE_INFO:
      case PASS_FS_ATTRIBUTE: {
        const n = new Out(0, true).raw("NTFS", true).done();
        o.u32(0x2 | 0x4)
          .u32(NAME_MAX)
          .u32(n.length)
          .bytes(n);
        break;
      }
      default:
        return refuse(STATUS_INVALID_INFO_CLASS);
    }
    return this.transOut(new Uint8Array(0), o.done());
  }

  private fileInfo(
    t: { maxData: number },
    level: number,
    name: string,
    s: Stat,
    unicode: boolean,
  ): Reply {
    const dir = isDir(s);
    const attributes = attributesOf(name, s);
    const basic = (o: Out): Out =>
      o
        .u64(toFileTime(s.ctime))
        .u64(toFileTime(s.atime))
        .u64(toFileTime(s.mtime))
        .u64(toFileTime(s.ctime))
        .u32(attributes)
        .u32(0);
    const standard = (o: Out, pad: boolean): Out => {
      o.u64(allocation(s))
        .u64(dir ? 0 : s.size)
        .u32(Math.max(1, s.nlink))
        .u8(0)
        .u8(dir ? 1 : 0);
      return pad ? o.u16(0) : o;
    };
    const nameBytes = new Out(0, unicode).raw(`\\${name}`).done();
    const shortBytes = new Out(0, unicode).raw(name).done();
    const o = new Out(0, unicode);
    switch (level) {
      case 1:
      case 2:
        o.bytes(dosDateTime(s.ctime))
          .bytes(dosDateTime(s.atime))
          .bytes(dosDateTime(s.mtime))
          .u32(dir ? 0 : Math.min(s.size, 0xffffffff))
          .u32(Math.min(allocation(s), 0xffffffff))
          .u16(attributes);
        if (level === 2) o.u32(0);
        break;
      case INFO_BASIC:
      case PASS_BASIC:
        basic(o);
        break;
      case INFO_STANDARD:
      case PASS_STANDARD:
        // (22 bytes as the spec has it; 24, padded, as Samba sends it and expects it.)
        standard(o, true);
        break;
      case INFO_EA:
      case PASS_EA:
        o.u32(0);
        break;
      case INFO_NAME:
      case PASS_NAME:
        o.u32(nameBytes.length).bytes(nameBytes);
        break;
      case INFO_ALT_NAME:
      case PASS_ALT_NAME:
        o.u32(shortBytes.length).bytes(shortBytes);
        break;
      case INFO_ALL:
        standard(basic(o), true).u32(0).u32(nameBytes.length).bytes(nameBytes);
        break;
      case PASS_ALL:
        standard(basic(o), true)
          .u64(s.ino)
          .u32(0)
          .u32(0x1f01ff)
          .u64(0)
          .u32(0)
          .u32(0)
          .u32(nameBytes.length)
          .bytes(nameBytes);
        break;
      case PASS_INTERNAL:
        o.u64(s.ino);
        break;
      case PASS_NETWORK_OPEN:
        o.u64(toFileTime(s.ctime))
          .u64(toFileTime(s.atime))
          .u64(toFileTime(s.mtime))
          .u64(toFileTime(s.ctime))
          .u64(allocation(s))
          .u64(dir ? 0 : s.size)
          .u32(attributes)
          .u32(0);
        break;
      case PASS_ATTRIBUTE_TAG:
        o.u32(attributes).u32(0);
        break;
      case INFO_STREAM:
      case PASS_STREAM: {
        if (dir) break;
        const n = new Out(0, true).raw("::$DATA", true).done();
        o.u32(0).u32(n.length).u64(s.size).u64(allocation(s)).bytes(n);
        break;
      }
      default:
        return refuse(STATUS_INVALID_INFO_CLASS);
    }
    const data = o.done();
    if (data.length > this.room(t, 2)) return refuse(0x80000005);
    return this.transOut(new Out().u16(0).done(), data);
  }

  private async setInfo(
    tree: Tree,
    level: number,
    data: Uint8Array,
    at: { path: string; stat: Stat; fid: number | null },
    unicode: boolean,
  ): Promise<void> {
    this.writable(tree);
    const d = new In(data, 0, unicode);
    switch (level) {
      case SET_BASIC:
      case PASS_BASIC: {
        d.skip(8);
        const atime = d.u64();
        const mtime = d.u64();
        d.skip(8);
        const attributes = d.u32();
        await this.setTimes(
          at.path,
          atime >= U64_UNSET ? null : fromFileTime(atime),
          mtime >= U64_UNSET ? null : fromFileTime(mtime),
        );
        if (attributes !== 0)
          await this.setReadOnly(
            at.path,
            at.stat,
            (attributes & ATTR_READONLY) !== 0,
          );
        return;
      }
      case SET_DISPOSITION:
      case PASS_DISPOSITION: {
        const f = at.fid === null ? null : this.file(at.fid);
        if (f === null) return refuse(STATUS_INVALID_PARAMETER);
        const del = d.u8() !== 0;
        if (del && f.directory && (await this.files.list(f.path)).length > 0)
          return refuse(STATUS_DIRECTORY_NOT_EMPTY);
        if (del && f.path === tree.root) return refuse(STATUS_ACCESS_DENIED);
        f.deleteOnClose = del;
        return;
      }
      case SET_ALLOCATION:
      case PASS_ALLOCATION:
        return;
      case SET_END_OF_FILE:
      case PASS_END_OF_FILE: {
        if (isDir(at.stat)) return refuse(STATUS_INVALID_PARAMETER);
        if (at.fid !== null && !this.file(at.fid).write)
          return refuse(STATUS_ACCESS_DENIED);
        await this.files.truncate(at.path, d.u64());
        return;
      }
      case PASS_RENAME: {
        const replace = d.u8() !== 0;
        d.skip(3 + 4);
        const length = d.u32();
        const to = d.fixed(length);
        const from = at.path.slice(tree.root.length).replace(/\//g, "\\");
        const dest = to.includes("\\")
          ? to
          : `${from.slice(0, from.lastIndexOf("\\"))}\\${to}`;
        await this.rename(tree, from, dest, replace);
        if (at.fid !== null) {
          const f = this.file(at.fid);
          const r = await this.resolve(tree, dest, true);
          f.path = r.host;
          f.name = r.name;
        }
        return;
      }
    }
    return refuse(STATUS_INVALID_INFO_CLASS);
  }
}

/** Access that writes (MAXIMUM_ALLOWED aside: that's what there is). */
const WRITE_BITS =
  ACCESS_WRITE_DATA |
  ACCESS_APPEND_DATA |
  ACCESS_WRITE_EA |
  ACCESS_WRITE_ATTRIBUTES |
  ACCESS_DELETE |
  GENERIC_WRITE |
  GENERIC_ALL;
const ANDX = new Set([
  SMB_OPEN_ANDX,
  SMB_SESSION_SETUP_ANDX,
  SMB_TREE_CONNECT_ANDX,
  SMB_LOGOFF_ANDX,
  SMB_NT_CREATE_ANDX,
  SMB_READ_ANDX,
  SMB_WRITE_ANDX,
  SMB_LOCKING_ANDX,
]);
const FIND_LEVELS = new Set([
  FIND_STANDARD,
  FIND_EA_SIZE,
  FIND_DIRECTORY_INFO,
  FIND_FULL_DIRECTORY_INFO,
  FIND_NAMES_INFO,
  FIND_BOTH_DIRECTORY_INFO,
  FIND_ID_FULL_DIRECTORY_INFO,
  FIND_ID_BOTH_DIRECTORY_INFO,
]);

const ok = (
  words: Uint8Array = new Uint8Array(0),
  bytes: Uint8Array = new Uint8Array(0),
): Reply => ({ status: STATUS_SUCCESS, words, bytes });
const andx = (): Uint8Array =>
  andxOnly.toBuffer({ andxCommand: SMB_NONE, andxReserved: 0, andxOffset: 0 });

/** DOS's date and time (local time is UTC here), as SMB_INFO_STANDARD has them. */
function dosDateTime(ms: number): Uint8Array {
  const d = new Date(ms);
  const year = Math.max(0, d.getUTCFullYear() - 1980);
  const date = (year << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate();
  const time =
    (d.getUTCHours() << 11) |
    (d.getUTCMinutes() << 5) |
    (d.getUTCSeconds() >> 1);
  return new Out().u16(date).u16(time).done();
}
