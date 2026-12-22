// A WebSocket's client side (RFC 6455), on an HTTP/1.1 connection that was
// upgraded (http.ts): the handshake, and messages over it, text or binary,
// both ways. No extensions (no compression). Pings are answered; what the
// server says is held to the protocol, and how long a message it can send
// is bounded.
import { sha1 } from "@noble/hashes/legacy.js";
import type { Header, HttpResponse, Stream } from "./http";

/** The longest message taken (bytes). */
const MESSAGE_MAX = 16 << 20;
/** How long the server has to say goodbye (ms). */
const CLOSING = 5000;
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const TEXT = 1;
const BINARY = 2;
const CLOSE = 8;
const PING = 9;
const PONG = 10;

export class WebSocketError extends Error {}

export type Heard = {
  message(data: string | Uint8Array): void;
  /** It's over, once: `clean` if both said so. */
  closed(code: number, reason: string, clean: boolean): void;
};

const base64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));

export class WebSocketClient {
  private closing = false;
  private over = false;
  /** What the server closed it with, or was told. */
  private said: { code: number; reason: string } | null = null;
  private constructor(
    private readonly sock: Stream,
    readonly protocol: string,
    private readonly heard: Heard,
    private readonly later: (f: () => void, ms: number) => unknown,
  ) {}

  /**
   * Opens one: `ask` makes the request, with the headers it's given and its
   * own. What comes is told `heard` from when this has resolved.
   */
  static async connect(
    ask: (headers: Header[]) => Promise<HttpResponse>,
    protocols: string[],
    heard: Heard,
    later: (f: () => void, ms: number) => unknown,
  ): Promise<WebSocketClient> {
    const key = base64(crypto.getRandomValues(new Uint8Array(16)));
    const res = await ask([
      ["Connection", "Upgrade"],
      ["Upgrade", "websocket"],
      ["Sec-WebSocket-Version", "13"],
      ["Sec-WebSocket-Key", key],
      ...(protocols.length > 0
        ? [["Sec-WebSocket-Protocol", protocols.join(", ")] as Header]
        : []),
    ]);
    const no = (why: string): never => {
      res.close();
      throw new WebSocketError(why);
    };
    const sock = res.upgraded;
    if (res.status !== 101 || sock === null)
      return no(`Unexpected response code: ${res.status}`);
    const upgrade = res.header("upgrade")?.toLowerCase();
    const connection = (res.header("connection") ?? "").toLowerCase();
    if (
      upgrade !== "websocket" ||
      !connection.split(",").some((t) => t.trim() === "upgrade")
    )
      return no("The server didn't upgrade the connection");
    if (
      res.header("sec-websocket-accept") !==
      base64(sha1(new TextEncoder().encode(key + GUID)))
    )
      return no("Incorrect 'Sec-WebSocket-Accept' header value");
    if (res.header("sec-websocket-extensions"))
      return no("The server uses an extension nobody asked for");
    const protocol = res.header("sec-websocket-protocol") ?? "";
    if (protocol !== "" && !protocols.includes(protocol))
      return no("The server chose a protocol nobody asked for");
    const ws = new WebSocketClient(sock, protocol, heard, later);
    void Promise.resolve().then(() => ws.run());
    return ws;
  }

  /** Sends a message; resolves once it's on its way. */
  async send(data: string | Uint8Array): Promise<void> {
    if (this.closing || this.over) return;
    await (typeof data === "string"
      ? this.write(TEXT, new TextEncoder().encode(data))
      : this.write(BINARY, data));
  }

  close(code: number | null = null, reason = ""): void {
    if (this.closing || this.over) return;
    this.closing = true;
    const text = new TextEncoder().encode(reason);
    const b = new Uint8Array(code === null ? 0 : 2 + text.length);
    if (code !== null) {
      b[0] = code >> 8;
      b[1] = code & 255;
      b.set(text, 2);
    }
    this.write(CLOSE, b).catch(() => {});
    this.later(() => this.end(), CLOSING);
  }

  /** Drops it, with nothing said. */
  abort(): void {
    this.end();
  }

  private end(): void {
    if (this.over) return;
    this.over = true;
    this.sock.abort("WebSocket closed");
    const s = this.said;
    this.heard.closed(s?.code ?? 1006, s?.reason ?? "", s !== null);
  }

  private async write(op: number, data: Uint8Array): Promise<void> {
    const n = data.length;
    const wide = n < 126 ? 0 : n < 65536 ? 2 : 8;
    const b = new Uint8Array(6 + wide + n);
    const v = new DataView(b.buffer);
    b[0] = 0x80 | op;
    b[1] = 0x80 | (wide === 0 ? n : wide === 2 ? 126 : 127);
    if (wide === 2) v.setUint16(2, n);
    else if (wide === 8) {
      v.setUint32(2, Math.floor(n / 2 ** 32));
      v.setUint32(6, n >>> 0);
    }
    const mask = crypto.getRandomValues(b.subarray(2 + wide, 6 + wide));
    const at = 6 + wide;
    for (let i = 0; i < n; i++) b[at + i] = data[i] ^ mask[i & 3];
    try {
      await this.sock.write(b);
    } catch (e) {
      this.end();
      throw e;
    }
  }

  /** Breaks it off: the server did what it isn't to. */
  private fail(code: number, why: string): never {
    this.closing = true;
    void this.write(CLOSE, new Uint8Array([code >> 8, code & 255])).catch(
      () => {},
    );
    throw new WebSocketError(why);
  }

  private async run(): Promise<void> {
    try {
      await this.read();
    } catch {
      // (Lost, or broken off: closed without a goodbye.)
    }
    this.end();
  }

  private async read(): Promise<void> {
    let buf: Uint8Array = new Uint8Array(0);
    let pos = 0;
    /** The next `n` bytes (null: the connection ended). */
    const take = async (n: number): Promise<Uint8Array | null> => {
      if (buf.length - pos < n) {
        const parts = [buf.subarray(pos)];
        let have = parts[0].length;
        while (have < n) {
          const b = await this.sock.read();
          if (b === null) return null;
          parts.push(b);
          have += b.length;
        }
        buf = new Uint8Array(have);
        pos = 0;
        let at = 0;
        for (const p of parts) {
          buf.set(p, at);
          at += p.length;
        }
      }
      pos += n;
      return buf.subarray(pos - n, pos);
    };
    let first = 0;
    let parts: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const h = await take(2);
      if (h === null) return;
      const [b0, b1] = h;
      const op = b0 & 15;
      const fin = (b0 & 0x80) !== 0;
      if ((b0 & 0x70) !== 0) this.fail(1002, "Reserved bits are set");
      if ((b1 & 0x80) !== 0) this.fail(1002, "A server's frame is masked");
      let n = b1 & 127;
      if (op >= 8 && (!fin || n > 125)) this.fail(1002, "A bad control frame");
      if (n >= 126) {
        const l = await take(n === 126 ? 2 : 8);
        if (l === null) return;
        n = l.reduce((a, b) => a * 256 + b, 0);
      }
      if (size + n > MESSAGE_MAX) this.fail(1009, "Too long a message");
      const got = await take(n);
      if (got === null) return;
      if (this.over) return;
      if (op === PING) {
        if (!this.closing) void this.write(PONG, got.slice()).catch(() => {});
        continue;
      }
      if (op === PONG) continue;
      if (op === CLOSE) {
        if (n === 1) this.fail(1002, "A bad close frame");
        this.said =
          n === 0
            ? { code: 1005, reason: "" }
            : {
                code: got[0] * 256 + got[1],
                reason: new TextDecoder().decode(got.subarray(2)),
              };
        // (What it said, back.)
        if (!this.closing) {
          this.closing = true;
          await this.write(CLOSE, got.slice(0, 2)).catch(() => {});
        }
        return;
      }
      if (
        op === 0 ? first === 0 : first !== 0 || (op !== TEXT && op !== BINARY)
      )
        this.fail(1002, "A frame out of place");
      if (op !== 0) first = op;
      parts.push(got.slice());
      size += n;
      if (!fin) continue;
      let whole = parts[0];
      if (parts.length > 1) {
        whole = new Uint8Array(size);
        let at = 0;
        for (const p of parts) {
          whole.set(p, at);
          at += p.length;
        }
      }
      const text = first === TEXT;
      first = size = 0;
      parts = [];
      // (Nothing more is heard once it's been closed here.)
      if (this.closing) continue;
      if (!text) this.heard.message(whole);
      else {
        let s = "";
        try {
          s = new TextDecoder("utf-8", { fatal: true }).decode(whole);
        } catch {
          this.fail(1007, "Text that isn't UTF-8");
        }
        this.heard.message(s);
      }
    }
  }
}
