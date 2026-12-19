// httpd: a web server for a directory, as Python's `python -m http.server`
// is one: GET and HEAD of its files, a listing of a directory without an
// index.html, and a line of log for each request. It runs until Ctrl+C.
// Files are read as who's logged on reads them; nothing outside the
// directory is served, through `..` or through links (realpath).
//
// What comes from the network isn't trusted: a request's head is at most
// HEAD_MAX bytes and has REQUEST_TIMEOUT ms to come, and there are at most
// CONNECTIONS at once (more are answered 503). Each connection is one
// request (Connection: close).
import { formatIp } from "@/net/addr";
import { TcpServer } from "@/net/socket";
import type { TcpSocket } from "@/net/socket";
import { isDirectory, join } from "@/fs/client";
import type { Files } from "@/fs/client";
import { sessionFiles } from "@/session";
import { sleep } from "@/hw/wait";
import { pathOf, reason } from "./terminal-files";
import type { Ctx } from "./terminal";

const HEAD_MAX = 8192;
const REQUEST_TIMEOUT = 10000;
const CONNECTIONS = 16;
const CHUNK = 64 * 1024;
const SERVER = "TSOS-httpd/1.0";

const USAGE = [
  "usage: httpd [-p port] [directory]",
  "  Serves the directory (the current one by default) over HTTP, on port 8000",
  "  unless -p says otherwise, until Ctrl+C.",
];

const TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  md: "text/plain; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  json: "application/json",
  xml: "application/xml",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  webp: "image/webp",
  wav: "audio/wav",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  mp4: "video/mp4",
  webm: "video/webm",
  pdf: "application/pdf",
  zip: "application/zip",
  wasm: "application/wasm",
};

const STATUS: Record<number, string> = {
  200: "OK",
  301: "Moved Permanently",
  400: "Bad Request",
  403: "Forbidden",
  404: "Not Found",
  408: "Request Timeout",
  501: "Not Implemented",
  503: "Service Unavailable",
};

const encoder = new TextEncoder();

const escape = (s: string) =>
  s.replace(
    /[&<>"]/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[ch]!,
  );

const typeOf = (path: string) => {
  const dot = path.lastIndexOf(".");
  const ext =
    dot > path.lastIndexOf("/") ? path.slice(dot + 1).toLowerCase() : "";
  return TYPES[ext] ?? "application/octet-stream";
};

const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");
const two = (n: number) => String(n).padStart(2, "0");
/** "19/Dec/2026 18:55:01", as http.server logs it (UTC). */
function logTime(d: Date): string {
  return `${two(d.getUTCDate())}/${MONTHS[d.getUTCMonth()]}/${d.getUTCFullYear()} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}:${two(d.getUTCSeconds())}`;
}

/** A request's head: its first line and headers; null if it never came whole. */
async function readHead(
  s: TcpSocket,
): Promise<{ line: string; headers: Map<string, string> } | null | "timeout"> {
  let buf = "";
  const deadline = sleep(REQUEST_TIMEOUT).then(() => "timeout" as const);
  for (;;) {
    const end = buf.indexOf("\r\n\r\n");
    if (end >= 0) {
      const [line, ...rest] = buf.slice(0, end).split("\r\n");
      const headers = new Map<string, string>();
      for (const h of rest) {
        const i = h.indexOf(":");
        if (i > 0)
          headers.set(
            h.slice(0, i).trim().toLowerCase(),
            h.slice(i + 1).trim(),
          );
      }
      return { line, headers };
    }
    if (buf.length > HEAD_MAX) return null;
    const chunk = await Promise.race([s.read(HEAD_MAX), deadline]);
    if (chunk === "timeout") return "timeout";
    if (chunk === null) return null;
    // Latin-1: a byte a character, whatever the bytes are.
    for (const b of chunk) buf += String.fromCharCode(b);
  }
}

async function respond(
  s: TcpSocket,
  status: number,
  headers: Record<string, string>,
  body: Uint8Array | null,
): Promise<void> {
  const head =
    `HTTP/1.1 ${status} ${STATUS[status]}\r\n` +
    `Server: ${SERVER}\r\nDate: ${new Date().toUTCString()}\r\nConnection: close\r\n` +
    Object.entries(headers)
      .map(([k, v]) => `${k}: ${v}\r\n`)
      .join("") +
    "\r\n";
  await s.write(head);
  if (body !== null) await s.write(body);
}

function page(title: string, body: string): Uint8Array {
  return encoder.encode(
    `<!DOCTYPE html>\n<html><head><meta charset="utf-8"><title>${escape(title)}</title></head>\n<body>\n${body}\n</body></html>\n`,
  );
}

async function error(
  s: TcpSocket,
  status: number,
  head: boolean,
): Promise<number> {
  const body = page(
    `Error ${status}`,
    `<h1>${status} ${STATUS[status]}</h1>\n<hr>\n<address>${SERVER}</address>`,
  );
  await respond(
    s,
    status,
    {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": String(body.length),
    },
    head ? null : body,
  );
  return status;
}

/** Answers one request on `s`; what it answered, for the log. */
async function serve(
  s: TcpSocket,
  files: Files,
  root: string,
  log: (line: string, status: number | string) => void,
): Promise<void> {
  const got = await readHead(s);
  if (got === "timeout") {
    log("-", 408);
    return void (await error(s, 408, false));
  }
  if (got === null) return;
  const { line } = got;
  const words = line.split(" ");
  if (
    words.length !== 3 ||
    !words[2].startsWith("HTTP/") ||
    !words[1].startsWith("/")
  ) {
    log(line, await error(s, 400, false));
    return;
  }
  const [method, target] = words;
  const head = method === "HEAD";
  if (method !== "GET" && !head) return log(line, await error(s, 501, false));

  let wanted: string;
  try {
    wanted = decodeURIComponent(target.split(/[?#]/)[0]);
  } catch {
    return log(line, await error(s, 400, head));
  }
  if (wanted.includes("\0")) return log(line, await error(s, 400, head));

  let path = join(root, wanted.slice(1));
  try {
    path = await files.realpath(path);
  } catch {
    return log(line, await error(s, 404, head));
  }
  if (path !== root && !path.startsWith(root === "/" ? "/" : `${root}/`))
    return log(line, await error(s, 403, head));

  try {
    let st = await files.stat(path);
    if (isDirectory(st.mode)) {
      if (!wanted.endsWith("/")) {
        const to = `${target.split(/[?#]/)[0]}/`;
        await respond(s, 301, { Location: to, "Content-Length": "0" }, null);
        return log(line, 301);
      }
      const index = join(path, "index.html");
      const ist = await files.stat(index).catch(() => null);
      if (ist === null || isDirectory(ist.mode)) {
        const entries = (await files.list(path))
          .filter((e) => !e.name.startsWith("."))
          .sort((a, b) => (a.name < b.name ? -1 : 1));
        const items = entries
          .map((e) => {
            const name = e.name + (isDirectory(e.stat.mode) ? "/" : "");
            return `<li><a href="${escape(encodeURIComponent(e.name))}${isDirectory(e.stat.mode) ? "/" : ""}">${escape(name)}</a></li>`;
          })
          .join("\n");
        const title = `Directory listing for ${wanted}`;
        const body = page(
          title,
          `<h1>${escape(title)}</h1>\n<hr>\n<ul>\n${items}\n</ul>\n<hr>`,
        );
        await respond(
          s,
          200,
          {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Length": String(body.length),
          },
          head ? null : body,
        );
        return log(line, 200);
      }
      path = index;
      st = ist;
    }
    await respond(
      s,
      200,
      { "Content-Type": typeOf(path), "Content-Length": String(st.size) },
      null,
    );
    if (!head) {
      for (let pos = 0; pos < st.size;) {
        const { data } = await files.read(
          path,
          pos,
          Math.min(CHUNK, st.size - pos),
        );
        if (data.length === 0) break;
        await s.write(data);
        pos += data.length;
      }
    }
    log(line, 200);
  } catch (e) {
    const code = (e as { code?: string }).code;
    log(line, await error(s, code === "EACCES" ? 403 : 404, head));
  }
}

export async function httpdCommand(a: string[], c: Ctx): Promise<void> {
  let port = 8000;
  let dir: string | null = null;
  for (let i = 0; i < a.length; i++) {
    if (a[i] === "-h" || a[i] === "--help")
      return USAGE.forEach((l) => c.out(l));
    if (a[i] === "-p") {
      const n = Number(a[++i]);
      if (!Number.isInteger(n) || n < 1 || n > 65535) {
        c.out(`httpd: invalid port: ${a[i] ?? ""}`, "red");
        return c.out(USAGE[0], "red");
      }
      port = n;
    } else if (dir === null && !a[i].startsWith("-")) dir = a[i];
    else {
      c.out(`httpd: unknown option ${a[i]}`, "red");
      return c.out(USAGE[0], "red");
    }
  }
  const files = sessionFiles();
  let root: string;
  try {
    root = await files.realpath(pathOf(c, dir ?? "."));
    if (!isDirectory((await files.stat(root)).mode)) {
      return c.out(`httpd: ${dir}: Not a directory`, "red");
    }
  } catch (e) {
    return c.out(`httpd: ${dir ?? "."}: ${reason(e)}`, "red");
  }

  let server: TcpServer;
  try {
    server = new TcpServer(port, 0, CONNECTIONS);
  } catch (e) {
    return c.out(
      `httpd: port ${port}: ${e instanceof Error ? e.message : String(e)}`,
      "red",
    );
  }
  const open = new Set<TcpSocket>();
  c.job.stop = () => {
    server.close();
    for (const s of open) s.abort("Interrupted");
  };
  c.out(
    `Serving HTTP on 0.0.0.0 port ${port} (http://0.0.0.0:${port}/), from ${root} ...`,
  );

  for (;;) {
    const s = await server.accept();
    if (s === null) break;
    const from = formatIp(s.remoteAddress);
    const log = (line: string, status: number | string) =>
      c.out(
        `${from} - - [${logTime(new Date())}] "${line.replace(/[^\x20-\x7e]/g, "?")}" ${status} -`,
      );
    if (open.size >= CONNECTIONS) {
      void error(s, 503, false).then(
        () => s.close(),
        () => s.abort(),
      );
      log("-", 503);
      continue;
    }
    open.add(s);
    void serve(s, files, root, log)
      .then(
        async () => {
          await s.flush();
          s.close();
        },
        () => s.abort(),
      )
      .finally(() => open.delete(s));
  }
  c.out("");
  c.out("Keyboard interrupt received, exiting.");
}
