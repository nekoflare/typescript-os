// Where the tests find the compiled reader: ../dist, or MP4_DIST (an
// absolute path, or one from this directory).
const dir = process.env.MP4_DIST ?? "../dist";

/** The module `name` ("index.js") as it was compiled. */
export function load(name) {
  return import(new URL(`${dir}/${name}`, import.meta.url).href);
}

/** A source of bytes that are in memory, and what was read of it: [at, length]. */
export function memory(bytes) {
  const reads = [];
  return {
    size: bytes.length,
    reads,
    async read(at, length) {
      reads.push([at, length]);
      if (!(at >= 0 && length > 0 && at + length <= bytes.length)) {
        throw new Error(`read outside the file: ${at}, ${length}`);
      }
      return new Uint8Array(bytes.subarray(at, at + length));
    },
  };
}
