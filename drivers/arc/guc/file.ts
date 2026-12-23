// GuC's firmware: `bmg_guc_70.bin`, which the driver's .inf names and the
// builder puts there (`make firmware`). The card checks its signature; this
// checks that it's what it says it is (xe/abi/uc_fw_abi.h, xe/xe_uc_fw.c:415).
//
//   0        the header, 128 bytes (its fields below, in words)
//   128      the code
//   after    the key; then, in some, its modulus and exponent, which aren't used
import { firmware } from "@/hw/firmware";
import { ArcError } from "../types";
import type { Card } from "../types";

export const GUC_FILE = "bmg_guc_70.bin";
/** What it's called for where there's none. */
export const NO_FILE = `no /boot/drivers/${GUC_FILE}: "make firmware" puts it there`;

export type GucFile = {
  /** Major, minor, patch: 70, and 54 at least. */
  readonly version: readonly [number, number, number];
  /** Of what's said to it (Mesa asks). */
  readonly submission: readonly [number, number, number];
  readonly bytes: Uint8Array;
  /** Bytes of code, after the header's 128; of the key, after that; and what it needs for itself. */
  readonly ucode: number;
  readonly key: number;
  readonly privateData: number;
};

export const HEADER_BYTES = 128;
/** The version Linux asks for on this card (xe/xe_uc_fw.c:120): the workarounds ads.ts names are known to it. */
const MAJOR = 70;
const MINOR = 54;
/** What's known of the key: with more than 256 bytes its address is given, not itself (load.ts), and this card's is so. */
const KEY_BYTES = 384;
/** More than it could have a use for: 9 MiB is what it asks for. */
const PRIVATE_MOST = 64 * 1024 * 1024;
/** What WOPCM has room for, about (load.ts looks exactly). */
const UCODE_MOST = 4 * 1024 * 1024;

/** A version as the header has them: 23:16, 15:8, 7:0. */
const version = (v: number): [number, number, number] => [
  (v >>> 16) & 0xff,
  (v >>> 8) & 0xff,
  v & 0xff,
];
export const versionText = (v: readonly number[]): string => v.join(".");

/** Throws why it isn't one. */
export function parseGuc(file: Uint8Array): GucFile {
  const wrong = (why: string): never => {
    throw new ArcError(`${GUC_FILE}: ${why}`);
  };
  if (file.length < HEADER_BYTES) wrong(`only ${file.length} bytes`);
  const word = (i: number): number =>
    (file[i * 4] |
      (file[i * 4 + 1] << 8) |
      (file[i * 4 + 2] << 16) |
      (file[i * 4 + 3] << 24)) >>>
    0;
  if (word(0) === 0xfd2fb528)
    wrong(`it's still compressed (zstd): "make firmware" unpacks it`);
  // In words: the header with the key, the modulus and the exponent, and all of it.
  const [header, size] = [word(1), word(6)];
  const [key, modulus, exponent] = [word(7), word(8), word(9)];
  if ((header - key - modulus - exponent) * 4 !== HEADER_BYTES)
    wrong(`its header's sizes don't add up (${header}, ${key}, ${modulus})`);
  const ucode = (size - header) * 4;
  if (ucode <= 0 || ucode > UCODE_MOST) wrong(`${ucode} bytes of code`);
  if (file.length < HEADER_BYTES + ucode + key * 4)
    wrong(`cut short: ${file.length} bytes`);
  if (key * 4 !== KEY_BYTES) wrong(`a key of ${key * 4} bytes`);
  const v = version(word(16));
  if (v[0] !== MAJOR || v[1] < MINOR)
    wrong(
      `version ${versionText(v)}, and it has to be ${MAJOR}.${MINOR} or a later ${MAJOR}`,
    );
  const privateData = word(30);
  if (privateData === 0 || privateData > PRIVATE_MOST)
    wrong(`it wants ${privateData} bytes for itself`);
  return {
    version: v,
    submission: version(word(17)),
    bytes: file,
    ucode,
    key: key * 4,
    privateData,
  };
}

/** Step `firmware`: the file, and its version in the log; an ArcError if it isn't there or isn't one. (Agent 0 has checked its SHA-256 against the .inf's by then: hw/firmware.ts.) */
export async function findGuc(card: Card): Promise<GucFile> {
  const bytes = await firmware(GUC_FILE);
  if (bytes === null) throw new ArcError(NO_FILE);
  card.log.say(`${GUC_FILE}: ${bytes.length} bytes`);
  const f = parseGuc(bytes);
  card.log.say(
    `GuC ${versionText(f.version)} (submission ${versionText(f.submission)}): ` +
      `${f.ucode} bytes of code, ${f.key} of key, ${f.privateData} for itself`,
  );
  return f;
}
