// The filesystem a system starts with: the root, which is on a disk (or, without one that
// has it, in memory), with what every system has where that isn't there; and what's
// mounted on it: /dev, /dev/fd, /tmp and /run.
import { DEVICES } from "./devices";
import type { DevFs } from "./devfs";
import { makeFileSystem } from "./driver";
import type { BlockDevice, Options } from "./driver";
import "./drivers";
import { codeOf } from "./errors";
import { LAYOUTS } from "@/layout-files";
import { IMAGE_FILES, PICTURES } from "@/pictures";
import { Frames } from "./frames";
import type { Supply } from "./frames";
import type { Device } from "./protocol";
import { FileServer } from "./server";
import { makePlace, setStreamed } from "./streamed";
import type { Streamed, StreamedDirectory, StreamedNode } from "./streamed";
import { create, find, makeDirectories, pathOf, resolve, take } from "./vfs";
import {
  Directory,
  ROOT,
  RegularFile,
  S_IFCHR,
  S_IFLNK,
  S_IFREG,
  setClock,
  settle,
} from "./vnode";
import type { Vnode } from "./vnode";

/** What a system with programs to run has: what loads them, for this CPU. */
const USERLAND =
  __JSOS_USER_ARCH__ === "aarch64"
    ? "/usr/lib/ld-tsos-aarch64.so.1"
    : "/usr/lib/ld-tsos-x86-64.so.1";

const bytes = (s: string): Uint8Array =>
  Uint8Array.from(s, (c) => c.charCodeAt(0));

/** Files every system has, where the image has none of its own: path, permissions, contents. */
const FILES: readonly (readonly [string, number, string])[] = [
  [
    "/etc/passwd",
    0o644,
    "root:x:0:0:Administrator Account:/root:/bin/bash\nnobody:x:65534:65534:Nobody:/:/usr/bin/nologin\nuser:x:1000:1000:Default User:/home/user:/bin/bash\n",
  ],
  ["/etc/shadow", 0o600, "root::1::::::\nnobody:!*:1::::::\nuser::1::::::\n"],
  [
    "/etc/group",
    0o644,
    "root:x:0:root\ntty:x:5:\nnobody:x:65534:\nuser:x:1000:\n",
  ],
  ["/etc/hostname", 0o644, "tsos\n"],
  ["/etc/hosts", 0o644, "127.0.0.1\tlocalhost\n"],
  ["/etc/resolv.conf", 0o644, "nameserver 1.1.1.1\nnameserver 8.8.8.8\n"],
  ["/etc/shells", 0o644, "/bin/sh\n/bin/bash\n"],
  ["/etc/motd", 0o644, "Have a nice day.\n"],
  [
    "/etc/os-release",
    0o644,
    'NAME="TypeScriptOS"\nPRETTY_NAME="TypeScriptOS 0.1"\nID=tsos\nVERSION="0.1"\n',
  ],
];
/** And directories: path, permissions, owner. */
const DIRECTORIES: readonly (readonly [string, number, number])[] = [
  ["/bin", 0o755, 0],
  ["/boot", 0o755, 0],
  ["/etc/skel", 0o755, 0],
  ["/etc/skel/Desktop", 0o755, 0],
  ["/home", 0o755, 0],
  ["/home/user", 0o710, 1000],
  ["/home/user/Desktop", 0o755, 1000],
  ["/root", 0o750, 0],
  ["/usr", 0o755, 0],
  ["/var", 0o755, 0],
];

/** Links that are made with the directory they're in: the kernel's own pictures, on desktops. */
const LINKS = ["/etc/skel/Desktop", "/home/user/Desktop"].flatMap((dir) =>
  IMAGE_FILES.map((name): [string, string, string] => [
    dir,
    name,
    `${PICTURES}/${name}`,
  ]),
);

/** What's there, through links. */
const there = (root: Directory, path: string): Promise<boolean> =>
  settle(() => {
    try {
      resolve({ root, who: ROOT }, root, path);
      return true;
    } catch (e) {
      if (codeOf(e) !== "ENOENT") throw e;
      return false;
    }
  });
const split = (path: string): [string, string] => {
  const slash = path.lastIndexOf("/");
  return [path.slice(0, slash), path.slice(slash + 1)];
};
/** Makes a file, if there isn't one (nor a link that leads nowhere); `current`: or puts these contents in the one there is, if they're others. */
async function makeFile(
  root: Directory,
  path: string,
  mode: number,
  contents: Uint8Array,
  current = false,
): Promise<void> {
  const [parent, name] = split(path);
  const [node, made] = await settle((): [Vnode | undefined, boolean] => {
    const dir = makeDirectories(root, parent);
    const there = find(dir, name);
    return there === undefined
      ? [create(dir, name, { type: S_IFREG, mode, uid: 0, gid: 0 }, ROOT), true]
      : [there, false];
  });
  if (
    !(node instanceof RegularFile) ||
    (!made && (!current || (await same(node, contents))))
  )
    return;
  try {
    if (!made) await settle(() => node.truncate(0));
    for (let done = 0; done < contents.length;)
      done += await settle(() =>
        node.write(contents.subarray(done), done, true),
      );
  } catch (e) {
    // (Without all of it, it isn't there: the next start makes it.)
    await settle(() => take(makeDirectories(root, parent), name, node));
    throw e;
  }
}
/** Whether a file has these contents. */
async function same(node: RegularFile, contents: Uint8Array): Promise<boolean> {
  if (node.size !== contents.length) return false;
  const have = new Uint8Array(contents.length);
  for (let done = 0; done < have.length;) {
    const n = await settle(() => node.read(have.subarray(done), done));
    if (n === 0) return false;
    done += n;
  }
  return have.every((b, i) => b === contents[i]);
}
async function makeLink(
  root: Directory,
  path: string,
  target: string,
  owner = 0,
): Promise<void> {
  const [parent, name] = split(path);
  await settle(() => {
    const dir = makeDirectories(root, parent);
    if (find(dir, name) === undefined)
      create(
        dir,
        name,
        { type: S_IFLNK, mode: 0o777, uid: owner, gid: owner, target },
        ROOT,
      );
  });
}
/** Makes something of what every system has: whether it could. Where not (there's no room, or something else is in its place), that's said, and the system does without it. */
type Attempt = (path: string, make: () => Promise<void>) => Promise<boolean>;
const attempting =
  (print: (s: string) => void): Attempt =>
  async (path, make) => {
    try {
      await make();
      return true;
    } catch (e) {
      print(`filesystem: ${path} can't be made: ${whyOf(e)}`);
      return false;
    }
  };
const whyOf = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

/** Makes what isn't there yet. */
async function seed(root: Directory, attempt: Attempt): Promise<void> {
  for (const [path, mode, owner] of DIRECTORIES)
    await attempt(path, async () => {
      if (await there(root, path)) return;
      await settle(() => makeDirectories(root, path, mode, owner, owner));
      for (const [dir, name, target] of LINKS)
        if (dir === path) await makeLink(root, `${dir}/${name}`, target, owner);
    });
  for (const [path, mode, text] of FILES)
    await attempt(path, async () => {
      if (!(await there(root, path)))
        await makeFile(root, path, mode, bytes(text));
    });
}

/** Where the kernel's own files are on /usr: in memory, where that can't be written. */
const OWN = [PICTURES, split(LAYOUTS)[0]];
/** Which streamed tree's files outside /usr are here. */
const INSTALLED = "/var/db/tsos/streamed";
/** What isn't copied from it: /usr is where it's mounted, and the others are this system's own. */
const NOT_COPIED = new Set(["usr", "dev", "run", "tmp", "boot", "etc/fstab"]);
/**
 * Copies what a streamed userland has outside /usr to the root, where that isn't there:
 * once, for each version of it.
 */
async function install(
  root: Directory,
  tree: Streamed,
  print: (s: string) => void,
): Promise<void> {
  const version = bytes(tree.version);
  try {
    const node = await settle(() =>
      resolve({ root, who: ROOT }, root, INSTALLED),
    );
    if (node instanceof RegularFile && (await same(node, version))) return;
  } catch (e) {
    if (codeOf(e) !== "ENOENT") throw e;
  }
  const failed: string[] = [];
  const copy = async (dir: StreamedDirectory, at: string): Promise<void> => {
    const one = async (name: string, e: StreamedNode): Promise<void> => {
      const path = `${at}/${name}`;
      if (NOT_COPIED.has(path.slice(1))) return;
      if (e.kind === "link") {
        // (A directory with nothing in it, where a link is to be, is an older system's.)
        await settle(() => {
          const node = find(root, name);
          if (at === "" && node instanceof Directory && node.isEmpty())
            root.unlink(name, node);
        });
        return makeLink(root, path, e.target, e.uid);
      }
      if (e.kind === "directory") {
        await settle(() => makeDirectories(root, path, e.mode, e.uid, e.gid));
        return copy(e, path);
      }
      if (await there(root, path)) return;
      const contents = await tree.read(e, 0, e.size);
      return makeFile(root, path, e.mode, contents);
    };
    await Promise.all(
      [...dir.entries].map(([name, e]) =>
        one(name, e).catch(
          (x: unknown) => void failed.push(`${at}/${name}: ${whyOf(x)}`),
        ),
      ),
    );
  };
  await copy(tree.root, "");
  if (failed.length === 0)
    return makeFile(root, INSTALLED, 0o644, version, true);
  // (The next start tries again.)
  print(
    `filesystem: ${failed.length} of the userland's files can't be made: ${failed[0]}`,
  );
}

export type Boot = {
  /** The memory files are kept in: a block that others see too, or some as it's needed; whether there's a userland (whose programs are there too). */
  memory: (userland: boolean) => Uint8Array | Supply;
  /** What the root is on (null: it's in memory). */
  root: { type: string; source: string; device: BlockDevice } | null;
  /** Files that are fetched as they're read: the userland, on the web. */
  streamed?: Streamed | null;
  /** Files of the kernel's own, for everybody to read: path, contents; and those it keeps as it has them (the stock keyboard layouts). */
  files?: readonly (readonly [string, Uint8Array])[];
  current?: readonly (readonly [string, Uint8Array])[];
  clock: () => number;
  device?: (source: string) => BlockDevice | null;
  /** The devices there are. */
  devices?: () => Promise<Omit<Device, "mounted">[]>;
  /** What random bytes are from. */
  random?: (out: Uint8Array) => void;
  /** Where it says what can't be made of what every system has. */
  print?: (s: string) => void;
};

export async function startFiles(b: Boot): Promise<FileServer> {
  setClock(b.clock);
  const frames = new Frames();
  const { root: on, print = () => {} } = b;
  const attempt = attempting(print);
  const fs = await settle(() =>
    on === null
      ? makeFileSystem("tmpfs", null, {}, frames)
      : makeFileSystem(on.type, on.device, {}, frames),
  );
  const streamed = b.streamed ?? null;
  frames.start(
    b.memory(
      streamed !== null || (on !== null && (await there(fs.root, USERLAND))),
    ),
  );
  const server = new FileServer(fs, frames, {
    device: b.device,
    devices: b.devices,
    source: on?.source,
    random: b.random,
  });
  const root = server.root;
  const mount = async (
    type: string,
    path: string,
    options: Options,
    more: { noSuid?: boolean } = {},
  ): Promise<Directory> => {
    const m = makeFileSystem(type, null, options, frames);
    const dir = await settle(() => makeDirectories(root, path));
    server.mounts.mount(m, dir, more);
    return m.root;
  };
  if (streamed !== null) {
    setStreamed(streamed);
    for (const path of OWN) makePlace(streamed, path);
    await install(root, streamed, print).catch((e: unknown) =>
      print(`filesystem: ${INSTALLED}: ${whyOf(e)}`),
    );
    await mount("streamed", "/usr", { dir: "usr" });
    for (const path of OWN) await mount("tmpfs", path, { mode: "755" });
  }
  await seed(root, attempt);
  for (const [path, contents] of b.files ?? [])
    await attempt(path, () => makeFile(root, path, 0o644, contents));
  for (const [path, contents] of b.current ?? [])
    await attempt(path, () => makeFile(root, path, 0o644, contents, true));
  const dev = await mount("devfs", "/dev", {}, { noSuid: true });
  server.devfs = dev.fs as DevFs;
  for (const [name, mode, rdev, gid] of DEVICES)
    create(dev, name, { type: S_IFCHR, mode, uid: 0, gid, rdev }, ROOT);
  for (const [fd, name] of ["stdin", "stdout", "stderr"].entries())
    create(
      dev,
      name,
      { type: S_IFLNK, mode: 0o777, uid: 0, gid: 0, target: `fd/${fd}` },
      ROOT,
    );
  makeDirectories(dev, "pts");
  await mount("fdescfs", "/dev/fd", {});
  await mount("tmpfs", "/tmp", { mode: "1777" });
  const run = await mount("tmpfs", "/run", { mode: "755" }, { noSuid: true });
  // (What's mounted is this time's only.)
  create(run, "mtab", { type: S_IFREG, mode: 0o644, uid: 0, gid: 0 }, ROOT);
  await attempt("/etc/mtab", () => makeLink(root, "/etc/mtab", "../run/mtab"));
  await writeMountTable(server);
  return server;
}

/** A line of /etc/fstab: what (a disk as `root=` names one, or a filesystem's name), where, its type, its options. */
export type TableEntry = {
  spec: string;
  file: string;
  type: string;
  options: string[];
};
/** /etc/fstab's lines, as getmntent reads them (spaces as \040; comments are lines of their own); `odd` is told of those that aren't entries. */
export function parseTable(
  text: string,
  odd: (line: string) => void = () => {},
): TableEntry[] {
  const field = (f: string): string =>
    f.replace(/\\([0-7]{3})/g, (_, o: string) =>
      String.fromCharCode(parseInt(o, 8)),
    );
  const out: TableEntry[] = [];
  for (const line of text.split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f[0] === "" || f[0].startsWith("#")) continue;
    if (f.length < 3) {
      odd(line.trim());
      continue;
    }
    out.push({
      spec: field(f[0]),
      file: field(f[1]),
      type: f[2],
      options: (f[3] ?? "defaults").split(",").filter((o) => o !== ""),
    });
  }
  return out;
}
/**
 * Mounts what /etc/fstab says, as root, as the system starts: all but the root, swap and what's
 * `noauto`. `disk` finds a disk as `root=` would name it (waiting for it, unless the entry is
 * `nofail`), and says what's on it. Whatever can't be mounted is told of, and the rest is.
 * Without a table, /boot is the partition the kernel was read from (`kernel`, as `root=` would
 * name it; null: nobody knows), only to be read.
 */
export async function mountTable(
  server: FileServer,
  disk: (
    spec: string,
    wait: boolean,
  ) => Promise<{ name: string; type: string } | null>,
  print: (s: string) => void,
  kernel: string | null,
): Promise<void> {
  const root = server.root;
  let file: Vnode | null;
  try {
    file = await settle(() => resolve({ root, who: ROOT }, root, "/etc/fstab"));
  } catch {
    file = null;
  }
  let table: TableEntry[];
  if (file instanceof RegularFile) {
    const node = file;
    const bytes = new Uint8Array(Math.min(node.size, 1 << 16));
    for (let done = 0; done < bytes.length;) {
      const n = await settle(() => node.read(bytes.subarray(done), done));
      if (n === 0) break;
      done += n;
    }
    table = parseTable(new TextDecoder().decode(bytes), (line) =>
      print(`filesystem: /etc/fstab: ${line}: that's no entry`),
    );
  } else {
    if (file !== null || kernel === null) return;
    table = [{ spec: kernel, file: "/boot", type: "auto", options: ["ro"] }];
  }
  table = table.filter(
    (e) =>
      e.file !== "/" &&
      e.type !== "swap" &&
      e.file !== "none" &&
      !e.options.includes("noauto"),
  );
  // What's in memory has no disk; what's on one is found as root= names it: all at once, as each may be waited for.
  const disks = table.map((e) =>
    ["tmpfs", "devfs", "fdescfs"].includes(e.type)
      ? null
      : disk(e.spec, !e.options.includes("nofail")).catch(() => null),
  );
  for (const [i, e] of table.entries()) {
    const say = (why: string): void =>
      print(
        `filesystem: ${file === null ? "" : "/etc/fstab: "}${e.spec} on ${e.file}: ${why}`,
      );
    let source = e.spec;
    let type = e.type;
    if (disks[i] !== null) {
      const found = await disks[i];
      if (found === null) {
        say("there's no such disk");
        continue;
      }
      source = found.name;
      if (type === "auto" || type === "msdos") type = found.type;
    }
    const options: Record<string, string> = {};
    for (const o of e.options) {
      const eq = o.indexOf("=");
      if (eq >= 0) options[o.slice(0, eq)] = o.slice(eq + 1);
      else if (o === "ro" || o === "nosuid" || o === "nodev") options[o] = "";
    }
    try {
      await settle(() => {
        const on = resolve({ root, who: ROOT }, root, e.file);
        if (!(on instanceof Directory)) throw new Error("it isn't a directory");
        server.mountOn(on, type, source, options);
      });
    } catch (err) {
      say(err instanceof Error ? err.message : String(err));
    }
  }
  await writeMountTable(server);
}
/** Says in /etc/mtab what's mounted, for programs (getmntent). */
export async function writeMountTable(s: FileServer): Promise<void> {
  const escape = (t: string): string =>
    t.replace(
      /[ \t\n\\]/g,
      (c) => `\\${c.charCodeAt(0).toString(8).padStart(3, "0")}`,
    );
  const lines = s.mounts.mounts.map((m) => {
    const options = [
      m.fs.readOnly ? "ro" : "rw",
      ...(m.noSuid ? ["nosuid"] : []),
      ...(m.noDev ? ["nodev"] : []),
    ].join(",");
    return `${escape(m.source)} ${escape(m.covered === null ? "/" : pathOf(m.covered, s.root))} ${m.fs.type} ${options} 0 0\n`;
  });
  try {
    const n = await settle(() =>
      resolve({ root: s.root, who: ROOT }, s.root, "/etc/mtab"),
    );
    if (!(n instanceof RegularFile)) return;
    const text = bytes(lines.join(""));
    await settle(() => n.truncate(0));
    await settle(() => n.write(text, 0, true));
  } catch (e) {
    // (It's nobody's duty to have one.)
    if (codeOf(e) === "EIO") throw e;
  }
}
