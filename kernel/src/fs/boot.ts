// The filesystem a system starts with: the root, a tmpfs, with the initramfs in it (if
// there's one), and what's mounted there: /dev, /dev/fd, /tmp and /run.
import { DEVICES } from "./devices";
import { makeFileSystem } from "./driver";
import type { BlockDevice, Options } from "./driver";
import "./drivers";
import { codeOf } from "./errors";
import { Frames } from "./frames";
import type { Supply } from "./frames";
import { FileServer } from "./server";
import { unpack } from "./tar";
import { create, find, makeDirectories, pathOf, resolve } from "./vfs";
import { Directory, ROOT, RegularFile, S_IFCHR, S_IFLNK, S_IFREG, setClock, settle } from "./vnode";

const bytes = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));

/** Files every system has, where the image has none of its own: path, permissions, contents. */
const FILES: readonly (readonly [string, number, string])[] = [
  ["/etc/passwd", 0o644, "root:x:0:0:Administrator Account:/root:/bin/bash\nnobody:x:65534:65534:Nobody:/:/usr/bin/nologin\nuser:x:1000:1000:Default User:/home/user:/bin/bash\n"],
  ["/etc/shadow", 0o600, "root::1::::::\nnobody:!*:1::::::\nuser::1::::::\n"],
  ["/etc/group", 0o644, "root:x:0:root\ntty:x:5:\nnobody:x:65534:\nuser:x:1000:\n"],
  ["/etc/hostname", 0o644, "tsos\n"],
  ["/etc/hosts", 0o644, "127.0.0.1\tlocalhost\n"],
  ["/etc/resolv.conf", 0o644, "nameserver 1.1.1.1\nnameserver 8.8.8.8\n"],
  ["/etc/shells", 0o644, "/bin/sh\n/bin/bash\n"],
  ["/etc/motd", 0o644, "Have a nice day.\n"],
  ["/etc/os-release", 0o644, 'NAME="TypeScriptOS"\nPRETTY_NAME="TypeScriptOS 0.1"\nID=tsos\nVERSION="0.1"\n'],
  ["/etc/mtab", 0o644, ""],
];
/** And directories: path, permissions, owner. */
const DIRECTORIES: readonly (readonly [string, number, number])[] = [
  ["/bin", 0o755, 0],
  ["/etc/skel", 0o755, 0],
  ["/home", 0o755, 0],
  ["/home/user", 0o710, 1000],
  ["/root", 0o750, 0],
  ["/usr", 0o755, 0],
  ["/var", 0o755, 0],
];

/** Makes what isn't there yet. */
function seed(root: Directory): void {
  const there = (path: string): boolean => {
    try {
      resolve({ root, who: ROOT }, root, path);
      return true;
    } catch (e) {
      if (codeOf(e) !== "ENOENT") throw e;
      return false;
    }
  };
  for (const [path, mode, owner] of DIRECTORIES) if (!there(path)) makeDirectories(root, path, mode, owner, owner);
  for (const [path, mode, text] of FILES) {
    if (there(path)) continue;
    const slash = path.lastIndexOf("/");
    const name = path.slice(slash + 1);
    const dir = makeDirectories(root, path.slice(0, slash));
    // (What a link there leads to isn't.)
    if (find(dir, name) === undefined) create(dir, name, { type: S_IFREG, mode, uid: 0, gid: 0, contents: bytes(text) }, ROOT);
  }
}

export type Boot = {
  /** The memory files are kept in: a block that others see too, or some as it's needed. */
  memory: Uint8Array | Supply;
  initramfs: Uint8Array | null;
  /** Files of the kernel's own, for everybody to read: path, contents. */
  files?: readonly (readonly [string, Uint8Array])[];
  clock: () => number;
  device?: (source: string) => BlockDevice | null;
};

export function startFiles(b: Boot): FileServer {
  setClock(b.clock);
  const frames = new Frames(b.memory);
  const server = new FileServer(makeFileSystem("tmpfs", null, {}, frames), frames, b.device);
  const root = server.root;
  if (b.initramfs !== null) unpack(b.initramfs, root);
  seed(root);
  for (const [path, contents] of b.files ?? []) {
    const slash = path.lastIndexOf("/");
    const dir = makeDirectories(root, path.slice(0, slash));
    const name = path.slice(slash + 1);
    if (find(dir, name) === undefined) create(dir, name, { type: S_IFREG, mode: 0o644, uid: 0, gid: 0, contents }, ROOT);
  }
  const mount = (type: string, path: string, options: Options, more: { noSuid?: boolean } = {}): Directory => {
    const fs = makeFileSystem(type, null, options, frames);
    server.mounts.mount(fs, makeDirectories(root, path), more);
    return fs.root;
  };
  const dev = mount("tmpfs", "/dev", { mode: "755" }, { noSuid: true });
  for (const [name, mode, rdev, gid] of DEVICES) create(dev, name, { type: S_IFCHR, mode, uid: 0, gid, rdev }, ROOT);
  for (const [fd, name] of ["stdin", "stdout", "stderr"].entries()) create(dev, name, { type: S_IFLNK, mode: 0o777, uid: 0, gid: 0, target: `fd/${fd}` }, ROOT);
  makeDirectories(dev, "pts");
  mount("fdescfs", "/dev/fd", {});
  mount("tmpfs", "/tmp", { mode: "1777" });
  mount("tmpfs", "/run", { mode: "755" }, { noSuid: true });
  writeMountTable(server);
  return server;
}

/** Says in /etc/mtab what's mounted, for programs (getmntent). */
export async function writeMountTable(s: FileServer): Promise<void> {
  const escape = (t: string): string => t.replace(/[ \t\n\\]/g, (c) => `\\${c.charCodeAt(0).toString(8).padStart(3, "0")}`);
  const lines = s.mounts.mounts.map((m) => {
    const options = [m.fs.readOnly ? "ro" : "rw", ...(m.noSuid ? ["nosuid"] : [])].join(",");
    return `${escape(m.source)} ${escape(m.covered === null ? "/" : pathOf(m.covered, s.root))} ${m.fs.type} ${options} 0 0\n`;
  });
  try {
    const n = await settle(() => resolve({ root: s.root, who: ROOT }, s.root, "/etc/mtab"));
    if (!(n instanceof RegularFile)) return;
    const text = bytes(lines.join(""));
    await settle(() => n.truncate(0));
    await settle(() => n.write(text, 0, true));
  } catch (e) {
    // (It's nobody's duty to have one.)
    if (codeOf(e) === "EIO") throw e;
  }
}
