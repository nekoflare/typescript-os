// The filesystem a system starts with: the root, which is on a disk (or, without one that
// has it, in memory), with what every system has where that isn't there; and what's
// mounted on it: /dev, /dev/fd, /tmp and /run.
import { DEVICES } from "./devices";
import type { DevFs } from "./devfs";
import { makeFileSystem } from "./driver";
import type { BlockDevice, Options } from "./driver";
import "./drivers";
import { codeOf } from "./errors";
import { IMAGE_FILES, PICTURES } from "@/pictures";
import { Frames } from "./frames";
import type { Supply } from "./frames";
import type { Device } from "./protocol";
import { FileServer } from "./server";
import { create, find, makeDirectories, pathOf, resolve } from "./vfs";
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
  __JSOS_ARCH__ === "aarch64"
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
  if (!made) await settle(() => node.truncate(0));
  for (let done = 0; done < contents.length;)
    done += await settle(() => node.write(contents.subarray(done), done, true));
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
/** Makes what isn't there yet. */
async function seed(root: Directory): Promise<void> {
  for (const [path, mode, owner] of DIRECTORIES) {
    if (await there(root, path)) continue;
    await settle(() => makeDirectories(root, path, mode, owner, owner));
    for (const [dir, name, target] of LINKS)
      if (dir === path) await makeLink(root, `${dir}/${name}`, target, owner);
  }
  for (const [path, mode, text] of FILES)
    if (!(await there(root, path)))
      await makeFile(root, path, mode, bytes(text));
}

export type Boot = {
  /** The memory files are kept in: a block that others see too, or some as it's needed; whether there's a userland (whose programs are there too). */
  memory: (userland: boolean) => Uint8Array | Supply;
  /** What the root is on (null: it's in memory). */
  root: { type: string; source: string; device: BlockDevice } | null;
  /** Files of the kernel's own, for everybody to read: path, contents; and those it keeps as it has them (the stock keyboard layouts). */
  files?: readonly (readonly [string, Uint8Array])[];
  current?: readonly (readonly [string, Uint8Array])[];
  clock: () => number;
  device?: (source: string) => BlockDevice | null;
  /** The devices there are. */
  devices?: () => Promise<Omit<Device, "mounted">[]>;
  /** What random bytes are from. */
  random?: (out: Uint8Array) => void;
};

export async function startFiles(b: Boot): Promise<FileServer> {
  setClock(b.clock);
  const frames = new Frames();
  const { root: on } = b;
  const fs = await settle(() =>
    on === null
      ? makeFileSystem("tmpfs", null, {}, frames)
      : makeFileSystem(on.type, on.device, {}, frames),
  );
  frames.start(b.memory(on !== null && (await there(fs.root, USERLAND))));
  const server = new FileServer(fs, frames, {
    device: b.device,
    devices: b.devices,
    source: on?.source,
    random: b.random,
  });
  const root = server.root;
  await seed(root);
  for (const [path, contents] of b.files ?? [])
    await makeFile(root, path, 0o644, contents);
  for (const [path, contents] of b.current ?? [])
    await makeFile(root, path, 0o644, contents, true);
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
  await makeLink(root, "/etc/mtab", "../run/mtab");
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
/** /etc/fstab's lines, as getmntent reads them (spaces as \040). */
export function parseTable(text: string): TableEntry[] {
  const field = (f: string): string =>
    f.replace(/\\([0-7]{3})/g, (_, o: string) =>
      String.fromCharCode(parseInt(o, 8)),
    );
  const out: TableEntry[] = [];
  for (const line of text.split("\n")) {
    const f = line.replace(/#.*/, "").trim().split(/\s+/);
    if (f.length < 3 || f[0] === "") continue;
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
 */
export async function mountTable(
  server: FileServer,
  disk: (
    spec: string,
    wait: boolean,
  ) => Promise<{ name: string; type: string } | null>,
  print: (s: string) => void,
): Promise<void> {
  const root = server.root;
  let file: Vnode;
  try {
    file = await settle(() => resolve({ root, who: ROOT }, root, "/etc/fstab"));
  } catch {
    return;
  }
  if (!(file instanceof RegularFile)) return;
  const node = file;
  const bytes = new Uint8Array(Math.min(node.size, 1 << 16));
  for (let done = 0; done < bytes.length;) {
    const n = await settle(() => node.read(bytes.subarray(done), done));
    if (n === 0) break;
    done += n;
  }
  for (const e of parseTable(new TextDecoder().decode(bytes))) {
    if (
      e.file === "/" ||
      e.type === "swap" ||
      e.file === "none" ||
      e.options.includes("noauto")
    )
      continue;
    const say = (why: string): void =>
      print(`filesystem: /etc/fstab: ${e.spec} on ${e.file}: ${why}`);
    // What's in memory has no disk; what's on one is found as root= names it.
    let source = e.spec;
    let type = e.type;
    if (!["tmpfs", "devfs", "fdescfs"].includes(type)) {
      const found = await disk(e.spec, !e.options.includes("nofail"));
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
