// What the filesystem says no with: a name (POSIX's, which everybody knows), as
// native code catches it and as the POSIX kernel makes error numbers of it.

/** What each means, for people. */
export const MESSAGES = {
  EACCES: "Permission denied",
  EBUSY: "It's in use",
  EEXIST: "It's there already",
  EFBIG: "The file would be too big",
  EINVAL: "That can't be done",
  EIO: "The filesystem failed",
  EISDIR: "It's a folder",
  ELOOP: "Too many links",
  EMLINK: "Too many names",
  ENAMETOOLONG: "The name is too long",
  ENODEV: "There's no such device",
  ENOENT: "It isn't there",
  ENOSPC: "There's no room left",
  ENOTDIR: "It isn't a folder",
  ENOTEMPTY: "The folder isn't empty",
  ENXIO: "There's nothing behind it",
  EOPNOTSUPP: "That doesn't work with it",
  EPERM: "Only its owner may do that",
  EROFS: "It can't be written",
  EXDEV: "It's on another filesystem",
  ECANCELED: "It was cancelled",
} as const;
export type Code = keyof typeof MESSAGES;

export class FsError extends Error {
  constructor(
    readonly code: Code,
    /** What it's about, where that's known. */
    readonly path = "",
  ) {
    super(path === "" ? MESSAGES[code] : `${path}: ${MESSAGES[code]}`);
  }
}

// (Thrown often, so made once.)
const errors = new Map<Code, FsError>();
export function fail(code: Code): never {
  let e = errors.get(code);
  if (e === undefined) errors.set(code, (e = new FsError(code)));
  throw e;
}

/** Any error's code (what isn't the filesystem's own is its failing). */
export const codeOf = (e: unknown): Code => (e instanceof FsError ? e.code : "EIO");
