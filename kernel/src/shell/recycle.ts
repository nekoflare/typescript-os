// The Recycle Bin: freedesktop.org's trash (the Trash specification, 1.0),
// the home trash of who's logged on, ~/.local/share/Trash: what's deleted
// goes to files/, with a record of where it was and when in
// info/NAME.trashinfo, so that POSIX programs that use the trash (gio,
// trash-cli) share it. Only what's on the filesystem the home is on goes
// there; what's on another is deleted for good (the desktop asks first).
import { useEffect, useState } from "react";
import { FsError, basename, dirname, join } from "@/fs/client";
import type { Entry } from "@/fs/client";
import { currentUser, sessionFiles } from "@/session";

/** The home trash (null: nobody's logged on). */
export function binFolder(): string | null {
  const user = currentUser();
  return user === null ? null : join(user.home, ".local/share/Trash");
}
/** Where what's in the bin is: the folder the Recycle Bin shows. */
export function binFiles(): string | null {
  const b = binFolder();
  return b === null ? null : join(b, "files");
}
const infoOf = (bin: string, name: string): string =>
  join(join(bin, "info"), `${name}.trashinfo`);

/** Something in the bin: its name there, where it was, and when it was deleted (ms; 0: not known). */
export type Binned = { name: string; entry: Entry; from: string; when: number };

/** A folder, and those it's in, made where they aren't there. */
async function folders(path: string): Promise<void> {
  const files = sessionFiles();
  if ((await files.find(path)) !== null) return;
  await folders(dirname(path));
  try {
    await files.mkdir(path, 0o700);
  } catch (e) {
    if (!(e instanceof FsError) || e.code !== "EEXIST") throw e;
  }
}

/** A path as the spec has it in Path=: its bytes percent-encoded, but for its slashes. */
const encodePath = (p: string): string =>
  p.split("/").map(encodeURIComponent).join("/");
const decodePath = (p: string): string => {
  try {
    return decodeURIComponent(p);
  } catch {
    return p;
  }
};
const two = (n: number): string => String(n).padStart(2, "0");
/** DeletionDate=: local time, YYYY-MM-DDThh:mm:ss. */
function dateText(t: Date): string {
  return `${t.getFullYear()}-${two(t.getMonth() + 1)}-${two(t.getDate())}T${two(t.getHours())}:${two(t.getMinutes())}:${two(t.getSeconds())}`;
}
function parseDate(s: string): number {
  const m = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)/.exec(s);
  return m === null
    ? 0
    : new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
}

/** A .trashinfo's text: where it was, and when it was deleted. */
export function infoText(path: string, when: Date): string {
  return `[Trash Info]\nPath=${encodePath(path)}\nDeletionDate=${dateText(when)}\n`;
}
export function parseInfo(text: string): { from: string; when: number } {
  let ours = false;
  let from = "";
  let when = 0;
  for (const raw of text.split(/\r?\n/)) {
    const l = raw.trim();
    if (l.startsWith("[")) ours = l === "[Trash Info]";
    else if (ours && l.startsWith("Path=")) from = decodePath(l.slice(5));
    else if (ours && l.startsWith("DeletionDate="))
      when = parseDate(l.slice(13));
  }
  return { from, when };
}

/** Whether `path` can go to the bin: it's on the filesystem the home is on, and not in the bin already. */
export async function binnable(path: string): Promise<boolean> {
  const user = currentUser();
  const bin = binFolder();
  if (user === null || bin === null) return false;
  if (path === bin || path.startsWith(`${bin}/`)) return false;
  const files = sessionFiles();
  const [it, home] = await Promise.all([
    files.stat(path, false),
    files.stat(user.home),
  ]);
  return it.dev === home.dev;
}

/** Sends `path` to the bin: its record is made first (the name it gets there is the first that's free), then it's moved there. */
export async function recycle(path: string): Promise<void> {
  const bin = binFolder();
  if (bin === null) throw new FsError("EACCES", path);
  const files = sessionFiles();
  await folders(join(bin, "files"));
  await folders(join(bin, "info"));
  const base = basename(path);
  const dot = base.lastIndexOf(".");
  const [stem, end] =
    dot > 0 ? [base.slice(0, dot), base.slice(dot)] : [base, ""];
  const text = infoText(path, new Date());
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${stem}.${n}${end}`;
    if ((await files.find(join(join(bin, "files"), name), false)) !== null)
      continue;
    try {
      await files.writeFile(infoOf(bin, name), text, {
        exclusive: true,
        mode: 0o600,
      });
    } catch (e) {
      if (e instanceof FsError && e.code === "EEXIST") continue;
      throw e;
    }
    try {
      await files.rename(path, join(join(bin, "files"), name));
    } catch (e) {
      await files.unlink(infoOf(bin, name)).catch(() => {});
      throw e;
    }
    return;
  }
}

/** What's in the bin, with where each was and when it was deleted. */
export async function binned(): Promise<Binned[]> {
  const bin = binFolder();
  if (bin === null) return [];
  const files = sessionFiles();
  let all: Entry[];
  try {
    all = await files.list(join(bin, "files"));
  } catch {
    return [];
  }
  return Promise.all(
    all.map(async (entry) => {
      const info = await files
        .readText(infoOf(bin, entry.name), 64 << 10)
        .then(parseInfo, () => ({ from: "", when: 0 }));
      return { name: entry.name, entry, ...info };
    }),
  );
}

/** Puts `name` back where it was (beside what's there now, under another name, if that's taken); where it went. */
export async function restore(name: string): Promise<string> {
  const bin = binFolder();
  if (bin === null) throw new FsError("EACCES", name);
  const files = sessionFiles();
  const { from } = await files
    .readText(infoOf(bin, name), 64 << 10)
    .then(parseInfo, () => ({ from: "" }));
  if (from === "")
    throw new FsError("ENOENT", `${name} (where it was isn't known)`);
  await folders(dirname(from));
  const to =
    (await files.find(from, false)) === null
      ? from
      : await files.freeName(dirname(from), basename(from));
  await files.rename(join(join(bin, "files"), name), to);
  await files.unlink(infoOf(bin, name)).catch(() => {});
  return to;
}

/** Deletes `name` from the bin, for good. */
export async function purge(name: string): Promise<void> {
  const bin = binFolder();
  if (bin === null) return;
  const files = sessionFiles();
  await files.remove(join(join(bin, "files"), name));
  await files.unlink(infoOf(bin, name)).catch(() => {});
}

/** Empties the bin. */
export async function emptyBin(): Promise<void> {
  for (const b of await binned()) await purge(b.name);
}

/** Whether there's anything in the bin, kept up to date. */
export function useBinFull(): boolean {
  const [full, setFull] = useState(false);
  useEffect(() => {
    const dir = binFiles();
    if (dir === null) return;
    const files = sessionFiles();
    let alive = true;
    let stop: (() => void) | null = null;
    const check = (): void => {
      files.list(dir).then(
        (all) => alive && setFull(all.length > 0),
        () => alive && setFull(false),
      );
    };
    // The folder's made, so that it can be watched from the start.
    void folders(dir)
      .catch(() => {})
      .then(() => files.watch(dir, check))
      .then((s) => {
        if (alive) stop = s;
        else s();
      })
      .catch(() => {});
    check();
    return () => {
      alive = false;
      stop?.();
    };
  }, []);
  return full;
}
