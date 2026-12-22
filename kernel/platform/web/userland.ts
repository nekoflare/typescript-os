// The userland's files, as the page's server has them in pieces
// (packages/piecemeal.js; `npm run userland` makes them): the filesystem's
// agent fetches what's read of them. Pieces never change, and the browser
// keeps those it fetched.
import { inflateSync } from "fflate";
import { openTree } from "piecemeal.js";
import type { File } from "piecemeal.js";
import type { Streamed, StreamedFile } from "@/fs/streamed";

/** Bytes of pieces kept besides the pages files are read into. */
const MEMORY = 32 << 20;

/** What `get` fetches of the userland's directory; null if there is none. */
export async function openUserland(
  get: (path: string) => Promise<Uint8Array | null>,
): Promise<Streamed | null> {
  const index = await get("index");
  if (index === null) return null;
  const pieces = await openTree({
    fetch: async (path) => {
      const b = path === "index" ? index : await get(path);
      if (b === null) throw new Error(`${path} isn't there`);
      return b;
    },
    inflate: (b, size) => inflateSync(b, { out: new Uint8Array(size) }),
    memory: MEMORY,
  });
  return {
    root: pieces.tree.root,
    version: pieces.tree.id,
    async read(file: StreamedFile, from: number, length: number) {
      for (;;) {
        const b = pieces.read(file as File, from, length);
        if (b instanceof Uint8Array) return b;
        await b;
      }
    },
    begin: (file: StreamedFile) => pieces.begin(file as File),
  };
}
