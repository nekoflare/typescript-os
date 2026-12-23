// The desktop's side of the filesystem: starts its agent, and says who may ask it.
import { print } from "jsos:intrinsics";
import { serveDisks } from "@/block/serve";
import { deserialize } from "@/clone";
import { Worker, onPeer, postPeer } from "@/globals";
import { ENETUNREACH } from "@/posix/errno";
import type { FromNet, ToNet } from "@/posix/protocol";
import { connect } from "./client";
import { BOOT, NET, NET_NEWS } from "./protocol";
import type { FileMemory, Started } from "./protocol";

export type { FileMemory };

/** What filesystems on the network reach it by (posix/netservice.ts). */
type Net = { receive(m: ToNet): void };
let makeNet: ((post: (m: FromNet) => void) => Net) | null = null;
/**
 * The network is there from now on, for filesystems on it: `make` gives what
 * they ask, and it answers with `post`. (The filesystem comes first: the
 * network stack may be read from it.)
 */
export function serveNetwork(make: (post: (m: FromNet) => void) => Net): void {
  makeNet = make;
}

let memory: Promise<FileMemory | null> | null = null;
let userland = false;
/** Why the root can't be used, or null; once that's known. */
let settle!: (why: string | null) => void;
const settled = new Promise<string | null>((resolve) => (settle = resolve));

/**
 * Starts it, the root being on what `root` says (null: in memory): the block of memory
 * files and programs are kept in, once they are (null: there's none, nor programs).
 */
export function startFilesystem(
  root: string | null = null,
): Promise<FileMemory | null> {
  if (memory !== null) return memory;
  const w = new Worker(new URL("./agent.ts", import.meta.url), {
    name: "filesystem",
    service: true,
  });
  connect(w.agent);
  memory = new Promise((resolve) => {
    w.onmessage = (e: MessageEvent<Started>) => {
      const { memory: block, why } = e.data;
      userland = block !== null;
      settle(why);
      resolve(block);
    };
  });
  w.onerror = (e) => {
    print(`filesystem: ${e.message}`);
    settle(`the filesystem failed: ${e.message}`);
    e.preventDefault();
  };
  // Filesystems on the network reach it through ours.
  let net: Net | null = null;
  const post = (m: FromNet): void => void postPeer(w.agent, NET_NEWS, m);
  onPeer((from, kind, data) => {
    if (from !== w.agent || kind !== NET) return;
    const m = deserialize(data) as ToNet;
    net ??= makeNet?.(post) ?? null;
    if (net !== null) net.receive(m);
    else if (m.type === "tcp-connect")
      post({ type: "tcp-gone", id: m.id, errno: ENETUNREACH });
  });
  // (It knows of the disks there are before it looks for its root.)
  serveDisks();
  postPeer(w.agent, BOOT, root);
  return memory;
}
/** Whether there are programs to run: the root has a userland. */
export const hasUserland = (): boolean => userland;
/** Once the filesystem has started, or failed to: why there's no root on a disk (null: there is). */
export const rootSettled = (): Promise<string | null> => settled;
