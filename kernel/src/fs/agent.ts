// The filesystem's agent: it keeps all files, for the POSIX kernel and for the desktop
// and its apps alike, which ask it by messages (protocol.ts, client.ts). Its priority
// is a service's: what's asked of it is done before whoever asked goes on.
//
// Who may ask it is up to the agent that started it, which is trusted, as the POSIX
// kernel is (they say whom each call is for); apps' agents ask for who's logged on.
import { imageFile, initramfs, machineInfo, print, rawMemory, wallClock } from "jsos:intrinsics";
import { deserialize } from "../clone";
import { onPeer, postPeer } from "../globals";
import { startFiles, writeMountTable } from "./boot";
import { codeOf } from "./errors";
import { PAGE } from "./frames";
import { diskAnswer, diskDevice, diskNews } from "./disks";
import { ANSWER, ATTACH, BLOCK_DONE, CALL, DETACH, DISK, NOTICE, READY, REQUEST, RESPONSE, TELL, TRY } from "./protocol";
import type { Answer, Attach, BlockAnswer, DiskInfo, Notice } from "./protocol";
import { perform } from "./server";
import type { Client, FileServer } from "./server";
import { IMAGE_FILES, PICTURES } from "../pictures";
import { AtPortal } from "./vfs";
import { Wait } from "./vnode";

const MIB = 1 << 20;
/** What's kept elsewhere is written there so long after it changed (ms). */
const SYNC_AFTER = 5000;
/** Changes of what's watched are told of together (ms). */
const WATCH_DELAY = 60;

// With a userland, whose programs' memory it is too, a block of less than half of the
// machine's, and not more than a frame number can say. Without, what's needed, up to a
// quarter.
const image = initramfs() ?? null;
const total = machineInfo().memory;
const block = image === null ? null : rawMemory(Math.floor(Math.min(1536 * MIB, total * 0.45) / PAGE) * PAGE);
if (block === undefined) throw new Error("no memory for files");
const memory = block?.bytes ?? { bytes: total / 4, take: (bytes: number) => rawMemory(bytes)?.bytes };

const pictures = IMAGE_FILES.flatMap((name, i): [string, Uint8Array][] => {
  const b = imageFile(i);
  return b === undefined ? [] : [[`${PICTURES}/${name}`, b]];
});
const server: FileServer = startFiles({ memory, initramfs: image, clock: wallClock, files: pictures, device: diskDevice });

// ------------------------------------------------------------ clients

/** By their agents' numbers. */
const clients = new Map<number, Client>();

function attach({ agent, who }: Attach): void {
  detach(agent);
  const changed = new Set<number>();
  clients.set(
    agent,
    server.connect(who, (n) => {
      if (n.type !== "watch") return void postPeer(agent, NOTICE, n);
      if (changed.size === 0)
        setTimeout(() => {
          const keys = [...changed];
          changed.clear();
          for (const key of keys) postPeer(agent, NOTICE, { type: "watch", key } satisfies Notice);
        }, WATCH_DELAY);
      changed.add(n.key);
    }),
  );
}
function detach(agent: number): void {
  const c = clients.get(agent);
  if (c === undefined) return;
  clients.delete(agent);
  server.disconnect(c);
}

// ------------------------------------------------------------ calls

/** What a call failed with, as an answer. */
function failure(name: string, e: unknown): Answer {
  if (e instanceof AtPortal) return ["portal", e.portal, e.rest];
  const code = codeOf(e);
  if (code === "EIO") print(`filesystem: ${name}: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
  return ["error", code, ""];
}
/** Makes a call: its answer, or what it waits for, or (what takes its time) a promise of the answer. */
function attempt(c: Client, name: string, args: unknown[]): Answer | Wait | Promise<Answer> {
  try {
    const r = perform(server, c, name, args);
    if (r instanceof Promise) return r.then((v): Answer => ["ok", v], (e: unknown) => failure(name, e));
    if (name === "mount" || name === "umount") void writeMountTable(server);
    return ["ok", r];
  } catch (e) {
    return e instanceof Wait ? e : failure(name, e);
  }
}
/** Makes a call, again once there is what its driver waits for, and gives what came of it to `done`. */
function call(c: Client, name: string, args: unknown[], done: (a: Answer) => void): void {
  const r = attempt(c, name, args);
  const end = (a: Answer): void => {
    done(a);
    syncSoon();
  };
  if (r instanceof Wait) {
    const again = (): void => call(c, name, args, done);
    r.ready.then(again, again);
  } else if (r instanceof Promise) void r.then(end);
  else end(r);
}

let nextTicket = 1;
/**
 * Makes a call that's answered at once: where it would have to wait, by the number of
 * a READY that comes when it's worth being made again (or, of what takes its time,
 * when it's done, with what it failed with).
 */
function tryCall(from: number, c: Client, name: string, args: unknown[]): void {
  const r = attempt(c, name, args);
  if (!(r instanceof Wait || r instanceof Promise)) {
    postPeer(from, ANSWER, r);
    return syncSoon();
  }
  const ticket = nextTicket++;
  postPeer(from, ANSWER, ["wait", ticket]);
  const ready = (code: string): void => {
    if (clients.get(from) !== c) return;
    postPeer(from, READY, [ticket, code]);
    server.frames.posted();
  };
  if (r instanceof Promise) void r.then((a) => ready(a[0] === "error" ? a[1] : ""));
  else r.ready.then(() => ready(""), () => ready(""));
}

let syncing = false;
/** Writes what's kept elsewhere there, after a while. */
function syncSoon(): void {
  if (syncing || !server.mounts.mounts.some((m) => m.fs.unsynced)) return;
  syncing = true;
  setTimeout(() => {
    syncing = false;
    call(clients.get(0)!, "sync", [], () => {});
  }, SYNC_AFTER);
}

onPeer((from, kind, data) => {
  const message = deserialize(data);
  if (kind === DISK || kind === BLOCK_DONE) {
    if (from !== 0) return;
    if (kind === DISK) diskNews(message as DiskInfo);
    else diskAnswer(message as BlockAnswer);
    return;
  }
  if (kind === ATTACH || kind === DETACH) {
    // (Who may ask, only who started this says.)
    if (from !== 0) return;
    if (kind === ATTACH) attach(message as Attach);
    else detach(message as number);
    return;
  }
  const c = clients.get(from);
  if (kind === CALL) {
    const calls = message as [string, ...unknown[]][];
    const [name, ...args] = calls.pop()!;
    if (c === undefined) return void postPeer(from, ANSWER, ["error", "EPERM", ""]);
    for (const [n, ...a] of calls) call(c, n, a, () => {});
    call(c, name, args, (a) => postPeer(from, ANSWER, a));
  } else if (kind === TRY) {
    const calls = message as [string, ...unknown[]][];
    const [name, ...args] = calls.pop()!;
    if (c === undefined) return void postPeer(from, ANSWER, ["error", "EPERM", ""]);
    for (const [n, ...a] of calls) call(c, n, a, () => {});
    tryCall(from, c, name, args);
  } else if (kind === TELL) {
    if (c !== undefined) for (const [n, ...a] of message as [string, ...unknown[]][]) call(c, n, a, () => {});
  } else if (kind === REQUEST) {
    const [id, name, ...args] = message as [number, string, ...unknown[]];
    if (c === undefined) return void postPeer(from, RESPONSE, [id, "error", "EPERM", ""]);
    call(c, name, args, (a) => postPeer(from, RESPONSE, [id, ...a]));
  }
});

attach({ agent: 0, who: null });

// Where the block is, for who maps files.
postMessage(block === null ? null : { lo: block.lo, hi: block.hi, bytes: block.bytes.length });
