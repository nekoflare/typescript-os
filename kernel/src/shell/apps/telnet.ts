// telnet: a client of the Telnet protocol (RFC 854), in the terminal, line
// at a time: what the server sends is shown as it comes, and what's typed
// goes when Enter is pressed, with CR LF. Of the options, only the server's
// ECHO (it echoes, so what's typed isn't shown: passwords) and SUPPRESS-GO-
// AHEAD are taken; every other is refused (RFC 1143's rules: an answer
// only to what changes the state, so nothing loops). Ctrl+C closes the
// connection.
import { formatIp } from "@/net/addr";
import type { IpAddress } from "@/net/addr";
import { DnsError, lookup as dnsLookup } from "@/net/dns";
import { TcpSocket } from "@/net/socket";
import { NetError } from "@/net/stack";
import { performance } from "@/globals";
import type { Ctx } from "./terminal";

const IAC = 255;
const DONT = 254;
const DO = 253;
const WONT = 252;
const WILL = 251;
const SB = 250;
const SE = 240;
const ECHO = 1;
const SGA = 3;

/** How long the server is quiet before what it sent last is taken as the prompt (ms). */
const QUIET = 150;
/** The longest line kept that hasn't ended (more is shown as it is). */
const LINE_MAX = 4096;

export async function telnetCommand(a: string[], c: Ctx): Promise<void> {
  if (a.length < 1 || a.length > 2) {
    c.out("usage: telnet host [port]");
    return;
  }
  const target = a[0];
  const port = a.length === 2 ? Number(a[1]) : 23;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    c.out(`telnet: ${a[1]}: bad port`);
    return;
  }
  let addresses: IpAddress[];
  try {
    addresses = (await dnsLookup(target)).addresses;
  } catch (e) {
    if (!(e instanceof DnsError)) throw e;
    c.out(`telnet: could not resolve ${target}: ${e.message}`);
    return;
  }
  if (c.job.cancelled) return;
  let s: TcpSocket;
  try {
    s = await TcpSocket.connect(addresses, port, {
      timeout: 30000,
      trying: (ip) => c.out(`Trying ${formatIp(ip)}...`),
    });
  } catch (e) {
    if (!(e instanceof NetError)) throw e;
    c.out(`telnet: Unable to connect to remote host: ${e.message}`);
    return;
  }
  if (c.job.cancelled) {
    s.abort();
    return;
  }
  c.out(`Connected to ${target}.`);
  c.out("Escape character is '^C'.");

  const sock = s;
  const decoder = new TextDecoder();
  let partial = "";
  let closed = false;
  let lastData = 0;
  /** The server echoes (WILL ECHO): what's typed isn't shown. */
  let remoteEcho = false;
  let sga = false;
  let wake: (() => void) | null = null;
  /** The line being typed, while it is: what comes meanwhile without a line's end is its prompt. */
  let typing = null as Ctx["st"]["reading"];
  const poke = () => {
    const w = wake;
    wake = null;
    w?.();
  };
  c.job.stop = () => {
    closed = true;
    sock.abort();
    poke();
  };

  const send = (b: number[]) => {
    sock.write(new Uint8Array(b)).catch(() => {});
  };
  // RFC 1143, in short: answer only what changes what we have.
  const will = (opt: number, yes: boolean) => {
    if (opt === ECHO) {
      if (yes !== remoteEcho) {
        remoteEcho = yes;
        send([IAC, yes ? DO : DONT, opt]);
      }
    } else if (opt === SGA) {
      if (yes !== sga) {
        sga = yes;
        send([IAC, yes ? DO : DONT, opt]);
      }
    } else if (yes) send([IAC, DONT, opt]);
  };

  const text = (bytes: number[]) => {
    if (bytes.length === 0) return;
    partial += decoder.decode(new Uint8Array(bytes), { stream: true });
    let nl: number;
    while ((nl = partial.indexOf("\n")) >= 0) {
      c.out(clean(partial.slice(0, nl)));
      partial = partial.slice(nl + 1);
    }
    if (partial.length > LINE_MAX) {
      c.out(clean(partial));
      partial = "";
    }
  };

  // What the server sends, as it comes: commands parsed, text shown.
  let state: "data" | "iac" | "opt" | "sb" | "sb-iac" = "data";
  let verb = 0;
  const pump = (async () => {
    try {
      for (;;) {
        const b = await sock.read();
        if (b === null) break;
        const plain: number[] = [];
        for (const x of b) {
          switch (state) {
            case "data":
              if (x === IAC) state = "iac";
              else plain.push(x);
              break;
            case "iac":
              if (x === IAC) {
                plain.push(x);
                state = "data";
              } else if (x === SB) state = "sb";
              else if (x >= WILL && x <= DONT) {
                verb = x;
                state = "opt";
              } else state = "data";
              break;
            case "opt":
              if (verb === WILL) will(x, true);
              else if (verb === WONT) will(x, false);
              else if (verb === DO) send([IAC, WONT, x]);
              // (DONT: we never do anything.)
              state = "data";
              break;
            case "sb":
              if (x === IAC) state = "sb-iac";
              break;
            case "sb-iac":
              state = x === SE ? "data" : "sb";
              break;
          }
        }
        text(plain);
        const r = typing;
        if (r !== null && c.st.reading === r) {
          r.prompt += clean(partial);
          partial = "";
          r.echo = !remoteEcho;
          c.redraw();
        }
        lastData = performance.now();
        poke();
      }
    } catch (e) {
      if (!(e instanceof NetError)) throw e;
    }
    closed = true;
    poke();
  })();

  const sleep = (ms: number) =>
    new Promise<void>((r) => {
      wake = r;
      setTimeout(poke, ms);
    });

  while (!closed && !c.job.cancelled) {
    // Once the server's quiet, what it left without a line's end is the prompt.
    const quiet = performance.now() - lastData;
    if (quiet < QUIET) {
      await sleep(QUIET - quiet);
      continue;
    }
    const prompt = clean(partial);
    partial = "";
    const reading = c.read(prompt, !remoteEcho);
    typing = c.st.reading;
    // The connection ending ends the line being typed.
    const watch = (async () => {
      while (!closed && c.st.reading !== null) await sleep(1000);
      const r = c.st.reading;
      if (closed && r !== null) {
        c.st.reading = null;
        c.st.input = "";
        r.resolve(null);
        c.redraw();
      }
    })();
    const line = await reading;
    poke();
    await watch;
    if (line === null) break;
    try {
      await sock.write(`${line}\r\n`);
    } catch (e) {
      if (!(e instanceof NetError)) throw e;
      break;
    }
    lastData = performance.now();
  }
  sock.close();
  closed = true;
  await pump;
  if (partial !== "") c.out(clean(partial));
  c.out(
    c.job.cancelled
      ? "Connection closed."
      : "Connection closed by foreign host.",
  );
}

/** Without what a line of the terminal can't show: CRs, bells, other controls. */
function clean(s: string): string {
  return s.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}
