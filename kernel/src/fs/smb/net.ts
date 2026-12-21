// TCP for the filesystem's agent: the network stack is agent 0's, which keeps our
// connections for us (posix/netservice.ts, as it does the POSIX kernel's) and says what
// happens to them by messages (NET and NET_NEWS). Each is a Stream, for smb/client.ts.
import { deserialize } from "@/clone";
import { onPeer, postPeer } from "@/globals";
import type { Stream } from "@/net/smb/client";
import * as E from "@/posix/errno";
import { TCP_WINDOW } from "@/posix/protocol";
import type { FromNet, ToNet } from "@/posix/protocol";
import { NET, NET_NEWS } from "@/fs/protocol";

const OWNER = 0;
const CHUNK = 16384;

/** A connection: what's to be sent that there's no room for yet, and how much is on its way. */
class Connection implements Stream {
  receive: (data: Uint8Array) => void = () => {};
  closed: (why: string) => void = () => {};
  private queue: Uint8Array[] = [];
  private inFlight = 0;
  private over = false;
  opened: ((ok: boolean, why: string) => void) | null = null;

  constructor(readonly id: number) {}

  write(data: Uint8Array): void {
    if (this.over) return;
    this.queue.push(data);
    this.pump();
  }
  pump(): void {
    while (this.queue.length > 0 && this.inFlight < TCP_WINDOW) {
      const head = this.queue[0];
      const n = Math.min(head.length, CHUNK, TCP_WINDOW - this.inFlight);
      const piece = head.slice(0, n);
      if (n === head.length) this.queue.shift();
      else this.queue[0] = head.subarray(n);
      this.inFlight += n;
      post({ type: "tcp-send", id: this.id, data: piece });
    }
  }
  close(): void {
    if (this.over) return;
    this.over = true;
    connections.delete(this.id);
    post({ type: "tcp-abort", id: this.id });
  }

  news(m: FromNet): void {
    switch (m.type) {
      case "tcp-open":
        this.opened?.(true, "");
        this.opened = null;
        return;
      case "tcp-data":
        post({ type: "tcp-taken", id: this.id, bytes: m.data.length });
        return this.receive(m.data);
      case "tcp-sent":
        this.inFlight -= m.bytes;
        return this.pump();
      case "tcp-eof":
        return this.end("The server closed the connection");
      case "tcp-gone":
        return this.end(
          m.errno === 0 ? "The server closed the connection" : why(m.errno),
        );
    }
  }
  private end(reason: string): void {
    if (this.opened !== null) {
      this.opened(false, reason);
      this.opened = null;
    }
    if (this.over) return;
    this.over = true;
    connections.delete(this.id);
    post({ type: "tcp-close", id: this.id });
    this.closed(reason);
  }
}

/** POSIX's numbers (posix/abi.ts's), as the stack says them, in words. */
function why(errno: number): string {
  switch (errno) {
    case E.ECONNREFUSED:
      return "The server refused the connection";
    case E.ETIMEDOUT:
      return "The server didn't answer";
    case E.EHOSTUNREACH:
    case E.ENETUNREACH:
      return "The server can't be reached";
    case E.ECONNRESET:
      return "The server reset the connection";
    default:
      return `The connection failed (${errno})`;
  }
}

const connections = new Map<number, Connection>();
/** Even: ours (the stack's peers' are odd). */
let nextId = 2;
let listening = false;

function post(m: ToNet): void {
  postPeer(OWNER, NET, m);
}

/** Opens a connection to that port of that address. */
export function connect(ip: number, port: number): Promise<Stream> {
  if (!listening) {
    listening = true;
    onPeer((from, kind, data) => {
      if (from !== OWNER || kind !== NET_NEWS) return;
      const m = deserialize(data) as FromNet;
      if ("id" in m) connections.get(m.id)?.news(m);
    });
  }
  const id = nextId;
  nextId += 2;
  const c = new Connection(id);
  connections.set(id, c);
  return new Promise((resolve, reject) => {
    c.opened = (ok, reason) => (ok ? resolve(c) : reject(new Error(reason)));
    post({ type: "tcp-connect", id, ip, port, localIp: null, localPort: 0 });
  });
}
