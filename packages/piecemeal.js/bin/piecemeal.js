#!/usr/bin/env node
// piecemeal pack [--skip=PATH]... ARCHIVE.tar DIRECTORY
// piecemeal serve [--port=N] [--delay=MS] [--rate=KBIT] DIRECTORY
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { promisify } from "node:util";
import zlib from "node:zlib";
import { pack } from "../dist/pack.js";
import { readTar } from "./tar.js";

const deflate = promisify(zlib.deflateRaw);
const USAGE = `usage: piecemeal pack [--skip=PATH]... ARCHIVE.tar DIRECTORY
       piecemeal serve [--port=8124] [--delay=MS] [--rate=KBIT] DIRECTORY`;
const [command, ...rest] = process.argv.slice(2);
const args = rest.filter((a) => !a.startsWith("--"));
const option = (name) =>
  rest
    .filter((a) => a.startsWith(`--${name}=`))
    .map((a) => a.slice(name.length + 3));
const mb = (n) => `${(n / 1e6).toFixed(1)} MB`;

if (command === "pack" && args.length === 2) {
  const [archive, to] = args;
  const skip = option("skip").map((p) => p.replace(/^\/+|\/+$/g, ""));
  const items = readTar(archive).filter(
    (i) => !skip.some((s) => i.path === s || i.path.startsWith(`${s}/`)),
  );
  fs.mkdirSync(to, { recursive: true });
  const file = (p) => path.join(to, p);
  const r = await pack(items, {
    deflate: (b) => deflate(b, { level: 9 }),
    hash: () => {
      const h = createHash("sha256");
      return { add: (b) => h.update(b), done: () => h.digest("hex") };
    },
    has: (p) => fs.existsSync(file(p)),
    // (Put in place when it's whole.)
    put: async (p, b) => {
      await fs.promises.mkdir(path.dirname(file(p)), { recursive: true });
      await fs.promises.writeFile(`${file(p)}.new`, b);
      await fs.promises.rename(`${file(p)}.new`, file(p));
    },
  });
  console.log(
    `${r.files} files, ${mb(r.bytes)}: ${r.pieces} pieces, ${mb(r.served)} of them new; the index ${mb(r.index)}`,
  );
} else if (command === "serve" && args.length === 1) {
  const [delay = 0] = option("delay").map(Number);
  const [rate = 0] = option("rate").map(Number);
  const [port = 8124] = option("port").map(Number);
  // When the line is free again: everything goes over one, as fast as `rate` says.
  let free = 0;
  const server = http.createServer((q, a) => {
    const name = new URL(q.url, "http://localhost").pathname.slice(1);
    if (!/^(index|[0-9a-f]{2}\/[0-9a-f]+\.\d+)$/.test(name))
      return void a.writeHead(404).end();
    fs.readFile(path.join(args[0], name), (e, bytes) => {
      if (e) return void a.writeHead(404).end();
      const now = Date.now();
      free = Math.max(free, now) + (rate ? (bytes.length * 8) / rate : 0);
      setTimeout(
        () =>
          a
            .writeHead(200, {
              "content-type": "application/octet-stream",
              "content-length": bytes.length,
              "cache-control":
                name === "index"
                  ? "no-cache"
                  : "public, max-age=31536000, immutable",
            })
            .end(bytes),
        delay + free - now,
      );
    });
  });
  // (This machine's own only: it's for trying things.)
  server.listen(port, "127.0.0.1", () =>
    console.log(`http://localhost:${server.address().port}/`),
  );
} else {
  console.error(USAGE);
  process.exit(2);
}
