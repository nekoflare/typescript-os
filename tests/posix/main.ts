// Runs programs (those the file NAMES lists, all in the current directory)
// in the POSIX kernel on Linux, interpreted and by the JIT, and prints what
// they print and how they end. compiler/tests/posix.rs builds and runs it.
import { execCall, execMemory, execSync, imageFile, print, rawMemory, timeNow, wallClock } from "jsos:intrinsics";
import { Posix } from "../../kernel/src/posix/kernel";
import { RegularFile } from "../../kernel/src/posix/vfs";
import { DISPLAY, Server, runtimeDirectory } from "../../kernel/src/wayland/server";
import { Desktop } from "./desktop";
import { Jit } from "../../kernel/src/riscv/jit";
import { A64 } from "../../kernel/src/riscv/jit-a64";
import { X64 } from "../../kernel/src/riscv/jit-x64";

const names = String.fromCharCode(...imageFile("NAMES")!).split("\n").filter((n) => n !== "");

function run(how: string): void {
  /** What the kernel has to say: printed where a program is killed. */
  const logged: string[] = [];
  let jit: Jit | null = null;
  const posix = new Posix(
    {
      now: timeNow,
      wallClock,
      memory: (n) => rawMemory(n)!,
      random: (b) => void b.fill(7),
      log: (line) => void logged.push(line),
      guestMemory: 64 << 20,
      run: how === "jit" ? (cpu, count) => jit!.run(cpu, count) : undefined,
    },
    null,
  );
  if (how === "jit") {
    // (Little room for code: it's thrown away now and then.)
    const code = execMemory(256 << 10)!;
    const guest = posix.kernel.pool.memory;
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
  for (const name of names) posix.root.root.insert(name, new RegularFile(posix.root, 0o755, 0, 0, imageFile(name)!));
  for (const name of names) {
    const tty = posix.openTerminal(24, 80);
    const p = posix.start(`/${name}`, [name], [], tty);
    const end = timeNow() + 60000;
    let out = "";
    while (p.status === null && timeNow() < end) {
      posix.kernel.step(10);
      for (const c of tty.takeOutput(1 << 20)) if (c !== 13) out += String.fromCharCode(c);
    }
    print(`--- ${name} (${how})`);
    for (const line of out.split("\n").slice(0, -1)) print(line);
    for (const line of desktop.log.splice(0)) print(`desktop: ${line}`);
    print(p.status === null ? "never ends" : p.status & 0x7f ? `killed by signal ${p.status & 0x7f}` : `ended with ${p.status >> 8}`);
    if (p.status !== null && p.status & 0x7f) for (const line of logged) print(line);
    logged.length = 0;
    posix.closeTerminal(tty);
  }
}
// (The interpreter is the same everywhere, and slow under qemu.)
if (__JSOS_ARCH__ === "x86_64") run("interpreted");
run("jit");
