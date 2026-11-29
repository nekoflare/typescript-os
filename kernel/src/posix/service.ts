// The desktop's side of the POSIX agent (agent.ts): terminals for the
// windows that show them, and the network (netservice.ts).
import { initramfs, print } from "jsos:intrinsics";
import { powerOff, reboot } from "../hw/power";
import { NetService } from "./netservice";
import type { FromPosix, ToPosix } from "./protocol";

export type Session = {
  input(data: Uint8Array): void;
  resize(rows: number, cols: number): void;
  /** The output handed over was dealt with. */
  ack(bytes: number): void;
  close(): void;
};
export type Events = { onOutput(data: Uint8Array): void; onExit(message: string): void };

let worker: Worker | null = null;
let nextId = 1;
const sessions = new Map<number, Events>();

/** Whether the system was started with a userland to run. */
export function hasUserland(): boolean {
  return initramfs() !== undefined;
}

function start(): Worker {
  if (worker !== null) return worker;
  const w = new Worker(new URL("./agent.ts", import.meta.url));
  worker = w;
  const net = new NetService((m) => w.postMessage(m));
  w.onmessage = (e: MessageEvent<FromPosix>) => {
    const m = e.data;
    if (m.type === "log") print(`posix: ${m.line}`);
    else if (m.type === "shutdown") m.restart ? reboot() : powerOff();
    else if (m.type === "output") sessions.get(m.id)?.onOutput(m.data);
    else if (m.type === "exit") sessions.get(m.id)?.onExit(m.message);
    else net.receive(m);
  };
  w.onerror = (e) => {
    print(`posix: ${e.message}`);
    e.preventDefault();
    net.stop();
    for (const s of sessions.values()) s.onExit(`the POSIX kernel failed: ${e.message}`);
  };
  return w;
}

/** Runs a program on a new terminal. */
export function openSession(rows: number, cols: number, path: string, args: string[], events: Events): Session {
  const w = start();
  const id = nextId++;
  const post = (m: ToPosix): void => w.postMessage(m);
  sessions.set(id, events);
  post({ type: "open", id, rows, cols, path, args, cwd: "/root" });
  return {
    input: (data) => post({ type: "input", id, data }),
    resize: (r, c) => post({ type: "resize", id, rows: r, cols: c }),
    ack: (bytes) => post({ type: "ack", id, bytes }),
    close: () => {
      sessions.delete(id);
      post({ type: "close", id });
    },
  };
}
