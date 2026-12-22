// The tree: every name there is, with what `stat` says of it and where its
// bytes are, but not those. It comes at once, as one file (the index), so that
// looking for things needs no network.
//
// Files' bytes are in blobs, and those are cut into pieces, which is what's
// fetched. A big file is a blob of its own; small ones, in the order of the
// tree, share blobs of one piece, so that a directory of them is a request or
// two. A blob is named by what's in it: what doesn't change from one version
// of a tree to the next is where it was, and needn't be fetched again.

export type Entry = {
  readonly name: string;
  /** Permissions, and the set-ID and sticky bits. */
  readonly mode: number;
  readonly uid: number;
  readonly gid: number;
  /** Seconds. */
  readonly mtime: number;
  /** Its number, from 1 on (the root's): what it is, whatever its names. */
  readonly id: number;
};
export type Directory = Entry & {
  readonly kind: "directory";
  readonly entries: Map<string, Node>;
};
export type Link = Entry & { readonly kind: "link"; readonly target: string };
export type File = Entry & {
  readonly kind: "file";
  readonly size: number;
  /** The blob it's in, and where. */
  readonly blob: string;
  readonly at: number;
  /** How many names it has. */
  names: number;
  /** The files a program needs to begin (its loader, its libraries), and theirs. */
  readonly needs: File[];
  /** Parts of it that are read whenever it's run or loaded: from, to. None: nothing's known of that. */
  readonly starts: readonly (readonly [number, number])[];
};
export type Node = Directory | Link | File;

/** The index, as JSON has it: columns of what the entries are, directory by directory. */
export type Index = {
  version: 1;
  /** What this tree is called: one that differs in anything has another. */
  id: string;
  /** Bytes in a piece, and up to how many a file shares its blob. */
  piece: number;
  small: number;
  /** Directories' names between slashes, directories between two: each one's own come after it. */
  names: string;
  /** A letter an entry: which of `kinds` it is. */
  kinds: {
    type: "d" | "l" | "f" | "h";
    mode: number;
    uid: number;
    gid: number;
  }[];
  what: string;
  /** Of files; of links, where to; of further names of files, which file (by its number among files). */
  sizes: number[];
  targets: string[];
  same: number[];
  /** When most were changed, and the others, by their number among entries. */
  mtime: number;
  mtimes: Record<string, number>;
  /** How many files each shared blob has, and all blobs' names: the shared ones first. */
  shared: number[];
  blobs: string;
  /** By files' numbers: see File. */
  needs: Record<string, number[]>;
  starts: Record<string, [number, number][]>;
};
/** Letters in a blob's name. */
export const NAME = 16;
/** `what`'s first letter. */
export const FIRST = 48;

export type Tree = {
  /** Another tree, another one. */
  readonly id: string;
  readonly root: Directory;
  /** Bytes in a piece. */
  readonly piece: number;
};

export function readIndex(index: Index): Tree {
  if (index.version !== 1)
    throw new Error(
      `piecemeal.js: an index of version ${String(index.version)}`,
    );
  const lists = index.names.split("//");
  const files: File[] = [];
  let list = 0;
  let entry = 0;
  let id = 1;
  let targets = 0;
  let same = 0;
  let blob = 0;
  // The shared blob files are being put in: how many more, and where the next is.
  let more = 0;
  let at = 0;
  let big = index.shared.length;
  const blobName = (n: number): string =>
    index.blobs.slice(NAME * n, NAME * (n + 1));

  function place(size: number): { blob: string; at: number } {
    if (size === 0) return { blob: "", at: 0 };
    if (size > index.small) return { blob: blobName(big++), at: 0 };
    if (more === 0) {
      more = index.shared[blob++];
      at = 0;
    }
    more--;
    const where = { blob: blobName(blob - 1), at };
    at += size;
    return where;
  }
  function fill(directory: Directory): void {
    const names = lists[list++];
    if (names === "") return;
    const inside: Directory[] = [];
    for (const name of names.split("/")) {
      const { type, mode, uid, gid } =
        index.kinds[index.what.charCodeAt(entry) - FIRST];
      const mtime = index.mtimes[entry] ?? index.mtime;
      entry++;
      let node: Node;
      if (type === "h") {
        const file = files[index.same[same++]];
        file.names++;
        node = file;
      } else {
        const common = { name, mode, uid, gid, mtime, id: ++id };
        if (type === "d") {
          node = { ...common, kind: "directory", entries: new Map() };
          inside.push(node);
        } else if (type === "l")
          node = { ...common, kind: "link", target: index.targets[targets++] };
        else {
          const size = index.sizes[files.length];
          node = {
            ...common,
            kind: "file",
            size,
            ...place(size),
            names: 1,
            needs: [],
            starts: index.starts[files.length] ?? [],
          };
          files.push(node);
        }
      }
      directory.entries.set(name, node);
    }
    for (const d of inside) fill(d);
  }

  const { mode, uid, gid } = index.kinds[0];
  const root: Directory = {
    name: "",
    mode,
    uid,
    gid,
    mtime: index.mtime,
    id: 1,
    kind: "directory",
    entries: new Map(),
  };
  fill(root);
  for (const [n, needs] of Object.entries(index.needs))
    files[Number(n)].needs.push(...needs.map((k) => files[k]));
  return { id: index.id, root, piece: index.piece };
}

/** How many links there may be on the way. */
const LINKS = 40;
/**
 * What a path is, from the root whether it begins with a slash or not; links
 * on the way are followed, and at its end if `follow`. Null: it isn't there.
 */
export function find(tree: Tree, path: string, follow = true): Node | null {
  let up: Directory[] = [tree.root];
  let rest = path.split("/");
  for (let links = 0; rest.length > 0;) {
    const name = rest.shift()!;
    if (name === "" || name === ".") continue;
    if (name === "..") {
      if (up.length > 1) up.pop();
      continue;
    }
    const node = up[up.length - 1].entries.get(name);
    if (node === undefined) return null;
    if (node.kind === "link" && (follow || rest.length > 0)) {
      if (++links > LINKS) return null;
      if (node.target.startsWith("/")) up = [tree.root];
      rest = [...node.target.split("/"), ...rest];
    } else if (node.kind === "directory") up.push(node);
    else if (rest.some((x) => x !== "")) return null;
    else return node;
  }
  return up[up.length - 1];
}
