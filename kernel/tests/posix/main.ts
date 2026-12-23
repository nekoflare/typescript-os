// Runs programs (programs/*.c) in the POSIX kernel, in a kernel of its own that
// has nothing else (tests/GNUmakefile: make posix), and prints what they print
// and how they end.
import {
  print,
  rawMemory,
  runMicrotasks,
  timeNow,
  userBegin,
  userCode,
  userFlush,
  userFlushAll,
  userForget,
  userRoot,
  userRun,
  wallClock,
} from "jsos:intrinsics";
import { programs } from "programs";
import { startGic } from "../../src/hw/irq/aarch64/gic";
import { startInterrupts } from "../../src/hw/irq/x86_64/apic";
import { startFiles } from "../../src/fs/boot";
import { SOUND, device, serialNumber } from "../../src/fs/devices";
import { create } from "../../src/fs/vfs";
import { ROOT, S_IFCHR, S_IFREG } from "../../src/fs/vnode";
import { Posix } from "../../src/posix/kernel";
import { LocalPort } from "../../src/posix/localport";
import { DISPLAY, Server, runtimeDirectory } from "../../src/wayland/server";
import { Desktop } from "./desktop";
import { Disk, filesTest } from "./files";
import { Loopback } from "./serial";
import { Speaker } from "./sound";

async function run(): Promise<void> {
  /** What the kernel has to say: printed where a program is killed. */
  const logged: string[] = [];
  const memory = rawMemory(64 << 20)!;
  // (A disk, which has some of everything on it, but for where a filesystem would begin.)
  const disk = new Disk();
  for (let i = disk.blockSize; i < disk.data.length; i++)
    disk.data[i] = i * 7 + (i >> 9);
  const files = await startFiles({
    memory: () => memory.bytes,
    root: null,
    clock: wallClock,
    device: (source) => (source.replace("/dev/", "") === "sda" ? disk : null),
  });
  disk.onWrite = () => files.devfs!.written("sda", "sda");
  files.setDisks([
    {
      name: "sda",
      sectorSize: disk.blockSize,
      sectors: disk.blocks,
      readOnly: false,
      partId: "",
      partScheme: "",
      parted: false,
      description: "a disk",
      removable: false,
      disk: "sda",
    },
  ]);
  create(
    files.devfs!.root,
    "dsp",
    { type: S_IFCHR, mode: 0o666, uid: 0, gid: 0, rdev: device(SOUND, 0) },
    ROOT,
  );
  // A serial port, and the node of one that isn't there.
  for (const name of ["ttyUSB0", "ttyUSB1"])
    create(
      files.devfs!.root,
      name,
      {
        type: S_IFCHR,
        mode: 0o666,
        uid: 0,
        gid: 0,
        rdev: serialNumber(name)!,
      },
      ROOT,
    );
  const speaker = new Speaker(
    (f) => void posix.kernel.after(posix.kernel.now() + 5, f),
    (m) => posix.sound(m),
  );
  const modem = new Loopback(
    (f) => void posix.kernel.after(posix.kernel.now() + 5, f),
    (m) => posix.serial(m),
  );
  const posix = new Posix({
    now: timeNow,
    wallClock,
    files: new LocalPort(files, memory),
    memory: (n) => {
      const m = rawMemory(n)!;
      m.bytes.fill(0);
      return m;
    },
    contextBytes: userBegin(),
    random: (b) => void b.fill(7),
    log: (line) => void logged.push(line),
    sound: (m) => speaker.receive(m),
    serial: (m) => modem.receive(m),
    run: (cpu, until) => {
      const { pool, root } = cpu.space;
      return userRun(cpu.lo, cpu.hi, pool.lo(root), pool.hi(root), until);
    },
    machine: {
      root: userRoot,
      forget: userForget,
      flush: userFlush,
      flushAll: userFlushAll,
    },
    code: userCode,
  });
  posix.sound({
    type: "sound-outputs",
    outputs: [{ name: "speaker", description: "A speaker" }],
  });
  posix.serial({ type: "serial-ports", names: ["ttyUSB0"] });
  // (DISPLAY in root's runtime directory is where wayland.c looks.)
  if (`${runtimeDirectory(0)}/${DISPLAY}` !== "/run/user/0/wayland-0")
    print("Wayland's socket is elsewhere");
  const desktop = new Desktop(
    (f) => void posix.kernel.after(posix.kernel.now() + 60, f),
  );
  desktop.server = new Server(posix, (m) => desktop.hear(m));
  desktop.server.listen(0, 0);
  const names = Object.keys(programs);
  for (const name of names)
    create(
      files.root,
      name,
      { type: S_IFREG, mode: 0o755, uid: 0, gid: 0, contents: programs[name] },
      ROOT,
    );
  for (const name of names) {
    const tty = posix.openTerminal(24, 80);
    const p = posix.start(`/${name}`, [name], [], tty);
    const end = timeNow() + 60000;
    let out = "";
    while (p.status === null && timeNow() < end) {
      posix.kernel.step(10);
      runMicrotasks();
      for (const c of tty.takeOutput(1 << 20))
        if (c !== 13) out += String.fromCharCode(c);
    }
    print(`--- ${name}`);
    for (const line of out.split("\n").slice(0, -1)) print(line);
    for (const line of desktop.log.splice(0)) print(`desktop: ${line}`);
    for (const line of speaker.log.splice(0)) print(`speaker: ${line}`);
    for (const line of modem.log.splice(0)) print(`modem: ${line}`);
    print(
      p.status === null
        ? "never ends"
        : p.status & 0x7f
          ? `killed by signal ${p.status & 0x7f}`
          : `ended with ${p.status >> 8}`,
    );
    if (p.status !== null && p.status & 0x7f)
      for (const line of logged) print(line);
    logged.length = 0;
    posix.closeTerminal(tty);
  }
}
async function all(): Promise<void> {
  // (For the timer, which ends programs' turns.)
  if (!(__JSOS_ARCH__ === "aarch64" ? startGic() : startInterrupts()))
    print("no interrupts");
  if (!userBegin()) return print("this CPU can't run programs");
  await run();
  Object.assign(globalThis, {
    performance: { now: timeNow },
    setTimeout: (f: () => void) => queueMicrotask(f),
  });
  await filesTest(rawMemory(32 << 20)!.bytes);
}
all().catch((e: unknown) =>
  print(`posix: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`),
);
