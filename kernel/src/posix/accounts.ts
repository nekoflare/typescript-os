// Who there is, as /etc/passwd and /etc/group say: for the programs the kernel
// starts itself. (Everything else about users is programs' business.)
import { RegularFile, resolve, stringOf } from "./vfs";
import type { Directory } from "./vfs";

export type Account = { name: string; uid: number; gid: number; groups: number[]; home: string; shell: string };

/** Whom programs run as where there are no accounts. */
export const ROOT: Account = { name: "root", uid: 0, gid: 0, groups: [], home: "/", shell: "/bin/sh" };

/** The users people are, and not what services run as. */
const PEOPLE = 1000;
const PEOPLE_END = 60000;
const FILE_MAX = 1 << 20;
const GROUPS_MAX = 64;

/** A file's lines, by their fields. */
function table(root: Directory, path: string): string[][] {
  let b: Uint8Array;
  try {
    const file = resolve({ root, cwd: root, creds: ROOT_CREDENTIALS, thread: null }, root, path);
    if (!(file instanceof RegularFile)) return [];
    b = new Uint8Array(Math.min(file.size, FILE_MAX));
    file.read(b, 0);
  } catch {
    return [];
  }
  return stringOf(b).split("\n").filter((l) => l !== "" && !l.startsWith("#")).map((l) => l.split(":"));
}
const ROOT_CREDENTIALS = { euid: 0, egid: 0, groups: [] };

function id(s: string | undefined): number | null {
  if (s === undefined || !/^\d{1,10}$/.test(s)) return null;
  const n = Number(s);
  return n < 0xffffffff ? n : null;
}

function accountOf(root: Directory, line: string[]): Account | null {
  const [name, , uid, gid, , home, shell] = line;
  const u = id(uid);
  const g = id(gid);
  if (name === "" || u === null || g === null) return null;
  const groups = table(root, "/etc/group").flatMap((l) => {
    const n = id(l[2]);
    return n !== null && (l[3] ?? "").split(",").includes(name) ? [n] : [];
  });
  return { name, uid: u, gid: g, groups: groups.slice(0, GROUPS_MAX), home: home?.startsWith("/") ? home : "/", shell: shell?.startsWith("/") ? shell : "/bin/sh" };
}

/** That user's account; what's known without one, if there's none. */
export function accountFor(root: Directory, uid: number): Account {
  const line = table(root, "/etc/passwd").find((l) => id(l[2]) === uid);
  return (line === undefined ? null : accountOf(root, line)) ?? { ...ROOT, name: String(uid), uid, gid: uid };
}

/** Whose the desktop is: the first person there's an account for, or root. */
export function desktopUser(root: Directory): number {
  for (const l of table(root, "/etc/passwd")) {
    const u = id(l[2]);
    if (u !== null && u >= PEOPLE && u < PEOPLE_END) return u;
  }
  return 0;
}
