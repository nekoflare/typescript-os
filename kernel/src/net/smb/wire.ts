// What SMB1 (the NT LM 0.12 dialect, [MS-CIFS]) and NetBIOS over TCP/IP (RFC 1001,
// RFC 1002) look like on the wire: the client (smb/client.ts) and the server
// (smb/server.ts) both speak with this, and the name and datagram services
// (smb/netbios.ts). Fixed headers and parameter blocks are restructure Structs,
// little-endian as SMB is (NetBIOS's own are big-endian); what's after them (strings,
// which are UTF-16 aligned to the message's start, and the data) is read and written
// with In and Out.
//
// What's read is from the network: every length and offset is checked against what
// there is (In throws a WireError past the end).
import * as r from "restructure";
import type { DecodeStream, EncodeStream, Type } from "restructure";

export class WireError extends Error {}

/** A 64-bit little-endian number, as a double (exact below 2^53; above, as near as it can be). */
export const u64: Type<number> = {
  decode(s: DecodeStream): number {
    const lo = s.readUInt32LE();
    return s.readUInt32LE() * 2 ** 32 + lo;
  },
  encode(s: EncodeStream, v: number): void {
    const hi = Math.floor(v / 2 ** 32);
    s.writeUInt32LE((v - hi * 2 ** 32) >>> 0);
    s.writeUInt32LE(hi >>> 0);
  },
  size: () => 8,
};
/** What a 64-bit field holds when it's -1 or more than that ("don't change", in times). */
export const U64_UNSET = 2 ** 63;

// ---------------------------------------------------------------- NetBIOS (RFC 1002)

export const NBT_PORT = 139;
export const SMB_DIRECT_PORT = 445;
export const NBNS_PORT = 137;
export const NBDGM_PORT = 138;

/** Session packets' types. */
export const NBT_MESSAGE = 0x00;
export const NBT_REQUEST = 0x81;
export const NBT_POSITIVE = 0x82;
export const NBT_NEGATIVE = 0x83;
export const NBT_KEEPALIVE = 0x85;
/** A negative response's reason: the name called isn't here. */
export const NBT_NOT_LISTENING = 0x80;
export const NBT_NOT_PRESENT = 0x82;

/** A session packet's 4 bytes: its type, and the length of what follows (17 bits, flags' low bit the highest). */
export const nbtHeader = new r.Struct({
  type: r.uint8,
  flags: r.uint8,
  length: r.uint16,
});
export const NBT_HEADER = 4;
export const NBT_MAX = 0x1ffff;

export function nbtPacket(type: number, body: Uint8Array): Uint8Array {
  const out = new Uint8Array(NBT_HEADER + body.length);
  out.set(
    nbtHeader.toBuffer({
      type,
      flags: body.length >> 16,
      length: body.length & 0xffff,
    }),
  );
  out.set(body, NBT_HEADER);
  return out;
}
/** The length of the body of a session packet that begins with that header. */
export function nbtLength(head: Uint8Array): number {
  const h = nbtHeader.fromBuffer(head);
  return ((h.flags & 1) << 16) | h.length;
}

/** Name suffixes: a workstation, a file server, a workgroup's master browser and its browsers. */
export const NAME_WORKSTATION = 0x00;
export const NAME_SERVER = 0x20;
export const NAME_MASTER = 0x1d;
export const NAME_BROWSERS = 0x1e;
export const NAME_LENGTH = 15;

/** A name as NetBIOS has it: upper case, 15 characters at the most, of those it allows (others are dashes). */
export function netbiosName(text: string): string {
  const name = text
    .toUpperCase()
    .replace(/[^A-Z0-9!@#$%^&()\-'{}.~_]/g, "-")
    .slice(0, NAME_LENGTH);
  return name === "" ? "UNNAMED" : name;
}

/** A name, its first-level encoding (RFC 1001 14.1) with no scope: 34 bytes. */
export function encodeName(name: string, suffix: number): Uint8Array {
  const out = new Uint8Array(34);
  out[0] = 32;
  const raw =
    name === "*"
      ? "*".padEnd(16, "\0")
      : name.padEnd(NAME_LENGTH, " ").slice(0, NAME_LENGTH) +
        String.fromCharCode(suffix);
  for (let i = 0; i < 16; i++) {
    const c = raw.charCodeAt(i) & 0xff;
    out[1 + 2 * i] = 0x41 + (c >> 4);
    out[2 + 2 * i] = 0x41 + (c & 15);
  }
  return out;
}
/** An encoded name at `at` (no compression, no scope): the name, trimmed, its suffix, and where it ends. */
export function decodeName(
  b: Uint8Array,
  at: number,
): { name: string; suffix: number; end: number } {
  if (at + 34 > b.length || b[at] !== 32)
    throw new WireError("bad NetBIOS name");
  let raw = "";
  for (let i = 0; i < 16; i++) {
    const hi = b[at + 1 + 2 * i] - 0x41;
    const lo = b[at + 2 + 2 * i] - 0x41;
    if (hi < 0 || hi > 15 || lo < 0 || lo > 15)
      throw new WireError("bad NetBIOS name");
    raw += String.fromCharCode((hi << 4) | lo);
  }
  // (A scope, which nobody here has, is labels up to a zero.)
  let end = at + 33;
  while (end < b.length && b[end] !== 0) end += b[end] + 1;
  if (end >= b.length) throw new WireError("bad NetBIOS name");
  return {
    name: raw.slice(0, NAME_LENGTH).replace(/[ \0]+$/, ""),
    suffix: raw.charCodeAt(15),
    end: end + 1,
  };
}

// ---------------------------------------------------------------- the name service (RFC 1002 4.2)

export const nbnsHeader = new r.Struct({
  id: r.uint16,
  flags: r.uint16,
  questions: r.uint16,
  answers: r.uint16,
  authority: r.uint16,
  additional: r.uint16,
});
export const NBNS_HEADER = 12;
export const NBNS_RESPONSE = 0x8000;
export const NBNS_OPCODE = 0x7800;
export const NBNS_AUTHORITATIVE = 0x0400;
export const NBNS_RECURSION = 0x0100;
export const NBNS_BROADCAST = 0x0010;
export const NBNS_RCODE = 0x000f;
export const NBNS_NB = 0x20;
export const NBNS_NBSTAT = 0x21;
export const NBNS_IN = 1;
/** A question's type and class, after its name. */
export const nbnsQuestion = new r.Struct({ type: r.uint16, class: r.uint16 });
/** A resource record's, after its name; RDATA follows. */
export const nbnsRecord = new r.Struct({
  type: r.uint16,
  class: r.uint16,
  ttl: r.uint32,
  length: r.uint16,
});
/** An NB record's data: flags (group, node type) and an address. */
export const nbAddress = new r.Struct({ flags: r.uint16, ip: r.uint32 });
export const NB_GROUP = 0x8000;
/** A node status's names: flags of a name that's active. */
export const NAME_ACTIVE = 0x0400;

// ---------------------------------------------------------------- the datagram service (RFC 1002 4.4)

export const DGM_DIRECT_GROUP = 0x11;
/** It's the first (and only) fragment, from a B node. */
export const DGM_FIRST = 0x02;
export const dgmHeader = new r.Struct({
  type: r.uint8,
  flags: r.uint8,
  id: r.uint16,
  ip: r.uint32,
  port: r.uint16,
  length: r.uint16, // what follows the offset: the names and the data
  offset: r.uint16,
});
export const DGM_HEADER = 14;

// ---------------------------------------------------------------- SMB

export const SMB_MAGIC = 0x424d53ff; // "\xffSMB"
export const SMB_HEADER = 32;

export const smbHeader = new r.Struct({
  protocol: r.uint32le,
  command: r.uint8,
  status: r.uint32le,
  flags: r.uint8,
  flags2: r.uint16le,
  pidHigh: r.uint16le,
  signature: new r.Buffer(8),
  reserved: r.uint16le,
  tid: r.uint16le,
  pidLow: r.uint16le,
  uid: r.uint16le,
  mid: r.uint16le,
});
export type SmbHeader = ReturnType<typeof smbHeader.fromBuffer>;

export const FLAGS_REPLY = 0x80;
export const FLAGS_CASELESS = 0x08;
export const FLAGS_CANONICAL = 0x10;
export const FLAGS2_LONG_NAMES = 0x0001;
export const FLAGS2_EAS = 0x0002;
export const FLAGS2_IS_LONG_NAME = 0x0040;
export const FLAGS2_EXTENDED_SECURITY = 0x0800;
export const FLAGS2_DFS = 0x1000;
export const FLAGS2_NT_STATUS = 0x4000;
export const FLAGS2_UNICODE = 0x8000;

export const SMB_CREATE_DIRECTORY = 0x00;
export const SMB_DELETE_DIRECTORY = 0x01;
export const SMB_CLOSE = 0x04;
export const SMB_FLUSH = 0x05;
export const SMB_DELETE = 0x06;
export const SMB_RENAME = 0x07;
export const SMB_QUERY_INFORMATION = 0x08;
export const SMB_SET_INFORMATION = 0x09;
export const SMB_WRITE = 0x0b;
export const SMB_CHECK_DIRECTORY = 0x10;
export const SMB_LOCKING_ANDX = 0x24;
export const SMB_TRANSACTION = 0x25;
export const SMB_ECHO = 0x2b;
export const SMB_OPEN_ANDX = 0x2d;
export const SMB_READ_ANDX = 0x2e;
export const SMB_WRITE_ANDX = 0x2f;
export const SMB_TRANSACTION2 = 0x32;
export const SMB_FIND_CLOSE2 = 0x34;
export const SMB_TREE_DISCONNECT = 0x71;
export const SMB_NEGOTIATE = 0x72;
export const SMB_SESSION_SETUP_ANDX = 0x73;
export const SMB_LOGOFF_ANDX = 0x74;
export const SMB_TREE_CONNECT_ANDX = 0x75;
export const SMB_NT_TRANSACT = 0xa0;
export const SMB_NT_CREATE_ANDX = 0xa2;
export const SMB_NT_CANCEL = 0xa4;
/** An AndX block's: nothing follows. */
export const SMB_NONE = 0xff;

export const DIALECT = "NT LM 0.12";

/** Capabilities. */
export const CAP_UNICODE = 0x4;
export const CAP_LARGE_FILES = 0x8;
export const CAP_NT_SMBS = 0x10;
export const CAP_RPC_REMOTE_APIS = 0x20;
export const CAP_STATUS32 = 0x40;
export const CAP_NT_FIND = 0x200;
export const CAP_INFOLEVEL_PASSTHRU = 0x2000;
export const CAP_LARGE_READX = 0x4000;
export const CAP_LARGE_WRITEX = 0x8000;
export const CAP_EXTENDED_SECURITY = 0x80000000;

/** Security modes: user-level, with challenge and response. */
export const SECURITY_USER = 0x01;
export const SECURITY_ENCRYPT = 0x02;

/** TREE_CONNECT_ANDX's flags: a longer response, please. */
export const TCONX_EXTENDED = 0x08;

// Transactions' subcommands.
export const TRANS2_FIND_FIRST2 = 1;
export const TRANS2_FIND_NEXT2 = 2;
export const TRANS2_QUERY_FS_INFORMATION = 3;
export const TRANS2_QUERY_PATH_INFORMATION = 5;
export const TRANS2_SET_PATH_INFORMATION = 6;
export const TRANS2_QUERY_FILE_INFORMATION = 7;
export const TRANS2_SET_FILE_INFORMATION = 8;
/** A mailslot write's setup word. */
export const TRANS_MAILSLOT_WRITE = 1;

/** FIND_FIRST2's and FIND_NEXT2's flags. */
export const FIND_CLOSE_AFTER = 1;
export const FIND_CLOSE_AT_END = 2;
export const FIND_RESUME_KEYS = 4;
export const FIND_CONTINUE = 8;

/** Information levels: of a directory's entries, of a file, and of a filesystem. Those over 1000 are NT's own ("pass-through"). */
/** LANMAN 2.0's levels (Windows 95's): entries one after the other, with no offsets, DOS's dates and times. */
export const FIND_STANDARD = 1;
export const FIND_EA_SIZE = 2;
export const FIND_DIRECTORY_INFO = 0x101;
export const FIND_FULL_DIRECTORY_INFO = 0x102;
export const FIND_NAMES_INFO = 0x103;
export const FIND_BOTH_DIRECTORY_INFO = 0x104;
export const FIND_ID_FULL_DIRECTORY_INFO = 0x105;
export const FIND_ID_BOTH_DIRECTORY_INFO = 0x106;
export const INFO_BASIC = 0x101;
export const INFO_STANDARD = 0x102;
export const INFO_EA = 0x103;
export const INFO_NAME = 0x104;
export const INFO_ALL = 0x107;
export const INFO_ALT_NAME = 0x108;
export const INFO_STREAM = 0x109;
export const SET_BASIC = 0x101;
export const SET_DISPOSITION = 0x102;
export const SET_ALLOCATION = 0x103;
export const SET_END_OF_FILE = 0x104;
export const PASS_BASIC = 1004;
export const PASS_STANDARD = 1005;
export const PASS_INTERNAL = 1006;
export const PASS_EA = 1007;
export const PASS_NAME = 1009;
export const PASS_RENAME = 1010;
export const PASS_DISPOSITION = 1013;
export const PASS_ALL = 1018;
export const PASS_ALLOCATION = 1019;
export const PASS_END_OF_FILE = 1020;
export const PASS_ALT_NAME = 1021;
export const PASS_STREAM = 1022;
export const PASS_NETWORK_OPEN = 1034;
export const PASS_ATTRIBUTE_TAG = 1035;
export const FS_ALLOCATION = 1;
export const FS_VOLUME = 2;
export const FS_VOLUME_INFO = 0x102;
export const FS_SIZE_INFO = 0x103;
export const FS_DEVICE_INFO = 0x104;
export const FS_ATTRIBUTE_INFO = 0x105;
export const PASS_FS_VOLUME = 1001;
export const PASS_FS_SIZE = 1003;
export const PASS_FS_DEVICE = 1004;
export const PASS_FS_ATTRIBUTE = 1005;
export const PASS_FS_FULL_SIZE = 1007;

/** Files' attributes. */
export const ATTR_READONLY = 0x01;
export const ATTR_HIDDEN = 0x02;
export const ATTR_SYSTEM = 0x04;
export const ATTR_DIRECTORY = 0x10;
export const ATTR_ARCHIVE = 0x20;
export const ATTR_NORMAL = 0x80;
/** What a search finds: hidden and system files, and directories, as well. */
export const SEARCH_ALL = ATTR_HIDDEN | ATTR_SYSTEM | ATTR_DIRECTORY;

/** NT_CREATE_ANDX: access wanted, sharing, what's done, and how. */
export const ACCESS_READ_DATA = 0x1;
export const ACCESS_WRITE_DATA = 0x2;
export const ACCESS_APPEND_DATA = 0x4;
export const ACCESS_READ_EA = 0x8;
export const ACCESS_WRITE_EA = 0x10;
export const ACCESS_EXECUTE = 0x20;
export const ACCESS_READ_ATTRIBUTES = 0x80;
export const ACCESS_WRITE_ATTRIBUTES = 0x100;
export const ACCESS_DELETE = 0x10000;
export const ACCESS_READ_CONTROL = 0x20000;
export const ACCESS_SYNCHRONIZE = 0x100000;
export const ACCESS_MAXIMUM = 0x02000000;
export const GENERIC_ALL = 0x10000000;
export const GENERIC_EXECUTE = 0x20000000;
export const GENERIC_WRITE = 0x40000000;
export const GENERIC_READ = 0x80000000;
/** What of that writes. */
export const ACCESS_WRITING =
  ACCESS_WRITE_DATA |
  ACCESS_APPEND_DATA |
  ACCESS_WRITE_EA |
  ACCESS_WRITE_ATTRIBUTES |
  ACCESS_DELETE |
  GENERIC_WRITE |
  GENERIC_ALL |
  ACCESS_MAXIMUM;
export const SHARE_ALL = 0x7;
export const DISPOSITION_SUPERSEDE = 0;
export const DISPOSITION_OPEN = 1;
export const DISPOSITION_CREATE = 2;
export const DISPOSITION_OPEN_IF = 3;
export const DISPOSITION_OVERWRITE = 4;
export const DISPOSITION_OVERWRITE_IF = 5;
export const OPTION_DIRECTORY = 0x1;
export const OPTION_NON_DIRECTORY = 0x40;
export const OPTION_DELETE_ON_CLOSE = 0x1000;
/** What a create did. */
export const ACTION_SUPERSEDED = 0;
export const ACTION_OPENED = 1;
export const ACTION_CREATED = 2;
export const ACTION_OVERWRITTEN = 3;

// NT status codes.
export const STATUS_SUCCESS = 0;
export const STATUS_BUFFER_OVERFLOW = 0x80000005;
export const STATUS_NO_MORE_FILES = 0x80000006;
export const STATUS_NOT_IMPLEMENTED = 0xc0000002;
export const STATUS_INVALID_INFO_CLASS = 0xc0000003;
export const STATUS_INVALID_HANDLE = 0xc0000008;
export const STATUS_INVALID_PARAMETER = 0xc000000d;
export const STATUS_NO_SUCH_FILE = 0xc000000f;
export const STATUS_INVALID_DEVICE_REQUEST = 0xc0000010;
export const STATUS_END_OF_FILE = 0xc0000011;
export const STATUS_MORE_PROCESSING_REQUIRED = 0xc0000016;
export const STATUS_ACCESS_DENIED = 0xc0000022;
export const STATUS_OBJECT_NAME_INVALID = 0xc0000033;
export const STATUS_OBJECT_NAME_NOT_FOUND = 0xc0000034;
export const STATUS_OBJECT_NAME_COLLISION = 0xc0000035;
export const STATUS_OBJECT_PATH_NOT_FOUND = 0xc000003a;
export const STATUS_OBJECT_PATH_SYNTAX_BAD = 0xc000003b;
export const STATUS_SHARING_VIOLATION = 0xc0000043;
export const STATUS_DELETE_PENDING = 0xc0000056;
export const STATUS_LOGON_FAILURE = 0xc000006d;
export const STATUS_DISK_FULL = 0xc000007f;
export const STATUS_INSUFFICIENT_RESOURCES = 0xc000009a;
export const STATUS_MEDIA_WRITE_PROTECTED = 0xc00000a2;
export const STATUS_FILE_IS_A_DIRECTORY = 0xc00000ba;
export const STATUS_NOT_SUPPORTED = 0xc00000bb;
export const STATUS_NETWORK_NAME_DELETED = 0xc00000c9;
export const STATUS_BAD_NETWORK_NAME = 0xc00000cc;
export const STATUS_NOT_SAME_DEVICE = 0xc00000d4;
export const STATUS_DIRECTORY_NOT_EMPTY = 0xc0000101;
export const STATUS_NOT_A_DIRECTORY = 0xc0000103;
export const STATUS_NAME_TOO_LONG = 0xc0000106;
export const STATUS_TOO_MANY_OPENED_FILES = 0xc000011f;
export const STATUS_CANNOT_DELETE = 0xc0000121;
export const STATUS_FILE_CLOSED = 0xc0000128;
export const STATUS_IO_DEVICE_ERROR = 0xc0000185;
export const STATUS_FILE_TOO_LARGE = 0xc0000904;
/** SMB's own: a command that isn't known, a message that's wrong, a UID or TID that isn't. */
export const STATUS_SMB_BAD_COMMAND = 0x00160002;
export const STATUS_SMB_BAD_UID = 0x005b0002;
export const STATUS_SMB_BAD_TID = 0x00050002;
export const STATUS_INVALID_SMB = 0x00010002;

/**
 * DOS's error classes and codes, which clients that don't ask for NT's statuses
 * (Windows 95's, without FLAGS2_NT_STATUS) get, and servers that don't speak them
 * (Windows 95's) say: the class in the status's low byte, the code in its high word.
 */
export const ERRDOS = 1;
export const ERRSRV = 2;
export const ERRHRD = 3;
const DOS_ERRORS: [number, number, number][] = [
  // [NT status, class, code]
  [STATUS_NO_SUCH_FILE, ERRDOS, 2],
  [STATUS_OBJECT_NAME_NOT_FOUND, ERRDOS, 2],
  [STATUS_OBJECT_PATH_NOT_FOUND, ERRDOS, 3],
  [STATUS_NOT_A_DIRECTORY, ERRDOS, 3],
  [STATUS_TOO_MANY_OPENED_FILES, ERRDOS, 4],
  [STATUS_ACCESS_DENIED, ERRDOS, 5],
  [STATUS_FILE_IS_A_DIRECTORY, ERRDOS, 5],
  [STATUS_CANNOT_DELETE, ERRDOS, 5],
  [STATUS_DELETE_PENDING, ERRDOS, 5],
  [STATUS_INVALID_HANDLE, ERRDOS, 6],
  [STATUS_FILE_CLOSED, ERRDOS, 6],
  [STATUS_INSUFFICIENT_RESOURCES, ERRDOS, 8],
  [STATUS_NOT_SAME_DEVICE, ERRDOS, 17],
  [STATUS_NO_MORE_FILES, ERRDOS, 18],
  [STATUS_SHARING_VIOLATION, ERRDOS, 32],
  [STATUS_NOT_IMPLEMENTED, ERRDOS, 1],
  [STATUS_INVALID_DEVICE_REQUEST, ERRDOS, 1],
  [STATUS_END_OF_FILE, ERRDOS, 38],
  [STATUS_OBJECT_NAME_COLLISION, ERRDOS, 80],
  [STATUS_INVALID_PARAMETER, ERRDOS, 87],
  [STATUS_OBJECT_NAME_INVALID, ERRDOS, 123],
  [STATUS_OBJECT_PATH_SYNTAX_BAD, ERRDOS, 123],
  [STATUS_NAME_TOO_LONG, ERRDOS, 123],
  [STATUS_INVALID_INFO_CLASS, ERRDOS, 124],
  [STATUS_DIRECTORY_NOT_EMPTY, ERRDOS, 145],
  [STATUS_BUFFER_OVERFLOW, ERRDOS, 234],
  [STATUS_LOGON_FAILURE, ERRSRV, 2],
  [STATUS_BAD_NETWORK_NAME, ERRSRV, 6],
  [STATUS_NETWORK_NAME_DELETED, ERRSRV, 6],
  [STATUS_NOT_SUPPORTED, ERRSRV, 0xffff],
  [STATUS_MEDIA_WRITE_PROTECTED, ERRHRD, 19],
  [STATUS_DISK_FULL, ERRHRD, 39],
  [STATUS_FILE_TOO_LARGE, ERRHRD, 39],
  [STATUS_IO_DEVICE_ERROR, ERRHRD, 31],
];
const dos = (cls: number, code: number): number => (cls | (code << 16)) >>> 0;
/** An NT status as DOS has it (SMB's own errors, already DOS's, as they are). */
export function toDosError(status: number): number {
  status >>>= 0;
  if (!(status & 0xc0000000)) return status;
  for (const [nt, cls, code] of DOS_ERRORS)
    if (nt === status) return dos(cls, code);
  return dos(ERRHRD, 31);
}
/** A DOS error as an NT status (the first that says it), or as it is (SMB's own) if none does. */
export function fromDosError(error: number): number {
  error >>>= 0;
  if (error === 0) return 0;
  for (const [nt, cls, code] of DOS_ERRORS)
    if (dos(cls, code) === error) return nt;
  return error;
}

// ---------------------------------------------------------------- times

/** Milliseconds between 1601 (FILETIME's start) and 1970. */
const FILETIME_EPOCH = 11644473600000;
/** A FILETIME (100 ns since 1601) of a time in milliseconds since 1970. */
export const toFileTime = (ms: number): number =>
  Math.max(0, Math.round(ms) + FILETIME_EPOCH) * 10000;
/** A time in milliseconds since 1970 of a FILETIME (null: 0 or -1, none). */
export const fromFileTime = (ft: number): number | null =>
  ft === 0 || ft >= U64_UNSET ? null : Math.round(ft / 10000) - FILETIME_EPOCH;
/** UTIME: seconds since 1970 (0 and 0xffffffff: none). */
export const toUtime = (ms: number): number =>
  Math.max(0, Math.min(0xfffffffe, Math.floor(ms / 1000)));
export const fromUtime = (s: number): number | null =>
  s === 0 || s === 0xffffffff ? null : s * 1000;

// ---------------------------------------------------------------- parameter blocks

const andx = {
  andxCommand: r.uint8,
  andxReserved: r.uint8,
  andxOffset: r.uint16le,
};

export const negotiateResponse = new r.Struct({
  dialect: r.uint16le,
  securityMode: r.uint8,
  maxMpx: r.uint16le,
  maxVcs: r.uint16le,
  maxBuffer: r.uint32le,
  maxRaw: r.uint32le,
  sessionKey: r.uint32le,
  capabilities: r.uint32le,
  systemTime: u64,
  timeZone: r.int16le,
  challengeLength: r.uint8,
});

export const sessionSetupRequest = new r.Struct({
  ...andx,
  maxBuffer: r.uint16le,
  maxMpx: r.uint16le,
  vcNumber: r.uint16le,
  sessionKey: r.uint32le,
  oemPasswordLength: r.uint16le,
  unicodePasswordLength: r.uint16le,
  reserved: r.uint32le,
  capabilities: r.uint32le,
});
export const sessionSetupResponse = new r.Struct({
  ...andx,
  action: r.uint16le,
});

export const treeConnectRequest = new r.Struct({
  ...andx,
  flags: r.uint16le,
  passwordLength: r.uint16le,
});
export const treeConnectResponse = new r.Struct({
  ...andx,
  optionalSupport: r.uint16le,
});
export const treeConnectExtended = new r.Struct({
  ...andx,
  optionalSupport: r.uint16le,
  maximalAccess: r.uint32le,
  guestMaximalAccess: r.uint32le,
});

export const andxOnly = new r.Struct(andx);

export const ntCreateRequest = new r.Struct({
  ...andx,
  reserved: r.uint8,
  nameLength: r.uint16le,
  flags: r.uint32le,
  rootFid: r.uint32le,
  access: r.uint32le,
  allocation: u64,
  attributes: r.uint32le,
  share: r.uint32le,
  disposition: r.uint32le,
  options: r.uint32le,
  impersonation: r.uint32le,
  security: r.uint8,
});
export const ntCreateResponse = new r.Struct({
  ...andx,
  oplock: r.uint8,
  fid: r.uint16le,
  action: r.uint32le,
  created: u64,
  accessed: u64,
  written: u64,
  changed: u64,
  attributes: r.uint32le,
  allocation: u64,
  size: u64,
  resourceType: r.uint16le,
  pipeState: r.uint16le,
  directory: r.uint8,
});

/** OPEN_ANDX (LANMAN 1.0's open, which Windows 95 uses): access and sharing (accessMode), what's done if it's there or not (openFunction). */
export const openAndxRequest = new r.Struct({
  ...andx,
  flags: r.uint16le,
  accessMode: r.uint16le,
  searchAttributes: r.uint16le,
  fileAttributes: r.uint16le,
  creationTime: r.uint32le,
  openFunction: r.uint16le,
  allocation: r.uint32le,
  timeout: r.uint32le,
  reserved: r.uint32le,
});
export const openAndxResponse = new r.Struct({
  ...andx,
  fid: r.uint16le,
  attributes: r.uint16le,
  written: r.uint32le,
  size: r.uint32le,
  access: r.uint16le,
  resourceType: r.uint16le,
  pipeState: r.uint16le,
  action: r.uint16le,
  serverFid: r.uint32le,
  reserved: r.uint16le,
});
/** accessMode's access (reading, writing, both, running); openFunction's: what's done to a file that's there (fail, open, truncate), and whether one that isn't is made. */
export const OPEN_READ = 0;
export const OPEN_WRITE = 1;
export const OPEN_READ_WRITE = 2;
export const OPEN_EXECUTE = 3;
export const OPEN_IF_EXISTS = 0x3;
export const OPEN_EXISTS_FAIL = 0;
export const OPEN_EXISTS_OPEN = 1;
export const OPEN_EXISTS_TRUNCATE = 2;
export const OPEN_CREATE = 0x10;

export const closeRequest = new r.Struct({
  fid: r.uint16le,
  written: r.uint32le,
});
export const fidOnly = new r.Struct({ fid: r.uint16le });

export const readRequest = new r.Struct({
  ...andx,
  fid: r.uint16le,
  offset: r.uint32le,
  maxCount: r.uint16le,
  minCount: r.uint16le,
  maxCountHigh: r.uint32le,
  remaining: r.uint16le,
  offsetHigh: r.uint32le, // (word count 12; with 10, there's none)
});
export const readResponse = new r.Struct({
  ...andx,
  available: r.uint16le,
  compaction: r.uint16le,
  reserved1: r.uint16le,
  dataLength: r.uint16le,
  dataOffset: r.uint16le,
  dataLengthHigh: r.uint16le,
  reserved2: new r.Buffer(8),
});

export const writeRequest = new r.Struct({
  ...andx,
  fid: r.uint16le,
  offset: r.uint32le,
  timeout: r.uint32le,
  mode: r.uint16le,
  remaining: r.uint16le,
  dataLengthHigh: r.uint16le,
  dataLength: r.uint16le,
  dataOffset: r.uint16le,
  offsetHigh: r.uint32le, // (word count 14; with 12, there's none)
});
export const writeResponse = new r.Struct({
  ...andx,
  count: r.uint16le,
  available: r.uint16le,
  countHigh: r.uint16le,
  reserved: r.uint16le,
});

/** TRANSACTION's and TRANSACTION2's request, without its setup words. */
export const transRequest = new r.Struct({
  totalParameters: r.uint16le,
  totalData: r.uint16le,
  maxParameters: r.uint16le,
  maxData: r.uint16le,
  maxSetup: r.uint8,
  reserved1: r.uint8,
  flags: r.uint16le,
  timeout: r.uint32le,
  reserved2: r.uint16le,
  parameterCount: r.uint16le,
  parameterOffset: r.uint16le,
  dataCount: r.uint16le,
  dataOffset: r.uint16le,
  setupCount: r.uint8,
  reserved3: r.uint8,
});
export const TRANS_REQUEST = 28;
export const transResponse = new r.Struct({
  totalParameters: r.uint16le,
  totalData: r.uint16le,
  reserved1: r.uint16le,
  parameterCount: r.uint16le,
  parameterOffset: r.uint16le,
  parameterDisplacement: r.uint16le,
  dataCount: r.uint16le,
  dataOffset: r.uint16le,
  dataDisplacement: r.uint16le,
  setupCount: r.uint8,
  reserved2: r.uint8,
});
export const TRANS_RESPONSE = 20;

export const queryInformationResponse = new r.Struct({
  attributes: r.uint16le,
  written: r.uint32le,
  size: r.uint32le,
  reserved: new r.Buffer(10),
});
export const setInformationRequest = new r.Struct({
  attributes: r.uint16le,
  written: r.uint32le,
  reserved: new r.Buffer(10),
});

/** A Host Announcement (to \MAILSLOT\BROWSE): who's there, what it is and how often it says so. */
export const hostAnnouncement = new r.Struct({
  opcode: r.uint8,
  updateCount: r.uint8,
  periodicity: r.uint32le,
  name: new r.Buffer(16),
  versionMajor: r.uint8,
  versionMinor: r.uint8,
  serverType: r.uint32le,
  browserMajor: r.uint8,
  browserMinor: r.uint8,
  signature: r.uint16le,
});
export const BROWSE_HOST_ANNOUNCEMENT = 1;
export const BROWSE_ANNOUNCEMENT_REQUEST = 2;
export const BROWSE_MAILSLOT = "\\MAILSLOT\\BROWSE";
/** Server types: a workstation, a server, of Windows 95's kind. */
export const SV_TYPE_WORKSTATION = 0x1;
export const SV_TYPE_SERVER = 0x2;
export const SV_TYPE_WINDOWS = 0x00400000;

/** Remote administration (RAP, over \PIPE\LANMAN): NetShareEnum's opcode, descriptors and share types. */
export const RAP_NET_SHARE_ENUM = 0;
export const RAP_PIPE = "\\PIPE\\LANMAN";
export const SHARE_DISK = 0;
export const SHARE_IPC = 3;
/** RAP's status codes: none, and more data than there was room for. */
export const RAP_OK = 0;
export const RAP_MORE_DATA = 234;

// ---------------------------------------------------------------- messages

/** A command's block in a message: its parameter words and bytes, where those are from the header's start, and where it ends. */
export type Block = {
  words: Uint8Array;
  bytes: Uint8Array;
  bytesAt: number;
  end: number;
};

/** The block at `at` of a message (an AndX chain has more than one). */
export function block(msg: Uint8Array, at: number): Block {
  if (at >= msg.length) throw new WireError("short SMB");
  const wc = msg[at];
  const wordsEnd = at + 1 + 2 * wc;
  if (wordsEnd + 2 > msg.length) throw new WireError("short SMB");
  const bc = msg[wordsEnd] | (msg[wordsEnd + 1] << 8);
  const bytesAt = wordsEnd + 2;
  if (bytesAt + bc > msg.length) throw new WireError("short SMB");
  return {
    words: msg.subarray(at + 1, wordsEnd),
    bytes: msg.subarray(bytesAt, bytesAt + bc),
    bytesAt,
    end: bytesAt + bc,
  };
}

/** A parameter block's fields (fewer words than it has: zeros for the rest). */
export function params<T>(s: r.Base<T>, words: Uint8Array): T {
  const size = s.size();
  if (words.length >= size) return s.fromBuffer(words);
  const padded = new Uint8Array(size);
  padded.set(words);
  return s.fromBuffer(padded);
}

/** A message: its header, then blocks (words and bytes) in an AndX chain; offsets are fixed up. */
export function message(
  h: SmbHeader,
  blocks: { words: Uint8Array; bytes: Uint8Array }[],
): Uint8Array {
  let length = SMB_HEADER;
  for (const b of blocks) length += 3 + b.words.length + b.bytes.length;
  const out = new Uint8Array(length);
  out.set(smbHeader.toBuffer(h));
  let at = SMB_HEADER;
  for (let i = 0; i < blocks.length; i++) {
    const { words, bytes } = blocks[i];
    out[at] = words.length >> 1;
    out.set(words, at + 1);
    const end = at + 1 + words.length;
    out[end] = bytes.length & 0xff;
    out[end + 1] = bytes.length >> 8;
    out.set(bytes, end + 2);
    const next = end + 2 + bytes.length;
    // (An AndX block says where the next is.)
    if (i + 1 < blocks.length) {
      out[at + 3] = next & 0xff;
      out[at + 4] = next >> 8;
    }
    at = next;
  }
  return out;
}
/** Where a message's only block's bytes begin, with so many parameter words. */
export const bytesAt = (wordBytes: number): number =>
  SMB_HEADER + 1 + wordBytes + 2;

/** Bytes to be read, from `base` on in a message. */
export class In {
  pos = 0;
  constructor(
    readonly b: Uint8Array,
    /** Where it is from the message's start (strings are aligned to that). */
    readonly base = 0,
    readonly unicode = true,
  ) {}
  get left(): number {
    return this.b.length - this.pos;
  }
  private need(n: number): number {
    if (n < 0 || this.pos + n > this.b.length) throw new WireError("short SMB");
    const at = this.pos;
    this.pos += n;
    return at;
  }
  u8(): number {
    return this.b[this.need(1)];
  }
  u16(): number {
    const at = this.need(2);
    return this.b[at] | (this.b[at + 1] << 8);
  }
  u32(): number {
    const at = this.need(4);
    return (
      (this.b[at] |
        (this.b[at + 1] << 8) |
        (this.b[at + 2] << 16) |
        (this.b[at + 3] << 24)) >>>
      0
    );
  }
  u64(): number {
    const lo = this.u32();
    return this.u32() * 2 ** 32 + lo;
  }
  bytes(n: number): Uint8Array {
    const at = this.need(n);
    return this.b.subarray(at, at + n);
  }
  skip(n: number): void {
    this.need(n);
  }
  /** Skips to an offset from the message's start, not back. */
  to(offset: number): void {
    this.need(offset - this.base - this.pos);
  }
  /** A NUL-terminated string, UTF-16 (aligned) or OEM (Latin-1), as `unicode` says (or the message does). */
  str(unicode = this.unicode): string {
    if (unicode) {
      if ((this.base + this.pos) & 1 && this.pos < this.b.length) this.pos++;
      let end = this.pos;
      while (end + 1 < this.b.length && (this.b[end] | this.b[end + 1]) !== 0)
        end += 2;
      const s = utf16(
        this.b.subarray(this.pos, Math.min(end, this.b.length & ~1)),
      );
      this.pos = Math.min(this.b.length, end + 2);
      return s;
    }
    let end = this.pos;
    while (end < this.b.length && this.b[end] !== 0) end++;
    const s = latin1(this.b.subarray(this.pos, end));
    this.pos = Math.min(this.b.length, end + 1);
    return s;
  }
  /** A string of so many bytes, without its NUL. */
  fixed(n: number, unicode = this.unicode): string {
    const b = this.bytes(n);
    return (unicode ? utf16(b.subarray(0, n & ~1)) : latin1(b)).replace(
      /\0+$/,
      "",
    );
  }
}

/** Bytes to be written: pieces, put together at the end. */
export class Out {
  private parts: Uint8Array[] = [];
  length = 0;
  constructor(
    /** Where it'll be from the message's start (strings are aligned to that). */
    readonly base = 0,
    readonly unicode = true,
  ) {}
  bytes(b: Uint8Array): this {
    this.parts.push(b);
    this.length += b.length;
    return this;
  }
  u8(v: number): this {
    return this.bytes(new Uint8Array([v]));
  }
  u16(v: number): this {
    return this.bytes(new Uint8Array([v & 0xff, (v >> 8) & 0xff]));
  }
  u32(v: number): this {
    return this.bytes(
      new Uint8Array([
        v & 0xff,
        (v >> 8) & 0xff,
        (v >> 16) & 0xff,
        (v >>> 24) & 0xff,
      ]),
    );
  }
  u64(v: number): this {
    const hi = Math.floor(v / 2 ** 32);
    return this.u32((v - hi * 2 ** 32) >>> 0).u32(hi >>> 0);
  }
  zeros(n: number): this {
    return this.bytes(new Uint8Array(n));
  }
  /** Zeros up to a multiple of `n` from the message's start. */
  align(n: number): this {
    const over = (this.base + this.length) % n;
    return over === 0 ? this : this.zeros(n - over);
  }
  /** A string and its NUL: UTF-16 (aligned) or OEM. */
  str(s: string, unicode = this.unicode): this {
    if (unicode) return this.align(2).bytes(toUtf16(s)).zeros(2);
    return this.bytes(toLatin1(s)).zeros(1);
  }
  /** A string without a NUL (or alignment). */
  raw(s: string, unicode = this.unicode): this {
    return this.bytes(unicode ? toUtf16(s) : toLatin1(s));
  }
  done(): Uint8Array {
    if (this.parts.length === 1) return this.parts[0];
    const out = new Uint8Array(this.length);
    let at = 0;
    for (const p of this.parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  }
}

export function utf16(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i + 1 < b.length; i += 2)
    s += String.fromCharCode(b[i] | (b[i + 1] << 8));
  return s;
}
export function toUtf16(s: string): Uint8Array {
  const out = new Uint8Array(s.length * 2);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    out[2 * i] = c & 0xff;
    out[2 * i + 1] = c >> 8;
  }
  return out;
}
export function latin1(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return s;
}
export function toLatin1(s: string): Uint8Array {
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    out[i] = c < 256 ? c : 0x3f;
  }
  return out;
}
