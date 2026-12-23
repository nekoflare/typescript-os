// A terminal with a small shell, TypeScript's own: history, tab completion, and
// commands that look at files (terminal-files.ts), at the machine, and drive the desktop.
// In the classic look it's Fixedsys, gray on black, with a blinking underscore; in the aero
// look the same with a scroll bar, as Windows 7's Command Prompt.
// A command may keep running (ping, curl): it returns a promise, the prompt
// waits for it, and Ctrl+C tells it to stop (c.job.cancelled). What isn't one of its
// commands but a POSIX program runs in a window of its own (bash.tsx).
import { acpi, describeAcpi } from "@/hw/acpi/acpi";
import {
  amlSummary,
  describeAml,
  describeValue,
  evaluate,
  namespaceLines,
  opsLine,
} from "@/hw/acpi/aml";
import { eachDevice } from "@/hw/device";
import { eventStats } from "@/hw/acpi/events";
import { describeResource } from "@/hw/resource";
import { describeBars, describePci, pciDevices } from "@/hw/pci/pci";
import { lsusb } from "@/usb/core";
import { allDisks, findDisk, formatSize } from "@/block/disk";
import type { Disk } from "@/block/disk";
import { formatFat } from "@/fs/fat/mkfs";
import type { FatKind } from "@/fs/fat/layout";
import { cacheStats } from "@/block/cache";
import { formatEndpoint, formatIp, isIp6, withoutZone } from "@/net/addr";
import type { IpAddress } from "@/net/addr";
import { formatMac } from "@/net/nic";
import { allIfaces, describeIface, ping } from "@/net/stack";
import type { PingResult } from "@/net/stack";
import { DnsError, dnsServers, dnsCache, lookup as dnsLookup } from "@/net/dns";
import type { Family } from "@/net/dns";
import {
  HttpError,
  formatUrl,
  get,
  parseUrl,
  request,
  resolveUrl,
} from "@/net/http";
import { TlsError } from "@/net/tls";
import type { Header, HttpResponse, Url } from "@/net/http";
import type { TcpSocket } from "@/net/socket";
import { allConnections, allListeners, tcpStats } from "@/net/tcp";
import { sleep } from "@/hw/wait";
import { allMixers, defaultMixer, describeMixer, findMixer } from "@/aud/mixer";
import { AudioStream, sine } from "@/aud/stream";
import type { AudioSession } from "@/aud/mixer";
import { useAudioSession } from "@/shell/agent-app";
import { WavError, WavReader } from "@/aud/wav";
import { gc, gcStats, machineInfo, physRead, wallClock } from "jsos:intrinsics";
import { version as reactVersion } from "react";
import { useEffect, useReducer, useRef, useState } from "react";
import { font, lineHeight, textWidth } from "@/fb";
import { Text, View } from "@/react-fb";
import type { KeyEvent } from "@/react-fb";
import { clearInterval, performance, setInterval } from "@/globals";
import { idleTime } from "@/input";
import type { AppProps } from "@/shell/app-list";
import { APPS } from "@/shell/app-list";
import { hostname } from "@/config";
import { FsError } from "@/fs/client";
import { hasUserland } from "@/fs/service";
import { currentUser, sessionFiles } from "@/session";
import { kindOf } from "@/shell/filetypes";
import { runArg } from "./bash";
import { netCommand } from "./net-command";
import { FILE_COMMANDS, completions, pathOf, reason } from "./terminal-files";
import { ftpCommand } from "./ftp";
import { telnetCommand } from "./telnet";
import { speedtestCommand } from "./speedtest";
import { httpdCommand } from "./httpd";
import { formatDate, formatDuration } from "@/shell/clock";
import { useSystem } from "@/store";
import { log } from "@/shell/log";
import { useColors, useTerminalColors, useTheme } from "@/shell/theme";
import type { Palette, TerminalColors } from "@/shell/theme";
import { bytes } from "@/shell/ui";
import { useWM } from "@/shell/wm";
import type { WM } from "@/shell/wm";
import { ScrollBar } from "./paint/widgets";

/** A line of output, in one of the terminal's colors (the look's, when shown) or a color of its own. */
type Line = { text: string; color?: Shade | number };
type Shade = Exclude<keyof TerminalColors, "background">;

const SIZE = 14;
const MONO = font("monospace", false, false);
const CONSOLE = font("pixel-mono", false, false);

function meminfo(): string {
  const g = gcStats();
  const m = machineInfo();
  return [
    `MemTotal:     ${bytes(m.memory)}`,
    `GCHeap:       ${bytes(g.heap)}`,
    `GCLive:       ${bytes(g.live)}`,
    `GCInUse:      ${bytes(g.inUse)}`,
    `Collections:  ${g.collections}`,
  ].join("\n");
}

// ---- calc: + - * / % ^, parentheses, a few functions ----

function calc(src: string): number {
  let i = 0;
  const peek = () => {
    while (src[i] === " ") i++;
    return src[i];
  };
  const fail = (what: string): never => {
    throw new Error(`${what} at column ${i + 1}`);
  };
  const FUNCS: Record<string, (x: number) => number> = {
    sqrt: Math.sqrt,
    abs: Math.abs,
    floor: Math.floor,
    ceil: Math.ceil,
    round: Math.round,
    sign: Math.sign,
  };
  const CONSTS: Record<string, number> = { pi: Math.PI, e: Math.E };
  const atom = (): number => {
    const c = peek();
    if (c === "(") {
      i++;
      const v = sum();
      if (peek() !== ")") fail("expected )");
      i++;
      return v;
    }
    if (c === "-") {
      i++;
      return -power();
    }
    if (c === "+") {
      i++;
      return power();
    }
    let j = i;
    if (c !== undefined && ((c >= "0" && c <= "9") || c === ".")) {
      while (
        j < src.length &&
        ((src[j] >= "0" && src[j] <= "9") || src[j] === ".")
      )
        j++;
      const v = Number(src.slice(i, j));
      if (Number.isNaN(v)) fail("bad number");
      i = j;
      return v;
    }
    while (j < src.length && src[j] >= "a" && src[j] <= "z") j++;
    const name = src.slice(i, j);
    if (!name)
      return fail(c === undefined ? "unexpected end" : `unexpected "${c}"`);
    i = j;
    if (name in CONSTS) return CONSTS[name];
    if (!(name in FUNCS)) return fail(`unknown name "${name}"`);
    if (peek() !== "(") fail("expected (");
    return FUNCS[name](atom());
  };
  const power = (): number => {
    const base = atom();
    if (peek() === "^") {
      i++;
      return base ** power();
    }
    return base;
  };
  const product = (): number => {
    let v = power();
    for (let c = peek(); c === "*" || c === "/" || c === "%"; c = peek()) {
      i++;
      const r = power();
      v = c === "*" ? v * r : c === "/" ? v / r : v % r;
    }
    return v;
  };
  const sum = (): number => {
    let v = product();
    for (let c = peek(); c === "+" || c === "-"; c = peek()) {
      i++;
      const r = product();
      v = c === "+" ? v + r : v - r;
    }
    return v;
  };
  const v = sum();
  if (peek() !== undefined) fail(`unexpected "${peek()}"`);
  return v;
}

function fib(n: number): number {
  return n < 2 ? n : fib(n - 1) + fib(n - 2);
}

// ---- The shell ----

/** A command still running: Ctrl+C sets `cancelled`, and `stop` (if it has one) wakes it to notice. */
/** A command that runs: Ctrl+C cancels it (and calls stop), unless its interrupt takes the key (and says so). */
type Job = {
  cancelled: boolean;
  stop: (() => void) | null;
  interrupt?: (() => boolean) | null;
};

/** A line a running command asks for: what it's shown after, whether what's typed shows, and who gets it (null: Ctrl+C). */
type Reading = {
  prompt: string;
  echo: boolean;
  resolve: (line: string | null) => void;
};

type State = {
  lines: Line[];
  input: string;
  history: string[];
  hpos: number;
  cwd: string;
  /** Where it was before that. */
  before: string;
  job: Job | null;
  reading: Reading | null;
};

const LOGO = [
  "      _      ___  ____  ",
  "     (_)___ / _ \\/ ___| ",
  "     | / __| | | \\___ \\ ",
  "     | \\__ \\ |_| |___) |",
  "    _/ |___/\\___/|____/ ",
  "   |__/                 ",
];

export type Ctx = {
  st: State;
  wm: WM;
  id: number;
  audio: AudioSession;
  colors: Palette;
  classic: boolean;
  /** Characters in a line. */
  cols: number;
  /** What it says goes into a file. */
  redirected: boolean;
  out: (text: string, color?: Shade | number) => void;
  /** A line typed (after `prompt`, shown unless `echo` is false); null if Ctrl+C ended the command. */
  read: (prompt: string, echo?: boolean) => Promise<string | null>;
  /** Shows what was changed in st.lines since. */
  redraw: () => void;
  job: Job;
};
export type Command = {
  help: string;
  run: (args: string[], c: Ctx) => void | Promise<void>;
};

// ---- ping: ICMP echo, as iputils' ping says it (cmd's in the classic look)

/** Waits `ms`, or less if Ctrl+C comes. */
function pause(job: Job, ms: number): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      job.stop = null;
      resolve();
    };
    job.stop = finish;
    void sleep(ms).then(finish);
  });
}

let pingId = 0x4a53;
/** The most that fits in an IPv4 packet of an Ethernet's. */
const PING_MAX = 1472;

async function pingCommand(a: string[], c: Ctx): Promise<void> {
  let count = 4,
    size = c.classic ? 32 : 56,
    interval = 1000,
    family: Family = 0,
    target: string | null = null;
  for (let k = 0; k < a.length; k++) {
    const flag = c.classic ? a[k].toLowerCase().replace(/^\//, "-") : a[k];
    const num = () => Number(a[++k]);
    if (flag === "-c" || flag === "-n") count = num();
    else if (flag === "-s" || flag === "-l") size = num();
    else if (flag === "-i") interval = num() * 1000;
    else if (flag === "-t") count = Infinity;
    else if (flag === "-4" || flag === "-6") family = flag === "-4" ? 4 : 6;
    else if (flag.startsWith("-"))
      return c.out(`ping: unknown option ${a[k]}`, "red");
    else target = a[k];
  }
  if (target === null)
    return c.out(
      c.classic
        ? "usage: ping [-t] [-n count] [-l size] [-4] [-6] host"
        : "usage: ping [-c count] [-s size] [-i interval] [-t] [-4] [-6] host",
      "red",
    );
  if (
    !(count >= 1) ||
    !Number.isInteger(size) ||
    size < 0 ||
    size > PING_MAX ||
    !(interval >= 200)
  )
    return c.out(
      `ping: bad count, size (0-${PING_MAX}) or interval (0.2 s at least)`,
      "red",
    );
  let dst: IpAddress;
  try {
    dst = (await dnsLookup(target, family)).addresses[0];
  } catch (e) {
    if (!(e instanceof DnsError)) throw e;
    const why =
      e.code === "TIMEOUT"
        ? "Temporary failure in name resolution"
        : "Name or service not known";
    return c.out(
      c.classic
        ? `Ping request could not find host ${target}. Please check the name and try again.`
        : `ping: ${target}: ${why}`,
      "red",
    );
  }
  const ip = formatIp(dst);
  const named = target !== ip;
  const id = pingId++ & 0xffff;
  c.out(
    c.classic
      ? `Pinging ${named ? `${target} [${ip}]` : ip} with ${size} bytes of data:`
      : `PING ${target} (${ip}) ${size}(${size + (isIp6(dst) ? 48 : 28)}) bytes of data.`,
  );
  const times: number[] = [];
  let sent = 0,
    errors = 0;
  const started = performance.now();
  for (let seq = 1; seq <= count && !c.job.cancelled; seq++) {
    const t0 = performance.now();
    sent++;
    const r: PingResult = await ping(dst, id, seq, size, 1000);
    if (c.job.cancelled && r.kind === "timeout") {
      sent--;
      break;
    }
    if (r.kind === "reply") {
      times.push(r.ms);
      const ms =
        r.ms < 1 ? Math.round(r.ms * 1000) / 1000 : Math.round(r.ms * 10) / 10;
      c.out(
        c.classic
          ? `Reply from ${formatIp(r.from)}: bytes=${r.bytes - 8} time${r.ms < 1 ? "<1" : "=" + Math.round(r.ms)}ms TTL=${r.ttl}`
          : `${r.bytes} bytes from ${formatIp(r.from)}: icmp_seq=${seq} ttl=${r.ttl} time=${ms} ms`,
      );
    } else if (r.kind === "error") {
      errors++;
      const from = r.from !== 0 ? formatIp(r.from) : ip;
      c.out(
        c.classic
          ? `Reply from ${from}: ${r.message[0] + r.message.slice(1).toLowerCase()}.`
          : `From ${from} icmp_seq=${seq} ${r.message}`,
        "red",
      );
    } else
      c.out(
        c.classic
          ? "Request timed out."
          : `Request timeout for icmp_seq ${seq}`,
        "subtext",
      );
    if (seq < count && !c.job.cancelled)
      await pause(c.job, Math.max(0, interval - (performance.now() - t0)));
  }
  const got = times.length;
  const loss = sent ? Math.round(((sent - got) / sent) * 100) : 0;
  const min = got ? Math.min(...times) : 0,
    max = got ? Math.max(...times) : 0;
  const avg = got ? times.reduce((x, y) => x + y, 0) / got : 0;
  const r3 = (x: number) => (Math.round(x * 1000) / 1000).toFixed(3);
  if (c.classic) {
    c.out("");
    c.out(`Ping statistics for ${ip}:`);
    c.out(
      `    Packets: Sent = ${sent}, Received = ${got}, Lost = ${sent - got} (${loss}% loss),`,
    );
    if (got) {
      c.out("Approximate round trip times in milli-seconds:");
      c.out(
        `    Minimum = ${Math.round(min)}ms, Maximum = ${Math.round(max)}ms, Average = ${Math.round(avg)}ms`,
      );
    }
    if (c.job.cancelled) c.out("Control-C");
  } else {
    c.out("");
    c.out(`--- ${target} ping statistics ---`);
    c.out(
      `${sent} packets transmitted, ${got} received${errors ? `, +${errors} errors` : ""}, ${loss}% packet loss, time ${Math.round(performance.now() - started)}ms`,
    );
    if (got) {
      const mdev = Math.sqrt(
        times.reduce((x, t) => x + (t - avg) * (t - avg), 0) / got,
      );
      c.out(
        `rtt min/avg/max/mdev = ${r3(min)}/${r3(avg)}/${r3(max)}/${r3(mdev)} ms`,
      );
    }
  }
}

// ---- curl: HTTP, as curl says it

const CURL_USAGE = [
  "Usage: curl [options...] <url>",
  " -4, --ipv4                 Resolve names to IPv4 addresses",
  " -6, --ipv6                 Resolve names to IPv6 addresses",
  " -d, --data <data>          HTTP POST data",
  " -H, --header <header>      Pass custom header(s) to server",
  " -I, --head                 Show document info only",
  " -k, --insecure             Allow insecure server connections",
  " -i, --include              Include response headers in output",
  " -L, --location             Follow redirects",
  " -m, --max-time <seconds>   Maximum time allowed for the transfer",
  " -X, --request <method>     Specify request method to use",
  " -A, --user-agent <name>    Send User-Agent <name> to server",
  " -s, --silent               Silent mode",
  " -v, --verbose              Make the operation more talkative",
];

/** Text to show: tabs expanded, control characters (but the newline) gone. */
function printable(line: string): string {
  let out = "";
  for (const ch of line) {
    if (ch === "\t") out += " ".repeat(8 - (out.length % 8));
    else if (ch >= " " && ch !== "\u007f") out += ch;
  }
  return out;
}

/** curl's exit code and message for a failure. */
function curlError(e: unknown, url: Url | null, ms: number): string {
  const msg = e instanceof Error ? e.message : String(e);
  const where = url !== null ? `${url.host} port ${url.port}` : "";
  if (e instanceof DnsError)
    return e.code === "TIMEOUT"
      ? `curl: (6) Could not resolve host: ${url?.host} (no answer from the DNS servers)`
      : `curl: (6) Could not resolve host: ${url?.host}`;
  if (msg === "Interrupted") return "";
  if (msg === "Connection timed out")
    return `curl: (28) Failed to connect to ${where} after ${Math.round(ms)} ms: Timeout was reached`;
  if (msg.startsWith("Operation timed out")) return `curl: (28) ${msg}`;
  if (/refused|unreachable|Unreachable/.test(msg))
    return `curl: (7) Failed to connect to ${where} after ${Math.round(ms)} ms: ${msg}`;
  if (msg.startsWith("Empty reply"))
    return "curl: (52) Empty reply from server";
  if (/^Transfer closed/.test(msg)) return `curl: (18) ${msg}`;
  if (/reset by peer|aborted/.test(msg))
    return `curl: (56) Recv failure: ${msg}`;
  if (e instanceof TlsError && msg.startsWith("SSL certificate problem"))
    return `curl: (60) ${msg}`;
  if (e instanceof TlsError) return `curl: (35) TLS connect error: ${msg}`;
  if (/not supported/.test(msg)) return `curl: (1) ${msg}`;
  if (e instanceof HttpError && url === null)
    return `curl: (3) URL rejected: ${msg}`;
  if (e instanceof HttpError) return `curl: (8) ${msg}`;
  return `curl: ${msg}`;
}

async function curlCommand(a: string[], c: Ctx): Promise<void> {
  let target: string | null = null,
    method: string | null = null,
    data: string | undefined;
  let include = false,
    insecure = false,
    head = false,
    verbose = false,
    follow = false,
    silent = false,
    family: Family = 0,
    maxTime = Infinity,
    maxRedirs = 50;
  const headers: Header[] = [];
  for (let k = 0; k < a.length; k++) {
    const f = a[k];
    const val = () => {
      if (k + 1 >= a.length) throw new Error(`option ${f}: requires parameter`);
      return a[++k];
    };
    if (f === "-i" || f === "--include") include = true;
    else if (f === "-I" || f === "--head") head = true;
    else if (f === "-k" || f === "--insecure") insecure = true;
    else if (f === "-v" || f === "--verbose") verbose = true;
    else if (f === "-L" || f === "--location") follow = true;
    else if (f === "-s" || f === "--silent") silent = true;
    else if (f === "-4" || f === "--ipv4") family = 4;
    else if (f === "-6" || f === "--ipv6") family = 6;
    else if (f === "-X" || f === "--request") method = val();
    else if (f === "-d" || f === "--data")
      data = data === undefined ? val() : `${data}&${val()}`;
    else if (f === "-A" || f === "--user-agent")
      headers.push(["User-Agent", val()]);
    else if (f === "-m" || f === "--max-time") maxTime = Number(val()) * 1000;
    else if (f === "--max-redirs") maxRedirs = Number(val());
    else if (f === "-H" || f === "--header") {
      const h = val();
      const colon = h.indexOf(":");
      if (colon <= 0) return c.out(`curl: option -H: bad header ${h}`, "red");
      headers.push([h.slice(0, colon).trim(), h.slice(colon + 1).trim()]);
    } else if (f === "-h" || f === "--help")
      return CURL_USAGE.forEach((l) => c.out(l));
    else if (f.startsWith("-") && f.length > 1)
      return c.out(`curl: option ${f}: is unknown (curl --help)`, "red");
    else target = f;
  }
  if (target === null) {
    c.out("curl: no URL specified!", "red");
    return c.out("curl: try 'curl --help' for more information", "red");
  }
  if (!(maxTime > 0))
    return c.out(
      "curl: option -m: expected a proper numerical parameter",
      "red",
    );

  // Ctrl+C or --max-time: the socket aborts, or (before there is one) the wait ends.
  let sock: TcpSocket | null = null;
  let stopWith: ((e: Error) => void) | null = null;
  const stopped = new Promise<never>((_, reject) => (stopWith = reject));
  stopped.catch(() => {});
  const stop = (why: string) => {
    sock?.abort(why);
    stopWith?.(new Error(why));
  };
  c.job.stop = () => stop("Interrupted");
  const started = performance.now();
  if (maxTime !== Infinity)
    void sleep(maxTime).then(() =>
      stop(
        `Operation timed out after ${Math.round(performance.now() - started)} milliseconds`,
      ),
    );

  const info = (kind: "*" | ">" | "<", text: string) => {
    if (verbose)
      c.out(
        `${kind} ${text}`,
        kind === "*" ? "subtext" : kind === ">" ? "sky" : "accent",
      );
  };
  let url: Url | null = null;
  let res: HttpResponse | null = null;
  try {
    url = parseUrl(target);
    for (let redirects = 0; ; redirects++) {
      res = await Promise.race([
        request({
          url,
          method:
            method ?? (head ? "HEAD" : data !== undefined ? "POST" : "GET"),
          headers,
          body: data,
          timeout: maxTime,
          trace: info,
          insecure,
          family,
          onSocket: (s) => {
            sock = s;
            if (c.job.cancelled) s.abort("Interrupted");
          },
        }),
        stopped,
      ]);
      const status = `HTTP/${res.version} ${res.status}${res.statusText ? " " + res.statusText : ""}`;
      info("<", status);
      for (const [k, v] of res.headers) info("<", `${k}: ${v}`);
      info("<", "");
      if (!verbose && (include || head)) {
        c.out(status, "accent");
        for (const [k, v] of res.headers) c.out(`${k}: ${v}`, "accent");
        c.out("");
      }
      const location = res.header("location");
      if (
        follow &&
        location !== null &&
        res.status >= 300 &&
        res.status < 400
      ) {
        if (redirects >= maxRedirs)
          throw new HttpError(`Maximum (${maxRedirs}) redirects followed`);
        res.close();
        url = resolveUrl(url, location);
        info("*", `Issue another request to this URL: '${formatUrl(url)}'`);
        // 301, 302 and 303 turn a POST into a GET, as curl does.
        if (
          res.status === 303 ||
          ((res.status === 301 || res.status === 302) && method === null)
        )
          data = undefined;
        continue;
      }
      break;
    }
    // The body, a line at a time as it comes; a part line waits for the rest (its UTF-8 may be split).
    const decoder = new TextDecoder();
    let pending = new Uint8Array(0);
    let bytesIn = 0;
    const iter = res.body[Symbol.asyncIterator]();
    for (;;) {
      const next = await Promise.race([iter.next(), stopped]);
      if (next.done) break;
      const chunk = next.value;
      bytesIn += chunk.length;
      if (chunk.includes(0)) {
        res.close();
        c.out(
          'Warning: Binary output can mess up your terminal. Use "--output -" to tell',
          "red",
        );
        c.out(
          'Warning: curl to output it to your terminal anyway, or consider "--output',
          "red",
        );
        c.out('Warning: <FILE>" to save to a file.', "red");
        return;
      }
      const joined = new Uint8Array(pending.length + chunk.length);
      joined.set(pending);
      joined.set(chunk, pending.length);
      const lastNl = joined.lastIndexOf(10);
      if (lastNl < 0) {
        pending = joined;
        continue;
      }
      for (const l of decoder.decode(joined.subarray(0, lastNl)).split("\n"))
        c.out(printable(l.replace(/\r$/, "")));
      pending = joined.slice(lastNl + 1);
    }
    if (pending.length)
      c.out(printable(decoder.decode(pending).replace(/\r$/, "")));
    info(
      "*",
      `shutting down connection #0 (${bytesIn} bytes in ${Math.round(performance.now() - started)} ms)`,
    );
  } catch (e) {
    res?.close();
    const m = curlError(e, url, performance.now() - started);
    if (m !== "" && !(silent && !verbose)) c.out(m, "red");
  } finally {
    c.job.stop = null;
  }
}

// ---- nslookup: what the resolver says

async function nslookupCommand(a: string[], c: Ctx): Promise<void> {
  const name = a.find((x) => !x.startsWith("-"));
  if (name === undefined) {
    const cached = dnsCache();
    c.out(`Servers: ${dnsServers().map(formatIp).join(", ")}`);
    if (!cached.length) return c.out("nothing cached", "subtext");
    for (const e of cached)
      c.out(`${e.name.padEnd(32)} ${e.answer}  (${e.ttl} s)`, "subtext");
    return;
  }
  try {
    const r = await dnsLookup(name);
    const server =
      r.server !== 0 ? formatIp(r.server) : formatIp(dnsServers()[0]);
    if (c.classic) {
      c.out(
        `Server:  ${server === "1.1.1.1" ? "one.one.one.one" : server === "8.8.8.8" ? "dns.google" : "UnKnown"}`,
      );
      c.out(`Address:  ${server}`);
      c.out("");
      c.out("Non-authoritative answer:");
      c.out(`Name:    ${r.canonical}`);
      c.out(
        `${r.addresses.length > 1 ? "Addresses" : "Address"}:  ${r.addresses.map(formatIp).join("\n          ")}`,
      );
      if (r.canonical !== r.name) c.out(`Aliases:  ${r.name}`);
    } else {
      c.out(`Server:\t\t${server}`.replace(/\t/g, "    "));
      c.out(`Address:\t${server}#53`.replace(/\t/g, "    "));
      c.out("");
      c.out("Non-authoritative answer:");
      if (r.canonical !== r.name)
        c.out(
          `${r.name}\tcanonical name = ${r.canonical}.`.replace(/\t/g, "    "),
        );
      for (const ip of r.addresses) {
        c.out(`Name:\t${r.canonical}`.replace(/\t/g, "    "));
        c.out(`Address: ${formatIp(ip)}`);
      }
    }
  } catch (e) {
    if (!(e instanceof DnsError)) throw e;
    const server = formatIp(dnsServers()[0]);
    if (e.code === "TIMEOUT")
      return c.out(
        ";; connection timed out; no servers could be reached",
        "red",
      );
    c.out(`Server:    ${server}`);
    c.out(`Address:   ${server}#53`);
    c.out("");
    c.out(
      e.code === "NODATA"
        ? `*** Can't find ${name}: No answer`
        : `** server can't find ${name}: NXDOMAIN`,
      "red",
    );
  }
}

function netstatCommand(c: Ctx): void {
  const conns = allConnections();
  c.out("Proto Local Address          Foreign Address        State", "subtext");
  for (const k of conns)
    c.out(
      `tcp   ${formatEndpoint(k.localIp, k.localPort).padEnd(22)} ${formatEndpoint(k.remoteIp, k.remotePort).padEnd(22)} ${k.describe()}`,
    );
  const listeners = allListeners();
  for (const l of listeners)
    c.out(
      `tcp   ${formatEndpoint(l.ip, l.port).padEnd(22)} ${(isIp6(l.ip) ? "[::]:*" : "0.0.0.0:*").padEnd(22)} LISTEN`,
    );
  if (!conns.length && !listeners.length)
    c.out("(no TCP connections)", "subtext");
  const t = tcpStats;
  c.out(
    `TCP: ${t.segsIn} segments in, ${t.segsOut} out, ${t.retransmits} retransmitted, ${t.resetsIn} resets in, ${t.resetsOut} out, ${t.badChecksum} bad checksums`,
    "subtext",
  );
}

// ---- audio: the outputs, a tone, the volume

function audioCommand(c: Ctx): void {
  const ms = allMixers();
  if (!ms.length)
    return c.out(
      "no audio outputs (no sound device with a driver: lsdev)",
      "red",
    );
  for (const m of ms) c.out(describeMixer(m));
}

/** beep [hz] [ms]: a sine on the default output, until it's been heard (or Ctrl+C). */
async function beepCommand(a: string[], c: Ctx): Promise<void> {
  const hz = a[0] !== undefined ? Number(a[0]) : 880;
  const ms = a[1] !== undefined ? Number(a[1]) : 300;
  if (!(hz >= 20 && hz <= 20000) || !(ms > 0 && ms <= 60000))
    return c.out("usage: beep [hz 20-20000] [ms up to 60000]", "red");
  let s: AudioStream;
  try {
    s = AudioStream.open({ rate: 48000, channels: 1, session: c.audio });
  } catch (e) {
    return c.out(`beep: ${e instanceof Error ? e.message : String(e)}`, "red");
  }
  try {
    // A tenth of a second at a time, so Ctrl+C stops it soon.
    const tone = sine(hz, ms, 48000, 0.4);
    for (let i = 0; i < tone.length && !c.job.cancelled; i += 4800)
      await s.write(tone.subarray(i, i + 4800));
    if (!c.job.cancelled) await s.drain();
  } finally {
    s.close();
  }
}

/** aplay <file or url>: a WAV, played as it's read, or as it arrives over HTTP (Ctrl+C stops it). */
async function aplayCommand(a: string[], c: Ctx): Promise<void> {
  if (a.length !== 1 || a[0].startsWith("-"))
    return c.out(
      "usage: aplay file.wav, or http://host[:port]/file.wav (the host machine is 10.0.2.2: make serve-media)",
      "red",
    );
  if (!/^https?:\/\//.test(a[0])) return playFile(pathOf(c, a[0]), a[0], c);
  const held: { sock: TcpSocket | null } = { sock: null };
  let s: AudioStream | null = null;
  c.job.stop = () => held.sock?.abort("Interrupted");
  try {
    const res = await get(a[0], {
      timeout: 10000,
      onSocket: (t) => {
        held.sock = t;
        if (c.job.cancelled) t.abort("Interrupted");
      },
    });
    const url = res.url;
    if (res.status !== 200) {
      res.close();
      return c.out(
        `aplay: ${formatUrl(url)}: HTTP ${res.status} ${res.statusText}`,
        "red",
      );
    }
    const wav = new WavReader();
    for await (const bytes of res.body) {
      if (c.job.cancelled) break;
      const samples = wav.push(bytes);
      if (s === null && wav.format !== null) {
        const f = wav.format;
        const kind =
          f.codec === 3
            ? `Float ${f.bits} bit`
            : f.bits === 8
              ? "Unsigned 8 bit"
              : `Signed ${f.bits} bit`;
        const chans =
          f.channels === 1
            ? "Mono"
            : f.channels === 2
              ? "Stereo"
              : `Channels ${f.channels}`;
        const dur = wav.duration;
        c.out(
          `Playing WAVE '${formatUrl(url)}' : ${kind} Little Endian, Rate ${f.rate} Hz, ${chans}${dur !== null ? `, ${formatDuration(dur * 1000)}` : ""}`,
        );
        s = AudioStream.open({
          rate: f.rate,
          channels: f.channels,
          session: c.audio,
        });
      }
      if (samples !== null && s !== null) await s.write(samples);
      if (wav.done) break;
    }
    if (s === null) throw new WavError("the file ended in its header");
    if (!c.job.cancelled) await s.drain();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!c.job.cancelled && msg !== "Interrupted")
      c.out(
        `aplay: ${a[0]}: ${msg}${msg === "Connection timed out" ? " (is make serve-media running? the host is 10.0.2.2)" : ""}`,
        "red",
      );
  } finally {
    s?.close();
  }
}

/** A WAV file, played as it's read. */
async function playFile(path: string, typed: string, c: Ctx): Promise<void> {
  const files = sessionFiles();
  let s: AudioStream | null = null;
  try {
    const wav = new WavReader();
    for (let pos = 0; !c.job.cancelled && !wav.done;) {
      const { data, size } = await files.read(path, pos, 65536);
      pos += data.length;
      const samples = wav.push(data);
      if (s === null && wav.format !== null) {
        const f = wav.format;
        c.out(
          `Playing WAVE '${typed}' : ${f.codec === 3 ? `Float ${f.bits} bit` : f.bits === 8 ? "Unsigned 8 bit" : `Signed ${f.bits} bit`} Little Endian, Rate ${f.rate} Hz, ${f.channels === 1 ? "Mono" : f.channels === 2 ? "Stereo" : `Channels ${f.channels}`}`,
        );
        s = AudioStream.open({
          rate: f.rate,
          channels: f.channels,
          session: c.audio,
        });
      }
      if (samples !== null && s !== null) await s.write(samples);
      if (pos >= size) break;
    }
    if (s === null) throw new WavError("the file ended in its header");
    if (!c.job.cancelled) await s.drain();
  } catch (e) {
    c.out(`aplay: ${typed}: ${reason(e)}`, "red");
  } finally {
    s?.close();
  }
}

/** volume [output] [0-100 | mute | unmute]: the master volume. */
function volumeCommand(a: string[], c: Ctx): void {
  const m =
    a.length && findMixer(a[0]) !== null
      ? findMixer(a.shift()!)
      : defaultMixer();
  if (m === null) return c.out("volume: no audio output", "red");
  const v = a[0];
  if (v === "mute" || v === "unmute") m.setVolume(m.volume, v === "mute");
  else if (v !== undefined) {
    const n = Number(v.replace(/%$/, ""));
    if (!(n >= 0 && n <= 100))
      return c.out("usage: volume [output] [0-100 | mute | unmute]", "red");
    m.setVolume(n / 100, false);
  }
  c.out(
    `${m.name}: volume ${Math.round(m.volume * 100)}%${m.muted ? " (muted)" : ""}${m.pcm.hasVolume ? "" : " (software)"}`,
  );
}

function ifconfigCommand(c: Ctx): void {
  const ifs = allIfaces();
  if (!ifs.length)
    return c.out("no network interfaces (no NIC with a driver: lsdev)", "red");
  ifs.forEach((i, k) => {
    if (k) c.out("");
    describeIface(i).forEach((l, n) =>
      c.out(l, n === 0 ? "accent" : undefined),
    );
  });
}

/** Windows' ipconfig, for the classic look. */
function ipconfigCommand(a: string[], c: Ctx): void {
  const ifs = allIfaces();
  const all = (a[0] ?? "").toLowerCase() === "/all";
  c.out("");
  c.out("Windows IP Configuration");
  for (const i of ifs) {
    c.out("");
    c.out(`Ethernet adapter ${i.name}:`);
    c.out("");
    if (all) {
      c.out(`        Description . . . . . . . . . . . : ${i.nic.describe()}`);
      c.out(
        `        Physical Address. . . . . . . . . : ${formatMac(i.nic.mac).toUpperCase().replace(/:/g, "-")}`,
      );
      c.out(`        DHCP Enabled. . . . . . . . . . . : Yes`);
    }
    if (!i.nic.link) {
      c.out("        Media State . . . . . . . . . . . : Cable Disconnected");
      continue;
    }
    const mask = i.ip
      ? formatIp(i.prefix === 0 ? 0 : (0xffffffff << (32 - i.prefix)) >>> 0)
      : "0.0.0.0";
    c.out(
      `        IP Address. . . . . . . . . . . . : ${i.ip ? formatIp(i.ip) : "0.0.0.0"}`,
    );
    c.out(`        Subnet Mask . . . . . . . . . . . : ${mask}`);
    for (const a of i.ip6)
      c.out(`        IP Address. . . . . . . . . . . . : ${formatIp(a.ip)}`);
    const gateways = [
      ...(i.gateway ? [i.gateway] : []),
      ...i.link6.routers.keys(),
    ].map(formatIp);
    c.out(`        Default Gateway . . . . . . . . . : ${gateways[0] ?? ""}`);
    for (const g of gateways.slice(1)) c.out(" ".repeat(44) + g);
    if (all && i.dns.length)
      c.out(
        `        DNS Servers . . . . . . . . . . . : ${i.dns.map(formatIp).join(", ")}`,
      );
  }
}

const COMMANDS: Record<string, Command> = {
  help: {
    help: "list the commands",
    run: (_a, c) => {
      for (const [name, cmd] of Object.entries(COMMANDS))
        c.out(`  ${name.padEnd(10)} ${cmd.help}`);
    },
  },
  clear: {
    help: "clear the screen (or Ctrl+L)",
    run: (_a, c) => void (c.st.lines = []),
  },
  echo: { help: "print its arguments", run: (a, c) => c.out(a.join(" ")) },
  ...FILE_COMMANDS,
  date: {
    help: "the date and time (by the RTC)",
    run: (_a, c) =>
      c.out(formatDate(wallClock(), true, useSystem.getState().clock24)),
  },
  uptime: {
    help: "time since boot (and how much of it the CPU was halted)",
    run: (_a, c) => {
      const up = performance.now();
      c.out(
        `up ${formatDuration(up)}, CPU halted ${Math.round((idleTime() / up) * 100)}% of it (${Math.round(idleTime())} ms)`,
      );
    },
  },
  free: {
    help: "memory and the garbage collector",
    run: (_a, c) => {
      for (const l of meminfo().split("\n")) c.out(l);
    },
  },
  gc: {
    help: "collect garbage now",
    run: (_a, c) => {
      const before = gcStats().inUse;
      const t = performance.now();
      gc();
      const after = gcStats().inUse;
      c.out(
        `freed ${bytes(Math.max(0, before - after))} in ${Math.round((performance.now() - t) * 10) / 10} ms, ${bytes(after)} in use`,
      );
    },
  },
  uname: {
    help: "what system this is",
    run: (a, c) =>
      c.out(
        a[0] === "-a"
          ? `TypeScriptOS ${hostname()} 0.1 ${__JSOS_ARCH__} TypeScript/jsosc React/` +
              reactVersion
          : "TypeScriptOS",
      ),
  },
  neofetch: {
    help: "the system, with a logo",
    run: (_a, c) => {
      const m = machineInfo();
      const g = gcStats();
      const title = (): string =>
        `${currentUser()?.name ?? "nobody"}@${hostname()}`;
      const info = [
        title(),
        "-".repeat(title().length),
        `OS: TypeScriptOS 0.1 ${__JSOS_ARCH__}`,
        "Kernel: TypeScript, AOT-compiled",
        `Uptime: ${formatDuration(performance.now())}`,
        "Shell: jsosh",
        `UI: React ${reactVersion} + react-fb`,
        `CPU: ${m.cpu.length > 34 ? m.cpu.slice(0, 33) + "…" : m.cpu}`,
        `Memory: ${bytes(g.inUse)} / ${bytes(m.memory)}`,
      ];
      for (let i = 0; i < Math.max(LOGO.length, info.length); i++) {
        c.out(
          (LOGO[i] ?? "".padEnd(LOGO[0].length)) + "  " + (info[i] ?? ""),
          i < LOGO.length ? "accent" : undefined,
        );
      }
    },
  },
  fib: {
    help: "fib n, recursively (a benchmark)",
    run: (a, c) => {
      const n = Number(a[0] ?? 25);
      if (!Number.isInteger(n) || n < 0 || n > 35)
        return c.out("fib: n must be an integer from 0 to 35", "red");
      const t = performance.now();
      const v = fib(n);
      c.out(
        `fib(${n}) = ${v} in ${Math.round((performance.now() - t) * 10) / 10} ms`,
      );
    },
  },
  calc: {
    help: "calc 2^10 + sqrt(2) * pi",
    run: (a, c) => {
      try {
        c.out(String(calc(a.join(" "))), "green");
      } catch (e) {
        c.out(`calc: ${(e as Error).message}`, "red");
      }
    },
  },
  open: {
    help: "open an app, or a file or folder with one: open notes, open .",
    run: async (a, c) => {
      const app = APPS.find(
        (x) =>
          x.id === a[0] || x.title.toLowerCase() === (a[0] ?? "").toLowerCase(),
      );
      if (app !== undefined)
        return c.wm.open(
          app.id,
          a[1] === undefined ? undefined : pathOf(c, a[1]),
        );
      if (a.length === 0)
        return c.out(
          `open: try one of ${APPS.map((x) => x.id).join(", ")}`,
          "red",
        );
      const path = pathOf(c, a[0]);
      const stat = await sessionFiles().find(path);
      if (stat === null)
        return c.out(`open: ${a[0]}: neither an app nor a file`, "red");
      const kind = kindOf({ name: path, stat, leads: 0, target: "" });
      if (kind === "folder") c.wm.open("files", path);
      else if (kind === "picture") c.wm.open("imageview", path);
      else if (kind === "video") c.wm.open("video", path);
      else if (kind === "program")
        c.wm.open("bash", runArg({ argv: [path, path], cwd: c.st.cwd }));
      else if (kind === "sound") return playFile(path, a[0], c);
      else c.wm.open("notes", path);
    },
  },
  history: {
    help: "the commands so far",
    run: (_a, c) =>
      c.st.history.forEach((h, i) =>
        c.out(`${String(i + 1).padStart(4)}  ${h}`),
      ),
  },
  colors: {
    help: "the palette",
    run: (_a, c) => {
      for (const [name, color] of Object.entries(c.colors))
        c.out(`██████ ${name}`, color);
    },
  },
  react: {
    help: "which React this is",
    run: (_a, c) => c.out(`React ${reactVersion}, unmodified from npm`),
  },
  npm: {
    help: "npm ls [--all], npm view <package>",
    run: (a, c) => {
      const pkgs = __JSOS_PACKAGES__;
      if (a[0] === "ls" || a[0] === "list") {
        c.out("jsos-kernel@0.1 (bundled into the kernel)");
        pkgs.bundled.forEach((p, i) => {
          const last = i === pkgs.bundled.length - 1 && a[1] !== "--all";
          c.out(
            `${last ? "└──" : "├──"} ${p.name}@${p.version}  ${p.license}, ${bytes(p.bytes)}`,
            "accent",
          );
        });
        if (a[1] === "--all") {
          c.out("└── (building it)");
          pkgs.build.forEach((p, i) =>
            c.out(
              `    ${i === pkgs.build.length - 1 ? "└──" : "├──"} ${p.name}@${p.version}  ${p.license}`,
              "subtext",
            ),
          );
        } else
          c.out(`${pkgs.build.length} more build it: npm ls --all`, "subtext");
        return;
      }
      if (a[0] === "view" || a[0] === "info") {
        const p = [...pkgs.bundled, ...pkgs.build].find((x) => x.name === a[1]);
        if (p === undefined)
          return c.out(
            `npm: no package ${a[1] ?? ""} here (npm ls lists them)`,
            "red",
          );
        c.out(`${p.name}@${p.version} | ${p.license}`, "accent");
        c.out(p.description);
        if (p.homepage) c.out(p.homepage, "sky");
        if (p.author) c.out(`by ${p.author}`);
        const b = p as BundledPackage;
        if (b.bytes !== undefined)
          c.out(
            `${bytes(b.bytes)} of the kernel, ${b.files} file${b.files === 1 ? "" : "s"}`,
          );
        const deps = p.dependents.filter((d) => d !== "jsos-kernel");
        if (deps.length) c.out(`needed by ${deps.join(", ")}`);
        return;
      }
      c.out(
        "npm: try npm ls, npm ls --all or npm view react (there's no network for install)",
        "red",
      );
    },
  },
  lspci: {
    help: "list PCI devices (-v: BARs, capabilities)",
    run: (a, c) => {
      const devs = pciDevices();
      if (!devs.length)
        return c.out(
          "lspci: no PCI (no MCFG table, no PCI host in the device tree)",
          "red",
        );
      for (const f of devs) {
        c.out(describePci(f));
        if (a[0] !== "-v") continue;
        if (f.bars.length) c.out(`        ${describeBars(f)}`, "subtext");
        if (f.capabilities.length)
          c.out(
            `        capabilities: ${f.capabilities.map((x) => x.name).join(", ")}`,
            "subtext",
          );
      }
    },
  },
  lsusb: {
    help: "list USB devices (-v: their descriptors)",
    run: (a, c) => {
      const lines = lsusb(a[0] === "-v");
      if (!lines.length) return c.out("lsusb: no USB host controllers", "red");
      for (const line of lines)
        c.out(line, line.startsWith("Bus") ? undefined : "subtext");
    },
  },
  eject: {
    help: "take a disk's medium out (a card, a stick's, a disc), once nothing on it is mounted; eject disk",
    run: async (a, c) => {
      if (a.length !== 1) return c.out("usage: eject disk", "red");
      const disk = findDisk(a[0].replace(/^\/dev\//, ""));
      if (disk === null || disk.parent !== null)
        return c.out(`eject: ${a[0]}: no such disk (lsblk)`, "red");
      if (!disk.ejectable)
        return c.out(`eject: ${disk.name} can't eject its medium`, "red");
      const names = [disk.name, ...disk.partitions.map((p) => p.name)];
      const busy = (await sessionFiles().mounts()).find((m) =>
        names.some((n) => m.source === `/dev/${n}` || m.source === n),
      );
      if (busy !== undefined)
        return c.out(
          `eject: ${busy.source.replace(/^\/dev\//, "")} is mounted on ${busy.path} (umount it first)`,
          "red",
        );
      try {
        await disk.eject();
        c.out(`${disk.name}: ejected`);
      } catch (e) {
        c.out(`eject: ${e instanceof Error ? e.message : String(e)}`, "red");
      }
    },
  },
  mkfs: {
    help: "make a FAT filesystem on a disk, losing all on it; mkfs [-F 12|16|32] [-n LABEL] disk (a partition such as sda1, or a whole disk)",
    run: async (a, c) => {
      let kind: FatKind | undefined;
      let label = "";
      const rest: string[] = [];
      for (let k = 0; k < a.length; k++) {
        if (a[k] === "-F") {
          const n = Number(a[++k]);
          if (n !== 12 && n !== 16 && n !== 32)
            return c.out("mkfs: -F takes 12, 16 or 32", "red");
          kind = n;
        } else if (a[k] === "-n") label = a[++k] ?? "";
        else if (a[k] === "-t") {
          if (a[++k] !== "vfat" && a[k] !== "fat")
            return c.out("mkfs: only vfat", "red");
        } else rest.push(a[k]);
      }
      if (rest.length !== 1)
        return c.out("usage: mkfs [-F 12|16|32] [-n LABEL] disk", "red");
      if (currentUser()?.uid !== 0)
        return c.out("mkfs: only root may (su)", "red");
      const disk = findDisk(rest[0].replace(/^\/dev\//, ""));
      if (disk === null)
        return c.out(`mkfs: ${rest[0]}: no such disk (lsblk)`, "red");
      if (disk.readOnly) return c.out(`mkfs: ${disk.name} is read-only`, "red");
      if (disk.partitions.length)
        return c.out(
          `mkfs: ${disk.name} has partitions: make it on one of them (${disk.partitions.map((p) => p.name).join(", ")})`,
          "red",
        );
      const busy = (await sessionFiles().mounts()).find(
        (m) => m.source === `/dev/${disk.name}` || m.source === disk.name,
      );
      if (busy !== undefined)
        return c.out(
          `mkfs: ${disk.name} is mounted on ${busy.path} (umount it first)`,
          "red",
        );
      try {
        // (By way of /dev, so that whoever else has it there sees what it is now.)
        const dev = `/dev/${disk.name}`;
        const files = sessionFiles();
        const got = await formatFat(
          {
            size: disk.size,
            sectorSize: disk.sectorSize,
            partition: disk.partition,
            write: async (lba, _count, data) => {
              for (let done = 0; done < data.length;)
                done += await files.write(
                  dev,
                  lba * disk.sectorSize + done,
                  data.subarray(done),
                );
            },
            flush: () => files.fsync(dev),
          },
          { kind, label },
        );
        c.out(
          `${disk.name}: FAT${got}, ${formatSize(disk.size)}${label ? `, label ${label.toUpperCase()}` : ""}`,
        );
      } catch (e) {
        c.out(`mkfs: ${e instanceof Error ? e.message : String(e)}`, "red");
      }
    },
  },
  lsblk: {
    help: "list disks and their partitions (-v: models, tables, counters, the cache); lsblk [-v] [disk...]",
    run: (a, c) => {
      const verbose = a.includes("-v");
      const names = a.filter((x) => x !== "-v");
      for (const n of names)
        if (findDisk(n) === null)
          return c.out(`lsblk: ${n}: no such disk`, "red");
      // (By name: the order their controllers' agents found them in is another each time.)
      const whole = allDisks()
        .filter(
          (d) => d.parent === null && (!names.length || names.includes(d.name)),
        )
        .sort((x, y) => (x.name < y.name ? -1 : 1));
      if (!whole.length)
        return c.out(
          "lsblk: no disks (no disk controller with a driver: lsdev)",
          "red",
        );
      const rows: [string, Disk][] = [];
      for (const d of whole) {
        rows.push([d.name, d]);
        d.partitions.forEach((p, i) =>
          rows.push([
            `${i === d.partitions.length - 1 ? "`-" : "|-"}${p.name}`,
            p,
          ]),
        );
      }
      const w = Math.max(4, ...rows.map(([n]) => n.length));
      const sizes = rows.map(([, d]) => formatSize(d.size));
      const sw = Math.max(4, ...sizes.map((x) => x.length));
      c.out(
        `${"NAME".padEnd(w)} ${"SIZE".padStart(sw)} RO TYPE DESCRIPTION`,
        "subtext",
      );
      rows.forEach(([n, d], i) => {
        const type =
          d.parent !== null
            ? "part"
            : d.name.startsWith("sr")
              ? "rom "
              : "disk";
        c.out(
          `${n.padEnd(w)} ${sizes[i].padStart(sw)}  ${d.readOnly ? 1 : 0} ${type} ${d.describe()}`,
        );
        if (!verbose) return;
        const pad = " ".repeat(w + 1);
        if (d.parent === null) {
          c.out(
            `${pad}${d.sectors} sectors of ${d.sectorSize} bytes${d.model ? `, model ${d.model}` : ""}${d.serial ? `, serial ${d.serial}` : ""}${d.removable ? ", removable" : ""}`,
            "subtext",
          );
          c.out(
            `${pad}partition table: ${d.scheme === null ? "not read yet" : d.scheme === "none" ? "none" : d.scheme.toUpperCase()}`,
            "subtext",
          );
        } else if (d.partition !== null) {
          const p = d.partition;
          c.out(
            `${pad}sectors ${p.start}..${p.start + d.sectors - 1}, type ${p.type}${p.id ? `, ${p.scheme === "gpt" ? "UUID" : "MBRID"} ${p.id}` : ""}${p.bootable ? ", bootable" : ""}`,
            "subtext",
          );
        }
        const s = d.stats;
        c.out(
          `${pad}${s.reads} reads (${formatSize(s.sectorsRead * d.sectorSize)}), ${s.writes} writes (${formatSize(s.sectorsWritten * d.sectorSize)}), ${s.flushes} flushes, ${s.errors} errors, busy ${Math.round(s.busy)} ms`,
          "subtext",
        );
      });
      if (verbose) {
        const k = cacheStats();
        c.out(
          `cache: ${formatSize(k.pages * 4096)} of ${formatSize(k.budget * 4096)} (${k.dirty} pages dirty), ${k.hits} hits, ${k.misses} misses`,
          "subtext",
        );
      }
    },
  },
  lsdev: {
    help: "the device tree: every device, what found it and its driver (-v: resources)",
    run: (a, c) => {
      eachDevice((d, depth) => {
        if (depth === 0) return;
        let pad = "";
        for (let i = 1; i < depth; i++) pad += "  ";
        const ids = d.ids.length ? ` [${d.ids.join(", ")}]` : "";
        c.out(`${pad}${d.name} ${d.description}${ids}`);
        const status =
          d.instance && d.instance.status ? d.instance.status() : "";
        if (d.driver !== null)
          c.out(
            `${pad}  driver: ${d.driver.name}${status ? ` (${status})` : ""}`,
            "green",
          );
        if (d.problem !== null) c.out(`${pad}  problem: ${d.problem}`, "red");
        if (a[0] === "-v")
          for (const r of d.resources)
            c.out(`${pad}  ${describeResource(r)}`, "subtext");
      });
    },
  },
  acpi: {
    help: "what the ACPI tables say",
    run: (_a, c) => {
      const t = acpi();
      if (t === null) return c.out("acpi: no ACPI", "red");
      for (const line of describeAcpi(t)) c.out(line);
    },
  },
  aml: {
    help: "the ACPI namespace: aml, aml ls [path] [depth], aml eval path, aml events",
    run: (a, c) => {
      const s = amlSummary();
      if (s === null) return c.out("aml: no namespace", "red");
      if (a[0] === "ls") {
        for (const line of namespaceLines(
          a[1] ?? "\\",
          a[2] !== undefined ? parseInt(a[2]) : 1,
        ))
          c.out(line);
      } else if (a[0] === "eval" && a[1] !== undefined) {
        const v = evaluate(a[1]);
        if (v === null) c.out(`aml: ${a[1]}: not there, or it failed`, "red");
        else c.out(describeValue(v));
      } else if (a[0] === "events") {
        const e = eventStats();
        c.out(`power button: ${e.powerButton} presses`);
        for (const g of e.gpes)
          c.out(`GPE ${g.number} (${g.edge ? "edge" : "level"}): ${g.count}`);
      } else {
        for (const line of describeAml(s, true)) c.out(line);
        c.out(opsLine());
      }
    },
  },
  crash: {
    help: "read unmapped memory: see what a page fault does",
    run: (a, c) => {
      if (a[0] !== "--yes")
        return c.out(
          "crash: this stops the machine; crash --yes to mean it",
          "red",
        );
      physRead(0x700000000000, 32);
    },
  },
  ping: {
    help: "ping example.com: ICMP echo (-c count, -s size, -4, -6, -t until Ctrl+C)",
    run: (a, c) => pingCommand(a, c),
  },
  curl: {
    help: "curl http://example.com/: HTTP (-i, -I, -v, -L, -X, -H, -d; curl --help)",
    run: (a, c) => curlCommand(a, c),
  },
  ftp: {
    help: "Transfers files to and from a computer running an FTP server service (ftp -? for its options)",
    run: (a, c) =>
      ftpCommand(a, c, async (line) => {
        for (const words of commandsOf(line)) await runOne(words, c);
      }),
  },
  speedtest: {
    help: "speedtest: latency, download and upload speed, against speed.cloudflare.com",
    run: (a, c) => speedtestCommand(a, c),
  },
  httpd: {
    help: "httpd [-p port] [directory]: serve a directory over HTTP (port 8000), until Ctrl+C",
    run: (a, c) => httpdCommand(a, c),
  },
  telnet: {
    help: "telnet host [port]: a Telnet session, a line at a time (Ctrl+C closes it)",
    run: (a, c) => telnetCommand(a, c),
  },
  net: {
    help: "net view, net use \\\\computer\\share, net share: the network's files, as Windows 95's",
    run: (a, c) => netCommand(a, c),
  },
  nslookup: {
    help: "nslookup example.com: ask DNS (1.1.1.1, then 8.8.8.8); alone: the cache",
    run: (a, c) => nslookupCommand(a, c),
  },
  netstat: {
    help: "the TCP connections and counters",
    run: (_a, c) => netstatCommand(c),
  },
  ifconfig: {
    help: "the network interfaces: addresses, links, counters",
    run: (_a, c) => ifconfigCommand(c),
  },
  audio: {
    help: "the audio outputs: what they are, format, volume, underruns",
    run: (_a, c) => audioCommand(c),
  },
  beep: {
    help: "beep [hz] [ms]: play a tone on the default audio output",
    run: (a, c) => beepCommand(a, c),
  },
  aplay: {
    help: "aplay song.wav, aplay http://10.0.2.2:8642/song.wav: play a WAV (Ctrl+C stops it)",
    run: (a, c) => aplayCommand(a, c),
  },
  play: {
    help: "play video.webm, play http://10.0.2.2:8642/video.webm: open a WebM (VP8) in Video Player",
    run: (a, c) => {
      if (a.length !== 1)
        return c.out(
          "usage: play file.webm, or http://host[:port]/file.webm (the host machine is 10.0.2.2: make serve-media)",
          "red",
        );
      c.wm.open("video", /^https?:\/\//.test(a[0]) ? a[0] : pathOf(c, a[0]));
    },
  },
  volume: {
    help: "volume [output] [0-100 | mute | unmute]: the master volume",
    run: (a, c) => volumeCommand(a, c),
  },
  ipconfig: {
    help: "the network interfaces, as Windows says it (/all)",
    run: (a, c) => ipconfigCommand(a, c),
  },
  arp: {
    help: "the ARP caches, and IPv6's neighbours: addresses and the MACs they're at",
    run: (_a, c) => {
      let n = 0;
      for (const i of allIfaces())
        for (const [ip, e] of [...i.arp, ...i.link6.neighbours]) {
          if (e.mac === null) continue;
          if (n++ === 0)
            c.out("Address          HWaddress          Iface", "subtext");
          c.out(
            `${formatIp(isIp6(ip) ? withoutZone(ip) : ip).padEnd(16)} ${formatMac(e.mac)}  ${i.name}`,
          );
        }
      if (n === 0) c.out("arp: nothing cached");
    },
  },
  exit: { help: "close this terminal", run: (_a, c) => c.wm.close(c.id) },
  shutdown: { help: "power off", run: (_a, c) => c.wm.shutdown() },
};

/** user@host:~/folder$, and # for root. */
function prompt(cwd: string): string {
  const u = currentUser();
  const home = u?.home ?? "/";
  const where =
    home !== "/" && (cwd === home || cwd.startsWith(`${home}/`))
      ? `~${cwd.slice(home.length)}`
      : cwd;
  return `${u?.name ?? "nobody"}@${hostname()}:${where}${u?.uid === 0 ? "#" : "$"} `;
}

/** A line's commands (semicolons separate them) as words (spaces do), except in '...' or "..." (where \\" is a quote). */
function commandsOf(line: string): string[][] {
  const out: string[][] = [[]];
  let cur = "",
    inWord = false,
    quote: string | null = null;
  const end = (): void => {
    if (inWord) out[out.length - 1].push(cur);
    cur = "";
    inWord = false;
  };
  for (let k = 0; k < line.length; k++) {
    const ch = line[k];
    if (quote !== null) {
      if (ch === quote) quote = null;
      else if (quote === '"' && ch === "\\" && line[k + 1] === '"')
        cur += line[++k];
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inWord = true;
    } else if (ch === " " || ch === "\t") end();
    else if (ch === ";") {
      end();
      out.push([]);
    } else {
      cur += ch;
      inWord = true;
    }
  }
  end();
  return out.filter((words) => words.length > 0);
}

/** Takes "> file" or ">> file" off the end of a command. */
function redirection(
  words: string[],
): { file: string; append: boolean } | null {
  for (let i = 0; i < words.length; i++) {
    const m = /^(>>?)(.*)$/.exec(words[i]);
    if (m === null) continue;
    const file = m[2] !== "" ? m[2] : words[i + 1];
    if (file === undefined) return null;
    words.splice(i, m[2] !== "" ? 1 : 2);
    return { file, append: m[1] === ">>" };
  }
  return null;
}

/** Runs a POSIX program, if there's one of that name, in a window of its own. */
async function program(words: string[], c: Ctx): Promise<void> {
  const unknown = (): void =>
    c.out(`${words[0]}: command not found (try help)`, "red");
  if (!hasUserland()) return unknown();
  const files = sessionFiles();
  const places = words[0].includes("/")
    ? [pathOf(c, words[0])]
    : ["/usr/local/bin", "/usr/bin", "/bin"].map((d) => `${d}/${words[0]}`);
  for (const path of places) {
    const s = await files.find(path);
    if (
      s === null ||
      (s.mode & 0o170000) !== 0o100000 ||
      !(await files.access(path, 1))
    )
      continue;
    c.wm.open("bash", runArg({ argv: [path, ...words], cwd: c.st.cwd }));
    return;
  }
  unknown();
}

/** Runs a command: a promise if it isn't done yet. What goes wrong is said. */
function runOne(words: string[], c: Ctx): void | Promise<void> {
  const name = words[0];
  // What it says may go into a file instead.
  const to = redirection(words);
  const said: string[] = [];
  const cc: Ctx =
    to === null
      ? c
      : {
          ...c,
          redirected: true,
          out: (text, color) =>
            color === "red" ? c.out(text, color) : void said.push(text),
        };
  const trouble = (e: unknown): void =>
    c.out(
      `${name}: ${e instanceof FsError ? `${e.path === "" ? "" : `${e.path}: `}${reason(e)}` : reason(e)}`,
      "red",
    );
  const finish = async (): Promise<void> => {
    if (to !== null)
      await sessionFiles().writeFile(
        pathOf(c, to.file),
        said.map((l) => `${l}\n`).join(""),
        { append: to.append },
      );
  };
  const cmd = COMMANDS[name];
  let result: void | Promise<void> = undefined;
  try {
    result =
      cmd === undefined ? program(words, cc) : cmd.run(words.slice(1), cc);
  } catch (e) {
    trouble(e);
  }
  if (result === undefined && to === null) return;
  return Promise.resolve(result).then(finish).catch(trouble);
}

function run(line: string, c: Ctx, refresh: () => void): void {
  c.out(prompt(c.st.cwd) + line, "subtext");
  const commands = commandsOf(line);
  if (!commands.length) return;
  c.st.history.push(line.trim());
  log("terminal", `$ ${line.trim()}`);
  // The prompt comes back when they're done.
  c.st.job = c.job;
  let at = 0;
  const next = (): void => {
    while (at < commands.length && !c.job.cancelled) {
      c.job.stop = null;
      const r = runOne(commands[at++], c);
      if (r !== undefined) return void r.then(next);
    }
    if (c.st.job === c.job) {
      c.st.job = null;
      c.st.reading = null;
      c.st.input = "";
    }
    refresh();
  };
  next();
}

function initial(): State {
  return {
    lines: [
      {
        text: "TypeScriptOS terminal. Type help for the commands.",
        color: "subtext",
      },
      { text: "" },
    ],
    input: "",
    history: [],
    hpos: -1,
    cwd: currentUser()?.home ?? "/",
    before: "/",
    job: null,
    reading: null,
  };
}

export function Terminal({ id, arg, width, height }: AppProps) {
  const wm = useWM();
  const audio = useAudioSession();
  const { theme } = useTheme();
  const T = useTerminalColors();
  const colors = useColors();
  const seven = theme.look === "aero";
  /** Windows' Command Prompt, of whichever Windows: both have the raster font. */
  const classic = seven || theme.look === "classic";
  const pixel = classic;
  /** How many rows it's scrolled back, by Windows 7's scroll bar or the wheel. */
  const [back, setBack] = useState(0);
  const [first] = useState(initial);
  const state = useRef<State>(first);
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const st = state.current;
  const mono = pixel ? CONSOLE : MONO;

  // The classic look's cursor blinks (unless you're typing).
  const [blink, setBlink] = useState(true);
  useEffect(() => {
    if (!classic) return;
    const t = setInterval(() => setBlink((b) => !b), 530);
    return () => clearInterval(t);
  }, [classic]);
  useEffect(() => {
    if (arg !== undefined) st.cwd = arg;
    // (Whose home isn't there, or is nobody's to look into, starts at the root.)
    sessionFiles()
      .access(st.cwd, 5)
      .then((ok) => {
        if (ok) return;
        st.cwd = "/";
        rerender();
      })
      .catch(() => {});
  }, []);

  const padX = classic ? 2 : 10;
  const padY = classic ? 1 : 8;
  const charW = textWidth("M", SIZE, mono);
  const lh = lineHeight(SIZE, mono);
  const bar = seven ? 16 : 0;
  const cols = Math.max(10, Math.floor((width - bar - 2 * padX) / charW));
  const rows = Math.max(2, Math.floor((height - 2 * padY) / lh));

  const onKeyDown = (e: KeyEvent) => {
    // Output can come later (a command still running): each line shows when it comes.
    const out = (text: string, color?: Shade | number) => {
      st.lines.push({ text, color });
      if (st.lines.length > 500) st.lines = st.lines.slice(-300);
      log("terminal", text);
      if (st.job !== null) rerender();
    };
    const read = (prompt: string, echo = true): Promise<string | null> =>
      new Promise((resolve) => {
        st.input = "";
        st.reading = { prompt, echo, resolve };
        rerender();
      });
    const c: Ctx = {
      st,
      wm,
      id,
      audio,
      colors,
      classic,
      cols,
      redirected: false,
      out,
      read,
      redraw: rerender,
      job: { cancelled: false, stop: null },
    };
    const job = st.job;
    const reading = st.reading;
    if (job !== null) {
      // While a command runs, Ctrl+C is the only key it takes, but for the lines it asks for.
      if (e.ctrlKey && e.code === "KeyC" && !job.cancelled) {
        out("^C", "subtext");
        if (job.interrupt != null && job.interrupt()) {
          // (The command's own.)
        } else {
          job.cancelled = true;
          if (job.stop !== null) job.stop();
          if (reading !== null) {
            st.reading = null;
            st.input = "";
            reading.resolve(null);
          }
        }
      } else if (e.ctrlKey && e.code === "KeyL") st.lines = [];
      else if (reading === null) return;
      else if (e.key === "Enter") {
        const line = st.input;
        st.reading = null;
        st.input = "";
        out(reading.prompt + (reading.echo ? line : ""));
        reading.resolve(line);
      } else if (e.key === "Backspace") st.input = st.input.slice(0, -1);
      else if (e.ctrlKey && e.code === "KeyU") st.input = "";
      else if (e.key.length === 1 && !e.ctrlKey && !e.altKey) st.input += e.key;
      else return;
    } else if (e.ctrlKey && e.code === "KeyL") st.lines = [];
    else if (e.ctrlKey && e.code === "KeyC") {
      out(prompt(st.cwd) + st.input + "^C", "subtext");
      st.input = "";
    } else if (e.ctrlKey && e.code === "KeyU") st.input = "";
    else if (e.key === "Enter") {
      const line = st.input;
      st.input = "";
      st.hpos = -1;
      run(line, c, rerender);
    } else if (e.key === "Backspace") st.input = st.input.slice(0, -1);
    else if (e.key === "ArrowUp" && st.history.length) {
      st.hpos = st.hpos < 0 ? st.history.length - 1 : Math.max(0, st.hpos - 1);
      st.input = st.history[st.hpos];
    } else if (e.key === "ArrowDown" && st.hpos >= 0) {
      st.hpos = st.hpos + 1 < st.history.length ? st.hpos + 1 : -1;
      st.input = st.hpos < 0 ? "" : st.history[st.hpos];
    } else if (e.key === "Tab") {
      const words = st.input.split(" ");
      const word = words[words.length - 1];
      const before = st.input;
      const complete = (matches: string[]): void => {
        if (st.input !== before || matches.length === 0) return;
        const stem = before.slice(0, before.length - word.length);
        // As far as they're all the same.
        let same = matches[0];
        for (const m of matches)
          while (!m.startsWith(same)) same = same.slice(0, -1);
        if (matches.length === 1)
          st.input = stem + matches[0] + (matches[0].endsWith("/") ? "" : " ");
        else if (same.length > word.length) st.input = stem + same;
        else out(matches.join("  "), "subtext");
        rerender();
      };
      if (words.length === 1 && !word.includes("/"))
        complete(Object.keys(COMMANDS).filter((n) => n.startsWith(word)));
      else void completions(c, word).then(complete);
    } else if (e.key.length === 1 && !e.ctrlKey && !e.altKey) st.input += e.key;
    else return; // the shell's shortcuts, say
    e.stopPropagation();
    if (st.lines.length > 500) st.lines = st.lines.slice(-300);
    setBlink(true);
    setBack(0);
    rerender();
  };

  // Long lines wrap at the terminal's width; the newest rows that fit are shown.
  const wrapped: Line[] = [];
  for (const l of st.lines) {
    if (l.text.length <= cols) wrapped.push(l);
    else
      for (let i = 0; i < l.text.length; i += cols)
        wrapped.push({ text: l.text.slice(i, i + cols), color: l.color });
  }
  const typed = prompt(st.cwd) + st.input;
  const promptRows: string[] = [];
  // No prompt while a command runs, but one it asked a line with: just the cursor.
  const reading = st.job !== null ? st.reading : null;
  const asked =
    reading === null ? "" : reading.prompt + (reading.echo ? st.input : "");
  if (st.job !== null)
    for (let i = 0; i < asked.length + 1; i += cols)
      promptRows.push(asked.slice(i, i + cols));
  else
    for (let i = 0; i < typed.length + 1; i += cols)
      promptRows.push(typed.slice(i, i + cols));
  const total = wrapped.length + promptRows.length;
  const last = Math.max(0, total - rows);
  const first0 = last - Math.min(back, last);
  const shown = wrapped.slice(first0, first0 + rows);
  // (Scrolled back, the prompt's rows are below what's seen, or some of them.)
  const prompts = promptRows.slice(0, Math.max(0, rows - shown.length));
  const style = {
    fontFamily: pixel ? ("pixel-mono" as const) : ("monospace" as const),
    fontSize: SIZE,
  };
  // The classic look's cursor: an underscore, the bottom of a cell, after the input.
  const cursor = classic ? (
    <View style={{ width: charW, height: lh, justifyContent: "end" }}>
      <View
        style={{ height: 2, backgroundColor: blink ? T.text : T.background }}
      />
    </View>
  ) : (
    <Text style={{ color: T.accent }}>█</Text>
  );

  return (
    <View
      testID={`terminal-${id}`}
      autoFocus
      style={{
        flexGrow: 1,
        padding: padY,
        paddingX: padX,
        backgroundColor: T.background,
        color: T.text,
        borderRadius: classic ? 0 : 7,
      }}
      onKeyDown={onKeyDown}
      onWheel={
        seven
          ? (e) =>
              setBack(
                Math.max(
                  0,
                  Math.min(
                    last,
                    Math.min(back, last) + (e.deltaY < 0 ? 3 : -3),
                  ),
                ),
              )
          : undefined
      }
    >
      {seven ? (
        <View style={{ position: "absolute", right: 0, top: 0 }}>
          <ScrollBar
            vertical
            length={height}
            view={rows}
            content={total}
            pos={first0}
            line={1}
            onScroll={(p) => setBack(last - p)}
            testID={`terminal-${id}-bar`}
          />
        </View>
      ) : null}
      {shown.map((l, i) => (
        <Text
          key={i}
          style={{
            ...style,
            color: typeof l.color === "number" ? l.color : T[l.color ?? "text"],
          }}
        >
          {l.text === "" ? " " : l.text}
        </Text>
      ))}
      {prompts.map((r, i) =>
        i < promptRows.length - 1 ? (
          <Text key={`p${i}`} style={style}>
            {r}
          </Text>
        ) : classic ? (
          <View key={`p${i}`} style={{ flexDirection: "row" }}>
            {r === "" ? null : <Text style={style}>{r}</Text>}
            {cursor}
          </View>
        ) : (
          <Text key={`p${i}`} style={style}>
            {r}
            {cursor}
          </Text>
        ),
      )}
    </View>
  );
}
