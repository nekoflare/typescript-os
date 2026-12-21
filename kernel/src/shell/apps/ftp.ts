// ftp: the FTP client of Windows 95 (ftp.exe), as it was: its options, its
// 42 commands and their abbreviations, what it asks and what it says, word
// for word. Transfers are active (PORT), as they were then: the server
// connects to a port we listen on. The only difference is the paths: they're
// the system's (POSIX's), so lcd says "Local directory now /home/user."
import { formatIp, isIp6, withoutZone } from "@/net/addr";
import type { IpAddress } from "@/net/addr";
import { DnsError, lookup as dnsLookup } from "@/net/dns";
import { TcpServer, TcpSocket } from "@/net/socket";
import { NetError } from "@/net/stack";
import { AudioStream, sine } from "@/aud/stream";
import { dirname, isDirectory, join } from "@/fs/client";
import { reason } from "./terminal-files";
import { sessionFiles } from "@/session";
import { performance } from "@/globals";
import type { Ctx } from "./terminal";

const USAGE = [
  "",
  "Transfers files to and from a computer running an FTP server service",
  "(sometimes called a daemon). Ftp can be used interactively.",
  "",
  "FTP [-v] [-d] [-i] [-n] [-g] [-s:filename] [host]",
  "",
  "  -v           Suppresses display of remote server responses.",
  "  -n           Suppresses auto-login upon initial connection.",
  "  -i           Turns off interactive prompting during multiple file",
  "               transfers.",
  "  -d           Enables debugging.",
  "  -g           Disables filename globbing (see GLOB command).",
  "  -s:filename  Specifies a text file containing FTP commands; the",
  "               commands will automatically run after FTP starts.",
  "  host         Specifies the host name or IP address of the remote",
  "               host to connect to.",
  "",
  "Notes:",
  "  - mget and mput commands take y/n/q for yes/no/quit.",
  "  - Use Control-C to abort commands.",
];

/** Bytes a hash mark stands for. */
const HASH = 2048;

type Reply = { code: number; lines: string[] };

/** The connection went: said, and the session is closed. */
class Lost extends Error {}
/** Ctrl+C during a command. */
class Interrupted extends Error {}

const decoder = new TextDecoder();
const encoder = new TextEncoder();

class Session {
  ctl: TcpSocket | null = null;
  /** The host as it was typed. */
  host = "";
  verbose = true;
  bell = false;
  glob = true;
  hash = false;
  prompting = true;
  debug = false;
  trace = false;
  binary = false;
  autoLogin = true;
  /** Commands of -s:filename still to come (null: none were given). */
  script: string[] | null = null;
  /** The local directory: ftp's own, not the terminal's. */
  cwd: string;
  /** What came on the control connection and wasn't a line yet. */
  private pending = new Uint8Array(0);
  /** What Ctrl+C stops: the data connection, the control connection's wait. */
  busy: {
    data: TcpSocket | null;
    server: TcpServer | null;
    interrupted: boolean;
  } | null = null;
  done = false;

  constructor(
    readonly c: Ctx,
    readonly shell: (line: string) => Promise<void>,
  ) {
    this.cwd = c.st.cwd;
  }

  out(text = ""): void {
    this.c.out(text);
  }

  /** A line from the script, or typed. Null: there's no more (the script's end, Ctrl+C). */
  async ask(prompt: string, echo = true): Promise<string | null> {
    if (this.script !== null) {
      const line = this.script.shift();
      if (line === undefined) return null;
      // A script's answers don't show, as stdin's didn't.
      this.out(prompt);
      return line;
    }
    return this.c.read(prompt, echo);
  }

  local(typed: string): string {
    return join(this.cwd, typed);
  }

  // ---- the control connection

  private async line(): Promise<string | null> {
    const ctl = this.ctl;
    if (ctl === null) return null;
    for (;;) {
      const nl = this.pending.indexOf(10);
      if (nl >= 0) {
        const end = nl > 0 && this.pending[nl - 1] === 13 ? nl - 1 : nl;
        const text = decoder.decode(this.pending.subarray(0, end));
        this.pending = this.pending.slice(nl + 1);
        return text;
      }
      let more: Uint8Array | null;
      try {
        more = await ctl.read();
      } catch (e) {
        if (!(e instanceof NetError)) throw e;
        more = null;
      }
      if (more === null) return null;
      const both = new Uint8Array(this.pending.length + more.length);
      both.set(this.pending);
      both.set(more, this.pending.length);
      this.pending = both;
    }
  }

  /** The server's next reply, said (verbose, or an error); Lost if the connection went. */
  async reply(): Promise<Reply> {
    const lines: string[] = [];
    let code = 0;
    for (;;) {
      const l = await this.line();
      if (l === null) return this.lost();
      lines.push(l);
      const first = code === 0 && /^\d{3}([ -]|$)/.test(l);
      if (first) code = Number(l.slice(0, 3));
      // (Errors show even when it isn't verbose.)
      if (this.verbose || code >= 500) this.out(l);
      if (code !== 0 && (first ? l[3] !== "-" : l.startsWith(`${code} `)))
        break;
    }
    if (code === 421) {
      this.drop();
      throw new Lost();
    }
    return { code, lines };
  }

  private lost(): never {
    if (!this.c.job.cancelled) this.out("Connection closed by remote host.");
    this.drop();
    throw new Lost();
  }

  drop(): void {
    this.ctl?.close();
    this.ctl = null;
    this.pending = new Uint8Array(0);
  }

  /** Sends a command, and returns its reply. */
  async command(text: string): Promise<Reply> {
    await this.send(text);
    return this.reply();
  }

  async send(text: string): Promise<void> {
    const ctl = this.ctl;
    if (ctl === null) return this.lost();
    if (this.debug)
      this.out(`---> ${text.startsWith("PASS ") ? "PASS XXXX" : text}`);
    try {
      await ctl.write(`${text}\r\n`);
    } catch (e) {
      if (!(e instanceof NetError)) throw e;
      this.lost();
    }
  }

  // ---- connecting and logging in

  async open(target: string, port: number): Promise<void> {
    let addresses: IpAddress[];
    try {
      addresses = (await dnsLookup(target)).addresses;
    } catch (e) {
      if (!(e instanceof DnsError)) throw e;
      return this.out(`Unknown host ${target}.`);
    }
    let ctl: TcpSocket;
    try {
      ctl = await TcpSocket.connect(addresses, port, { timeout: 30000 });
    } catch (e) {
      if (!(e instanceof NetError)) throw e;
      return this.out(`> ftp: connect :${e.message}`);
    }
    this.ctl = ctl;
    this.host = target;
    this.binary = false;
    this.out(`Connected to ${target}.`);
    const hello = await this.reply();
    if (hello.code >= 400) {
      this.drop();
      return;
    }
    if (this.autoLogin) await this.login(null, null, null);
  }

  /** USER, then PASS and ACCT if asked for; "Login failed." if it didn't come to a 2xx. */
  async login(
    user: string | null,
    pass: string | null,
    acct: string | null,
  ): Promise<void> {
    if (user === null) {
      user = await this.ask(`User (${this.host}:(none)): `);
      if (user === null) return;
    }
    let r = await this.command(`USER ${user}`);
    if (r.code === 331) {
      if (pass === null) {
        pass = await this.ask("Password:", false);
        if (pass === null) return;
      }
      r = await this.command(`PASS ${pass}`);
    }
    if (r.code === 332) {
      if (acct === null) {
        acct = await this.ask("Account:", false);
        if (acct === null) return;
      }
      r = await this.command(`ACCT ${acct}`);
    }
    if (r.code < 200 || r.code >= 300) this.out("Login failed.");
  }

  // ---- data connections

  /**
   * PORT (or EPRT), `cmd`, and the connection the server makes: `use` reads or writes
   * it. Says the bytes and time (verbose). False if the server refused.
   */
  async transfer(
    cmd: string,
    receiving: boolean,
    use: (s: TcpSocket, count: (n: number) => void) => Promise<void>,
    quiet = false,
  ): Promise<boolean> {
    const ctl = this.ctl;
    if (ctl === null) return false;
    const verbose = this.verbose;
    if (quiet) this.verbose = false;
    const busy: {
      data: TcpSocket | null;
      server: TcpServer | null;
      interrupted: boolean;
    } = { data: null, server: null, interrupted: false };
    this.busy = busy;
    let server: TcpServer | null = null;
    try {
      try {
        server = new TcpServer(0, ctl.localAddress, 1);
      } catch (e) {
        if (!(e instanceof NetError)) throw e;
        this.out(`> ftp: bind :${e.message}`);
        return false;
      }
      busy.server = server;
      const a = ctl.localAddress;
      const p = server.port;
      // (Over IPv6 it's EPRT: RFC 2428.)
      const port = await this.command(
        isIp6(a)
          ? `EPRT |2|${formatIp(withoutZone(a))}|${p}|`
          : `PORT ${a >>> 24},${(a >>> 16) & 255},${(a >>> 8) & 255},${a & 255},${p >> 8},${p & 255}`,
      );
      if (port.code !== 200) return false;
      const started = await this.command(cmd);
      if (started.code >= 300) return false;
      const data = await server.accept();
      if (busy.interrupted) throw new Interrupted();
      if (data === null) {
        await this.reply();
        return false;
      }
      busy.data = data;
      server.close();
      const t0 = performance.now();
      let bytes = 0,
        marks = 0;
      let hashLine: { text: string } | null = null;
      const count = (n: number): void => {
        bytes += n;
        if (!this.hash || quiet || this.c.redirected) return;
        const want = Math.floor(bytes / HASH);
        if (want <= marks) return;
        if (hashLine === null) {
          this.c.out("");
          hashLine = this.c.st.lines[this.c.st.lines.length - 1];
        }
        hashLine.text += "#".repeat(want - marks);
        marks = want;
        this.c.redraw();
      };
      try {
        await use(data, count);
      } catch (e) {
        if (!(e instanceof NetError) || !busy.interrupted) throw e;
      }
      data.close();
      busy.data = null;
      if (busy.interrupted) throw new Interrupted();
      const ms = performance.now() - t0;
      await this.reply();
      if (verbose && !quiet && bytes > 0) {
        const secs = Math.round(ms / 10) / 100;
        const rate = ms < 1 ? bytes * 1000 : bytes / ms;
        this.out(
          `ftp: ${bytes} bytes ${receiving ? "received" : "sent"} in ${secs.toFixed(2)}Seconds ${rate.toFixed(2)}Kbytes/sec.`,
        );
      }
      if (this.bell && !quiet) this.beep();
      return true;
    } catch (e) {
      if (!(e instanceof Interrupted)) throw e;
      // ABOR, and what the server says to it: 426 for the transfer, then 226 for the abort.
      busy.data?.abort();
      server?.close();
      this.busy = null;
      await this.send("ABOR");
      const r = await this.reply();
      if (r.code === 426 || r.code === 450 || r.code === 451)
        await this.reply();
      return false;
    } finally {
      server?.close();
      this.busy = null;
      this.verbose = verbose;
    }
  }

  /** Ctrl+C: the transfer under way stops. False when nothing was. */
  interrupt(): boolean {
    const b = this.busy;
    if (b === null) return false;
    b.interrupted = true;
    b.data?.abort("Interrupted");
    b.server?.close();
    return true;
  }

  /** What's said when a local file can't be written: the file, then why. */
  cantOpen(local: string, why: string): void {
    this.out(`Error opening local file ${local}.`);
    this.out(`>${local}:${why}`);
  }

  /** Whether `local` can be written, looked at before anything's transferred (as BSD's recvrequest does); said if not. */
  async writable(local: string): Promise<boolean> {
    const files = sessionFiles();
    const path = this.local(local);
    let why: string | null = null;
    try {
      const st = await files.find(path);
      if (st !== null) {
        if (isDirectory(st.mode) || !(await files.access(path, 2)))
          why = "Permission denied";
      } else {
        const dir = await files.find(dirname(path));
        if (dir === null || !isDirectory(dir.mode))
          why = "No such file or directory";
        else if (!(await files.access(dirname(path), 3)))
          why = "Permission denied";
      }
    } catch (e) {
      why = reason(e);
    }
    if (why === null) return true;
    this.cantOpen(local, why);
    return false;
  }

  /** A listing (LIST or NLST): to the screen, or to a local file; its lines, too. */
  async listing(
    cmd: string,
    to: string | null,
    quiet = false,
  ): Promise<string[] | null> {
    if (to !== null && !(await this.writable(to))) return null;
    const lines: string[] = [];
    let rest = "";
    const chunks: Uint8Array[] = [];
    const ok = await this.transfer(
      cmd,
      true,
      async (s, count) => {
        for (;;) {
          const b = await s.read();
          if (b === null) break;
          count(b.length);
          if (to !== null) chunks.push(b);
          rest += decoder.decode(b, { stream: true });
          const parts = rest.split("\n");
          rest = parts.pop() ?? "";
          for (const p of parts) {
            const l = p.endsWith("\r") ? p.slice(0, -1) : p;
            lines.push(l);
            if (to === null && !quiet) this.out(l);
          }
        }
        if (rest !== "") {
          lines.push(rest);
          if (to === null && !quiet) this.out(rest);
        }
      },
      quiet,
    );
    if (!ok) return null;
    if (to !== null) {
      const text = this.binary
        ? concat(chunks)
        : encoder.encode(lines.map((l) => `${l}\n`).join(""));
      try {
        await sessionFiles().writeFile(this.local(to), text);
      } catch (e) {
        this.cantOpen(to, reason(e));
      }
    }
    return lines;
  }

  async get(remote: string, local: string, append = false): Promise<void> {
    if (!(await this.writable(local))) return;
    const chunks: Uint8Array[] = [];
    const ok = await this.transfer(`RETR ${remote}`, true, async (s, count) => {
      for (;;) {
        const b = await s.read();
        if (b === null) return;
        count(b.length);
        chunks.push(b);
      }
    });
    if (!ok) return;
    let data = concat(chunks);
    if (!this.binary) data = fromNetAscii(data);
    try {
      await sessionFiles().writeFile(this.local(local), data, { append });
    } catch (e) {
      this.cantOpen(local, reason(e));
    }
  }

  async put(local: string, remote: string, cmd = "STOR"): Promise<void> {
    let data: Uint8Array;
    try {
      const path = this.local(local);
      if (isDirectory((await sessionFiles().stat(path)).mode))
        throw new Error();
      data = await sessionFiles().readFile(path);
    } catch {
      return this.out(`${local}: File not found`);
    }
    if (!this.binary) data = toNetAscii(data);
    await this.transfer(`${cmd} ${remote}`, false, async (s, count) => {
      for (let at = 0; at < data.length; at += 4096) {
        const piece = data.subarray(at, Math.min(data.length, at + 4096));
        await s.write(piece);
        count(piece.length);
      }
      s.end();
      while ((await s.read()) !== null) {}
    });
  }

  /** The remote names a pattern stands for (NLST, quietly), or itself when globbing is off. */
  async remoteGlob(pattern: string): Promise<string[]> {
    if (!this.glob) return [pattern];
    const names = await this.listing(`NLST ${pattern}`, null, true);
    return (names ?? []).filter((n) => n !== "");
  }

  /** The local names a pattern stands for. */
  async localGlob(pattern: string): Promise<string[]> {
    if (!this.glob || !/[*?[]/.test(pattern)) return [pattern];
    const slash = pattern.lastIndexOf("/");
    const dir = slash < 0 ? "" : pattern.slice(0, slash + 1);
    const re = globRegExp(pattern.slice(slash + 1));
    try {
      const entries = await sessionFiles().list(
        this.local(dir === "" ? "." : dir),
      );
      return entries
        .filter(
          (e) =>
            re.test(e.name) &&
            !isDirectory(e.stat.mode) &&
            (e.name[0] !== "." || pattern[slash + 1] === "."),
        )
        .map((e) => dir + e.name)
        .sort();
    } catch {
      return [];
    }
  }

  /** "mget name? ": yes, no, or quit (null). */
  async confirm(cmd: string, name: string): Promise<boolean | null> {
    if (!this.prompting) return true;
    const a = await this.ask(`${cmd} ${name}? `);
    if (a === null) return null;
    const k = a.trim().toLowerCase()[0];
    if (k === "q") return null;
    if (k === "a") {
      this.prompting = false;
      return true;
    }
    return k !== "n";
  }

  beep(): void {
    try {
      const s = AudioStream.open({
        rate: 48000,
        channels: 1,
        session: this.c.audio,
      });
      void s
        .write(sine(750, 150, 48000, 0.4))
        .then(() => s.drain())
        .finally(() => s.close());
    } catch {
      // (No sound: no bell.)
    }
  }
}

function concat(chunks: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const c of chunks) n += c.length;
  const out = new Uint8Array(n);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** ASCII mode, arriving: CR LF is a newline. */
function fromNetAscii(b: Uint8Array): Uint8Array {
  const out = new Uint8Array(b.length);
  let n = 0;
  for (let i = 0; i < b.length; i++)
    if (!(b[i] === 13 && b[i + 1] === 10)) out[n++] = b[i];
  return out.subarray(0, n);
}

/** ASCII mode, leaving: a newline is CR LF. */
function toNetAscii(b: Uint8Array): Uint8Array {
  let lf = 0;
  for (let i = 0; i < b.length; i++)
    if (b[i] === 10 && (i === 0 || b[i - 1] !== 13)) lf++;
  const out = new Uint8Array(b.length + lf);
  let n = 0;
  for (let i = 0; i < b.length; i++) {
    if (b[i] === 10 && (i === 0 || b[i - 1] !== 13)) out[n++] = 13;
    out[n++] = b[i];
  }
  return out;
}

function globRegExp(pattern: string): RegExp {
  let re = "";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") re += ".*";
    else if (ch === "?") re += ".";
    else if (ch === "[") {
      const end = pattern.indexOf("]", i + 2);
      if (end < 0) re += "\\[";
      else {
        const set = pattern.slice(i + 1, end);
        re += `[${set[0] === "!" ? "^" + set.slice(1) : set}]`.replace(
          /\\/g,
          "\\\\",
        );
        i = end;
      }
    } else re += ch.replace(/[.+^${}()|\\\]]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

/** A command line's words: spaces separate them, but in "..."; a leading ! is a word of its own. */
function words(line: string): string[] {
  const out: string[] = [];
  let k = 0;
  while (k < line.length && (line[k] === " " || line[k] === "\t")) k++;
  if (line[k] === "!") {
    out.push("!");
    k++;
  }
  let cur = "",
    inWord = false,
    quoted = false;
  for (; k < line.length; k++) {
    const ch = line[k];
    if (ch === '"') {
      quoted = !quoted;
      inWord = true;
    } else if (!quoted && (ch === " " || ch === "\t")) {
      if (inWord) out.push(cur);
      cur = "";
      inWord = false;
    } else {
      cur += ch;
      inWord = true;
    }
  }
  if (inWord) out.push(cur);
  return out;
}

type Cmd = {
  name: string;
  help: string;
  connected: boolean;
  run: (s: Session, a: string[]) => Promise<void> | void;
};

/** Argument `n`, asked for ("Remote file ") if it wasn't given. False if it still isn't there. */
async function need(
  s: Session,
  a: string[],
  n: number,
  prompt: string,
): Promise<boolean> {
  if (a.length > n) return true;
  const line = await s.ask(prompt);
  if (line === null) return false;
  a.push(...words(line));
  return a.length > n;
}

/** The second name of get and put: asked for when neither was given, and the first's if it's left empty. */
async function second(
  s: Session,
  a: string[],
  first: string,
  then: string,
): Promise<boolean> {
  if (a.length >= 2) {
    if (a.length === 2) a.push(a[1]);
    return true;
  }
  if (!(await need(s, a, 1, first))) return false;
  const line = await s.ask(then);
  if (line === null) return false;
  a[2] = words(line)[0] ?? a[1];
  return true;
}

const toggle = (what: string, on: boolean): string =>
  `${what} ${on ? "On" : "Off"} .`;
const onOff = (on: boolean): string => (on ? "On " : "Off ");

async function dirCommand(
  s: Session,
  a: string[],
  cmd: "LIST" | "NLST",
): Promise<void> {
  const to = a[2] ?? null;
  if (to !== null && to !== "-" && s.prompting) {
    const ok = await s.ask(`output to local-file: ${to}? `);
    if (ok === null || ok.trim().toLowerCase().startsWith("n")) return;
  }
  await s.listing(
    a[1] === undefined ? cmd : `${cmd} ${a[1]}`,
    to === "-" ? null : to,
  );
}

async function multiDir(
  s: Session,
  a: string[],
  cmd: "LIST" | "NLST",
  name: string,
): Promise<void> {
  if (!(await need(s, a, 1, "Remote files "))) return;
  if (a.length < 3 && !(await need(s, a, 2, "Local file "))) return;
  const to = a[a.length - 1];
  const dirs = a.slice(1, -1);
  if (to !== "-" && !(await s.writable(to))) return;
  if (to !== "-" && s.prompting) {
    const ok = await s.ask(`output to local-file: ${to}? `);
    if (ok === null || ok.trim().toLowerCase().startsWith("n")) return;
  }
  const all: string[] = [];
  for (const d of dirs) {
    if (s.prompting && dirs.length > 1) {
      const yes = await s.confirm(name, d);
      if (yes === null) break;
      if (!yes) continue;
    }
    const lines = await s.listing(`${cmd} ${d}`, null, to !== "-");
    if (lines !== null && to !== "-") all.push(...lines);
  }
  if (to !== "-") {
    try {
      await sessionFiles().writeFile(
        s.local(to),
        all.map((l) => `${l}\n`).join(""),
      );
    } catch (e) {
      s.cantOpen(to, reason(e));
    }
  }
}

async function getCommand(s: Session, a: string[]): Promise<void> {
  if (await second(s, a, "Remote file ", "Local file "))
    await s.get(a[1], a[2]);
}

const CMDS: Cmd[] = [
  {
    name: "!",
    help: "escape to the shell",
    connected: false,
    run: async (s, a) => {
      if (a.length > 1) await s.shell(a.slice(1).join(" "));
    },
  },
  {
    name: "?",
    help: "print local help information",
    connected: false,
    run: (s, a) => help(s, a),
  },
  {
    name: "append",
    help: "append to a file",
    connected: true,
    run: async (s, a) => {
      if (await second(s, a, "Local file ", "Remote file "))
        await s.put(a[1], a[2], "APPE");
    },
  },
  {
    name: "ascii",
    help: "set ascii transfer type",
    connected: true,
    run: async (s) => {
      const r = await s.command("TYPE A");
      if (r.code === 200) s.binary = false;
    },
  },
  {
    name: "bell",
    help: "beep when command completed",
    connected: false,
    run: (s) => s.out(toggle("Bell mode", (s.bell = !s.bell))),
  },
  {
    name: "binary",
    help: "set binary transfer type",
    connected: true,
    run: async (s) => {
      const r = await s.command("TYPE I");
      if (r.code === 200) s.binary = true;
    },
  },
  {
    name: "bye",
    help: "terminate ftp session and exit",
    connected: false,
    run: (s) => quit(s),
  },
  {
    name: "cd",
    help: "change remote working directory",
    connected: true,
    run: async (s, a) => {
      if (!(await need(s, a, 1, "Remote directory "))) return;
      await s.command(`CWD ${a[1]}`);
    },
  },
  {
    name: "close",
    help: "terminate ftp session",
    connected: true,
    run: (s) => disconnect(s),
  },
  {
    name: "delete",
    help: "delete remote file",
    connected: true,
    run: async (s, a) => {
      if (!(await need(s, a, 1, "Remote file "))) return;
      await s.command(`DELE ${a[1]}`);
    },
  },
  {
    name: "debug",
    help: "toggle debugging mode",
    connected: false,
    run: (s) => s.out(toggle("Debugging", (s.debug = !s.debug))),
  },
  {
    name: "dir",
    help: "list contents of remote directory",
    connected: true,
    run: (s, a) => dirCommand(s, a, "LIST"),
  },
  {
    name: "disconnect",
    help: "terminate ftp session",
    connected: true,
    run: (s) => disconnect(s),
  },
  {
    name: "get",
    help: "receive file",
    connected: true,
    run: (s, a) => getCommand(s, a),
  },
  {
    name: "glob",
    help: "toggle metacharacter expansion of local file names",
    connected: false,
    run: (s) => s.out(toggle("Globbing", (s.glob = !s.glob))),
  },
  {
    name: "hash",
    help: "toggle printing `#' for each buffer transferred",
    connected: false,
    run: (s) => {
      s.hash = !s.hash;
      s.out(
        s.hash
          ? `Hash mark printing On  ftp: (${HASH} bytes/hash mark) .`
          : "Hash mark printing Off .",
      );
    },
  },
  {
    name: "help",
    help: "print local help information",
    connected: false,
    run: (s, a) => help(s, a),
  },
  {
    name: "lcd",
    help: "change local working directory",
    connected: false,
    run: async (s, a) => {
      if (a[1] !== undefined) {
        const to = s.local(a[1]);
        const ok = await sessionFiles()
          .stat(to)
          .then((st) => isDirectory(st.mode))
          .catch(() => false);
        if (!ok || !(await sessionFiles().access(to, 1)))
          return s.out(`${a[1]}: File not found`);
        s.cwd = to;
      }
      s.out(`Local directory now ${s.cwd}.`);
    },
  },
  {
    name: "literal",
    help: "send arbitrary ftp command",
    connected: true,
    run: (s, a) => quote(s, a),
  },
  {
    name: "ls",
    help: "nlist contents of remote directory",
    connected: true,
    run: (s, a) => dirCommand(s, a, "NLST"),
  },
  {
    name: "mdelete",
    help: "delete multiple files",
    connected: true,
    run: async (s, a) => {
      if (!(await need(s, a, 1, "Remote files "))) return;
      for (const pattern of a.slice(1)) {
        for (const name of await s.remoteGlob(pattern)) {
          const yes = await s.confirm("mdelete", name);
          if (yes === null) return;
          if (yes) await s.command(`DELE ${name}`);
        }
      }
    },
  },
  {
    name: "mdir",
    help: "list contents of multiple remote directories",
    connected: true,
    run: (s, a) => multiDir(s, a, "LIST", "mdir"),
  },
  {
    name: "mget",
    help: "get multiple files",
    connected: true,
    run: async (s, a) => {
      if (!(await need(s, a, 1, "Remote files "))) return;
      for (const pattern of a.slice(1)) {
        for (const name of await s.remoteGlob(pattern)) {
          const yes = await s.confirm("mget", name);
          if (yes === null) return;
          if (yes) await s.get(name, name);
        }
      }
    },
  },
  {
    name: "mkdir",
    help: "make directory on the remote machine",
    connected: true,
    run: async (s, a) => {
      if (!(await need(s, a, 1, "Directory name "))) return;
      await s.command(`MKD ${a[1]}`);
    },
  },
  {
    name: "mls",
    help: "nlist contents of multiple remote directories",
    connected: true,
    run: (s, a) => multiDir(s, a, "NLST", "mls"),
  },
  {
    name: "mput",
    help: "send multiple files",
    connected: true,
    run: async (s, a) => {
      if (!(await need(s, a, 1, "Local files "))) return;
      for (const pattern of a.slice(1)) {
        const names = await s.localGlob(pattern);
        if (names.length === 0) s.out(`${pattern}: File not found`);
        for (const name of names) {
          const yes = await s.confirm("mput", name);
          if (yes === null) return;
          if (yes) await s.put(name, name);
        }
      }
    },
  },
  {
    name: "open",
    help: "connect to remote ftp",
    connected: false,
    run: async (s, a) => {
      if (s.ctl !== null)
        return s.out(`Already connected to ${s.host}, use disconnect first.`);
      if (!(await need(s, a, 1, "To "))) return;
      let port = 21;
      if (a[2] !== undefined) {
        port = Number(a[2]);
        if (!Number.isInteger(port) || port <= 0 || port > 65535)
          return s.out(`${a[2]}: bad port number-- ${a[2]}`);
      }
      await s.open(a[1], port);
    },
  },
  {
    name: "prompt",
    help: "force interactive prompting on multiple commands",
    connected: false,
    run: (s) => s.out(toggle("Interactive mode", (s.prompting = !s.prompting))),
  },
  {
    name: "put",
    help: "send one file",
    connected: true,
    run: (s, a) => putCommand(s, a),
  },
  {
    name: "pwd",
    help: "print working directory on remote machine",
    connected: true,
    run: async (s) => void (await s.command("PWD")),
  },
  {
    name: "quit",
    help: "terminate ftp session and exit",
    connected: false,
    run: (s) => quit(s),
  },
  {
    name: "quote",
    help: "send arbitrary ftp command",
    connected: true,
    run: (s, a) => quote(s, a),
  },
  {
    name: "recv",
    help: "receive file",
    connected: true,
    run: (s, a) => getCommand(s, a),
  },
  {
    name: "remotehelp",
    help: "get help from remote server",
    connected: true,
    run: async (s, a) => {
      const verbose = s.verbose;
      s.verbose = true;
      try {
        await s.command(a[1] === undefined ? "HELP" : `HELP ${a[1]}`);
      } finally {
        s.verbose = verbose;
      }
    },
  },
  {
    name: "rename",
    help: "rename file",
    connected: true,
    run: async (s, a) => {
      if (!(await need(s, a, 1, "From name "))) return;
      if (!(await need(s, a, 2, "To name "))) return;
      const r = await s.command(`RNFR ${a[1]}`);
      if (r.code === 350) await s.command(`RNTO ${a[2]}`);
    },
  },
  {
    name: "rmdir",
    help: "remove directory on the remote machine",
    connected: true,
    run: async (s, a) => {
      if (!(await need(s, a, 1, "Directory name "))) return;
      await s.command(`RMD ${a[1]}`);
    },
  },
  {
    name: "send",
    help: "send one file",
    connected: true,
    run: (s, a) => putCommand(s, a),
  },
  {
    name: "status",
    help: "show current status",
    connected: false,
    run: (s) => {
      s.out(s.ctl !== null ? `Connected to ${s.host}.` : "Not connected.");
      s.out(
        `Type: ${s.binary ? "binary" : "ascii"}; Verbose: ${onOff(s.verbose)}; Bell: ${onOff(s.bell)}; Prompting: ${onOff(s.prompting)}; Globbing: ${onOff(s.glob)}`,
      );
      s.out(
        `Debugging: ${onOff(s.debug)}; Hash mark printing: ${onOff(s.hash)}.`,
      );
    },
  },
  {
    name: "trace",
    help: "toggle packet tracing",
    connected: false,
    run: (s) => s.out(toggle("Packet tracing", (s.trace = !s.trace))),
  },
  {
    name: "type",
    help: "set file transfer type",
    connected: false,
    run: async (s, a) => {
      if (a[1] === undefined)
        return s.out(
          `Using ${s.binary ? "binary" : "ascii"} mode to transfer files.`,
        );
      const binary =
        a[1] === "binary" || a[1] === "image"
          ? true
          : a[1] === "ascii"
            ? false
            : null;
      if (binary === null) return s.out(`${a[1]}: unknown mode.`);
      if (s.ctl === null) return s.out("Not connected.");
      const r = await s.command(binary ? "TYPE I" : "TYPE A");
      if (r.code === 200) s.binary = binary;
    },
  },
  {
    name: "user",
    help: "send new user information",
    connected: true,
    run: async (s, a) => {
      if (!(await need(s, a, 1, "Username "))) return;
      await s.login(a[1], a[2] ?? null, a[3] ?? null);
    },
  },
  {
    name: "verbose",
    help: "toggle verbose mode",
    connected: false,
    run: (s) => s.out(toggle("Verbose mode", (s.verbose = !s.verbose))),
  },
];

async function putCommand(s: Session, a: string[]): Promise<void> {
  if (await second(s, a, "Local file ", "Remote file "))
    await s.put(a[1], a[2]);
}

async function quote(s: Session, a: string[]): Promise<void> {
  if (!(await need(s, a, 1, "Command line to send "))) return;
  const verbose = s.verbose;
  s.verbose = true;
  try {
    await s.command(a.slice(1).join(" "));
  } finally {
    s.verbose = verbose;
  }
}

async function disconnect(s: Session): Promise<void> {
  try {
    await s.command("QUIT");
  } finally {
    s.drop();
  }
}

async function quit(s: Session): Promise<void> {
  if (s.ctl !== null) await disconnect(s);
  s.done = true;
}

/** The command a word names: exactly, or as the only one it begins. */
function find(word: string): Cmd | "ambiguous" | null {
  const exact = CMDS.find((x) => x.name === word);
  if (exact !== undefined) return exact;
  const some = CMDS.filter((x) => x.name.startsWith(word));
  return some.length === 1 ? some[0] : some.length > 1 ? "ambiguous" : null;
}

function help(s: Session, a: string[]): void {
  if (a.length > 1) {
    for (const w of a.slice(1)) {
      const c = find(w);
      if (c === "ambiguous") s.out(`Ambiguous help command ${w}.`);
      else if (c === null) s.out(`Invalid help command ${w}.`);
      else s.out(`${c.name.padEnd(16)}${c.help}`);
    }
    return;
  }
  s.out("Commands may be abbreviated.  Commands are:");
  s.out();
  const rows = Math.ceil(CMDS.length / 5);
  for (let r = 0; r < rows; r++) {
    let line = "";
    for (let col = 0; col < 5; col++) {
      const c = CMDS[col * rows + r];
      if (c !== undefined) line += c.name.padEnd(16);
    }
    s.out(line.trimEnd());
  }
}

async function one(s: Session, line: string): Promise<void> {
  const a = words(line);
  if (a.length === 0) return;
  const c = find(a[0]);
  if (c === "ambiguous") return s.out("Ambiguous command.");
  if (c === null) return s.out("Invalid command.");
  if (c.connected && s.ctl === null) return s.out("Not connected.");
  a[0] = c.name;
  await c.run(s, a);
}

/** ftp [-v] [-d] [-i] [-n] [-g] [-s:filename] [host]: `shell` runs what ! is given. */
export async function ftpCommand(
  args: string[],
  c: Ctx,
  shell: (line: string) => Promise<void>,
): Promise<void> {
  const s = new Session(c, shell);
  let host: string | null = null;
  let scriptFile: string | null = null;
  for (const arg of args) {
    if (arg.startsWith("-") && arg.length > 1) {
      const o = arg[1];
      if (o === "v" && arg.length === 2) s.verbose = false;
      else if (o === "n" && arg.length === 2) s.autoLogin = false;
      else if (o === "i" && arg.length === 2) s.prompting = false;
      else if (o === "d" && arg.length === 2) s.debug = true;
      else if (o === "g" && arg.length === 2) s.glob = false;
      else if (o === "s" && arg[2] === ":" && arg.length > 3)
        scriptFile = arg.slice(3);
      else {
        for (const l of USAGE) s.out(l);
        return;
      }
    } else if (host === null) host = arg;
  }
  if (scriptFile !== null) {
    try {
      const text = await sessionFiles().readText(s.local(scriptFile));
      s.script = text.split(/\r?\n/);
      if (s.script[s.script.length - 1] === "") s.script.pop();
    } catch {
      s.out(`Error opening script file ${scriptFile}.`);
      return;
    }
  }
  c.job.interrupt = () => s.interrupt();
  // (Ctrl+C at the prompt, or while it waits for the server, ends it.)
  c.job.stop = () => s.ctl?.abort("Interrupted");
  try {
    if (host !== null) {
      try {
        await s.open(host, 21);
      } catch (e) {
        if (!(e instanceof Lost)) throw e;
      }
    }
    while (!s.done && !c.job.cancelled) {
      let line: string | null;
      if (s.script !== null) {
        line = s.script.shift() ?? null;
        if (line !== null) s.out(`ftp> ${line}`);
      } else line = await c.read("ftp> ");
      if (line === null) {
        // The script's end (as stdin's): quit.
        if (!c.job.cancelled && s.ctl !== null) await quit(s).catch(() => {});
        break;
      }
      try {
        await one(s, line);
      } catch (e) {
        if (!(e instanceof Lost)) throw e;
      }
    }
  } finally {
    c.job.interrupt = null;
    s.drop();
  }
}
