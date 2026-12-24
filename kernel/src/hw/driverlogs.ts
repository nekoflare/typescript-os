// Drivers' logs, agent 0's side (driverlog.ts is the drivers'): what they
// say is on the screen until the desktop starts, and in /var/log/NAME.log,
// with the logs of the five boots before in NAME.log.1 to .5. (Agent 0
// writes the files: nobody's logged on yet when drivers start, and other
// agents ask for files as whoever is.) Each begins with which boot and which
// build it's of, and a line has the seconds since the start.
//
// All that the kernel prints is in /var/log/kernel.log besides
// (kernellog.ts), from before the first driver that's a file is loaded, with
// each step that's kept, and then for as long as the system runs: so it's
// there after a boot that ended in the middle, and says what went wrong
// later.
//
// The boot option log=SECONDS holds the desktop back that long once drivers
// are ready, or until a key's pressed, with what came of them in large
// letters and their lines above it, for a photograph.
import {
  bootOption,
  kernelLog,
  kernelLogged,
  print,
  timeNow,
} from "jsos:intrinsics";
import {
  clear,
  font,
  lineHeight,
  present,
  screen,
  text,
  textWidth,
} from "@/fb";
import { Files } from "@/fs/client";
import { ROOT } from "@/fs/vnode";
import { clearInterval, setInterval } from "@/globals";
import { onDriverEnded } from "./agent";
import { KEPT, LINE, OVER } from "./driverlog";
import { pollInput, setInputSink } from "./input/inputdev";
import { KernelLog } from "./kernellog";
import { handle } from "./link";
import { fold, page } from "./logpage";
import { sleep, waitFor } from "./wait";

const DIR = "/var/log";
/** How many boots' logs there are besides this one's. */
const BEFORE = 5;
/** A log that's longer than that ends there: whoever writes it writes for ever. */
const MAX_BYTES = 8 << 20;
const MAX_LINE = 1000;
/** How often it's looked whether something new was printed (ms). (The filesystem writes it to the disk some seconds after.) */
const KERNEL_MS = 2000;
/** What image's build it is, which the build writes beside the kernel (GNUmakefile). */
const BUILD = "/boot/build.txt";
/** The options that tell one try from another. Not all there are: nothing that's of the machine or who uses it. */
const OPTIONS = [
  "arc",
  "arc.until",
  "arc.modes",
  "arc.slpc",
  "arc.nolog",
  "gfx",
  "log",
  "disks",
  "drivers",
  "look",
  "mode",
  "scale",
  "verify",
  "root",
];

const files = new Files(ROOT);
const why = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

let heading: Promise<string[]> | null = null;
/** Which boot and which build this is. */
function head(): Promise<string[]> {
  return (heading ??= (async () => {
    // (The clock's: UTC, or what the firmware takes for it.)
    const at = new Date().toISOString().replace("T", " ").slice(0, 19);
    const since = (timeNow() / 1000).toFixed(1);
    const build = await files.readText(BUILD, 200).then(
      (s) => s.split("\n")[0].trim(),
      () => "of an unknown build",
    );
    const options = OPTIONS.flatMap((name) => {
      const v = bootOption(name);
      return v === undefined ? [] : [v === "" ? name : `${name}=${v}`];
    });
    return [
      `TypeScriptOS ${build}`,
      `this boot: ${at} by the computer's clock, ${since} s after its start`,
      `options: ${options.join(" ") || "none"}`,
    ];
  })());
}

/** NAME.log is a new one, which begins with head(), and what was there is NAME.log.1, and so on. */
async function begin(name: string): Promise<string> {
  const path = `${DIR}/${name}.log`;
  await files.mkdirs(DIR);
  const nth = (n: number): string => (n === 0 ? path : `${path}.${n}`);
  for (let n = BEFORE - 1; n >= 0; n--)
    if ((await files.find(nth(n))) !== null)
      await files.rename(nth(n), nth(n + 1));
  await files.writeFile(path, `${(await head()).join("\n")}\n\n`, {
    mode: 0o644,
  });
  return path;
}

/** Whether what's written there is there after the power was off: not where the root is memory. */
async function lasts(): Promise<boolean> {
  const root = (await files.mounts()).find((m) => m.path === "/");
  return root !== undefined && root.source.startsWith("/dev/");
}

const seconds = (at: number): string => (at / 1000).toFixed(3).padStart(9);

class Kept {
  private waiting: string[] = [];
  private bytes = 0;
  /** What's being done, one thing after another. */
  private last: Promise<string | null>;
  private writing = false;
  /** Why some line didn't get into the file. */
  private wrong: string | null = null;
  /** What came of it all, once it's over. */
  result: string | null = null;

  constructor(
    readonly name: string,
    /** The agent whose log it is. */
    readonly agent: number,
  ) {
    this.last = begin(name).catch((e: unknown) => {
      this.wrong = `${DIR}/${name}.log: ${why(e)}`;
      print(this.wrong);
      return null;
    });
  }

  line(s: string, at: number): void {
    if (this.bytes > MAX_BYTES) {
      this.wrong ??= "the log is too long";
      return;
    }
    this.bytes += s.length + 11;
    if (this.bytes > MAX_BYTES) s = "(the log is too long: it ends here)";
    this.waiting.push(`${seconds(at)} ${s}`);
    void this.write();
  }

  /** Writes what waits; what comes meanwhile goes with the next. */
  private write(): Promise<string | null> {
    if (this.writing) return this.last;
    this.writing = true;
    this.last = this.last.then(async (path) => {
      this.writing = false;
      const lines = this.waiting.splice(0);
      if (lines.length === 0 || path === null) return path;
      try {
        await files.writeFile(path, lines.map((l) => `${l}\n`).join(""), {
          append: true,
        });
      } catch (e) {
        this.wrong ??= `${path}: ${why(e)}`;
      }
      return path;
    });
    return this.last;
  }

  /** True once all of it is on the disk, or why it won't be. */
  async kept(): Promise<true | string> {
    await this.write();
    if (this.wrong !== null) return this.wrong;
    if (!(await lasts()))
      return "the files are in memory: the root isn't on a disk";
    await files.sync();
    return true;
  }
}

const logs = new Map<string, Kept>();
function logOf(name: unknown, agent: number): Kept {
  if (typeof name !== "string" || !/^[a-z0-9-]{1,32}$/.test(name))
    throw new Error("not a log's name");
  let l = logs.get(name);
  if (l === undefined) {
    if (logs.size >= 16) throw new Error("too many logs");
    logs.set(name, (l = new Kept(name, agent)));
    void keepKernel();
  }
  return l;
}

// ---------------------------------------------------------------- the kernel's

const kernel = new KernelLog(
  { logged: kernelLogged, log: kernelLog },
  {
    begin,
    append: (path, bytes) => files.writeFile(path, bytes, { append: true }),
  },
  timeNow,
  (why) => print(`${DIR}/kernel.log: ${why}`),
);
/** Has it in /var/log/kernel.log, all that was printed until now. (Not synced.) */
const keepKernel = (): Promise<void> => kernel.keep();

let looking = 0;
/** And from now on whatever is printed, where that's there after the power was off. */
async function goOn(): Promise<void> {
  if (looking !== 0 || !(await lasts())) return;
  looking = setInterval(() => {
    if (kernel.behind) void keepKernel();
  }, KERNEL_MS);
  await keepKernel();
}
/** The system's about to end, and files after this: the last of it. */
export async function endKernelLog(): Promise<void> {
  if (looking === 0) return;
  clearInterval(looking);
  await keepKernel();
}

// ---------------------------------------------------------------- the screen

const FOREGROUND = 0xd0d0d0;
const BRIGHT = 0xffffff;
const WRONG = 0xffc040;
const SIZE = 12;
/** The strip at the bottom: what's being done. */
const STRIP = 24;
/** All the lines there were, and folded to a column's width; null: the desktop has the screen. */
const said: string[] = [];
let shown: string[] | null = [];
/** The strip's. */
let now = "";
/** Where the next goes, and the screen it's on. */
let drawn = 0;
let from = 0;
let on: Uint32Array | null = null;

const colorOf = (line: string): number =>
  / STOP: /.test(line) ? WRONG : FOREGROUND;

/** `s` in one line, as large as it fits, up to `size`; where the next one goes. */
function large(
  s: string,
  x: number,
  y: number,
  wide: number,
  size: number,
  color: number,
  bold: boolean,
): number {
  const f = font("sans-serif", bold, false);
  while (size > 12 && textWidth(s, size, f) > wide) size--;
  text(x, y, s, color, undefined, size, f);
  return y + lineHeight(size, f);
}

/** Shows them as they come, in two columns where there's room; when it's full it goes on with the last third at the top. */
function show(lines: string[]): void {
  if (shown === null) return;
  said.push(...lines);
  const s = screen();
  if (s === null) return;
  const f = font("monospace", false, false);
  const high = lineHeight(SIZE, f);
  const strip = lineHeight(STRIP, font("sans-serif", true, false)) + 8;
  const rows = Math.floor((s.height - 16 - strip) / high);
  const columns = s.width >= 1600 ? 2 : 1;
  const wide = Math.floor(s.width / columns);
  // (A monospace character is 0.602 of its size wide: DejaVu Sans Mono's.)
  const fits = Math.floor((wide - 16) / (SIZE * 0.61));
  if (rows < 4 || fits < 20) return;
  // Another screen, or it was cleared: a display's driver took it over.
  if (s.pixels !== on) drawn = from = 0;
  on = s.pixels;
  for (const l of lines) shown.push(...fold(l, fits));
  const room = rows * columns;
  if (shown.length - from > room) {
    from = shown.length - Math.max(1, Math.floor(room / 3));
    drawn = 0;
  }
  if (drawn === 0) {
    clear(0, 0, s.width, s.height);
    drawn = from;
  }
  for (; drawn < shown.length; drawn++) {
    const at = drawn - from;
    text(
      8 + Math.floor(at / rows) * wide,
      8 + (at % rows) * high,
      shown[drawn],
      colorOf(shown[drawn]),
      undefined,
      SIZE,
      f,
    );
  }
  clear(0, s.height - strip, s.width, strip);
  large(now, 8, s.height - strip + 4, s.width - 16, STRIP, BRIGHT, true);
  present();
}

/** For a photograph: all lines, or the first and the last, and below them `tell` in large letters, the first of them the largest. */
function photograph(lines: string[], tell: string[], wrong: boolean): void {
  const s = screen();
  if (s === null) return;
  const f = font("monospace", false, false);
  const small = s.width < 1600;
  const first = small ? 20 : 34;
  const rest = small ? 14 : 22;
  const sans = (bold: boolean): number => font("sans-serif", bold, false);
  const below =
    24 +
    lineHeight(first, sans(true)) +
    (tell.length - 1) * lineHeight(rest, sans(false));
  const p = page(lines, s.width, s.height - below, (size) =>
    lineHeight(size, f),
  );
  clear(0, 0, s.width, s.height);
  p.lines.forEach((l, i) =>
    text(
      8 + Math.floor(i / p.rows) * p.wide,
      8 + (i % p.rows) * lineHeight(p.size, f),
      l,
      colorOf(l),
      undefined,
      p.size,
      f,
    ),
  );
  let y = s.height - below + 12;
  tell.forEach((t, i) => {
    const color = i > 0 ? BRIGHT : wrong ? WRONG : 0x60ff60;
    y = large(t, 8, y, s.width - 16, i === 0 ? first : rest, color, i === 0);
  });
  present();
}

// ---------------------------------------------------------------- agent 0

/** Once there are files, and before drivers' are read: takes drivers' lines from then on. */
export function startDriverLogs(): void {
  handle(LINE, (agent, name: unknown, line: unknown, at: unknown) => {
    const s = String(line).slice(0, MAX_LINE);
    const when = typeof at === "number" && at >= 0 ? at : timeNow();
    logOf(name, agent).line(s, when);
    // (A step's first line, not what it says of it.)
    if (!s.startsWith(`${String(name)}:  `)) now = s;
    show([`${seconds(when)} ${s}`]);
  });
  handle(OVER, (agent, name: unknown, result: unknown) =>
    over(logOf(name, agent), String(result).slice(0, MAX_LINE)),
  );
  handle(KEPT, async (agent, name: unknown) => {
    await keepKernel();
    return logOf(name, agent).kept();
  });
  onDriverEnded((agent, what) => {
    for (const l of logs.values())
      if (l.agent === agent && l.result === null)
        over(l, `STOP: the driver itself ended: ${what}`);
  });
  // (Not in the scripted session, whose files and disks are compared.)
  if (bootOption("script") === undefined)
    void goOn().catch((e: unknown) => print(`${DIR}/kernel.log: ${why(e)}`));
  if (logOption() === null) return;
  waitFor(
    head().then((h) => show([...h, ""])),
    2000,
  );
  if (
    !waitFor(
      keepKernel().then(() => files.sync()),
      10000,
    )
  )
    print(`${DIR}/kernel.log: it isn't on the disk yet`);
}

function over(l: Kept, result: string): void {
  l.result = result;
  const s = `${l.name}: ${result}`;
  l.line(s, timeNow());
  now = s;
  show([`${seconds(timeNow())} ${s}`]);
}

/** Whether a driver that keeps a log is still at what it does before the desktop. */
export const driversAtIt = (): boolean =>
  [...logs.values()].some((l) => l.result === null);

/** How long log=SECONDS has the desktop wait, ms; null without it. */
export function logOption(): number | null {
  const v = bootOption("log");
  if (v === undefined) return null;
  const s = Number(v);
  return s >= 0 ? Math.min(s, 3600) * 1000 : 10000;
}

/** Before the desktop: with log=SECONDS, what came of the drivers, for so long or until a key's pressed. */
export function holdDriverLogs(): void {
  const ms = logOption();
  if (ms !== null) {
    now = "the logs go to the disk ...";
    show([]);
    const results = [...logs.values()].map(
      (l) => `${l.name}: ${l.result ?? "not over yet: see its last line"}`,
    );
    let kept: true | string = "the disk took over 30 s";
    waitFor(
      (async () => {
        await keepKernel();
        let all: true | string = true;
        for (const l of logs.values()) {
          const k = await l.kept();
          if (k !== true) all = k;
        }
        if (logs.size === 0) await files.sync();
        kept = all;
      })().catch((e: unknown) => void (kept = why(e))),
      30000,
    );
    const lines = said;
    if (results.length === 0) {
      // No driver said anything: why may be in the kernel's own lines.
      results.push("No driver that keeps a log was started");
      lines.push(
        ...new TextDecoder()
          .decode(kernelLog(0, kernelLogged()))
          .trimEnd()
          .split("\n")
          .slice(-60),
      );
    }
    const wrong = results.some((r) => /STOP|ended|\b(not|but)\b/i.test(r));
    const where =
      (kept as true | string) === true
        ? `All of it is on the disk: ${[...logs.keys(), "kernel"].map((n) => `${DIR}/${n}.log`).join(", ")}`
        : `NOT ON THE DISK, only here: ${kept}`;
    let pressed = false;
    let press: () => void = () => {};
    const key = new Promise<void>((done) => (press = done));
    setInputSink((events) => {
      if (!events.some((e) => e.type === "key" && e.down)) return;
      pressed = true;
      press();
    });
    const until = timeNow() + ms;
    while (!pressed && timeNow() < until) {
      const left = Math.ceil((until - timeNow()) / 1000);
      photograph(
        lines,
        [
          ...results,
          where,
          `PHOTOGRAPH THIS. The desktop starts in ${left} s, or when you press a key.`,
        ],
        wrong,
      );
      waitFor(Promise.race([sleep(1000), key]), 1500);
      pollInput();
    }
    setInputSink(null);
  }
  shown = null;
}
