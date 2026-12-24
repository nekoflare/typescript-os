// /var/log/kernel.log: what the kernel prints, for as long as it runs
// (driverlogs.ts has it written every few seconds, if there's something new,
// and once more at the end). On a machine without a serial port it's all
// that's left of a boot, so what went wrong while the desktop was there has
// to be in it.
//
// The file has the boot, and as much of what came after as there's room for;
// then it goes on in kernel-late.log, a new one whenever that's full, of
// which the last few are kept, as other logs of other boots are. So its size
// has an end, whatever prints for ever.
//
// A log is given away more easily than a disk is: what people do, what their
// things are called and their network addresses aren't in it (Public).

/** All that was printed, of which the kernel keeps the last (boot.c). */
export type Printed = {
  /** How many bytes there were ever. */
  logged(): number;
  /** Those from..to, as far as they're kept: the first of them may be missing. */
  log(from: number, to: number): Uint8Array;
};
export type LogFiles = {
  /** NAME.log is a new file, which begins with what boot it's of: its path. What was there is kept, a few of them. */
  begin(name: string): Promise<string>;
  append(path: string, bytes: Uint8Array): Promise<void>;
};

const MAX_BYTES = 2 << 20;
const LATE_BYTES = 1 << 20;
/** After it couldn't be written (a full disk), it's tried again so much later (ms). */
const PATIENCE = 60000;
const NEWLINE = 10;
const EXPLAINED =
  '(A line like "-- 12.3 s" says how long after the start what\'s below it was printed, at the latest. What people do, and names, files and addresses of theirs, are left out.)\n\n';

export class KernelLog {
  private path: string | null = null;
  private room = MAX_BYTES;
  /** How many of the bytes that were printed are in the file, or needn't be. */
  private had = 0;
  /** When a line last said what time it is. */
  private marked = -Infinity;
  private last: Promise<void> = Promise.resolve();
  private readonly shown = new Public();
  private over = false;
  private problem: string | null = null;
  private again = 0;

  /** `now`: ms since the start. `trouble` is told, once, why it can't be written. */
  constructor(
    private readonly printed: Printed,
    private readonly files: LogFiles,
    private readonly now: () => number,
    private readonly trouble: (why: string) => void,
  ) {}

  /** Whether there's something to write, and it can be. (It costs nothing to ask.) */
  get behind(): boolean {
    return (
      !this.over && this.printed.logged() > this.had && this.now() >= this.again
    );
  }

  /** Has it in the file, all that was printed until now. (Not synced.) */
  keep(): Promise<void> {
    return (this.last = this.last.then(async () => {
      if (this.over) return;
      try {
        this.path ??= await this.begin("kernel");
        await this.more(this.path);
        this.problem = null;
      } catch (e) {
        // (Without a file, trying again would only push out the older ones.)
        if (this.path === null) this.over = true;
        this.again = this.now() + PATIENCE;
        const why = e instanceof Error ? e.message : String(e);
        if (this.problem !== why) this.trouble(why);
        this.problem = why;
      }
    }));
  }

  private async begin(name: string): Promise<string> {
    const path = await this.files.begin(name);
    await this.write(path, EXPLAINED);
    return path;
  }
  private async write(path: string, text: string): Promise<void> {
    const bytes = new TextEncoder().encode(text);
    await this.files.append(path, bytes);
    this.room -= bytes.length;
  }

  private async more(path: string): Promise<void> {
    const to = this.printed.logged();
    const bytes = this.printed.log(this.had, to);
    const missing = to - this.had - bytes.length;
    // Whole lines: what there is of the last comes with the rest of it.
    const end = bytes.lastIndexOf(NEWLINE) + 1;
    if (end === 0) return;
    const first = missing > 0 ? bytes.indexOf(NEWLINE) + 1 : 0;
    const lines = new TextDecoder()
      .decode(bytes.subarray(first, end))
      .split("\n")
      .slice(0, -1)
      .flatMap((l) => this.shown.line(l) ?? []);
    if (missing > 0)
      lines.unshift(
        `(${missing + first} bytes are missing here: so much was printed at once)`,
      );
    if (lines.length > 0) {
      const now = this.now();
      if (now - this.marked >= 1000) {
        lines.unshift(`-- ${(now / 1000).toFixed(1)} s`);
        this.marked = now;
      }
      await this.write(path, `${lines.join("\n")}\n`);
    }
    this.had = to - (bytes.length - end);
    if (this.room > 0) return;
    await this.write(
      path,
      "(There's no more room: kernel-late.log has more)\n",
    );
    this.path = null;
    this.room = LATE_BYTES;
    this.path = await this.begin("kernel-late");
  }
}

/** What people do at the desktop: it's said for the scripted session's sake (shell/log.ts), whose log is compared. */
const PEOPLES =
  /^(?:audio|calculator|chess|files|netbios|notepad|script|smb|terminal|users|video): |^(?:display|settings): wallpaper /;
/** What of the shell's lines is nobody's own. */
const SHELLS =
  /^shell: (?:look |not every picture|screen saver|shutting down|restarting|logging off)/;
/** Files that may be somebody's: what's said of them stays. */
const PATHS = /\/(home|root|net|mnt|media|tmp|run\/user)\/.*?(?=: |$)/g;
const URLS = /\b(https?|ftp|file|smb):\/\/\S+/g;
const MAC = /\b((?:[0-9a-f]{2}:){3})[0-9a-f]{2}:[0-9a-f]{2}:[0-9a-f]{2}\b/gi;
const COLONS = /[0-9a-f:]{4,}/gi;

/** What of the lines that are printed anybody may read. */
export class Public {
  /** Titles of our own apps that were opened: those of others' windows are what people have in them. */
  private readonly apps = new Set<string>();

  /** The line as it may be shown; null: not at all. */
  line(s: string): string | null {
    if (PEOPLES.test(s)) return null;
    if (s.startsWith("shell: ") && !SHELLS.test(s)) return null;
    if (s.startsWith("wm: ")) return this.window(s);
    return s
      .replace(PATHS, "/$1/...")
      .replace(URLS, "$1://...")
      .replace(MAC, "$1...")
      .replace(COLONS, (t) =>
        // (IPv6: eight groups, or some left out.)
        /\d/.test(t) && (t.includes("::") || t.split(":").length === 8)
          ? "(an IPv6 address)"
          : t,
      );
  }

  /** "wm: open TITLE: ARGUMENT", "wm: close TITLE" and more, of which it's only what app that's of use. */
  private window(s: string): string | null {
    const [, what, title, arg] =
      /^wm: (open|close) ([^:]+)(?:: (.*))?$/.exec(s) ?? [];
    // (A dialog's or a menu's, which has its owner's title.)
    if (title === undefined || title.includes(" over ")) return null;
    if (what === "close") return this.apps.has(title) ? s : null;
    // (A program's window has a number for an argument, and a title of its own, which may have colons.)
    if (arg !== undefined && /(?:^|: )\d+$/.test(arg)) return null;
    this.apps.add(title);
    return `wm: open ${title}`;
  }
}
