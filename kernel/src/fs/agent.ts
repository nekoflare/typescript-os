// The filesystem's agent: it keeps all files, for the POSIX kernel and for the desktop
// and its apps alike, which ask it by messages (protocol.ts, client.ts). Its priority
// is a service's: what's asked of it is done before whoever asked goes on.
//
// Who may ask it is up to the agent that started it, which is trusted, as the POSIX
// kernel is (they say whom each call is for); apps' agents ask for who's logged on.
import {
  imageFile,
  machineInfo,
  print,
  rawMemory,
  wallClock,
} from "jsos:intrinsics";
import { deserialize } from "@/clone";
import { onPeer, postPeer } from "@/globals";
import { mountTable, startFiles, writeMountTable } from "./boot";
import { codeOf } from "./errors";
import { PAGE } from "./frames";
import type { Supply } from "./frames";
import {
  allDisks,
  diskAnswer,
  diskDevice,
  diskNews,
  findDisk,
  listDevices,
  rewritten,
  rootIsOn,
  whenDisks,
  whenWritten,
} from "./disks";
import {
  ANSWER,
  ATTACH,
  BLOCK_DONE,
  BOOT,
  CALL,
  DETACH,
  DISK,
  MEMORY,
  NOTICE,
  READY,
  REQUEST,
  RESPONSE,
  TELL,
  TRY,
} from "./protocol";
import type {
  Answer,
  Attach,
  BlockAnswer,
  DiskInfo,
  Notice,
  Started,
} from "./protocol";
import { perform } from "./server";
import type { Client, FileServer } from "./server";
import { IMAGE_FILES, PICTURES } from "@/pictures";
import { layoutFiles } from "@/layout-files";
import { AtPortal } from "./vfs";
import { Wait } from "./vnode";
import type { Mount } from "./vnode";
import { registerLater } from "./driver";
import type { Streamed } from "./streamed";

// Shares of other computers. On x86-64 this is in a DLL (netsmb.dll) on the root, which
// isn't there yet, so it's imported when the first is mounted; and they're reached through
// agent 0's network.
registerLater("smbfs", async () => {
  const { connect } = await import("./smb/net");
  const { useNetwork } = await import("./smb/smbfs");
  useNetwork(connect);
});

const MIB = 1 << 20;
/** What's kept elsewhere is written there so long after it changed (ms): soon on the web, where a page is closed without a word. */
const SYNC_AFTER = __JSOS_ARCH__ === "web" ? 1000 : 5000;
/** And what may be written where it's mapped, of which nothing is heard, so often. */
const SYNC_MAPPED = 30000;
/** Changes of what's watched are told of together (ms). */
const WATCH_DELAY = 60;

const pictures = IMAGE_FILES.flatMap((name, i): [string, Uint8Array][] => {
  const b = imageFile(i);
  return b === undefined ? [] : [[`${PICTURES}/${name}`, b]];
});

let server!: FileServer;
/** Where the memory for files is, if programs' is there too. */
let block: ReturnType<typeof rawMemory> | null = null;
let shared: SharedArrayBuffer | undefined;
/** On the web, how much there is with a userland, and what it takes for its address. */
const WEB_MEMORY = 768 * MIB;
const WEB_ADDRESS = 0x10000000;
/**
 * With a userland, whose programs' memory it is too, a block of less than half of the
 * machine's, and not more than a frame number can say. Without, what's needed, up to a
 * quarter.
 */
function memory(userland: boolean): Uint8Array | Supply {
  const total = machineInfo().memory;
  if (!userland)
    return { bytes: total / 4, take: (bytes) => rawMemory(bytes)?.bytes };
  if (__JSOS_ARCH__ === "web") {
    // (Another agent has it by the buffer it is, not by an address.)
    shared = new SharedArrayBuffer(WEB_MEMORY);
    const bytes = new Uint8Array(shared);
    block = { bytes, lo: WEB_ADDRESS, hi: 0, phys: WEB_ADDRESS };
    return bytes;
  }
  block = rawMemory(
    Math.floor(Math.min(1536 * MIB, total * 0.45) / PAGE) * PAGE,
  );
  if (block === undefined) throw new Error("no memory for files");
  return block.bytes;
}
/** How long a disk may take to be there as the system starts (ms): the root's, and those /etc/fstab names. */
const DISK_WAIT = 10000;
/** And all of them together (who starts this waits for 20 s: main.ts). */
const START_WAIT = 17000;
/** What it's looked for again after, besides whenever there's news (its first sectors may not have been read) (ms). */
const LOOK_AGAIN = 1000;
/** The disk that `name` (as root= says it) names, once it's there; or now, if it's not to be waited for. */
async function startDisk(
  name: string,
  wait = true,
): Promise<Awaited<ReturnType<typeof findDisk>>> {
  const now = performance.now();
  const end = wait ? Math.min(now + DISK_WAIT, startedAt + START_WAIT) : now;
  for (;;) {
    let wake: () => void = () => {};
    const news = new Promise<void>((resolve) => (wake = resolve));
    const stop = whenDisks(wake);
    try {
      const found = await findDisk(name);
      const left = end - performance.now();
      if (found !== null || left <= 0) return found;
      const late = setTimeout(wake, Math.min(left, LOOK_AGAIN));
      await news;
      clearTimeout(late);
    } finally {
      stop();
    }
  }
}
let startedAt = 0;
/** Starts, with the root on what `root` says. */
async function boot(root: string | null): Promise<void> {
  startedAt = performance.now();
  const random = (b: Uint8Array): void => {
    for (let i = 0; i < b.length; i += 65536)
      crypto.getRandomValues(
        b.subarray(i, Math.min(b.length, i + 65536)) as Uint8Array<ArrayBuffer>,
      );
  };
  const common = {
    memory,
    clock: wallClock,
    files: pictures,
    current: layoutFiles(),
    device: diskDevice,
    devices: listDevices,
    random,
    print,
    // (On the web: what the page's server has of them, if anything.)
    streamed: await (
      globalThis as { streamedUserland?: Promise<Streamed | null> }
    ).streamedUserland,
  };
  const found = root === null ? null : await startDisk(root);
  if (found !== null)
    await rootIsOn(found.name).catch((e: unknown) =>
      print(`filesystem: ${found.name}: ${e instanceof Error ? e.message : e}`),
    );
  const device = found === null ? null : diskDevice(found.name);
  let why: string | null = null;
  if (root === null) why = "there's no root= that says what the root is on";
  else if (device === null) why = `the root, ${root}, isn't there`;
  if (found !== null && device !== null) {
    const source = `/dev/${found.name}`;
    try {
      server = await startFiles({
        ...common,
        root: { type: found.type, source, device },
      });
      print(`filesystem: the root is ${source} (${found.type})`);
    } catch (e) {
      why = `${source} can't be the root: ${e instanceof Error ? e.message : String(e)}`;
    }
  }
  if (root !== null && why !== null)
    print(`filesystem: ${why}: files are in memory`);
  server ??= await startFiles({ ...common, root: null });
  warn();
  server.devfs!.onWritten = rewritten;
  whenWritten((name, disk) => server.devfs!.written(name, disk));
  const disksChanged = (): void => server.setDisks(allDisks());
  whenDisks(disksChanged);
  disksChanged();
  // What else is mounted as the system starts (the boot partition, on /boot).
  await mountTable(server, startDisk, print, machineInfo().bootPartition);
  attach({ agent: 0, who: null });
  const early = waiting!;
  waiting = null;
  for (const m of early) hear(...m);
  // Where the block is, for who maps files.
  postMessage({
    memory:
      block === null || block === undefined
        ? null
        : { lo: block.lo, hi: block.hi, bytes: block.bytes.length },
    why,
  } satisfies Started);
}
const warned = new Set<object>();
/** What's mounted and wasn't unmounted as it should be, the last time, is told of. */
function warn(): void {
  for (const m of server.mounts.mounts) {
    if (!m.fs.unclean || warned.has(m)) continue;
    warned.add(m);
    print(`filesystem: ${m.source} wasn't unmounted: it should be checked`);
  }
}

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
          for (const key of keys)
            postPeer(agent, NOTICE, { type: "watch", key } satisfies Notice);
        }, WATCH_DELAY);
      changed.add(n.key);
    }),
  );
  // (Nobody but the POSIX kernel says whom it asks for, and maps files.)
  if (__JSOS_ARCH__ === "web" && who === null && agent !== 0)
    postPeer(agent, MEMORY, shared);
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
  if (code === "EIO")
    print(
      `filesystem: ${name}: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`,
    );
  return ["error", code, ""];
}
/** Makes a call: its answer, or what it waits for, or (what takes its time) a promise of the answer. */
function attempt(
  c: Client,
  name: string,
  args: unknown[],
): Answer | Wait | Promise<Answer> {
  try {
    const r = perform(server, c, name, args);
    if (r instanceof Promise)
      return r.then(
        (v): Answer => ["ok", v],
        (e: unknown) => failure(name, e),
      );
    if (name === "mount" || name === "umount") {
      void writeMountTable(server);
      warn();
    }
    return ["ok", r];
  } catch (e) {
    return e instanceof Wait ? e : failure(name, e);
  }
}
/** Makes a call, again once there is what its driver waits for, and gives what came of it to `done`. */
function call(
  c: Client,
  name: string,
  args: unknown[],
  done: (a: Answer) => void,
): void {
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
  if (r instanceof Promise)
    void r.then((a) => ready(a[0] === "error" ? a[1] : ""));
  else
    r.ready.then(
      () => ready(""),
      () => ready(""),
    );
}

/** The syncs to come, or under way: which of them can come sooner (0: none). */
const syncs = new Map<Mount, ReturnType<typeof setTimeout> | 0>();
/** What was said last of one that didn't work. */
const troubles = new WeakMap<Mount, string>();
/** Writes what's kept elsewhere there, after a while: a filesystem at a time, as one's disk may not answer. */
function syncSoon(): void {
  for (const m of server.mounts.mounts) {
    const { pending, mappedFiles, over } = m.fs;
    if (m.ended || over || (!pending && mappedFiles.size === 0)) continue;
    const planned = syncs.get(m);
    if (planned === 0 || (planned !== undefined && !pending)) continue;
    clearTimeout(planned);
    const start = (): void => {
      syncs.set(m, 0);
      void m.fs
        .sync(true)
        .then(
          () => void troubles.delete(m),
          (e: unknown) => {
            const why = e instanceof Error ? e.message : String(e);
            if (troubles.get(m) !== why)
              print(`filesystem: ${m.source} can't be written: ${why}`);
            troubles.set(m, why);
          },
        )
        .finally(() => {
          syncs.delete(m);
          if (server.mounts.mounts.includes(m)) syncSoon();
        });
    };
    if (pending) {
      setTimeout(start, SYNC_AFTER);
      syncs.set(m, 0);
    } else syncs.set(m, setTimeout(start, SYNC_MAPPED));
  }
}

/** What came before it had started (null: it has). */
let waiting: [number, number, unknown][] | null = [];
let booted = false;
onPeer((from, kind, data) => {
  const message = deserialize(data);
  if (kind === DISK || kind === BLOCK_DONE || kind === BOOT) {
    if (from !== 0) return;
    if (kind === DISK) diskNews(message as DiskInfo);
    else if (kind === BLOCK_DONE) diskAnswer(message as BlockAnswer);
    else if (!booted) {
      booted = true;
      void boot(message as string | null);
    }
    return;
  }
  if (waiting !== null) waiting.push([from, kind, message]);
  else hear(from, kind, message);
});
function hear(from: number, kind: number, message: unknown): void {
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
    if (c === undefined)
      return void postPeer(from, ANSWER, ["error", "EPERM", ""]);
    for (const [n, ...a] of calls) call(c, n, a, () => {});
    call(c, name, args, (a) => postPeer(from, ANSWER, a));
  } else if (kind === TRY) {
    const calls = message as [string, ...unknown[]][];
    const [name, ...args] = calls.pop()!;
    if (c === undefined)
      return void postPeer(from, ANSWER, ["error", "EPERM", ""]);
    for (const [n, ...a] of calls) call(c, n, a, () => {});
    tryCall(from, c, name, args);
  } else if (kind === TELL) {
    if (c !== undefined)
      for (const [n, ...a] of message as [string, ...unknown[]][])
        call(c, n, a, () => {});
  } else if (kind === REQUEST) {
    const [id, name, ...args] = message as [number, string, ...unknown[]];
    if (c === undefined)
      return void postPeer(from, RESPONSE, [id, "error", "EPERM", ""]);
    call(c, name, args, (a) => postPeer(from, RESPONSE, [id, ...a]));
  }
}
