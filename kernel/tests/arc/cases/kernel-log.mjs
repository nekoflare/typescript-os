// /var/log/kernel.log (src/hw/kernellog.ts): that all that's printed is
// there, whole lines and in order, whatever the moments it's written at; that
// what the kernel's memory lost is said; that it has an end, and a disk
// that's full doesn't make more of it; and that nobody's names are in it.
import esbuild from "esbuild";
import { readFileSync } from "node:fs";
import { test } from "../rig.mjs";

const { code } = await esbuild.transform(
  readFileSync(new URL("../../../src/hw/kernellog.ts", import.meta.url)),
  { loader: "ts" },
);
const { KernelLog, Public } = await import(
  `data:text/javascript,${encodeURIComponent(code)}`
);
const KEPT = 256 << 10;

/** The kernel's memory of what was printed, and files. */
function machine() {
  const m = {
    ...{ all: Buffer.alloc(0), files: new Map(), begun: [], now: 0 },
    ...{ told: [], full: false, room: Infinity, appends: 0 },
    print: (s) => void (m.all = Buffer.concat([m.all, Buffer.from(s)])),
  };
  const none = () => {
    if (m.full) throw new Error("no space left");
  };
  m.log = new KernelLog(
    {
      logged: () => m.all.length,
      log: (from, to) =>
        new Uint8Array(m.all.subarray(Math.max(from, m.all.length - KEPT), to)),
    },
    {
      async begin(name) {
        await null;
        none();
        m.begun.push(name);
        m.files.set(name, "HEAD\n");
        return name;
      },
      async append(path, bytes) {
        await null;
        none();
        m.appends++;
        m.files.set(path, m.files.get(path) + Buffer.from(bytes).toString());
      },
    },
    () => m.now,
    (why) => m.told.push(why),
  );
  /** The lines of a file but for those that say the time, and what it begins with. */
  m.lines = (name = "kernel") =>
    m.files
      .get(name)
      .split("\n")
      .slice(3, -1)
      .filter((l) => !/^-- [\d.]+ s$/.test(l));
  return m;
}

test("kernel log: all of it, in whole lines", async (t) => {
  const m = machine();
  const said = [];
  let seed = 5;
  const below = (n) => (seed = (seed * 48271) % 2147483647) % n;
  for (let i = 0; i < 3000; i++) {
    const line = `line ${i} ${"äx".repeat(below(20))}`;
    said.push(line);
    // (In pieces, as C prints some; whoever writes it comes in between.)
    const bytes = Buffer.from(`${line}\n`);
    const cut = below(bytes.length);
    m.all = Buffer.concat([m.all, bytes.subarray(0, cut)]);
    if (below(5) === 0) void m.log.keep();
    if (below(20) === 0) await m.log.keep();
    m.all = Buffer.concat([m.all, bytes.subarray(cut)]);
    m.now += below(300);
  }
  await m.log.keep();
  t.same("every line once", m.lines().join("\n"), said.join("\n"));
  t.check("and nothing is behind", !m.log.behind);
  t.check("with times", /\n-- [\d.]+ s\n/.test(m.files.get("kernel")));
  const { appends } = m;
  await m.log.keep();
  t.same("nothing new: nothing's written", m.appends, appends);
});

test("kernel log: what was lost is said", async (t) => {
  const m = machine();
  m.print("the start\n");
  await m.log.keep();
  const line = `${"y".repeat(99)}\n`;
  m.print(line.repeat(4000));
  m.print("the end\n");
  await m.log.keep();
  const [first, note, ...rest] = m.lines();
  t.same("the start", first, "the start");
  const missing = Number(/^\((\d+) bytes are missing here/.exec(note)?.[1]);
  t.same("so much", missing + rest.join("\n").length + 1, 4000 * 100 + 8);
  t.check(
    "and then whole lines",
    rest.slice(0, -1).every((l) => l.length === 99),
  );
  t.same("the end", rest.at(-1), "the end");
});

test("kernel log: it has an end", async (t) => {
  const m = machine();
  m.print("the start\n");
  for (let i = 0; i < 100; i++) {
    m.print(`${i} ${"z".repeat(95)}\n`.repeat(1000));
    await m.log.keep();
  }
  t.same("the first is the boot's", m.lines()[0], "the start");
  t.check("as long as it may be", m.files.get("kernel").length < 2.4 * 2 ** 20);
  t.check(
    "it says where it goes on",
    /kernel-late\.log/.test(m.lines().at(-1)),
  );
  t.check(
    "a new one each time",
    m.begun.length >= 7 && m.begun.slice(1).every((n) => n === "kernel-late"),
    m.begun.join(),
  );
  t.check(
    "the last is there",
    m.lines("kernel-late").at(-1)?.startsWith("99 "),
  );
  t.check("and small", m.files.get("kernel-late").length < 1.4 * 2 ** 20);
});

test("kernel log: a full disk", async (t) => {
  const m = machine();
  m.print("one\n");
  await m.log.keep();
  m.full = true;
  m.print("two\n");
  await m.log.keep();
  t.same("it's told", m.told, ["no space left"]);
  // What's told is printed, too: that doesn't go round and round.
  m.print("no space left\n");
  t.check("not at once again", !m.log.behind);
  m.now += 61000;
  t.check("but later", m.log.behind);
  await m.log.keep();
  t.same("without a word", m.told.length, 1);
  m.full = false;
  m.now += 61000;
  await m.log.keep();
  t.same("nothing's lost", m.lines(), ["one", "two", "no space left"]);

  const never = machine();
  never.full = true;
  never.print("one\n");
  await never.log.keep();
  never.full = false;
  never.now += 1e6;
  t.check("without a file it's not tried again", !never.log.behind);
  t.same("so older logs stay", never.begun, []);
});

test("kernel log: nobody's names", async (t) => {
  const p = new Public();
  for (const [line, shown] of [
    ["terminal: $ cat /home/anna/diary.txt", null],
    ["terminal: anna@tsos:~$ ls", null],
    ["shell: anna logs on", null],
    ["shell: anna can't log on: no", null],
    ["shell: opens /home/anna/Desktop/me.png", null],
    ["shell: look aero", "shell: look aero"],
    ["shell: shutting down", "shell: shutting down"],
    ["users: added anna", null],
    ["files: shows /home/anna", null],
    ["notepad: opened /home/anna/a.txt (3 characters)", null],
    ["netbios: ANNAS-PC is at 192.168.1.4", null],
    ["display: wallpaper anna.png", null],
    ["display: 1920x1080 at 100 Hz", "display: 1920x1080 at 100 Hz"],
    ["wm: open DOOM (RT)", "wm: open DOOM (RT)"],
    ["wm: open Image Viewer: /home/anna/me.png", "wm: open Image Viewer"],
    ["wm: open anna@tsos: ~: 12", null],
    ["wm: open my diary: 12", null],
    ["wm: close my diary", null],
    ["wm: close me.png - Image Viewer", null],
    ["wm: close DOOM (RT)", "wm: close DOOM (RT)"],
    ["wm: focus me.png - Image Viewer", null],
    ["wm: open modal dialog Save As over diary.txt - Notepad", null],
    [
      "posix: cannot run /home/anna/bin/my prog: no such file",
      "posix: cannot run /home/...: no such file",
    ],
    [
      "keyboard: /home/anna/.config/tsos/keyboard/mine.json: not JSON",
      "keyboard: /home/...: not JSON",
    ],
    ["ie: https://anna.example/x?y=1 failed", "ie: https://... failed"],
    [
      "eth0: Intel 82574L Gigabit Ethernet, 52:54:00:12:34:56",
      "eth0: Intel 82574L Gigabit Ethernet, 52:54:00:...",
    ],
    [
      "eth0: IPv6: 2a00:1450:4001:81b::200e/64, gateway fe80::2",
      "eth0: IPv6: (an IPv6 address)/64, gateway (an IPv6 address)",
    ],
  ])
    t.same(line, p.line(line), shown);
  // What's of use stays as it is: all of a boot's own lines.
  for (const line of [
    "arc:   ggtt 0xfdb4a000 + 0x7000 context bcs8: 00200000_007e9003 > 00200000_01b50003",
    "devices: /PCI0/00:01.1/01:00.0 (NVM controller: vendor 1d97 device 1602): nvme, starting",
    "arc:   the bridge 0000:00:03.1 above it: command 0x0007",
    "usb 1-3: Thock V2 TKL (Evision, 3738:00c8), full speed, address 1, 2 interfaces",
    "eth0: DHCP: 10.0.2.15/24, gateway 10.0.2.2, DNS 10.0.2.3, lease 86400 s (from 10.0.2.2)",
    "system: loaded /System32/xe2core.dll at 0xffffffffc1977000 (6 modules, 2.7 MB)",
    "gfx: doom-rt: the CPU draws, not Intel Arc B580 Graphics (xe:/PCI0/00:03.1/0a:00.0/0b:01.0/0c:00.0): the shader trace: no registers",
    "drivers: firmware /boot/drivers/bmg_guc_70.bin, 385856 bytes, SHA-256 de81c75f",
  ])
    t.same("as it is", p.line(line), line);
});
