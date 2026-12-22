// WebSocket, for a page and its workers. IE makes the connection, over the
// system's stack (../html/scripts), and says what comes of it; a worker's
// goes through its page's world (./workers).
import {
  Event,
  EventTarget,
  MessageEvent,
  CloseEvent,
  addHandlers,
  dispatch,
} from "./events";
import type { ToBrowser, ToWorld } from "./protocol";

type Heard = Extract<ToWorld, { t: "ws" }>;
type Say = Extract<ToBrowser, { t: "ws" | "wsSend" | "wsClose" }>;

// (The engine's own, whatever a script puts in their place.)
const { TextEncoder, URL, Blob } = globalThis;

let say: (m: Say) => void = () => {};
let base = (): string => "about:blank";
export function setSockets(s: (m: Say) => void, b: () => string): void {
  say = s;
  base = b;
}

let nextId = 1;
const open = new Map<number, (m: Heard) => void>();
export function socketHeard(m: Heard): void {
  const f = open.get(m.id);
  if (m.event === "close") open.delete(m.id);
  f?.(m);
}

/** A worker's sockets, for the page's world: what it says, passed on with numbers of the page's. */
export function relay(back: (m: Heard) => void): {
  say(m: Say): void;
  end(): void;
} {
  const mine = new Map<number, number>();
  return {
    say(m) {
      if (m.t === "ws") {
        const id = nextId++;
        mine.set(m.id, id);
        open.set(id, (x) => {
          if (x.event === "close") mine.delete(m.id);
          back({ ...x, id: m.id });
        });
        return say({ ...m, id });
      }
      const id = mine.get(m.id);
      if (id !== undefined) say({ ...m, id });
    },
    end() {
      for (const id of mine.values()) {
        open.delete(id);
        say({ t: "wsClose", id, code: null, reason: "", now: true });
      }
      mine.clear();
    },
  };
}

const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

export class WebSocket extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  readyState = 0;
  bufferedAmount = 0;
  protocol = "";
  extensions = "";
  binaryType = "blob";
  readonly url: string;
  private readonly id = nextId++;

  constructor(url: unknown, protocols: string | string[] = []) {
    super();
    const bad = (why: string) => new DOMException(why, "SyntaxError");
    let u: URL;
    try {
      u = new URL(String(url), base());
    } catch {
      throw bad(`The URL '${url}' is invalid.`);
    }
    if (u.protocol === "http:") u.protocol = "ws:";
    if (u.protocol === "https:") u.protocol = "wss:";
    if (u.protocol !== "ws:" && u.protocol !== "wss:")
      throw bad(
        `The URL's scheme must be either 'http', 'https', 'ws', or 'wss'.`,
      );
    if (u.hash !== "") throw bad("The URL contains a fragment identifier.");
    const l = [protocols].flat().map(String);
    if (l.some((p) => !TOKEN.test(p)) || new Set(l).size !== l.length)
      throw bad("The subprotocols are invalid or duplicated.");
    this.url = u.href;
    open.set(this.id, (m) => this.heard(m));
    say({ t: "ws", id: this.id, url: u.href, protocols: l });
  }

  send(data: unknown): void {
    if (this.readyState === 0)
      throw new DOMException("Still in CONNECTING state.", "InvalidStateError");
    if (data instanceof Blob) {
      // (In its turn, near enough: what's sent while it's read goes first.)
      void data
        .arrayBuffer()
        .then((b) => this.give(new Uint8Array(b as ArrayBuffer)));
      return;
    }
    if (data instanceof ArrayBuffer) this.give(new Uint8Array(data).slice());
    else if (ArrayBuffer.isView(data))
      this.give(
        new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice(),
      );
    else this.give(String(data));
  }
  private give(data: string | Uint8Array): void {
    this.bufferedAmount +=
      typeof data === "string"
        ? new TextEncoder().encode(data).length
        : data.length;
    if (this.readyState === 1) say({ t: "wsSend", id: this.id, data });
  }

  close(code?: number, reason: unknown = ""): void {
    if (code !== undefined && code !== 1000 && !(code >= 3000 && code <= 4999))
      throw new DOMException(
        `The close code must be either 1000, or between 3000 and 4999. ${code} is neither.`,
        "InvalidAccessError",
      );
    const why = String(reason);
    if (new TextEncoder().encode(why).length > 123)
      throw new DOMException(
        "The close reason must not be greater than 123 UTF-8 bytes.",
        "SyntaxError",
      );
    if (this.readyState >= 2) return;
    this.readyState = 2;
    say({
      t: "wsClose",
      id: this.id,
      code: code ?? (why === "" ? null : 1000),
      reason: why,
      now: false,
    });
  }

  private heard(m: Heard): void {
    switch (m.event) {
      case "open":
        if (this.readyState !== 0) return;
        this.readyState = 1;
        this.protocol = m.protocol;
        return void dispatch(this, new Event("open"));
      case "sent":
        this.bufferedAmount = Math.max(0, this.bufferedAmount - m.bytes);
        return;
      case "message": {
        if (this.readyState !== 1) return;
        const d = m.data;
        const data =
          typeof d === "string"
            ? d
            : this.binaryType === "arraybuffer"
              ? d.slice().buffer
              : new Blob([d as BlobPart]);
        const origin = new URL(this.url).origin;
        return void dispatch(
          this,
          new MessageEvent("message", { data, origin } as object),
        );
      }
      case "close":
        this.readyState = 3;
        if (!m.clean) dispatch(this, new Event("error"));
        dispatch(
          this,
          new CloseEvent("close", {
            code: m.code,
            reason: m.reason,
            wasClean: m.clean,
          } as object),
        );
    }
  }
}
for (const [k, value] of [
  ["CONNECTING", 0],
  ["OPEN", 1],
  ["CLOSING", 2],
  ["CLOSED", 3],
] as const)
  Object.defineProperty(WebSocket.prototype, k, { value, enumerable: true });
addHandlers(WebSocket.prototype, ["open", "message", "error", "close"]);
