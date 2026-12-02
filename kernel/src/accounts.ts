// Who there is: /etc/passwd, /etc/shadow and /etc/group, which are the POSIX programs'
// too (useradd, passwd, login...): what either changes, the other sees. They're changed
// as those programs do it: under the same lock files, by putting a new file in place.
//
// This is the desktop's agent's, which is trusted: whoever calls it decides who may.
import { wallClock } from "jsos:intrinsics";
import { create } from "zustand";
import { Files, FsError, newJob } from "./fs/client";
import { ROOT } from "./fs/vnode";
import { encrypt, parse, verify } from "./shacrypt";

export type Account = {
  name: string;
  uid: number;
  gid: number;
  /** Who that is (the first part of what Unix calls the GECOS field). */
  fullName: string;
  home: string;
  shell: string;
  password: PasswordState;
  /** Groups it's in besides its own. */
  groups: string[];
};
/** Without a password; with one; nobody logs on with it. */
export type PasswordState = "none" | "set" | "disabled";
export type Group = { name: string; gid: number; members: string[] };

/** People's accounts have numbers in here; what's below is the system's. */
const PEOPLE = 1000;
const PEOPLE_END = 60000;
const NAME = /^[a-z_][a-z0-9_-]{0,31}$/;
/** How long to wait for a program that changes accounts, and when it must be gone (ms). */
const LOCK_WAIT = 8000;
const LOCK_STALE = 60000;
const TABLE_MAX = 4 << 20;

const PASSWD = "/etc/passwd";
const SHADOW = "/etc/shadow";
const GROUP = "/etc/group";
const SKELETON = "/etc/skel";

/** Files, as the system itself has them. */
const files = new Files(ROOT);

/** Why something can't be done, to be shown. */
export class AccountError extends Error {}
const refuse = (why: string): never => {
  throw new AccountError(why);
};

// ------------------------------------------------------------ what's there

type State = { users: Account[]; groups: Group[]; ready: boolean };
export const useAccounts = create<State>()(() => ({
  users: [],
  groups: [],
  ready: false,
}));

/** A table's lines, by their fields. (What isn't one stays as it is.) */
type Table = { path: string; mode: number; lines: string[][] };

async function read(path: string, mode: number): Promise<Table> {
  let text = "";
  try {
    text = new TextDecoder().decode(await files.readFile(path, TABLE_MAX));
  } catch (e) {
    if (!(e instanceof FsError) || e.code !== "ENOENT") throw e;
  }
  return {
    path,
    mode,
    lines: text
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => l.split(":")),
  };
}
const id = (s: string | undefined): number | null =>
  s !== undefined && /^\d{1,10}$/.test(s) && Number(s) < 0xffffffff
    ? Number(s)
    : null;
const is = (l: string[], name: string): boolean =>
  l[0] === name && !name.startsWith("#");

function passwordState(shadow: string[][], passwd: string[]): PasswordState {
  // (A password may still be in /etc/passwd, where anybody can read it: x says it isn't.)
  const line = shadow.find((l) => is(l, passwd[0]));
  const kept =
    passwd[1] !== "x" ? passwd[1] : line === undefined ? "!" : (line[1] ?? "");
  return kept === "" ? "none" : /^[!*]/.test(kept) ? "disabled" : "set";
}

export async function refresh(): Promise<void> {
  const [passwd, shadow, group] = await Promise.all([
    read(PASSWD, 0o644),
    read(SHADOW, 0o600),
    read(GROUP, 0o644),
  ]);
  const groups: Group[] = [];
  for (const [name, , gid, members] of group.lines) {
    const n = id(gid);
    if (n !== null && name !== "" && !name.startsWith("#"))
      groups.push({
        name,
        gid: n,
        members: (members ?? "").split(",").filter((m) => m !== ""),
      });
  }
  const users: Account[] = [];
  for (const l of passwd.lines) {
    const [name, , uid, gid, gecos, home, shell] = l;
    const u = id(uid);
    const g = id(gid);
    if (name === "" || name.startsWith("#") || u === null || g === null)
      continue;
    users.push({
      name,
      uid: u,
      gid: g,
      fullName: (gecos ?? "").split(",")[0],
      home: home?.startsWith("/") ? home : "/",
      shell: shell?.startsWith("/") ? shell : "/bin/sh",
      password: passwordState(shadow.lines, l),
      groups: groups
        .filter((x) => x.members.includes(name) && x.gid !== g)
        .map((x) => x.name),
    });
  }
  useAccounts.setState({ users, groups, ready: true });
}

/** Reads the accounts, now and whenever they change. */
export async function startAccounts(): Promise<void> {
  await refresh();
  await files.watch("/etc", () => void refresh().catch(() => {}));
}

export const findAccount = (name: string): Account | undefined =>
  useAccounts.getState().users.find((u) => u.name === name);
/** Whether it's a person's (or root's), and not what a service runs as. */
export const isPerson = (a: Account): boolean =>
  a.uid === 0 || (a.uid >= PEOPLE && a.uid < PEOPLE_END);
/** Who may log on, root first. */
export const people = (users: Account[]): Account[] =>
  users
    .filter((a) => isPerson(a) && !/\/(nologin|false)$/.test(a.shell))
    .sort((a, b) => a.uid - b.uid);

/** The numbers of the groups an account is in. */
export function groupIds(a: Account): number[] {
  const { groups } = useAccounts.getState();
  return [
    ...new Set([
      a.gid,
      ...groups.filter((g) => g.members.includes(a.name)).map((g) => g.gid),
    ]),
  ];
}

// ------------------------------------------------------------ changing them

async function lock(path: string): Promise<void> {
  // As shadow's programs do: a file beside it, with the number of a process (the kernel's, which is always there).
  const at = `${path}.lock`;
  const end = performance.now() + LOCK_WAIT;
  for (;;) {
    try {
      return await files.writeFile(at, "1", { exclusive: true, mode: 0o600 });
    } catch (e) {
      if (!(e instanceof FsError) || e.code !== "EEXIST") throw e;
    }
    const s = await files.find(at, false);
    if (s !== null && wallClock() - s.mtime > LOCK_STALE)
      await files.unlink(at).catch(() => {});
    else if (performance.now() > end)
      refuse(
        "Another program is changing the accounts. Try again when it has finished.",
      );
    else await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
async function write(t: Table): Promise<void> {
  const s = await files.find(t.path);
  const next = `${t.path}+`;
  await files.unlink(next).catch(() => {});
  await files.writeFile(next, t.lines.map((l) => `${l.join(":")}\n`).join(""), {
    mode: 0o600,
    exclusive: true,
  });
  await files.chown(next, s?.uid ?? 0, s?.gid ?? 0);
  await files.chmod(next, (s?.mode ?? t.mode) & 0o777);
  await files.rename(next, t.path);
}

type Tables = { passwd: Table; shadow: Table; group: Table };
let working: Promise<unknown> = Promise.resolve();

/** Changes the tables, one such change after the other: what `f` throws leaves them as they were. */
function change<T>(f: (t: Tables) => T | Promise<T>): Promise<T> {
  const run = async (): Promise<T> => {
    const locked: string[] = [];
    try {
      for (const p of [PASSWD, GROUP, SHADOW]) {
        await lock(p);
        locked.push(p);
      }
      const t = {
        passwd: await read(PASSWD, 0o644),
        shadow: await read(SHADOW, 0o600),
        group: await read(GROUP, 0o644),
      };
      const before = Object.values(t).map((x) => JSON.stringify(x.lines));
      const result = await f(t);
      for (const [i, x] of Object.values(t).entries())
        if (JSON.stringify(x.lines) !== before[i]) await write(x);
      return result;
    } finally {
      for (const p of locked) await files.unlink(`${p}.lock`).catch(() => {});
      await refresh();
    }
  };
  const next = working.then(run, run);
  working = next.catch(() => {});
  return next;
}

const days = (): string => String(Math.floor(wallClock() / 86400000));
const find = (t: Table, name: string): string[] =>
  t.lines.find((l) => is(l, name)) ??
  refuse(`There is no account or group called ${name}.`);
const members = (l: string[]): string[] =>
  (l[3] ?? "").split(",").filter((m) => m !== "");

/** What's wrong with a name, if anything is. */
export function badName(name: string): string | null {
  if (name === "") return "Type a name.";
  if (!NAME.test(name))
    return "A name may have small letters, digits, underscores and hyphens, and begins with a letter or an underscore. It can't be longer than 32 characters.";
  return null;
}
function checkName(name: string): void {
  const bad = badName(name);
  if (bad !== null) refuse(bad);
}
/** A field of a table can't have what separates them in it. */
function field(s: string, what: string): string {
  return /[:\n\r\0]/.test(s) ? refuse(`${what} can't have a colon in it.`) : s;
}
function freeId(t: Table): number {
  const used = new Set(t.lines.map((l) => id(l[2])));
  let n = PEOPLE;
  while (used.has(n)) n++;
  return n < PEOPLE_END ? n : refuse("There are no more numbers for accounts.");
}

export type NewUser = {
  name: string;
  fullName: string;
  password: string;
  home?: string;
  shell?: string;
  groups: string[];
  admin?: boolean;
};

export async function addUser(u: NewUser): Promise<void> {
  checkName(u.name);
  const home = u.home || `/home/${u.name}`;
  if (!home.startsWith("/"))
    refuse("The home folder's path must begin with a slash.");
  const shell =
    u.shell || ((await files.access("/bin/bash", 1)) ? "/bin/bash" : "/bin/sh");
  const kept = u.password === "" ? "" : await encrypt(u.password);
  const ids = await change((t) => {
    if (t.passwd.lines.some((l) => is(l, u.name)))
      refuse(`There already is an account called ${u.name}.`);
    if (t.group.lines.some((l) => is(l, u.name)))
      refuse(`There already is a group called ${u.name}.`);
    const uid = freeId(t.passwd);
    // Its own group has its number, if that's free.
    const gid = t.group.lines.some((l) => id(l[2]) === uid)
      ? freeId(t.group)
      : uid;
    t.passwd.lines.push([
      u.name,
      "x",
      String(uid),
      String(gid),
      field(u.fullName, "The full name"),
      field(home, "The home folder"),
      field(shell, "The shell"),
    ]);
    t.shadow.lines = t.shadow.lines.filter((l) => !is(l, u.name));
    t.shadow.lines.push([u.name, kept, days(), "", "", "", "", "", ""]);
    t.group.lines.push([u.name, "x", String(gid), ""]);
    setGroups(t, u.name, u.groups);
    return { uid, gid };
  });
  await makeHome(home, ids.uid, ids.gid);
}
/** Makes somebody's home, of /etc/skel, if it isn't there. */
async function makeHome(home: string, uid: number, gid: number): Promise<void> {
  if ((await files.find(home)) !== null) return;
  await files.mkdirs(home, 0o710, uid, gid);
  if ((await files.find(SKELETON)) === null) return;
  const give = async (path: string): Promise<void> => {
    const s = await files.stat(path, false);
    await files.chown(path, uid, gid, false);
    if ((s.mode & 0o170000) === 0o040000)
      for (const e of await files.list(path)) await give(`${path}/${e.name}`);
  };
  for (const e of await files.list(SKELETON)) {
    await files.copy(`${SKELETON}/${e.name}`, `${home}/${e.name}`);
    await give(`${home}/${e.name}`);
  }
}
/** The groups somebody is in besides their own are these. */
function setGroups(t: Tables, name: string, groups: string[]): void {
  for (const l of t.group.lines) {
    if (l[0].startsWith("#")) continue;
    const now = members(l).filter((m) => m !== name);
    if (groups.includes(l[0])) now.push(name);
    if (now.join() !== members(l).join()) {
      while (l.length < 4) l.push("");
      l[3] = now.join(",");
    }
  }
}

export async function removeUser(
  name: string,
  withHome: boolean,
): Promise<void> {
  const a = findAccount(name) ?? refuse(`There is no account called ${name}.`);
  if (a.uid === 0) refuse("The administrator's account can't be deleted.");
  await change((t) => {
    t.passwd.lines = t.passwd.lines.filter((l) => !is(l, name));
    t.shadow.lines = t.shadow.lines.filter((l) => !is(l, name));
    setGroups(t, name, []);
    // Its own group, if nobody else is in it.
    t.group.lines = t.group.lines.filter(
      (l) =>
        !(
          is(l, name) &&
          members(l).length === 0 &&
          !t.passwd.lines.some((p) => p[3] === l[2])
        ),
    );
  });
  if (!withHome) return;
  const s = await files.find(a.home, false);
  if (s !== null && s.uid === a.uid && /^\/[^/]+\/./.test(a.home))
    await files.remove(a.home, newJob());
}

export type UserChanges = {
  newName?: string;
  fullName?: string;
  home?: string;
  shell?: string;
  groups?: string[];
  disabled?: boolean;
};

export async function changeUser(name: string, c: UserChanges): Promise<void> {
  if (c.newName !== undefined) checkName(c.newName);
  if (c.home !== undefined && !c.home.startsWith("/"))
    refuse("The home folder's path must begin with a slash.");
  if (c.shell !== undefined && !c.shell.startsWith("/"))
    refuse("The shell's path must begin with a slash.");
  await change((t) => {
    const l = find(t.passwd, name);
    const root = l[2] === "0";
    const now = c.newName ?? name;
    while (l.length < 7) l.push("");
    if (now !== name) {
      if (root) refuse("The administrator's account can't be renamed.");
      if (t.passwd.lines.some((x) => is(x, now)))
        refuse(`There already is an account called ${now}.`);
      l[0] = now;
      for (const x of t.shadow.lines) if (is(x, name)) x[0] = now;
      for (const x of t.group.lines)
        if (members(x).includes(name))
          x[3] = members(x)
            .map((m) => (m === name ? now : m))
            .join(",");
      // Its own group is called as it is.
      for (const x of t.group.lines)
        if (
          is(x, name) &&
          x[2] === l[3] &&
          !t.group.lines.some((o) => is(o, now))
        )
          x[0] = now;
    }
    if (c.fullName !== undefined)
      l[4] = [
        field(c.fullName, "The full name").replaceAll(",", " "),
        ...l[4].split(",").slice(1),
      ].join(",");
    if (c.home !== undefined) l[5] = field(c.home, "The home folder");
    if (c.shell !== undefined) l[6] = field(c.shell, "The shell");
    if (c.groups !== undefined) setGroups(t, now, c.groups);
    if (c.disabled !== undefined) {
      if (root && c.disabled)
        refuse("The administrator's account can't be disabled.");
      const s = shadowLine(t, now);
      // (What's kept stays behind a mark, so that it can be enabled again.)
      if (c.disabled && !/^[!*]/.test(s[1])) s[1] = `!${s[1]}`;
      else if (!c.disabled) s[1] = s[1].replace(/^[!*]+/, "");
    }
  });
}
function shadowLine(t: Tables, name: string): string[] {
  const p = find(t.passwd, name);
  let s = t.shadow.lines.find((l) => is(l, name));
  if (s === undefined)
    t.shadow.lines.push(
      (s = [name, p[1] === "x" ? "!" : p[1], days(), "", "", "", "", "", ""]),
    );
  p[1] = "x";
  while (s.length < 9) s.push("");
  return s;
}

/** Gives somebody a password; an empty one is none. */
export async function setPassword(
  name: string,
  password: string,
): Promise<void> {
  const kept = password === "" ? "" : await encrypt(password);
  await change((t) => {
    const s = shadowLine(t, name);
    s[1] = kept;
    s[2] = days();
  });
}

export async function addGroup(name: string, who: string[]): Promise<void> {
  checkName(name);
  await change((t) => {
    if (t.group.lines.some((l) => is(l, name)))
      refuse(`There already is a group called ${name}.`);
    t.group.lines.push([name, "x", String(freeId(t.group)), who.join(",")]);
  });
}
export async function removeGroup(name: string): Promise<void> {
  await change((t) => {
    const l = find(t.group, name);
    const owner = t.passwd.lines.find(
      (p) => p[3] === l[2] && !p[0].startsWith("#"),
    );
    if (owner !== undefined)
      refuse(
        `${name} is the primary group of ${owner[0]}, and can't be deleted.`,
      );
    if ((id(l[2]) ?? 0) < PEOPLE)
      refuse(`${name} is one of the system's groups, and can't be deleted.`);
    t.group.lines.splice(t.group.lines.indexOf(l), 1);
  });
}
export async function changeGroup(
  name: string,
  c: { newName?: string; members?: string[] },
): Promise<void> {
  if (c.newName !== undefined) checkName(c.newName);
  await change((t) => {
    const l = find(t.group, name);
    while (l.length < 4) l.push("");
    if (c.newName !== undefined && c.newName !== name) {
      if ((id(l[2]) ?? 0) < PEOPLE)
        refuse(`${name} is one of the system's groups, and can't be renamed.`);
      if (t.group.lines.some((x) => is(x, c.newName!)))
        refuse(`There already is a group called ${c.newName}.`);
      l[0] = c.newName;
    }
    if (c.members !== undefined) l[3] = c.members.join(",");
  });
}

// ------------------------------------------------------------ logging on

/** How long after a wrong password the next can be tried (ms). */
const DELAY = 1500;
/** Why somebody can't log on, or null where they can. */
export async function authenticate(
  name: string,
  password: string,
): Promise<string | null> {
  const wrong = async (): Promise<string> => {
    await new Promise((resolve) => setTimeout(resolve, DELAY));
    return "The password is incorrect. Letters in passwords must be typed using the correct case.";
  };
  // (As it's kept now: it may have just been changed.)
  const [passwd, shadow] = [
    await read(PASSWD, 0o644),
    await read(SHADOW, 0o600),
  ];
  const p = passwd.lines.find((l) => is(l, name));
  if (p === undefined) return wrong();
  const s = shadow.lines.find((l) => is(l, name));
  const kept = p[1] !== "x" ? p[1] : (s?.[1] ?? "!");
  if (/^[!*]/.test(kept)) return "This account has been disabled.";
  const expires = s === undefined ? null : id(s[7]);
  if (expires !== null && expires > 0 && wallClock() / 86400000 >= expires)
    return "This account has expired.";
  if (kept === "") return password === "" ? null : wrong();
  if (parse(kept) === null)
    return "This account's password is kept in a way that isn't known here.";
  return (await verify(password, kept)) ? null : wrong();
}
