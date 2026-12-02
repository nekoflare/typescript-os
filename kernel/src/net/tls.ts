// A TLS 1.3 client (RFC 8446), over any byte stream (a TcpSocket), with
// noble's primitives (npm, pure JS) and micro-rsa-dsa-dh's RSA:
//
//   - cipher suites: TLS_AES_128_GCM_SHA256, TLS_AES_256_GCM_SHA384,
//     TLS_CHACHA20_POLY1305_SHA256;
//   - key exchange: X25519 offered first, P-256 and P-384 when the server
//     asks for them by a HelloRetryRequest (its cookie echoed);
//   - the server's CertificateVerify: ECDSA (P-256, P-384), RSA-PSS
//     (SHA-256/384/512) and Ed25519 by the leaf certificate's key;
//   - SNI, ALPN, middlebox compatibility mode (a session id and a
//     change_cipher_spec), alerts, close_notify, post-handshake KeyUpdate
//     (NewSessionTickets are read and dropped: no resumption, no 0-RTT);
//   - a CertificateRequest gets an empty Certificate (no client certificates).
//
// The certificate chain itself is the caller's to judge (`verify`): this
// only proves the server holds the leaf's key. TLS 1.2 isn't spoken.
//
//   const tls = await TlsSocket.connect(await TcpSocket.connect(ip, 443), { serverName: "example.com", verify });
//   await tls.write("GET / HTTP/1.1\r\n..."); for await (const b of tls) ...; tls.close();
import { sha256, sha384, sha512 } from "@noble/hashes/sha2.js";
import { hmac } from "@noble/hashes/hmac.js";
import type { CHash } from "@noble/hashes/utils.js";
import { expand, extract } from "@noble/hashes/hkdf.js";
import { gcm } from "@noble/ciphers/aes.js";
import { chacha20poly1305 } from "@noble/ciphers/chacha.js";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { p256, p384 } from "@noble/curves/nist.js";
import * as rsa from "micro-rsa-dsa-dh/rsa.js";
import { certificateKey } from "./der";
import type { PublicKey } from "./der";

/** What TLS runs over: TcpSocket is one. */
export interface Transport {
  read(): Promise<Uint8Array | null>;
  write(data: Uint8Array): Promise<void>;
  close(): void;
  abort(reason?: string): void;
}

/** A TLS failure: `alert` is the alert sent or received, `received` says which. */
export class TlsError extends Error {
  constructor(
    message: string,
    readonly alert: number = ALERT.internal_error,
    readonly received = false,
  ) {
    super(message);
  }
}

export const ALERT = {
  close_notify: 0,
  unexpected_message: 10,
  bad_record_mac: 20,
  record_overflow: 22,
  handshake_failure: 40,
  bad_certificate: 42,
  unsupported_certificate: 43,
  certificate_revoked: 44,
  certificate_expired: 45,
  certificate_unknown: 46,
  illegal_parameter: 47,
  unknown_ca: 48,
  access_denied: 49,
  decode_error: 50,
  decrypt_error: 51,
  protocol_version: 70,
  insufficient_security: 71,
  internal_error: 80,
  inappropriate_fallback: 86,
  user_canceled: 90,
  missing_extension: 109,
  unsupported_extension: 110,
  unrecognized_name: 112,
  bad_certificate_status_response: 113,
  unknown_psk_identity: 115,
  certificate_required: 116,
  no_application_protocol: 120,
} as const;

function alertName(n: number): string {
  for (const [k, v] of Object.entries(ALERT)) if (v === n) return k;
  return `alert ${n}`;
}

const fail = (alert: number, message: string): never => {
  throw new TlsError(message, alert);
};

export type TlsOptions = {
  /** The host name: sent as SNI (unless it's an IP address) and handed to `verify`. */
  serverName: string;
  /** Protocols to offer by ALPN ("http/1.1"); none: no ALPN. */
  alpn?: string[];
  /**
   * Judges the server's certificates (DER, the leaf first) for `serverName`:
   * throws a TlsError (bad_certificate, unknown_ca, ...) to refuse them.
   * Called once the server has proved it holds the leaf's key.
   */
  verify: (chain: Uint8Array[], serverName: string) => void;
  /** Random bytes (tests make them fixed); crypto.getRandomValues otherwise. */
  random?: (n: number) => Uint8Array;
  /** What happens, as curl -v says it. */
  trace?: (text: string) => void;
};

// Content types.
const CHANGE_CIPHER_SPEC = 20,
  ALERT_RECORD = 21,
  HANDSHAKE = 22,
  APPLICATION_DATA = 23;
// Handshake types.
const CLIENT_HELLO = 1,
  SERVER_HELLO = 2,
  NEW_SESSION_TICKET = 4,
  ENCRYPTED_EXTENSIONS = 8,
  CERTIFICATE = 11,
  CERTIFICATE_REQUEST = 13,
  CERTIFICATE_VERIFY = 15,
  FINISHED = 20,
  KEY_UPDATE = 24,
  MESSAGE_HASH = 254;
// Extensions.
const SERVER_NAME = 0,
  SUPPORTED_GROUPS = 10,
  SIGNATURE_ALGORITHMS = 13,
  ALPN = 16,
  COOKIE = 44,
  SUPPORTED_VERSIONS = 43,
  KEY_SHARE = 51;

/** The longest handshake message (certificate chains are a few KiB), and the records with nothing for the caller between two that have. */
const MESSAGE_MAX = 1 << 16;
const IDLE_RECORDS = 32;

type Hash = CHash;
type Aead = (
  key: Uint8Array,
  nonce: Uint8Array,
  aad: Uint8Array,
) => { encrypt(b: Uint8Array): Uint8Array; decrypt(b: Uint8Array): Uint8Array };
type Suite = {
  id: number;
  name: string;
  hash: Hash;
  keyLen: number;
  aead: Aead;
};

const SUITES: Suite[] = [
  {
    id: 0x1301,
    name: "TLS_AES_128_GCM_SHA256",
    hash: sha256 as Hash,
    keyLen: 16,
    aead: gcm as Aead,
  },
  {
    id: 0x1302,
    name: "TLS_AES_256_GCM_SHA384",
    hash: sha384 as Hash,
    keyLen: 32,
    aead: gcm as Aead,
  },
  {
    id: 0x1303,
    name: "TLS_CHACHA20_POLY1305_SHA256",
    hash: sha256 as Hash,
    keyLen: 32,
    aead: chacha20poly1305 as Aead,
  },
];

type Group = {
  id: number;
  name: string;
  keyShare(random: (n: number) => Uint8Array): {
    pub: Uint8Array;
    shared(peer: Uint8Array): Uint8Array;
  };
};

const GROUPS: Group[] = [
  {
    id: 0x001d,
    name: "x25519",
    keyShare(random) {
      const sk = random(32);
      return {
        pub: x25519.getPublicKey(sk),
        shared: (peer) => x25519.getSharedSecret(sk, peer),
      };
    },
  },
  {
    id: 0x0017,
    name: "secp256r1",
    keyShare(random) {
      const sk = p256.utils.randomSecretKey(random(48));
      return {
        pub: p256.getPublicKey(sk, false),
        shared: (peer) => p256.getSharedSecret(sk, peer, true).subarray(1),
      };
    },
  },
  {
    id: 0x0018,
    name: "secp384r1",
    keyShare(random) {
      const sk = p384.utils.randomSecretKey(random(72));
      return {
        pub: p384.getPublicKey(sk, false),
        shared: (peer) => p384.getSharedSecret(sk, peer, true).subarray(1),
      };
    },
  },
];

/** CertificateVerify's schemes, by the key that makes them. */
const SIGNATURES: Record<
  number,
  {
    name: string;
    verify(key: PublicKey, msg: Uint8Array, sig: Uint8Array): boolean;
  }
> = {
  0x0403: {
    name: "ecdsa_secp256r1_sha256",
    verify: (k, m, s) =>
      k.kind === "ec" &&
      k.curve === "P-256" &&
      p256.verify(s, m, k.point, { format: "der", lowS: false }),
  },
  0x0503: {
    name: "ecdsa_secp384r1_sha384",
    verify: (k, m, s) =>
      k.kind === "ec" &&
      k.curve === "P-384" &&
      p384.verify(s, m, k.point, { format: "der", lowS: false }),
  },
  0x0804: {
    name: "rsa_pss_rsae_sha256",
    verify: (k, m, s) =>
      k.kind === "rsa" &&
      rsa.PSS(sha256, rsa.mgf1(sha256), 32).verify({ n: k.n, e: k.e }, m, s),
  },
  0x0805: {
    name: "rsa_pss_rsae_sha384",
    verify: (k, m, s) =>
      k.kind === "rsa" &&
      rsa.PSS(sha384, rsa.mgf1(sha384), 48).verify({ n: k.n, e: k.e }, m, s),
  },
  0x0806: {
    name: "rsa_pss_rsae_sha512",
    verify: (k, m, s) =>
      k.kind === "rsa" &&
      rsa.PSS(sha512, rsa.mgf1(sha512), 64).verify({ n: k.n, e: k.e }, m, s),
  },
  0x0807: {
    name: "ed25519",
    verify: (k, m, s) => k.kind === "ed25519" && ed25519.verify(s, m, k.key),
  },
};
// Offered for certificates' signatures too (signature_algorithms covers
// both without signature_algorithms_cert): PKCS#1 v1.5 is only for those.
const OFFERED_SIGNATURES = [
  0x0403, 0x0503, 0x0804, 0x0805, 0x0806, 0x0807, 0x0401, 0x0501, 0x0601,
];

// The ServerHello random that makes it a HelloRetryRequest: SHA-256("HelloRetryRequest").
const HRR_RANDOM = hex(
  "cf21ad74e59a6111be1d8c021e65b891c2a211167abb8c5e079e09e2c8a8339c",
);

const utf8 = new TextEncoder();

function hex(s: string): Uint8Array {
  const b = new Uint8Array(s.length / 2);
  for (let k = 0; k < b.length; k++)
    b[k] = parseInt(s.slice(2 * k, 2 * k + 2), 16);
  return b;
}

function concat(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let k = 0; k < a.length; k++) d |= a[k] ^ b[k];
  return d === 0;
}

/** Builds a message: numbers big-endian, vectors with their length in front. */
class Out {
  private parts: number[] = [];
  u8(v: number): this {
    this.parts.push(v & 255);
    return this;
  }
  u16(v: number): this {
    return this.u8(v >> 8).u8(v);
  }
  u24(v: number): this {
    return this.u8(v >> 16)
      .u8(v >> 8)
      .u8(v);
  }
  bytes(b: Uint8Array): this {
    for (const x of b) this.parts.push(x);
    return this;
  }
  /** A vector whose length takes `size` bytes, filled by `f`. */
  vec(size: 1 | 2 | 3, f: (o: Out) => void): this {
    const inner = new Out();
    f(inner);
    const b = inner.done();
    if (size === 1) this.u8(b.length);
    else if (size === 2) this.u16(b.length);
    else this.u24(b.length);
    return this.bytes(b);
  }
  done(): Uint8Array {
    return Uint8Array.from(this.parts);
  }
}

/** Reads a message; running past its end is a decode_error. */
class In {
  private at = 0;
  constructor(private readonly b: Uint8Array) {}
  private need(n: number): void {
    if (this.at + n > this.b.length)
      fail(ALERT.decode_error, "A message ended early");
  }
  u8(): number {
    this.need(1);
    return this.b[this.at++];
  }
  u16(): number {
    return (this.u8() << 8) | this.u8();
  }
  u24(): number {
    return (this.u8() << 16) | this.u16();
  }
  bytes(n: number): Uint8Array {
    this.need(n);
    return this.b.subarray(this.at, (this.at += n));
  }
  vec(size: 1 | 2 | 3): Uint8Array {
    return this.bytes(
      size === 1 ? this.u8() : size === 2 ? this.u16() : this.u24(),
    );
  }
  get left(): number {
    return this.b.length - this.at;
  }
  end(): void {
    if (this.left !== 0)
      fail(ALERT.decode_error, "A message has bytes past its end");
  }
}

/** Extensions: type -> body; a repeated one is illegal. */
function extensions(b: Uint8Array): Map<number, Uint8Array> {
  const r = new In(b);
  const m = new Map<number, Uint8Array>();
  while (r.left > 0) {
    const t = r.u16();
    if (m.has(t)) fail(ALERT.illegal_parameter, `Extension ${t} came twice`);
    m.set(t, r.vec(2));
  }
  return m;
}

// The key schedule (RFC 8446 7.1).
function expandLabel(
  hash: Hash,
  secret: Uint8Array,
  label: string,
  context: Uint8Array,
  length: number,
): Uint8Array {
  const info = new Out()
    .u16(length)
    .vec(1, (o) => o.bytes(utf8.encode("tls13 " + label)))
    .vec(1, (o) => o.bytes(context))
    .done();
  return expand(hash, secret, info, length);
}

function deriveSecret(
  hash: Hash,
  secret: Uint8Array,
  label: string,
  transcript: Uint8Array,
): Uint8Array {
  return expandLabel(hash, secret, label, hash(transcript), hash.outputLen);
}

/** One direction's record protection: a key, an IV and the record count. */
class Protection {
  private seq = 0;
  private readonly key: Uint8Array;
  private readonly iv: Uint8Array;
  constructor(
    private readonly suite: Suite,
    readonly secret: Uint8Array,
  ) {
    this.key = expandLabel(
      suite.hash,
      secret,
      "key",
      new Uint8Array(0),
      suite.keyLen,
    );
    this.iv = expandLabel(suite.hash, secret, "iv", new Uint8Array(0), 12);
  }
  private nonce(): Uint8Array {
    const n = this.iv.slice();
    // The record number, 64-bit big-endian, XORed into the IV's end.
    let s = this.seq++;
    for (let k = 11; k >= 4 && s > 0; k--) {
      n[k] ^= s % 256;
      s = Math.floor(s / 256);
    }
    return n;
  }
  seal(type: number, data: Uint8Array): Uint8Array {
    const inner = new Uint8Array(data.length + 1);
    inner.set(data);
    inner[data.length] = type;
    const header = new Uint8Array([
      APPLICATION_DATA,
      3,
      3,
      (inner.length + 16) >> 8,
      (inner.length + 16) & 255,
    ]);
    return concat([
      header,
      this.suite.aead(this.key, this.nonce(), header).encrypt(inner),
    ]);
  }
  /** The plaintext's type and bytes, padding gone. */
  open(
    header: Uint8Array,
    body: Uint8Array,
  ): { type: number; data: Uint8Array } {
    let inner: Uint8Array;
    try {
      inner = this.suite.aead(this.key, this.nonce(), header).decrypt(body);
    } catch {
      return fail(
        ALERT.bad_record_mac,
        "A record didn't decrypt (bad_record_mac)",
      );
    }
    let end = inner.length;
    while (end > 0 && inner[end - 1] === 0) end--;
    if (end === 0)
      fail(ALERT.unexpected_message, "A record with no content type");
    if (end - 1 > 16384) fail(ALERT.record_overflow, "A record is too long");
    return { type: inner[end - 1], data: inner.subarray(0, end - 1) };
  }
  /** The next generation's protection (KeyUpdate). */
  next(): Protection {
    return new Protection(
      this.suite,
      expandLabel(
        this.suite.hash,
        this.secret,
        "traffic upd",
        new Uint8Array(0),
        this.suite.hash.outputLen,
      ),
    );
  }
}

type Message = { type: number; body: Uint8Array; raw: Uint8Array };

/** A TLS 1.3 connection's application data, once the handshake is done. */
export class TlsSocket {
  private inBuf: Uint8Array = new Uint8Array(0);
  private hsBuf: Uint8Array = new Uint8Array(0);
  private readKeys: Protection | null = null;
  private writeKeys: Protection | null = null;
  private writing: Promise<void> = Promise.resolve();
  private eof = false;
  private failed: Error | null = null;
  private closed = false;
  private seenCcs = false;
  /** Records since the last one with application data, once the handshake is over. */
  private idle = 0;
  /** Our answer to a KeyUpdate is on its way. */
  private updating = false;
  /** The handshake is over. */
  private done = false;
  /** Application data decrypted but not yet read. */
  private pending: Uint8Array[] = [];

  /** The negotiated cipher suite, key exchange group, and protocol (ALPN; null: none). */
  cipher = "";
  group = "";
  alpn: string | null = null;
  /** The server's certificates, DER, the leaf first. */
  peerCertificates: Uint8Array[] = [];

  private constructor(
    private readonly t: Transport,
    private readonly opts: TlsOptions,
  ) {}

  /** Does the handshake over `t`; rejects with a TlsError (and sends its alert). */
  static async connect(t: Transport, opts: TlsOptions): Promise<TlsSocket> {
    const s = new TlsSocket(t, opts);
    try {
      await s.handshake();
    } catch (e) {
      s.die(e);
      throw e;
    }
    return s;
  }

  private random(n: number): Uint8Array {
    if (this.opts.random) return this.opts.random(n);
    return crypto.getRandomValues(new Uint8Array(n));
  }

  private trace(text: string): void {
    this.opts.trace?.(text);
  }

  /** Fails the connection: an alert out (unless it came in), then the transport goes. */
  private die(e: unknown): void {
    if (this.failed !== null) return;
    this.failed = e instanceof Error ? e : new Error(String(e));
    if (e instanceof TlsError && !e.received) {
      this.sendRecord(ALERT_RECORD, new Uint8Array([2, e.alert]));
      void this.writing.then(
        () => this.t.close(),
        () => this.t.close(),
      );
    } else this.t.abort(this.failed.message);
  }

  // The record layer.

  /** The next record (header and body), or null at EOF. */
  private async record(): Promise<{
    header: Uint8Array;
    body: Uint8Array;
  } | null> {
    for (;;) {
      if (this.inBuf.length >= 5) {
        const len = (this.inBuf[3] << 8) | this.inBuf[4];
        if (len > 16384 + 256)
          fail(ALERT.record_overflow, "A record is too long");
        if (this.inBuf.length >= 5 + len) {
          const header = this.inBuf.slice(0, 5);
          const body = this.inBuf.slice(5, 5 + len);
          this.inBuf = this.inBuf.subarray(5 + len);
          return { header, body };
        }
      }
      const b = await this.t.read();
      if (b === null) {
        if (this.inBuf.length > 0)
          fail(ALERT.decode_error, "The connection closed in a record");
        return null;
      }
      this.inBuf = this.inBuf.length === 0 ? b : concat([this.inBuf, b]);
    }
  }

  /** The next record's content, decrypted once there are keys; alerts and the compatibility CCS are taken care of. */
  private async content(): Promise<{ type: number; data: Uint8Array } | null> {
    for (;;) {
      const r = await this.record();
      if (r === null) return null;
      const outer = r.header[0];
      let type: number, data: Uint8Array;
      if (outer === CHANGE_CIPHER_SPEC) {
        // Middlebox compatibility: one, 0x01, during the handshake.
        if (
          this.seenCcs ||
          this.cipher === "" ||
          this.done ||
          r.body.length !== 1 ||
          r.body[0] !== 1
        )
          fail(ALERT.unexpected_message, "An unexpected change_cipher_spec");
        this.seenCcs = true;
        continue;
      }
      if (this.readKeys === null) {
        if (outer !== HANDSHAKE && outer !== ALERT_RECORD)
          fail(
            ALERT.unexpected_message,
            `An unexpected record (type ${outer})`,
          );
        if (r.body.length > 16384)
          fail(ALERT.record_overflow, "A record is too long");
        type = outer;
        data = r.body;
      } else {
        if (outer !== APPLICATION_DATA)
          fail(
            ALERT.unexpected_message,
            `An unprotected record (type ${outer}) after the keys changed`,
          );
        ({ type, data } = this.readKeys.open(r.header, r.body));
      }
      if (type === ALERT_RECORD) {
        if (data.length !== 2) fail(ALERT.decode_error, "A bad alert");
        if (data[1] === ALERT.close_notify) {
          this.eof = true;
          return null;
        }
        if (data[1] === ALERT.user_canceled) {
          this.idled();
          continue;
        }
        throw new TlsError(
          `The server sent an alert: ${alertName(data[1])}`,
          data[1],
          true,
        );
      }
      if (type === HANDSHAKE && data.length === 0)
        fail(ALERT.unexpected_message, "An empty handshake record");
      return { type, data };
    }
  }

  /** A record with nothing in it for the caller: there aren't many in a row. */
  private idled(): void {
    if (++this.idle > IDLE_RECORDS)
      fail(ALERT.unexpected_message, "Too many records without data");
  }

  /** Queues a record: plaintext before there are keys, protected after. */
  private sendRecord(type: number, data: Uint8Array): void {
    const rec =
      this.writeKeys !== null
        ? this.writeKeys.seal(type, data)
        : concat([
            new Uint8Array([
              type,
              3,
              type === HANDSHAKE ? 1 : 3,
              data.length >> 8,
              data.length & 255,
            ]),
            data,
          ]);
    this.writing = this.writing.then(() => this.t.write(rec));
  }

  /** The next handshake message, across records as needed. */
  private async message(): Promise<Message> {
    for (;;) {
      if (this.hsBuf.length >= 4) {
        const len =
          (this.hsBuf[1] << 16) | (this.hsBuf[2] << 8) | this.hsBuf[3];
        if (len > MESSAGE_MAX)
          fail(ALERT.decode_error, "A handshake message is too long");
        if (this.hsBuf.length >= 4 + len) {
          const raw = this.hsBuf.slice(0, 4 + len);
          this.hsBuf = this.hsBuf.subarray(4 + len);
          return { type: raw[0], body: raw.subarray(4), raw };
        }
      }
      const c = await this.content();
      if (c === null)
        fail(ALERT.decode_error, "The connection closed in the handshake");
      if (c!.type !== HANDSHAKE)
        fail(
          ALERT.unexpected_message,
          `An unexpected record (type ${c!.type}) in the handshake`,
        );
      this.hsBuf =
        this.hsBuf.length === 0 ? c!.data : concat([this.hsBuf, c!.data]);
    }
  }

  /** Keys change only on a record's boundary: nothing may be left over from the old ones. */
  private boundary(): void {
    if (this.hsBuf.length > 0)
      fail(
        ALERT.unexpected_message,
        "A handshake message straddles a key change",
      );
  }

  private async expect(type: number, what: string): Promise<Message> {
    const m = await this.message();
    if (m.type !== type)
      fail(
        ALERT.unexpected_message,
        `Expected ${what}, got handshake message ${m.type}`,
      );
    return m;
  }

  private clientHello(
    random: Uint8Array,
    sessionId: Uint8Array,
    group: number,
    share: Uint8Array,
    cookie: Uint8Array | null,
  ): Uint8Array {
    const name = this.opts.serverName;
    const isIp = /^[0-9.]+$/.test(name) || name.includes(":");
    const body = new Out()
      .u16(0x0303)
      .bytes(random)
      .vec(1, (o) => o.bytes(sessionId))
      .vec(2, (o) => SUITES.forEach((s) => o.u16(s.id)))
      .vec(1, (o) => o.u8(0))
      .vec(2, (x) => {
        const ext = (type: number, f: (o: Out) => void) =>
          x.u16(type).vec(2, f);
        if (!isIp)
          ext(SERVER_NAME, (o) =>
            o.vec(2, (l) => l.u8(0).vec(2, (h) => h.bytes(utf8.encode(name)))),
          );
        ext(SUPPORTED_VERSIONS, (o) => o.vec(1, (l) => l.u16(0x0304)));
        ext(SUPPORTED_GROUPS, (o) =>
          o.vec(2, (l) => GROUPS.forEach((g) => l.u16(g.id))),
        );
        ext(SIGNATURE_ALGORITHMS, (o) =>
          o.vec(2, (l) => OFFERED_SIGNATURES.forEach((s) => l.u16(s))),
        );
        ext(KEY_SHARE, (o) =>
          o.vec(2, (l) => l.u16(group).vec(2, (k) => k.bytes(share))),
        );
        const alpn = this.opts.alpn ?? [];
        if (alpn.length > 0)
          ext(ALPN, (o) =>
            o.vec(2, (l) =>
              alpn.forEach((p) => l.vec(1, (q) => q.bytes(utf8.encode(p)))),
            ),
          );
        if (cookie !== null)
          ext(COOKIE, (o) => o.vec(2, (c) => c.bytes(cookie)));
      })
      .done();
    return new Out().u8(CLIENT_HELLO).u24(body.length).bytes(body).done();
  }

  private async handshake(): Promise<void> {
    const random = this.random(32);
    const sessionId = this.random(32);
    let group = GROUPS[0];
    let share = group.keyShare((n) => this.random(n));
    let ch = this.clientHello(random, sessionId, group.id, share.pub, null);
    let transcript: Uint8Array[] = [ch];
    this.sendRecord(HANDSHAKE, ch);
    // Middlebox compatibility: a change_cipher_spec after the first ClientHello.
    this.sendRecord(CHANGE_CIPHER_SPEC, new Uint8Array([1]));
    this.trace(`TLSv1.3 (OUT), TLS handshake, Client hello (1):`);

    let suite: Suite | null = null;
    let sh: Message;
    let exts: Map<number, Uint8Array>;
    for (let retried = false; ;) {
      sh = await this.expect(SERVER_HELLO, "ServerHello");
      const r = new In(sh.body);
      const version = r.u16();
      const shRandom = r.bytes(32);
      const echoed = r.vec(1);
      const suiteId = r.u16();
      const compression = r.u8();
      exts = extensions(r.vec(2));
      r.end();
      const sv = exts.get(SUPPORTED_VERSIONS);
      if (sv === undefined)
        fail(ALERT.protocol_version, "The server doesn't speak TLS 1.3");
      if (sv!.length !== 2 || ((sv![0] << 8) | sv![1]) !== 0x0304)
        fail(
          ALERT.illegal_parameter,
          "The server chose a version that wasn't offered",
        );
      if (version !== 0x0303 || compression !== 0 || !equal(echoed, sessionId))
        fail(ALERT.illegal_parameter, "A bad ServerHello");
      const chosen = SUITES.find((s) => s.id === suiteId);
      if (chosen === undefined || (suite !== null && chosen !== suite))
        fail(
          ALERT.illegal_parameter,
          `The server chose cipher suite ${suiteId}, which wasn't offered`,
        );
      suite = chosen!;
      this.cipher = suite.name;
      for (const t of exts.keys())
        if (t !== SUPPORTED_VERSIONS && t !== KEY_SHARE && t !== COOKIE)
          fail(ALERT.unsupported_extension, `ServerHello has extension ${t}`);

      if (!equal(shRandom, HRR_RANDOM)) break;
      // A HelloRetryRequest: another key share (and its cookie), once.
      if (retried) fail(ALERT.unexpected_message, "A second HelloRetryRequest");
      retried = true;
      this.trace(`TLSv1.3 (IN), TLS handshake, Hello retry request (2):`);
      const ks = exts.get(KEY_SHARE);
      if (ks === undefined || ks.length !== 2)
        fail(ALERT.illegal_parameter, "A HelloRetryRequest without a group");
      const wanted = GROUPS.find((g) => g.id === ((ks![0] << 8) | ks![1]));
      if (wanted === undefined || wanted === group)
        fail(
          ALERT.illegal_parameter,
          "A HelloRetryRequest for a group that won't do",
        );
      const cookieExt = exts.get(COOKIE);
      const cookie = cookieExt !== undefined ? new In(cookieExt).vec(2) : null;
      group = wanted!;
      share = group.keyShare((n) => this.random(n));
      const h1 = suite.hash(concat(transcript));
      transcript = [
        new Out().u8(MESSAGE_HASH).u24(h1.length).bytes(h1).done(),
        sh.raw,
      ];
      ch = this.clientHello(random, sessionId, group.id, share.pub, cookie);
      transcript.push(ch);
      this.sendRecord(HANDSHAKE, ch);
      this.trace(`TLSv1.3 (OUT), TLS handshake, Client hello (1):`);
    }
    this.trace(`TLSv1.3 (IN), TLS handshake, Server hello (2):`);
    const s = suite!;
    const hash = s.hash;
    const ks = new In(
      exts!.get(KEY_SHARE) ??
        fail(ALERT.missing_extension, "ServerHello has no key_share"),
    );
    if (ks.u16() !== group.id)
      fail(
        ALERT.illegal_parameter,
        "The server's key share is for another group",
      );
    const peer = ks.vec(2);
    ks.end();
    let shared: Uint8Array;
    try {
      shared = share.shared(peer);
    } catch {
      return fail(ALERT.illegal_parameter, "The server's key share is no good");
    }
    if (shared.every((b) => b === 0))
      fail(ALERT.illegal_parameter, "The server's key share is no good");
    this.group = group.name;
    transcript.push(sh!.raw);

    const zeros = new Uint8Array(hash.outputLen);
    const early = extract(hash, zeros, new Uint8Array(0));
    const hs = extract(
      hash,
      shared,
      deriveSecret(hash, early, "derived", new Uint8Array(0)),
    );
    const chsh = concat(transcript);
    const clientHs = deriveSecret(hash, hs, "c hs traffic", chsh);
    const serverHs = deriveSecret(hash, hs, "s hs traffic", chsh);
    const master = extract(
      hash,
      zeros,
      deriveSecret(hash, hs, "derived", new Uint8Array(0)),
    );
    this.boundary();
    this.readKeys = new Protection(s, serverHs);
    // Alerts from here on go under the handshake keys too.
    this.writeKeys = new Protection(s, clientHs);

    const ee = await this.expect(ENCRYPTED_EXTENSIONS, "EncryptedExtensions");
    transcript.push(ee.raw);
    const eeR = new In(ee.body);
    const eeExts = extensions(eeR.vec(2));
    eeR.end();
    const alpn = eeExts.get(ALPN);
    if (alpn !== undefined) {
      const list = new In(new In(alpn).vec(2));
      const p = new TextDecoder().decode(list.vec(1));
      list.end();
      if (!(this.opts.alpn ?? []).includes(p))
        fail(
          ALERT.illegal_parameter,
          `The server chose protocol ${p}, which wasn't offered`,
        );
      this.alpn = p;
    }
    this.trace(`TLSv1.3 (IN), TLS handshake, Encrypted Extensions (8):`);

    let m = await this.message();
    let certRequest: Uint8Array | null = null;
    if (m.type === CERTIFICATE_REQUEST) {
      transcript.push(m.raw);
      certRequest = new In(m.body).vec(1);
      this.trace(`TLSv1.3 (IN), TLS handshake, Request CERT (13):`);
      m = await this.message();
    }
    if (m.type !== CERTIFICATE)
      fail(
        ALERT.unexpected_message,
        `Expected Certificate, got handshake message ${m.type}`,
      );
    transcript.push(m.raw);
    const cr = new In(m.body);
    if (cr.vec(1).length !== 0)
      fail(ALERT.illegal_parameter, "A Certificate with a request context");
    const list = new In(cr.vec(3));
    cr.end();
    const chain: Uint8Array[] = [];
    while (list.left > 0) {
      const cert = list.vec(3);
      if (cert.length === 0) fail(ALERT.decode_error, "An empty certificate");
      chain.push(cert.slice());
      list.vec(2);
    }
    if (chain.length === 0)
      fail(ALERT.decode_error, "The server sent no certificate");
    this.peerCertificates = chain;
    this.trace(`TLSv1.3 (IN), TLS handshake, Certificate (11):`);
    let key: PublicKey;
    try {
      key = certificateKey(chain[0]);
    } catch (e) {
      return fail(
        ALERT.unsupported_certificate,
        `The server's certificate: ${e instanceof Error ? e.message : e}`,
      );
    }

    const cv = await this.expect(CERTIFICATE_VERIFY, "CertificateVerify");
    const cvR = new In(cv.body);
    const scheme = cvR.u16();
    const sig = cvR.vec(2);
    cvR.end();
    const signer = SIGNATURES[scheme];
    if (signer === undefined)
      fail(
        ALERT.illegal_parameter,
        `The server signed with scheme ${scheme}, which wasn't offered`,
      );
    const signed = concat([
      new Uint8Array(64).fill(0x20),
      utf8.encode("TLS 1.3, server CertificateVerify"),
      new Uint8Array(1),
      hash(concat(transcript)),
    ]);
    let ok = false;
    try {
      ok = signer!.verify(key!, signed, sig);
    } catch {
      ok = false;
    }
    if (!ok)
      fail(
        ALERT.decrypt_error,
        `The server's CertificateVerify (${signer!.name}) doesn't check out`,
      );
    transcript.push(cv.raw);
    this.trace(`TLSv1.3 (IN), TLS handshake, CERT verify (15):`);

    const fin = await this.expect(FINISHED, "Finished");
    const serverFinishedKey = expandLabel(
      hash,
      serverHs,
      "finished",
      new Uint8Array(0),
      hash.outputLen,
    );
    if (
      !equal(fin.body, hmac(hash, serverFinishedKey, hash(concat(transcript))))
    )
      fail(ALERT.decrypt_error, "The server's Finished doesn't check out");
    transcript.push(fin.raw);
    this.trace(`TLSv1.3 (IN), TLS handshake, Finished (20):`);
    const all = concat(transcript);
    const clientAp = deriveSecret(hash, master, "c ap traffic", all);
    const serverAp = deriveSecret(hash, master, "s ap traffic", all);
    this.boundary();
    this.readKeys = new Protection(s, serverAp);

    // The chain is judged once the server has shown it holds the key.
    try {
      this.opts.verify(chain, this.opts.serverName);
    } catch (e) {
      if (e instanceof TlsError) throw e;
      fail(ALERT.bad_certificate, e instanceof Error ? e.message : String(e));
    }

    if (certRequest !== null) {
      const empty = new Out()
        .u8(CERTIFICATE)
        .vec(3, (o) => o.vec(1, (c) => c.bytes(certRequest!)).vec(3, () => {}))
        .done();
      transcript.push(empty);
      this.sendRecord(HANDSHAKE, empty);
      this.trace(`TLSv1.3 (OUT), TLS handshake, Certificate (11):`);
    }
    const clientFinishedKey = expandLabel(
      hash,
      clientHs,
      "finished",
      new Uint8Array(0),
      hash.outputLen,
    );
    const verifyData = hmac(hash, clientFinishedKey, hash(concat(transcript)));
    this.sendRecord(
      HANDSHAKE,
      new Out().u8(FINISHED).u24(verifyData.length).bytes(verifyData).done(),
    );
    this.trace(`TLSv1.3 (OUT), TLS handshake, Finished (20):`);
    this.writeKeys = new Protection(s, clientAp);
    this.done = true;
    await this.writing;
    this.trace(
      `SSL connection using TLSv1.3 / ${s.name} / ${group.name} / ${signer!.name}`,
    );
    if (this.alpn !== null) this.trace(`ALPN: server accepted ${this.alpn}`);
  }

  /** A post-handshake message: tickets go, KeyUpdates are followed. */
  private postHandshake(m: Message): void {
    if (m.type === NEW_SESSION_TICKET) return;
    if (m.type === KEY_UPDATE) {
      if (m.body.length !== 1 || m.body[0] > 1)
        fail(ALERT.decode_error, "A bad KeyUpdate");
      this.boundary();
      this.readKeys = this.readKeys!.next();
      // (One answer does for those that come while it's on its way.)
      if (m.body[0] === 1 && !this.closed && !this.updating) {
        this.updating = true;
        this.sendRecord(HANDSHAKE, new Uint8Array([KEY_UPDATE, 0, 0, 1, 0]));
        this.writeKeys = this.writeKeys!.next();
        const sent = () => {
          this.updating = false;
        };
        void this.writing.then(sent, sent);
      }
      return;
    }
    fail(
      ALERT.unexpected_message,
      `An unexpected handshake message (${m.type}) after the handshake`,
    );
  }

  /** The next application data, or null once the server has closed (close_notify). */
  async read(): Promise<Uint8Array | null> {
    for (;;) {
      const p = this.pending.shift();
      if (p !== undefined) return p;
      if (this.failed !== null) throw this.failed;
      if (this.eof) return null;
      let c: { type: number; data: Uint8Array } | null;
      try {
        c = await this.content();
        if (c === null) {
          // An EOF without close_notify could be a truncation; HTTP's framing tells.
          this.eof = true;
          return null;
        }
        if (c.type === APPLICATION_DATA) {
          if (this.hsBuf.length > 0)
            fail(
              ALERT.unexpected_message,
              "Application data inside a handshake message",
            );
          if (c.data.length > 0) {
            this.pending.push(c.data);
            this.idle = 0;
          } else this.idled();
          continue;
        }
        this.idled();
        if (c.type !== HANDSHAKE)
          fail(
            ALERT.unexpected_message,
            `An unexpected record (type ${c.type})`,
          );
        this.hsBuf =
          this.hsBuf.length === 0 ? c.data : concat([this.hsBuf, c.data]);
        while (this.hsBuf.length >= 4) {
          const len =
            (this.hsBuf[1] << 16) | (this.hsBuf[2] << 8) | this.hsBuf[3];
          if (len > MESSAGE_MAX)
            fail(ALERT.decode_error, "A handshake message is too long");
          if (this.hsBuf.length < 4 + len) break;
          const raw = this.hsBuf.slice(0, 4 + len);
          this.hsBuf = this.hsBuf.subarray(4 + len);
          this.postHandshake({ type: raw[0], body: raw.subarray(4), raw });
        }
      } catch (e) {
        this.die(e);
        throw e;
      }
    }
  }

  /** Sends `data` (a string as UTF-8) in records of 16 KiB at most. */
  async write(data: Uint8Array | string): Promise<void> {
    if (this.failed !== null) throw this.failed;
    if (this.closed) throw new TlsError("The connection is closed");
    const b = typeof data === "string" ? utf8.encode(data) : data;
    for (let at = 0; at < b.length; at += 16384)
      this.sendRecord(APPLICATION_DATA, b.subarray(at, at + 16384));
    await this.writing;
  }

  /** close_notify, then the transport closes. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.failed === null && this.writeKeys !== null) {
      this.sendRecord(ALERT_RECORD, new Uint8Array([1, ALERT.close_notify]));
      void this.writing.then(
        () => this.t.close(),
        () => this.t.close(),
      );
    } else this.t.close();
  }

  /** Ends it now: the transport aborts. */
  abort(reason = "Connection aborted"): void {
    this.closed = true;
    if (this.failed === null) this.failed = new TlsError(reason);
    this.t.abort(reason);
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<Uint8Array> {
    for (;;) {
      const b = await this.read();
      if (b === null) return;
      yield b;
    }
  }
}
