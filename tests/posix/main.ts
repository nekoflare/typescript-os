// Runs programs (PROGRAMS: a directory; NAMES: which) in the POSIX kernel on
// the host, interpreted and by the JIT, and prints what they print and how
// they end. compiler/tests/posix.rs builds and runs it.
import { bootOption, execCall, execMemory, imageFile, print, rawMemory, timeNow, wallClock } from "jsos:intrinsics";
import { Posix } from "../../kernel/src/posix/kernel";
import { RegularFile } from "../../kernel/src/posix/vfs";
import { Jit } from "../../kernel/src/riscv/jit";

function run(how: string): void {
  let jit: Jit | null = null;
  const posix = new Posix(
    {
      now: timeNow,
      wallClock,
      memory: (n) => rawMemory(n)!,
      random: (b) => void b.fill(7),
      log: () => {},
      guestMemory: 64 << 20,
      run: how === "jit" ? (cpu, count) => jit!.run(cpu, count) : undefined,
    },
    null,
  );
  // (Little room for code: it's thrown away now and then.)
  if (how === "jit") jit = new Jit(execMemory(256 << 10)!, posix.kernel.pool.memory, execCall);
  for (const name of bootOption("NAMES")!.split(" ")) {
    const file = imageFile(`${bootOption("PROGRAMS")}/${name}`)!;
    posix.root.root.insert(name, new RegularFile(posix.root, 0o755, 0, 0, file));
  }
  for (const name of bootOption("NAMES")!.split(" ")) {
    const tty = posix.openTerminal(24, 80);
    const p = posix.start(`/${name}`, [name], [], tty);
    const end = timeNow() + 20000;
    let out = "";
    while (p.status === null && timeNow() < end) {
      posix.kernel.step(10);
      for (const c of tty.takeOutput(1 << 20)) if (c !== 13) out += String.fromCharCode(c);
    }
    print(`--- ${name} (${how})`);
    for (const line of out.split("\n").slice(0, -1)) print(line);
    print(p.status === null ? "never ends" : `ended with ${p.status >> 8}`);
    posix.closeTerminal(tty);
  }
}
run("interpreted");
run("jit");
