// What this chip has of what the state has to say: how many threads there
// are, and how the URB, where vertices are between the vertex shader and the
// rasterizer, is shared out. The numbers are the hardware's own table's, which
// GuC gives the driver (Mesa's dev/intel_hwconfig.c; keys:
// intel_hwconfig_types.h).
import type { NativeFacts } from "@/gpu/native/protocol";

const TOTAL_VS_THREADS = 16;
const TOTAL_PS_THREADS = 21;
const MIN_VS_URB_ENTRIES = 29;
const MAX_VS_URB_ENTRIES = 30;
const PUSH_CONSTANTS = 39;
const URB_KIB_PER_SLICE = 68;

export type Limits = {
  /** Of the vertex shader at once; of the fragment shader in each pixel pipe. */
  readonly vertexThreads: number;
  readonly pixelThreads: number;
  /** Threads' numbers are below this, for their scratch memory. */
  readonly threads: number;
  readonly urb: {
    readonly kib: number;
    /** What constants have of it, whether they're used or not. */
    readonly pushKib: number;
    readonly min: number;
    readonly max: number;
  };
};

/** The table's: a key, how many words, and those, one after another. */
export function readTable(table: Uint8Array): Map<number, number> {
  const words = new DataView(table.buffer, table.byteOffset, table.byteLength);
  const all = new Map<number, number>();
  for (let at = 0; at + 12 <= table.length;) {
    const [key, n] = [words.getUint32(at, true), words.getUint32(at + 4, true)];
    if (n < 1 || at + 8 + n * 4 > table.length) break;
    if (!all.has(key)) all.set(key, words.getUint32(at + 8, true));
    at += 8 + n * 4;
  }
  return all;
}

/** Throws if the hardware doesn't say what it has. */
export function limitsOf(
  facts: Pick<NativeFacts, "table" | "topology">,
): Limits {
  const table = readTable(facts.table);
  const get = (key: number, least: number, most: number): number => {
    const v = table.get(key);
    if (v === undefined || v < least || v > most)
      throw new Error(`xe2: the hardware's table has ${v} for ${key}`);
    return v;
  };
  // Cores' numbers, of which some aren't there, times 16 EUs with 8 threads
  // each (init_max_scratch_ids: as they're numbered, not as they are).
  let cores = 0;
  const { geometry, compute } = facts.topology;
  for (const mask of [geometry, compute])
    mask.forEach((word, i) => {
      if (word !== 0)
        cores = Math.max(cores, i * 32 + 32 - Math.clz32(word >>> 0));
    });
  if (cores === 0) throw new Error("xe2: the hardware has no cores");
  return {
    vertexThreads: get(TOTAL_VS_THREADS, 1, 1024),
    pixelThreads: get(TOTAL_PS_THREADS, 1, 512),
    threads: cores * 16 * 8,
    urb: {
      kib: get(URB_KIB_PER_SLICE, 64, 4096),
      pushKib: get(PUSH_CONSTANTS, 0, 65536) / 1024,
      min: get(MIN_VS_URB_ENTRIES, 1, 4096),
      max: get(MAX_VS_URB_ENTRIES, 64, 65535),
    },
  };
}

export type Urb = {
  /** Where vertices begin (of 8 KiB), how many there are, and each one's size (of 64 bytes). */
  readonly start: number;
  readonly entries: number;
  readonly size: number;
  /** How many the rasterizer gives back at once: with few of them, each triangle's. */
  readonly few: boolean;
};
/** intel_get_urb_config, where there's no more than a vertex shader. */
export function divideUrb({ urb }: Limits, size: number): Urb {
  const CHUNK = 8 * 1024;
  const push = Math.floor(urb.pushKib / 8);
  const chunks = Math.floor(urb.kib / 8) - push;
  // Few of them would do, but only in eights if they're small.
  const of = size < 9 ? 8 : 1;
  const each = size * 64;
  const least = Math.ceil((Math.ceil(urb.min / of) * of * each) / CHUNK);
  const wanted = Math.ceil((urb.max * each) / CHUNK);
  if (least > chunks) throw new Error(`xe2: vertices of ${each} bytes`);
  const n = Math.min(chunks, Math.max(least, wanted));
  const entries = Math.floor(Math.min((n * CHUNK) / each, urb.max) / of) * of;
  return { start: push, entries, size, few: entries < 384 };
}
