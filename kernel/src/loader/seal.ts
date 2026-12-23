// The sum at a DLL's end (tools/libraries.mjs, seal), by which one that's
// damaged is known: what the ELF file says of itself doesn't tell whether its
// code is as it was. A driver's is in its .inf.
import { LibraryError } from "./elf";

/** "JSOSSUM1", as two little-endian words; then the sum. */
const MAGIC = [0x534f534a, 0x314d5553];
const BYTES = 12;

/** What's before the sum, which has to be right. */
export function unsealed(file: Uint8Array): Uint8Array {
  const size = file.length - BYTES;
  const bytes = file.byteOffset % 4 === 0 ? file : file.slice();
  const end = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  if (
    size < 0 ||
    size % 4 !== 0 ||
    end.getUint32(size, true) !== MAGIC[0] ||
    end.getUint32(size + 4, true) !== MAGIC[1]
  )
    throw new LibraryError("damaged: it has no sum at its end");
  const words = new Int32Array(bytes.buffer, bytes.byteOffset, size / 4);
  let sum = 0x811c9dc5 | 0;
  for (let i = 0; i < words.length; i++)
    sum = Math.imul(sum ^ words[i], 0x01000193);
  if (sum !== end.getInt32(size + 8, true))
    throw new LibraryError("damaged: it isn't what its sum says");
  return bytes.subarray(0, size);
}
