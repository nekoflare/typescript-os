// Drivers' logs, agent 0's side (driverlog.ts is the drivers'): what they
// say is on the screen until the desktop starts, and in /var/log/NAME.log,
// with the logs of the five boots before in NAME.log.1 to .5. (Agent 0
// writes the files: nobody's logged on yet when drivers start, and other
// agents ask for files as whoever is.)
//
// The boot option log=SECONDS keeps the screen as it is that long before the
// desktop starts, once drivers are ready, for a photograph; and all that the
// kernel has printed until then is in /var/log/kernel.log.
import { bootOption, kernelLog, print } from "jsos:intrinsics";
import { clear, font, lineHeight, present, screen, text } from "@/fb";
import { Files } from "@/fs/client";
import { ROOT } from "@/fs/vnode";
import { KEPT, LINE } from "./driverlog";
import { handle } from "./link";
import { sleep, waitFor } from "./wait";

const DIR = "/var/log";
/** How many boots' logs there are besides this one's. */
const BEFORE = 5;
/** A log that's longer than that ends there: whoever writes it writes for ever. */
const MAX_BYTES = 8 << 20;
const MAX_LINE = 1000;

const files = new Files(ROOT);

/** NAME.log is a new one, and what was there is NAME.log.1, and so on. */
async function begin(name: string): Promise<string> {
  const path = `${DIR}/${name}.log`;
  await files.mkdirs(DIR);
  const nth = (n: number): string => (n === 0 ? path : `${path}.${n}`);
  for (let n = BEFORE - 1; n >= 0; n--)
    if ((await files.find(nth(n))) !== null)
      await files.rename(nth(n), nth(n + 1));
  await files.writeFile(path, "", { mode: 0o644 });
  return path;
}

/** Whether what's written there is there after the power was off: not where the root is memory. */
async function lasts(): Promise<boolean> {
  const root = (await files.mounts()).find((m) => m.path === "/");
  return root !== undefined && root.source.startsWith("/dev/");
}

class Kept {
  private waiting: string[] = [];
  private bytes = 0;
  /** What's being done, one thing after another. */
  private last: Promise<string | null>;
  private writing = false;
  /** Whether each line got into the file so far. */
  private whole = true;

  constructor(readonly name: string) {
    this.last = begin(name).catch((e: unknown) => {
      print(`${DIR}/${name}.log: ${e instanceof Error ? e.message : e}`);
      return null;
    });
  }

  line(s: string): void {
    if (this.bytes > MAX_BYTES) {
      this.whole = false;
      return;
    }
    this.bytes += s.length + 1;
    if (this.bytes > MAX_BYTES) s = "(the log is too long: it ends here)";
    this.waiting.push(s);
    void this.write();
  }

  /** Writes what waits; what comes meanwhile goes with the next. */
  private write(): Promise<string | null> {
    if (this.writing) return this.last;
    this.writing = true;
    this.last = this.last.then(async (path) => {
      this.writing = false;
      const lines = this.waiting.splice(0);
      if (lines.length === 0) return path;
      if (path === null) {
        this.whole = false;
        return null;
      }
      try {
        await files.writeFile(path, lines.map((l) => `${l}\n`).join(""), {
          append: true,
        });
      } catch {
        this.whole = false;
      }
      return path;
    });
    return this.last;
  }

  /** Whether all of it is on the disk, once it is. */
  async kept(): Promise<boolean> {
    const path = await this.write();
    if (path === null || !this.whole || !(await lasts())) return false;
    await files.sync();
    return true;
  }
}

const logs = new Map<string, Kept>();
function logOf(name: unknown): Kept {
  if (typeof name !== "string" || !/^[a-z0-9-]{1,32}$/.test(name))
    throw new Error("not a log's name");
  let l = logs.get(name);
  if (l === undefined) {
    if (logs.size >= 16) throw new Error("too many logs");
    logs.set(name, (l = new Kept(name)));
  }
  return l;
}

// ---------------------------------------------------------------- the screen

const SIZE = 12;
const FOREGROUND = 0xd0d0d0;
/** What's shown, folded to the columns' width, and the screen it's on; null: the desktop has it. */
let shown: string[] | null = [];
let on: Uint32Array | null = null;
let drawn = 0;

/** Shows them, in two columns where there's room; when it's full it goes on with the last third at the top. */
function show(lines: string[]): void {
  const s = screen();
  if (shown === null || s === null) return;
  const f = font("monospace", false, false);
  const high = lineHeight(SIZE, f);
  const rows = Math.floor((s.height - 16) / high);
  const columns = s.width >= 1600 ? 2 : 1;
  const wide = Math.floor(s.width / columns);
  // (A monospace character is 0.602 of its size wide: DejaVu Sans Mono's.)
  const fits = Math.floor((wide - 16) / (SIZE * 0.61));
  if (rows < 4 || fits < 20) return;
  // Another screen, or it was cleared: a display's driver took it over.
  if (s.pixels !== on) drawn = 0;
  on = s.pixels;
  for (const l of lines)
    for (let at = 0; at === 0 || at < l.length; at += fits)
      shown.push(l.slice(at, at + fits));
  const room = rows * columns;
  if (shown.length > room) {
    shown.splice(0, shown.length - Math.max(1, Math.floor(room / 3)));
    drawn = 0;
  }
  if (drawn === 0) clear(0, 0, s.width, s.height);
  for (; drawn < shown.length; drawn++)
    text(
      8 + Math.floor(drawn / rows) * wide,
      8 + (drawn % rows) * high,
      shown[drawn],
      FOREGROUND,
      undefined,
      SIZE,
      f,
    );
  present();
}

// ---------------------------------------------------------------- agent 0

/** Once there are files, and before drivers' are read: takes drivers' lines from then on. */
export function startDriverLogs(): void {
  handle(LINE, (_from, name: unknown, line: unknown) => {
    const s = String(line).slice(0, MAX_LINE);
    logOf(name).line(s);
    show([s]);
  });
  handle(KEPT, (_from, name: unknown) => logOf(name).kept());
}

/** How long log=SECONDS has the desktop wait, ms; null without it. */
export function logOption(): number | null {
  const v = bootOption("log");
  if (v === undefined) return null;
  const s = Number(v);
  return s >= 0 ? Math.min(s, 3600) * 1000 : 10000;
}

/** Before the desktop: waits log=SECONDS, if it's given, with the drivers' last lines on the screen. */
export function holdDriverLogs(): void {
  const ms = logOption();
  if (ms !== null) {
    const kernel = kernelLog();
    const all = begin("kernel")
      .then((path) => files.writeFile(path, kernel))
      .then(() => files.sync());
    if (
      !waitFor(
        all.catch((e: unknown) =>
          print(`${DIR}/kernel.log: ${e instanceof Error ? e.message : e}`),
        ),
        10000,
      )
    )
      print(`${DIR}/kernel.log: it isn't written yet`);
    // No driver said anything: why may be in the kernel's own lines.
    if (logs.size === 0)
      show(new TextDecoder().decode(kernel).split("\n").slice(-60));
    waitFor(sleep(ms), ms + 1000);
  }
  shown = null;
}
