// The terminal's commands on files: the system's, which POSIX programs see too. Paths,
// options and what's said are as POSIX has them.
import { groupIds, useAccounts } from "@/accounts";
import { hostname } from "@/config";
import {
  FsError,
  basename,
  dirname,
  isDirectory,
  isLink,
  join,
  newJob,
} from "@/fs/client";
import type { Entry, Files, Job } from "@/fs/client";
import type { Stat } from "@/fs/protocol";
import { currentUser, sessionFiles } from "@/session";
import { civil, fileTime } from "@/shell/clock";
import { kindOf, modeText, sizeText, typeLetter } from "@/shell/filetypes";
import type { Command, Ctx } from "./terminal";

/** What a command can't do, said as "name: why". */
class Refused extends Error {}
const refuse = (why: string): never => {
  throw new Refused(why);
};

const REASONS: Record<string, string> = {
  EACCES: "Permission denied",
  EBUSY: "Device or resource busy",
  EEXIST: "File exists",
  EFBIG: "File too large",
  EINVAL: "Invalid argument",
  EISDIR: "Is a directory",
  ELOOP: "Too many levels of symbolic links",
  ENAMETOOLONG: "File name too long",
  ENODEV: "No such device",
  ENOENT: "No such file or directory",
  ENOSPC: "No space left on device",
  ENOTDIR: "Not a directory",
  ENOTEMPTY: "Directory not empty",
  EPERM: "Operation not permitted",
  EROFS: "Read-only file system",
  EXDEV: "Invalid cross-device link",
  ENXIO: "No such device or address",
  ECANCELED: "Interrupted",
};
export const reason = (e: unknown): string =>
  e instanceof FsError
    ? (REASONS[e.code] ?? e.code)
    : e instanceof Error
      ? e.message
      : String(e);

/** A path as it was typed, from where the terminal is. */
export function pathOf(c: Pick<Ctx, "st">, typed: string): string {
  const home = currentUser()?.home ?? "/";
  return join(
    c.st.cwd,
    typed === "~" || typed.startsWith("~/") ? home + typed.slice(1) : typed,
  );
}

/** Letters after a dash, and the rest; "--" ends them. */
function options(
  args: string[],
  known: string,
): { on: Set<string>; rest: string[] } {
  const on = new Set<string>();
  const rest: string[] = [];
  let more = true;
  for (const a of args) {
    if (more && a === "--") more = false;
    else if (more && a.length > 1 && a.startsWith("-") && !a.startsWith("--")) {
      for (const o of a.slice(1))
        known.includes(o) ? on.add(o) : refuse(`invalid option -- '${o}'`);
    } else rest.push(a);
  }
  return { on, rest };
}
const need = (list: string[], n: number): void => {
  if (list.length < n)
    refuse(
      list.length === 0
        ? "missing operand"
        : `missing operand after '${list[list.length - 1]}'`,
    );
};

/** Does something with each, and goes on after what fails. */
async function each(
  c: Ctx,
  name: string,
  list: string[],
  f: (path: string, typed: string) => Promise<void>,
): Promise<void> {
  for (const typed of list) {
    if (c.job.cancelled) return;
    try {
      await f(pathOf(c, typed), typed);
    } catch (e) {
      if (!(e instanceof FsError)) throw e;
      const at = e.path !== "" && e.path !== pathOf(c, typed) ? e.path : typed;
      c.out(`${name}: ${at}: ${reason(e)}`, "red");
    }
  }
}
function jobOf(c: Ctx): Job {
  const job = newJob();
  c.job.stop = () => void (job.cancelled = true);
  return job;
}

const users = (): Map<number, string> =>
  new Map(useAccounts.getState().users.map((u) => [u.uid, u.name]));
const groups = (): Map<number, string> =>
  new Map(useAccounts.getState().groups.map((g) => [g.gid, g.name]));

const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];
function shortTime(ms: number): string {
  const t = civil(ms);
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${MONTHS[t.month - 1]} ${String(t.day).padStart(2)} ${two(t.h)}:${two(t.m)}`;
}
type Listed = { name: string; stat: Stat; target: string };
function longLines(all: Listed[], human: boolean): string[] {
  const [u, g] = [users(), groups()];
  const rows = all.map((e) => [
    `${typeLetter(e.stat.mode)}${modeText(e.stat.mode)}`,
    String(e.stat.nlink),
    u.get(e.stat.uid) ?? String(e.stat.uid),
    g.get(e.stat.gid) ?? String(e.stat.gid),
    human ? sizeText(e.stat.size).replace(" ", "") : String(e.stat.size),
    shortTime(e.stat.mtime),
    e.target === "" ? e.name : `${e.name} -> ${e.target}`,
  ]);
  const w = [0, 1, 2, 3, 4].map((i) =>
    Math.max(0, ...rows.map((r) => r[i].length)),
  );
  return rows.map(
    (r) =>
      `${r[0]} ${r[1].padStart(w[1])} ${r[2].padEnd(w[2])} ${r[3].padEnd(w[3])} ${r[4].padStart(w[4])} ${r[5]} ${r[6]}`,
  );
}
/** Names in as many columns as there's room for, each column read down. */
function columns(names: string[], width: number): string[] {
  for (let rows = 1; ; rows++) {
    const cols = Math.ceil(names.length / rows);
    const w = Array.from(
      { length: cols },
      (_, i) =>
        Math.max(
          ...names.slice(i * rows, (i + 1) * rows).map((x) => x.length),
        ) + 2,
    );
    if (rows >= names.length || w.reduce((a, b) => a + b, 0) - 2 <= width)
      return Array.from({ length: rows }, (_, r) =>
        w
          .map((n, i) => (names[i * rows + r] ?? "").padEnd(n))
          .join("")
          .trimEnd(),
      );
  }
}

async function ls(args: string[], c: Ctx): Promise<void> {
  const { on, rest } = options(args, "lahd1FR");
  const files = sessionFiles();
  const show = (all: Listed[]): void => {
    if (on.has("l")) for (const l of longLines(all, on.has("h"))) c.out(l);
    else {
      const names = all.map((e) =>
        isDirectory(e.stat.mode)
          ? `${e.name}/`
          : isLink(e.stat.mode)
            ? `${e.name}@`
            : e.stat.mode & 0o111 && kindOf({ ...e, leads: 0 }) === "program"
              ? `${e.name}*`
              : e.name,
      );
      if (names.length > 0)
        for (const l of on.has("1") || c.redirected
          ? names
          : columns(names, c.cols))
          c.out(l, "sky");
    }
  };
  const targets = rest.length === 0 ? ["."] : rest;
  const listDir = async (path: string, label: string | null): Promise<void> => {
    if (label !== null) c.out(`${label}:`);
    const all: Listed[] = (await files.list(path))
      .filter((e) => on.has("a") || !e.name.startsWith("."))
      .sort((a, b) => (a.name < b.name ? -1 : 1));
    if (on.has("a"))
      all.unshift(
        { name: ".", stat: await files.stat(path), target: "" },
        { name: "..", stat: await files.stat(dirname(path)), target: "" },
      );
    if (on.has("l"))
      c.out(`total ${all.reduce((n, e) => n + e.stat.blocks, 0) / 2}`);
    show(all);
    if (!on.has("R")) return;
    for (const e of all) {
      if (c.job.cancelled) return;
      if (e.name === "." || e.name === ".." || !isDirectory(e.stat.mode))
        continue;
      c.out("");
      await listDir(join(path, e.name), join(label ?? path, e.name));
    }
  };
  const single: Listed[] = [];
  const dirs: { path: string; typed: string }[] = [];
  await each(c, "ls", targets, async (path, typed) => {
    const s = await files.stat(path, !on.has("l") && !on.has("d"));
    const through =
      isLink(s.mode) && !on.has("d") && typed.endsWith("/")
        ? await files.stat(path)
        : s;
    if (isDirectory(through.mode) && !on.has("d")) dirs.push({ path, typed });
    else
      single.push({
        name: typed,
        stat: s,
        target: isLink(s.mode) ? await files.readlink(path) : "",
      });
  });
  show(single);
  let first = single.length === 0;
  for (const d of dirs) {
    if (!first) c.out("");
    first = false;
    await each(c, "ls", [d.typed], () =>
      listDir(
        d.path,
        dirs.length + single.length > 1 || on.has("R") ? d.typed : null,
      ),
    );
  }
}

async function text(path: string): Promise<string> {
  const files = sessionFiles();
  const s = await files.stat(path);
  if (isDirectory(s.mode)) throw new FsError("EISDIR", path);
  return files.readText(path, 16 << 20);
}
const lines = (t: string): string[] => {
  const out = t.split("\n");
  if (out[out.length - 1] === "") out.pop();
  return out;
};
/** A tab goes to the next stop, and nothing else moves the cursor. */
function shown(line: string): string {
  let out = "";
  for (const ch of line) {
    if (ch === "\t") out += " ".repeat(8 - (out.length % 8));
    else if (ch >= " " && ch !== "\u007f") out += ch;
  }
  return out;
}

async function copyOrMove(
  name: "cp" | "mv",
  args: string[],
  c: Ctx,
): Promise<void> {
  const { on, rest } = options(args, name === "cp" ? "raRfipv" : "fiv");
  need(rest, 2);
  const files = sessionFiles();
  const to = rest[rest.length - 1];
  const from = rest.slice(0, -1);
  const into = await files.find(pathOf(c, to));
  const dir = into !== null && isDirectory(into.mode);
  if (from.length > 1 && !dir) refuse(`target '${to}': Not a directory`);
  const job = jobOf(c);
  await each(c, name, from, async (path, typed) => {
    const target = dir ? join(pathOf(c, to), basename(path)) : pathOf(c, to);
    if (name === "mv") return files.move(path, target, job);
    if (
      isDirectory((await files.stat(path, false)).mode) &&
      !on.has("r") &&
      !on.has("R") &&
      !on.has("a")
    )
      return void c.out(
        `cp: -r not specified; omitting directory '${typed}'`,
        "red",
      );
    await files.copy(path, target, job);
  });
}

/** A mode as chmod takes it: octal, or u+x,go-w. */
export function newMode(now: number, spec: string, directory: boolean): number {
  if (/^[0-7]{1,4}$/.test(spec)) return parseInt(spec, 8);
  let mode = now;
  for (const part of spec.split(",")) {
    const m = /^([ugoa]*)([-+=])([rwxXst]*)$/.exec(part);
    if (m === null) return refuse(`invalid mode: '${spec}'`);
    const who = m[1] === "" || m[1].includes("a") ? "ugo" : m[1];
    let bits = 0;
    for (const p of m[3]) {
      const b =
        p === "r"
          ? 4
          : p === "w"
            ? 2
            : p === "x" || (p === "X" && (directory || (now & 0o111) !== 0))
              ? 1
              : 0;
      for (const w of who) bits |= b << (w === "u" ? 6 : w === "g" ? 3 : 0);
      if (p === "s")
        bits |=
          (who.includes("u") ? 0o4000 : 0) | (who.includes("g") ? 0o2000 : 0);
      if (p === "t") bits |= 0o1000;
    }
    const all =
      (who.includes("u") ? 0o700 : 0) |
      (who.includes("g") ? 0o70 : 0) |
      (who.includes("o") ? 7 : 0);
    mode =
      m[2] === "+"
        ? mode | bits
        : m[2] === "-"
          ? mode & ~bits
          : (mode & ~all) | bits;
  }
  return mode;
}
/** Does something with what's named, and all that's in it if `deep`. */
async function tree(
  files: Files,
  path: string,
  deep: boolean,
  f: (path: string, s: Stat) => Promise<void>,
): Promise<void> {
  const s = await files.stat(path, !deep);
  await f(path, s);
  if (deep && isDirectory(s.mode))
    for (const e of await files.list(path))
      await tree(files, join(path, e.name), true, f);
}

const help = (text: string, run: Command["run"]): Command => ({
  help: text,
  run,
});

export const FILE_COMMANDS: Record<string, Command> = {
  ls: help("list a directory (-l -a -h -d -1 -R)", ls),
  dir: help("list a directory", ls),
  cd: help("change directory (cd alone: home; cd -: back)", async (a, c) => {
    const to = a[0] === "-" ? c.st.before : pathOf(c, a[0] ?? "~");
    const files = sessionFiles();
    const s = await files
      .stat(to)
      .catch((e: unknown) => refuse(`${a[0] ?? to}: ${reason(e)}`));
    if (!isDirectory(s.mode)) refuse(`${a[0]}: Not a directory`);
    if (!(await files.access(to, 1)))
      refuse(`${a[0] ?? to}: Permission denied`);
    c.st.before = c.st.cwd;
    c.st.cwd = to;
    if (a[0] === "-") c.out(to);
  }),
  pwd: help("the current directory", (_a, c) => c.out(c.st.cwd)),
  cat: help("print files", async (a, c) => {
    need(a, 1);
    await each(c, "cat", a, async (path) => {
      for (const l of lines(await text(path))) c.out(shown(l));
    });
  }),
  head: help("the first lines of files (-n 10)", (a, c) =>
    part("head", a, c, (l, n) => l.slice(0, n)),
  ),
  tail: help("the last lines of files (-n 10)", (a, c) =>
    part("tail", a, c, (l, n) => l.slice(Math.max(0, l.length - n))),
  ),
  wc: help("count lines, words and bytes (-l -w -c)", async (a, c) => {
    const { on, rest } = options(a, "lwc");
    need(rest, 1);
    const sum = [0, 0, 0];
    const line = (n: number[], name: string): void =>
      c.out(
        `${n
          .filter((_, i) => on.size === 0 || on.has("lwc"[i]))
          .map((v) => String(v).padStart(7))
          .join(" ")} ${name}`,
      );
    await each(c, "wc", rest, async (path, typed) => {
      const t = await text(path);
      const n = [
        t.split("\n").length - 1,
        t.split(/\s+/).filter((w) => w !== "").length,
        (await sessionFiles().stat(path)).size,
      ];
      n.forEach((v, i) => (sum[i] += v));
      line(n, typed);
    });
    if (rest.length > 1) line(sum, "total");
  }),
  grep: help(
    "the lines of files with something in them (-i -n -v)",
    async (a, c) => {
      const { on, rest } = options(a, "invr");
      need(rest, 2);
      let what: RegExp;
      try {
        what = new RegExp(rest[0], on.has("i") ? "i" : "");
      } catch {
        return refuse(`invalid regular expression: ${rest[0]}`);
      }
      await each(c, "grep", rest.slice(1), async (path, typed) => {
        const start = await sessionFiles().stat(path);
        const one = async (p: string, label: string): Promise<void> => {
          lines(await text(p)).forEach((l, i) => {
            if (what.test(l) !== on.has("v"))
              c.out(
                `${rest.length > 2 || on.has("r") ? `${label}:` : ""}${on.has("n") ? `${i + 1}:` : ""}${shown(l)}`,
              );
          });
        };
        if (!isDirectory(start.mode) || !on.has("r")) return one(path, typed);
        await tree(sessionFiles(), path, true, async (p, s) => {
          if ((s.mode & 0o170000) === 0o100000) await one(p, p);
        });
      });
    },
  ),
  mkdir: help("make directories (-p: those they're in too)", async (a, c) => {
    const { on, rest } = options(a, "pv");
    need(rest, 1);
    const files = sessionFiles();
    await each(c, "mkdir", rest, async (path) => {
      if (!on.has("p")) return files.mkdir(path);
      let p = "/";
      for (const name of path.split("/").filter((x) => x !== "")) {
        p = join(p, name);
        if ((await files.find(p)) === null) await files.mkdir(p);
      }
    });
  }),
  rmdir: help("remove empty directories", async (a, c) => {
    need(a, 1);
    await each(c, "rmdir", a, (path) => sessionFiles().rmdir(path));
  }),
  rm: help(
    "remove files (-r: directories with all in them; -f)",
    async (a, c) => {
      const { on, rest } = options(a, "rRfiv");
      need(rest, 1);
      const files = sessionFiles();
      const job = jobOf(c);
      await each(c, "rm", rest, async (path, typed) => {
        if (path === "/")
          return void c.out("rm: it is dangerous to operate on '/'", "red");
        const s = on.has("f")
          ? await files.find(path, false)
          : await files.stat(path, false);
        if (s === null) return;
        if (isDirectory(s.mode) && !on.has("r") && !on.has("R"))
          return void c.out(
            `rm: cannot remove '${typed}': Is a directory`,
            "red",
          );
        await files.remove(path, job);
      });
    },
  ),
  cp: help("copy files (-r: directories too)", (a, c) =>
    copyOrMove("cp", a, c),
  ),
  mv: help("move or rename files", (a, c) => copyOrMove("mv", a, c)),
  ln: help("another name for a file (-s: a link by its path)", async (a, c) => {
    const { on, rest } = options(a, "sf");
    need(rest, 1);
    const files = sessionFiles();
    let to = pathOf(c, rest[1] ?? basename(rest[0]));
    const s = await files.find(to);
    if (s !== null && isDirectory(s.mode)) to = join(to, basename(rest[0]));
    if (on.has("f") && (await files.find(to, false)) !== null)
      await files.unlink(to);
    if (on.has("s")) await files.symlink(rest[0], to);
    else await files.link(pathOf(c, rest[0]), to);
  }),
  touch: help("make files, or their times now", async (a, c) => {
    need(a, 1);
    const files = sessionFiles();
    await each(c, "touch", a, async (path) => {
      if ((await files.find(path)) === null)
        await files.writeFile(path, "", { exclusive: true });
      else await files.utimes(path, Infinity, Infinity);
    });
  }),
  readlink: help("where a link leads (-f: the whole path)", async (a, c) => {
    const { on, rest } = options(a, "f");
    need(rest, 1);
    await each(c, "readlink", rest, async (path) =>
      c.out(
        on.has("f")
          ? await sessionFiles().realpath(path)
          : await sessionFiles().readlink(path),
      ),
    );
  }),
  realpath: help("a path without links", async (a, c) => {
    need(a, 1);
    await each(c, "realpath", a, async (path) =>
      c.out(await sessionFiles().realpath(path)),
    );
  }),
  chmod: help(
    "change permissions: chmod 644 file, chmod u+x file (-R)",
    async (a, c) => {
      const spec = a.find((x) => x !== "-R") ?? refuse("missing operand");
      const deep = a.includes("-R");
      const rest = a.filter((x, i) => x !== "-R" && i !== a.indexOf(spec));
      need(rest, 1);
      const files = sessionFiles();
      await each(c, "chmod", rest, (path) =>
        tree(files, path, deep, async (p, s) => {
          if (!isLink(s.mode))
            await files.chmod(
              p,
              newMode(s.mode & 0o7777, spec, isDirectory(s.mode)),
            );
        }),
      );
    },
  ),
  chown: help("change owners: chown user:group file (-R)", async (a, c) => {
    const deep = a.includes("-R");
    const [spec, ...rest] = a.filter((x) => x !== "-R");
    need(rest, 1);
    const [u, g] = spec.split(":");
    const { users: us, groups: gs } = useAccounts.getState();
    const uid =
      u === ""
        ? -1
        : (us.find((x) => x.name === u)?.uid ??
          (/^\d+$/.test(u) ? Number(u) : refuse(`invalid user: '${spec}'`)));
    const gid =
      g === undefined || g === ""
        ? -1
        : (gs.find((x) => x.name === g)?.gid ??
          (/^\d+$/.test(g) ? Number(g) : refuse(`invalid group: '${spec}'`)));
    const files = sessionFiles();
    await each(c, "chown", rest, (path) =>
      tree(files, path, deep, (p) => files.chown(p, uid, gid, false)),
    );
  }),
  stat: help("all about files", async (a, c) => {
    need(a, 1);
    const [u, g] = [users(), groups()];
    await each(c, "stat", a, async (path, typed) => {
      const s = await sessionFiles().stat(path, false);
      const kind =
        {
          d: "directory",
          l: "symbolic link",
          s: "socket",
          p: "fifo",
          c: "character special file",
          b: "block special file",
        }[typeLetter(s.mode)] ??
        (s.size === 0 ? "regular empty file" : "regular file");
      c.out(
        `  File: ${typed}${isLink(s.mode) ? ` -> ${await sessionFiles().readlink(path)}` : ""}`,
      );
      c.out(
        `  Size: ${String(s.size).padEnd(12)} Blocks: ${String(s.blocks).padEnd(10)} ${kind}`,
      );
      c.out(
        `Device: ${String(s.dev).padEnd(12)} Inode: ${String(s.ino).padEnd(11)} Links: ${s.nlink}`,
      );
      c.out(
        `Access: (${(s.mode & 0o7777).toString(8).padStart(4, "0")}/${typeLetter(s.mode)}${modeText(s.mode)})  Uid: (${s.uid}/${u.get(s.uid) ?? "?"})  Gid: (${s.gid}/${g.get(s.gid) ?? "?"})`,
      );
      for (const [label, t] of [
        ["Access", s.atime],
        ["Modify", s.mtime],
        ["Change", s.ctime],
      ] as const)
        c.out(`${label}: ${fileTime(t)}`);
    });
  }),
  df: help("room on the filesystems (-h)", async (a, c) => {
    const { on, rest } = options(a, "hT");
    const files = sessionFiles();
    const all = await files.mounts();
    const wanted: typeof all = [];
    if (rest.length === 0) wanted.push(...all.filter((m) => m.total > 0));
    else
      await each(c, "df", rest, async (path) => {
        const { dev } = await files.space(path);
        wanted.push(...all.filter((m) => m.dev === dev));
      });
    const size = (pages: number): string =>
      on.has("h") ? sizeText(pages * 4096).replace(" ", "") : String(pages * 4);
    const rows = [
      [
        "Filesystem",
        "Type",
        on.has("h") ? "Size" : "1K-blocks",
        "Used",
        "Available",
        "Use%",
        "Mounted on",
      ],
      ...wanted.map((m) => [
        m.source,
        m.type,
        size(m.total),
        size(m.total - m.free),
        size(m.available),
        m.total === 0
          ? "-"
          : `${Math.ceil(((m.total - m.free) / m.total) * 100)}%`,
        m.path,
      ]),
    ];
    const w = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
    for (const r of rows)
      c.out(
        r
          .map((x, i) => (i >= 2 && i <= 5 ? x.padStart(w[i]) : x.padEnd(w[i])))
          .join(" ")
          .trimEnd(),
      );
  }),
  du: help("how much is in directories (-s -h)", async (a, c) => {
    const { on, rest } = options(a, "shk");
    const files = sessionFiles();
    const job = jobOf(c);
    const line = (blocks: number, path: string): void =>
      c.out(
        `${(on.has("h") ? sizeText(blocks * 512).replace(" ", "") : String(blocks / 2)).padEnd(8)}${path}`,
      );
    const sum = async (path: string, typed: string): Promise<number> => {
      if (job.cancelled) return 0;
      const s = await files.stat(path, false);
      let n = s.blocks;
      if (isDirectory(s.mode)) {
        for (const e of await files.list(path))
          if (e.stat.dev === s.dev)
            n += await sum(join(path, e.name), join(typed, e.name));
        if (!on.has("s")) line(n, typed);
      }
      return n;
    };
    await each(
      c,
      "du",
      rest.length === 0 ? ["."] : rest,
      async (path, typed) => {
        const n = await sum(path, typed === "." ? path : typed);
        if (on.has("s") || !isDirectory((await files.stat(path, false)).mode))
          line(n, typed);
      },
    );
  }),
  find: help(
    "find what's under a directory: find . [-name pattern] [-type f]",
    async (a, c) => {
      const start =
        a[0] === undefined || a[0].startsWith("-") ? "." : a.shift()!;
      let name: RegExp | null = null;
      let type = "";
      for (let i = 0; i < a.length; i += 2) {
        if (a[i] === "-name" && a[i + 1] !== undefined)
          name = new RegExp(
            `^${a[i + 1]
              .replace(/[.+^${}()|[\]\\]/g, "\\$&")
              .replace(/\*/g, ".*")
              .replace(/\?/g, ".")}$`,
          );
        else if (a[i] === "-type" && a[i + 1] !== undefined) type = a[i + 1];
        else refuse(`unknown predicate '${a[i]}'`);
      }
      const files = sessionFiles();
      const visit = async (
        path: string,
        label: string,
        s: Stat,
      ): Promise<void> => {
        if (c.job.cancelled) return;
        const letter = typeLetter(s.mode) === "-" ? "f" : typeLetter(s.mode);
        if (
          (name === null || name.test(basename(path))) &&
          (type === "" || type === letter)
        )
          c.out(label);
        if (!isDirectory(s.mode)) return;
        let entries: Entry[];
        try {
          entries = await files.list(path);
        } catch (e) {
          return void c.out(`find: ${label}: ${reason(e)}`, "red");
        }
        for (const e of entries.sort((x, y) => (x.name < y.name ? -1 : 1)))
          await visit(
            join(path, e.name),
            `${label === "/" ? "" : label}/${e.name}`,
            e.stat,
          );
      };
      await each(c, "find", [start], async (path, typed) =>
        visit(path, typed, await files.stat(path, false)),
      );
    },
  ),
  tree: help("a directory and all in it, as a tree", async (a, c) => {
    const files = sessionFiles();
    const draw = async (path: string, pad: string): Promise<void> => {
      const all = (await files.list(path))
        .filter((e) => !e.name.startsWith("."))
        .sort((x, y) => (x.name < y.name ? -1 : 1));
      for (const [i, e] of all.entries()) {
        if (c.job.cancelled) return;
        const last = i === all.length - 1;
        c.out(
          `${pad}${last ? "└──" : "├──"} ${e.name}${e.target === "" ? "" : ` -> ${e.target}`}`,
        );
        if (isDirectory(e.stat.mode))
          await draw(
            join(path, e.name),
            `${pad}${last ? "    " : "│   "}`,
          ).catch(() => {});
      }
    };
    await each(c, "tree", a.length === 0 ? ["."] : a, async (path, typed) => {
      c.out(typed);
      await draw(path, "");
    });
  }),
  mount: help(
    "what's mounted; mount -t tmpfs tmpfs /mnt [-o ro,mode=755]",
    async (a, c) => {
      const files = sessionFiles();
      if (a.length === 0) {
        for (const m of await files.mounts())
          c.out(
            `${m.source} on ${m.path} type ${m.type} (${[m.readOnly ? "ro" : "rw", ...(m.noSuid ? ["nosuid"] : []), ...(m.noDev ? ["nodev"] : [])].join(",")})`,
          );
        return;
      }
      let type = "";
      const options: Record<string, string> = {};
      const rest: string[] = [];
      for (let i = 0; i < a.length; i++) {
        if (a[i] === "-t" && a[i + 1] !== undefined) type = a[++i];
        else if (a[i] === "-o" && a[i + 1] !== undefined)
          for (const o of a[++i].split(","))
            options[o.split("=")[0]] = o.includes("=")
              ? o.slice(o.indexOf("=") + 1)
              : "";
        else rest.push(a[i]);
      }
      if (type === "" || rest.length !== 2)
        refuse("usage: mount -t type source directory");
      await each(c, "mount", [rest[1]], (path) =>
        files.mount(type, rest[0], path, options),
      );
    },
  ),
  umount: help("unmount a filesystem", async (a, c) => {
    need(a, 1);
    await each(c, "umount", a, (path) => sessionFiles().umount(path));
  }),
  sync: help("write what's only in memory to where it's kept", () =>
    sessionFiles().sync(),
  ),
  whoami: help("who you are", (_a, c) =>
    c.out(currentUser()?.name ?? "nobody"),
  ),
  id: help("who you are, by numbers", (a, c) => {
    const { users: us, groups: gs } = useAccounts.getState();
    const name = a[0] ?? currentUser()?.name;
    const u =
      us.find((x) => x.name === name) ?? refuse(`'${name}': no such user`);
    const g = (n: number): string =>
      `${n}(${gs.find((x) => x.gid === n)?.name ?? n})`;
    c.out(
      `uid=${u.uid}(${u.name}) gid=${g(u.gid)} groups=${groupIds(u).map(g).join(",")}`,
    );
  }),
  hostname: help("what the system is called", (_a, c) => c.out(hostname())),
};

async function part(
  name: string,
  a: string[],
  c: Ctx,
  take: (lines: string[], n: number) => string[],
): Promise<void> {
  let n = 10;
  const rest: string[] = [];
  for (let i = 0; i < a.length; i++) {
    const m = /^-(?:n)?(\d+)$/.exec(a[i]);
    if (m !== null) n = Number(m[1]);
    else if (a[i] === "-n" && a[i + 1] !== undefined) n = Number(a[++i]);
    else rest.push(a[i]);
  }
  if (!Number.isInteger(n)) refuse("invalid number of lines");
  need(rest, 1);
  await each(c, name, rest, async (path, typed) => {
    if (rest.length > 1) c.out(`==> ${typed} <==`);
    for (const l of take(lines(await text(path)), n)) c.out(shown(l));
  });
}

/** Where a word that's being typed can go on: the paths that begin with it. */
export async function completions(
  c: Pick<Ctx, "st">,
  word: string,
): Promise<string[]> {
  const slash = word.lastIndexOf("/");
  const [dir, start] =
    slash < 0 ? ["", word] : [word.slice(0, slash + 1), word.slice(slash + 1)];
  try {
    const all = await sessionFiles().list(pathOf(c, dir === "" ? "." : dir));
    return all
      .filter(
        (e) =>
          e.name.startsWith(start) &&
          (start.startsWith(".") || !e.name.startsWith(".")),
      )
      .map((e) => `${dir}${e.name}${kindOf(e) === "folder" ? "/" : ""}`)
      .sort();
  } catch {
    return [];
  }
}
