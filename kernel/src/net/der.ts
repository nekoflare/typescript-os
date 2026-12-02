// DER (X.690), as much as TLS needs of it: reading a certificate's
// SubjectPublicKeyInfo to check the server's CertificateVerify with. The
// rest of X.509 (names, validity, extensions, chains) isn't read yet.

export class DerError extends Error {}

/** The largest RSA modulus and exponent (bits): checking a signature takes time that grows with both. */
const RSA_BITS = 8192;
const RSA_E_BITS = 64;

/** One element: its tag byte and its contents. */
export type Der = { tag: number; body: Uint8Array };

export const SEQUENCE = 0x30;
export const INTEGER = 0x02;
export const BIT_STRING = 0x03;
export const OID = 0x06;

/** The elements in `b`, one after another. */
export function elements(b: Uint8Array): Der[] {
  const out: Der[] = [];
  let i = 0;
  while (i < b.length) {
    const tag = b[i++];
    if ((tag & 0x1f) === 0x1f) throw new DerError("A multi-byte tag");
    if (i >= b.length) throw new DerError("A truncated length");
    let len = b[i++];
    if (len & 0x80) {
      const n = len & 0x7f;
      if (n === 0 || n > 4 || i + n > b.length)
        throw new DerError("A bad length");
      len = 0;
      for (let k = 0; k < n; k++) len = len * 256 + b[i++];
    }
    if (i + len > b.length) throw new DerError("An element runs past its end");
    out.push({ tag, body: b.subarray(i, i + len) });
    i += len;
  }
  return out;
}

/** The one element `b` holds, which must have tag `tag`. */
export function one(b: Uint8Array, tag: number): Der {
  const e = elements(b);
  if (e.length !== 1 || e[0].tag !== tag)
    throw new DerError(`Expected one element of tag ${tag}`);
  return e[0];
}

/** A constructed element's children, checking its tag. */
export function children(d: Der | undefined, tag: number): Der[] {
  if (d === undefined) throw new DerError("An element is missing");
  if (d.tag !== tag) throw new DerError(`Expected tag ${tag}, got ${d.tag}`);
  return elements(d.body);
}

/** An OBJECT IDENTIFIER's dotted form. */
export function oid(d: Der | undefined): string {
  if (d === undefined || d.tag !== OID || d.body.length === 0)
    throw new DerError("Expected an OID");
  const parts: number[] = [];
  let v = 0;
  for (const byte of d.body) {
    v = v * 128 + (byte & 0x7f);
    if (!(byte & 0x80)) {
      parts.push(v);
      v = 0;
    }
  }
  const first = parts[0] < 80 ? Math.floor(parts[0] / 40) : 2;
  return [first, parts[0] - first * 40, ...parts.slice(1)].join(".");
}

/** An INTEGER of up to `max` bits as a BigInt (positive ones; RSA's n and e). */
export function bigint(d: Der | undefined, max: number): bigint {
  if (
    d === undefined ||
    d.tag !== INTEGER ||
    d.body.length === 0 ||
    d.body[0] & 0x80
  )
    throw new DerError("Expected a positive INTEGER");
  if (d.body.length > max / 8 + 1) throw new DerError("Too large an INTEGER");
  let v = 0n;
  for (const byte of d.body) v = (v << 8n) | BigInt(byte);
  return v;
}

/** A BIT STRING's bytes (no unused bits). */
export function bits(d: Der | undefined): Uint8Array {
  if (
    d === undefined ||
    d.tag !== BIT_STRING ||
    d.body.length === 0 ||
    d.body[0] !== 0
  )
    throw new DerError("Expected a whole-byte BIT STRING");
  return d.body.subarray(1);
}

/** A public key, as TLS can use one. */
export type PublicKey =
  | { kind: "rsa"; n: bigint; e: bigint }
  | { kind: "ec"; curve: "P-256" | "P-384"; point: Uint8Array }
  | { kind: "ed25519"; key: Uint8Array };

const RSA = "1.2.840.113549.1.1.1";
const EC = "1.2.840.10045.2.1";
const ED25519 = "1.3.101.112";
const CURVES: Record<string, "P-256" | "P-384"> = {
  "1.2.840.10045.3.1.7": "P-256",
  "1.3.132.0.34": "P-384",
};

/** A SubjectPublicKeyInfo's key. */
export function publicKey(spki: Der): PublicKey {
  const [alg, key] = children(spki, SEQUENCE);
  const [algOid, param] = children(alg, SEQUENCE);
  const id = oid(algOid);
  if (id === RSA) {
    const [n, e] = children(one(bits(key), SEQUENCE), SEQUENCE);
    return { kind: "rsa", n: bigint(n, RSA_BITS), e: bigint(e, RSA_E_BITS) };
  }
  if (id === EC) {
    const curve =
      param !== undefined && param.tag === OID ? CURVES[oid(param)] : undefined;
    if (curve === undefined)
      throw new DerError("An unsupported elliptic curve");
    return { kind: "ec", curve, point: bits(key) };
  }
  if (id === ED25519) return { kind: "ed25519", key: bits(key) };
  throw new DerError(`An unsupported public key algorithm (${id})`);
}

/** A certificate's TBSCertificate fields, in order. */
export function tbs(cert: Uint8Array): Der[] {
  const [t] = children(one(cert, SEQUENCE), SEQUENCE);
  if (t === undefined) throw new DerError("An empty certificate");
  return children(t, SEQUENCE);
}

/** A certificate's subject public key. */
export function certificateKey(cert: Uint8Array): PublicKey {
  const f = tbs(cert);
  // [0] version is optional (v1 certificates leave it out).
  const at = f.length > 0 && f[0].tag === 0xa0 ? 1 : 0;
  // serialNumber, signature, issuer, validity, subject, subjectPublicKeyInfo.
  return publicKey(f[at + 5]);
}
