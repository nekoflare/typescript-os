// Runs programs (those the file NAMES lists, all in the current directory)
// in the POSIX kernel on Linux, interpreted and by the JIT, and prints what
// they print and how they end. compiler/tests/posix.rs builds and runs it.
import { execCall, execMemory, execSync, imageFile, print, rawMemory, runMicrotasks, timeNow, wallClock } from "jsos:intrinsics";
import { startFiles } from "../../kernel/src/fs/boot";
import { SOUND, device } from "../../kernel/src/fs/devices";
import { create } from "../../kernel/src/fs/vfs";
import { ROOT, S_IFCHR, S_IFREG } from "../../kernel/src/fs/vnode";
import { Posix } from "../../kernel/src/posix/kernel";
import { LocalPort } from "../../kernel/src/posix/localport";
import { DISPLAY, Server, runtimeDirectory } from "../../kernel/src/wayland/server";
import { Desktop } from "./desktop";
import { Disk, filesTest } from "./files";
import { Speaker } from "./sound";
import { Jit } from "../../kernel/src/riscv/jit";
import { A64 } from "../../kernel/src/riscv/jit-a64";
import { X64 } from "../../kernel/src/riscv/jit-x64";

const names = String.fromCharCode(...imageFile("NAMES")!).split("\n").filter((n) => n !== "");

async function run(how: string): Promise<void> {
  /** What the kernel has to say: printed where a program is killed. */
  const logged: string[] = [];
  let jit: Jit | null = null;
  const memory = rawMemory(64 << 20)!;
  // (A disk, which has some of everything on it, but for where a filesystem would begin.)
  const disk = new Disk();
  for (let i = disk.blockSize; i < disk.data.length; i++) disk.data[i] = i * 7 + (i >> 9);
  const files = await startFiles({ memory: () => memory.bytes, root: null, clock: wallClock, device: (source) => (source.replace("/dev/", "") === "sda" ? disk : null) });
  disk.onWrite = () => files.devfs!.written("sda", "sda");
  files.setDisks([{ name: "sda", sectorSize: disk.blockSize, sectors: disk.blocks, readOnly: false, partUuid: "", parted: false, description: "a disk", removable: false, disk: "sda" }]);
  create(files.devfs!.root, "dsp", { type: S_IFCHR, mode: 0o666, uid: 0, gid: 0, rdev: device(SOUND, 0) }, ROOT);
  const speaker = new Speaker((f) => void posix.kernel.after(posix.kernel.now() + 5, f), (m) => posix.sound(m));
  const posix = new Posix({
    now: timeNow,
    wallClock,
    files: new LocalPort(files, memory),
    memory: (n) => rawMemory(n)!,
    random: (b) => void b.fill(7),
    log: (line) => void logged.push(line),
    sound: (m) => speaker.receive(m),
    run: how === "jit" ? (cpu, count) => jit!.run(cpu, count) : undefined,
  });
  posix.sound({ type: "sound-outputs", outputs: [{ name: "speaker", description: "A speaker" }] });
  if (how === "jit") {
    // (Little room for code: it's thrown away now and then.)
    const code = execMemory(256 << 10)!;
    const guest = memory;
    jit =
      __JSOS_ARCH__ === "aarch64"
        ? new Jit(code, guest, new A64(), execCall, (offset, bytes) => {
            const lo = code.lo + offset;
            execSync(lo >>> 0, code.hi + (lo >= 4294967296 ? 1 : 0), bytes);
          })
        : new Jit(code, guest, new X64(), execCall);
  }
  // (DISPLAY in root's runtime directory is where wayland.c looks.)
  if (`${runtimeDirectory(0)}/${DISPLAY}` !== "/run/user/0/wayland-0") print("Wayland's socket is elsewhere");
  const desktop = new Desktop((f) => void posix.kernel.after(posix.kernel.now() + 60, f));
  desktop.server = new Server(posix, (m) => desktop.hear(m));
  desktop.server.listen(0, 0);
  for (const name of names) create(files.root, name, { type: S_IFREG, mode: 0o755, uid: 0, gid: 0, contents: imageFile(name)! }, ROOT);
  for (const name of names) {
    const tty = posix.openTerminal(24, 80);
    const p = posix.start(`/${name}`, [name], [], tty);
    const end = timeNow() + 60000;
    let out = "";
    while (p.status === null && timeNow() < end) {
      posix.kernel.step(10);
      runMicrotasks();
      for (const c of tty.takeOutput(1 << 20)) if (c !== 13) out += String.fromCharCode(c);
    }
    print(`--- ${name} (${how})`);
    for (const line of out.split("\n").slice(0, -1)) print(line);
    for (const line of desktop.log.splice(0)) print(`desktop: ${line}`);
    for (const line of speaker.log.splice(0)) print(`speaker: ${line}`);
    print(p.status === null ? "never ends" : p.status & 0x7f ? `killed by signal ${p.status & 0x7f}` : `ended with ${p.status >> 8}`);
    if (p.status !== null && p.status & 0x7f) for (const line of logged) print(line);
    logged.length = 0;
    posix.closeTerminal(tty);
  }
}
async function all(): Promise<void> {
  // (The interpreter is the same everywhere, and slow under qemu.)
  if (__JSOS_ARCH__ === "x86_64") await run("interpreted");
  await run("jit");
  Object.assign(globalThis, { performance: { now: timeNow }, setTimeout: (f: () => void) => queueMicrotask(f) });
  await filesTest(rawMemory(32 << 20)!.bytes);
}
all().catch((e: unknown) => print(`posix: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`));
