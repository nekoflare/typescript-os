// What the filesystem and its clients say to each other.
import type { IdKind } from "./driver";
import type { Credentials } from "./vnode";

/** A vnode, as stat() has it: id, ino, dev, mode, nlink, uid, gid, rdev, size, atime, mtime, ctime (milliseconds since 1970), blocks (of 512 bytes). */
export type PackedStat = [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];
export type Stat = {
  id: number;
  ino: number;
  dev: number;
  mode: number;
  nlink: number;
  uid: number;
  gid: number;
  rdev: number;
  size: number;
  atime: number;
  mtime: number;
  ctime: number;
  blocks: number;
};
export function unpack(s: PackedStat): Stat {
  const [
    id,
    ino,
    dev,
    mode,
    nlink,
    uid,
    gid,
    rdev,
    size,
    atime,
    mtime,
    ctime,
    blocks,
  ] = s;
  return {
    id,
    ino,
    dev,
    mode,
    nlink,
    uid,
    gid,
    rdev,
    size,
    atime,
    mtime,
    ctime,
    blocks,
  };
}

export type Opened = {
  stat: PackedStat;
  path: string;
  made: boolean;
  version: number;
  noSuid: boolean;
};
/** What's in a directory that's open: its parent's number, and its entries' names, numbers and types. */
export type Listing = {
  parent: number;
  portal: string | null;
  names: string[];
  inos: number[];
  types: number[];
};
/** What's in a directory, with all about it: for links where they lead, and the mode of what's there. */
export type Entries = {
  path: string;
  names: string[];
  stats: PackedStat[];
  targets: string[];
  leads: number[];
};
/** Room on a filesystem, in pages. */
export type Space = {
  dev: number;
  type: string;
  readOnly: boolean;
  noSuid: boolean;
  total: number;
  free: number;
  available: number;
  files: number;
  filesFree: number;
};
export type MountInfo = Space & {
  path: string;
  source: string;
  noDev: boolean;
};

/** How a file is opened. */
export const OPEN_READ = 1;
export const OPEN_WRITE = 2;
/** To be executed, or searched: nothing's read through it. */
export const OPEN_EXEC = 4;
export const OPEN_CREATE = 8;
export const OPEN_EXCLUSIVE = 16;
export const OPEN_TRUNCATE = 32;
export const OPEN_NOFOLLOW = 64;
export const OPEN_DIRECTORY = 128;
/** Times that aren't one: now, and as it is. */
export const TIME_NOW = Infinity;
export const TIME_OMIT = -Infinity;

/** What a client hears of without having asked: a file it has mapped changed; what it has lost its last name; what it watches changed. */
export type Notice =
  { type: "changed" | "gone"; id: number } | { type: "watch"; key: number };

// ------------------------------------------------------------ messages (between agents: globals.ts's peers)

/** A call that's waited for: [calls..., [name, args...]], of which only the last is answered. */
export const CALL = 16;
/** Its answer. */
export const ANSWER = 17;
/** [number, name, args...], and its answer, [number, answer...]. */
export const REQUEST = 18;
export const RESPONSE = 19;
/** Calls that aren't answered. */
export const TELL = 20;
/** A Notice. */
export const NOTICE = 21;
/** From who started it: another client, and that it's gone. */
export const ATTACH = 22;
export const DETACH = 23;

/** The block of memory files and programs are in. */
export type FileMemory = { lo: number; hi: number; bytes: number };
/** What the agent says once it has started: that block (null: there's none, nor programs), and why the root is in memory (null: it's on a disk). */
export type Started = { memory: FileMemory | null; why: string | null };

export type Attach = { agent: number; who: Credentials | null };

/** An answer: what it gave, what it failed with, or that the path went on at the client; to a TRY, also the number of a READY to come. */
export type Answer =
  | ["ok", unknown]
  | ["error", string, string]
  | ["portal", string, string]
  | ["wait", number];

/** From the agent that has the disks (block/serve.ts): a disk that's there, or that's gone. */
export const DISK = 24;
/** A disk's sectors, asked of that agent, by the disk's number: [id, disk, "read", sector, count], [id, disk, "write", sector, bytes] or [id, disk, "flush"]. */
export const BLOCK = 25;
/** Its answer: [id, "ok", bytes | null] or [id, "error", message]. */
export const BLOCK_DONE = 26;

/** As CALL is, but answered at once: where it would have to wait, by that, and then comes READY, [number, what failed ("": nothing)]: it's worth being made again, or (sync) done. */
export const TRY = 27;
export const READY = 28;

/** From who started it, once: what the root filesystem is on, as `root=` says it (null: nothing, it's in memory). The disks there are were told of. */
export const BOOT = 29;

/** The network, for filesystems that are on it: to agent 0, what the POSIX kernel says to it (posix/protocol.ts's ToNet), and from it, its FromNet. */
export const NET = 30;
export const NET_NEWS = 31;

/** On the web, to the POSIX kernel's agent: the memory files and programs are in, which has no address there: the buffer it is. (Not through agent 0, which waits for the filesystem as it starts, and could be given none until then.) */
export const MEMORY = 33;

export type DiskInfo = {
  name: string;
  /** Its own, which no other disk ever has, as one may have its name once it's gone. */
  number: number;
  sectorSize: number;
  sectors: number;
  readOnly: boolean;
  /** A partition's ID, of its table's kind (scheme: GPT's GUID, MBR's "54534f53-02"), or "". */
  partId: string;
  partScheme: "mbr" | "gpt" | "";
  /** It's in partitions: there's nothing on it by itself. */
  parted: boolean;
  /** What it is, for people. */
  description: string;
  /** Its media come and go. */
  removable: boolean;
  /** The disk it's a partition of, or itself. */
  disk: string;
  gone?: boolean;
};
/** A disk, or a partition of one, and what's on it. */
export type Device = {
  name: string;
  size: number;
  readOnly: boolean;
  removable: boolean;
  disk: string;
  description: string;
  /** The filesystem's driver (null: nothing known), whether files have no owners there, and what it calls itself. */
  type: string | null;
  ownerless: boolean;
  label: string;
  /** The filesystem's ID, and what kind of one it is (driver.ts). */
  id: string;
  idKind: IdKind;
  /** Where it's mounted (null: nowhere). */
  mounted: string | null;
};
export type BlockRequest =
  | [number, number, "read", number, number]
  | [number, number, "write", number, Uint8Array]
  | [number, number, "flush" | "rescan" | "root"];
export type BlockAnswer =
  [number, "ok", Uint8Array | null] | [number, "error", string];
