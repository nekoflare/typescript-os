// The desktop's side of the filesystem: starts its agent, and says who may ask it.
import { print } from "jsos:intrinsics";
import { Worker } from "../globals";
import { connect } from "./client";

export type FileMemory = { lo: number; hi: number; bytes: number };

let memory: Promise<FileMemory | null> | null = null;

/** Starts it: the block of memory files are kept in (null: there's none), once they are. */
export function startFilesystem(): Promise<FileMemory | null> {
  if (memory !== null) return memory;
  const w = new Worker(new URL("./agent.ts", import.meta.url), { name: "filesystem", service: true });
  connect(w.agent);
  memory = new Promise((resolve) => {
    w.onmessage = (e: MessageEvent<FileMemory | null>) => resolve(e.data);
  });
  w.onerror = (e) => {
    print(`filesystem: ${e.message}`);
    e.preventDefault();
  };
  return memory;
}
