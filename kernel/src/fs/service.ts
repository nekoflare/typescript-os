// The desktop's side of the filesystem: starts its agent, and says who may ask it.
import { print } from "jsos:intrinsics";
import { serveDisks } from "@/block/serve";
import { deserialize } from "@/clone";
import { Worker, onPeer, postPeer } from "@/globals";
import { NetService } from "@/posix/netservice";
import type { ToNet } from "@/posix/protocol";
import { connect } from "./client";
import { BOOT, NET, NET_NEWS } from "./protocol";

export type FileMemory = { lo: number; hi: number; bytes: number };

let memory: Promise<FileMemory | null> | null = null;
let userland = false;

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
    w.onmessage = (e: MessageEvent<FileMemory | null>) => {
      userland = e.data !== null;
      resolve(e.data);
    };
  });
  w.onerror = (e) => {
    print(`filesystem: ${e.message}`);
    e.preventDefault();
  };
  // Filesystems on the network reach it through ours.
  let net: NetService | null = null;
  onPeer((from, kind, data) => {
    if (from !== w.agent || kind !== NET) return;
    net ??= new NetService((m) => void postPeer(w.agent, NET_NEWS, m));
    net.receive(deserialize(data) as ToNet);
  });
  // (It knows of the disks there are before it looks for its root.)
  serveDisks();
  postPeer(w.agent, BOOT, root);
  return memory;
}
/** Whether there are programs to run: the root has a userland. */
export const hasUserland = (): boolean => userland;
