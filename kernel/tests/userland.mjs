// Runs programs of the ports' userland on the host as the web does: the POSIX kernel
// (src/posix/), over the filesystem (src/fs/) with the userland's pieces on /usr, on the
// CPU of packages/x86-64.js (platform/web/machine.ts), without a desktop or a browser.
//
//   node tests/userland.mjs [--trace] [PROGRAM ARGUMENTS...]     (from kernel/)
//
// needs the pieces (`npm run userland` in platform/web/). What's typed here is the
// terminal's input. Without a program it's a test: some of what a shell does, checked
// against what it has to print.
import esbuild from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";

const PIECES = "platform/web/userland";
if (!fs.existsSync(`${PIECES}/index`)) {
  console.log("userland: there are no pieces of one: not tested");
  process.exit(0);
}
let args = process.argv.slice(2);
const trace = args[0] === "--trace";
if (trace) args = args.slice(1);

const shims = {
  name: "shims",
  setup(b) {
    b.onResolve({ filter: /^jsos:intrinsics$/ }, () => ({
      path: "intrinsics",
      namespace: "shim",
    }));
    b.onLoad({ filter: /.*/, namespace: "shim" }, () => ({
      contents: `
        export { runMicrotasks } from "./platform/web/promise";
        export const wallClock = () => Date.now();
        export const timeNow = () => performance.now();
        export const machineInfo = () => ({ memory: 2 ** 32 });
        export const print = (s) => console.error(s);
        const none = (name) => () => { throw new Error(name + ": not here"); };
        ${["agentAlive", "agentId", "agentKill", "agentLoop", "agentMail", "agentNextTimer", "agentParent", "agentPost", "agentReceive", "agentSpawn", "agentWait", "agentsNextTimer", "agentsQuiet", "agentsBusy", "bootOption", "clockNow", "clockSet", "clockVirtual", "sharedAdopt", "sharedHandle", "takeUnhandledRejections", "asm", "imageFile", "gc"].map((n) => `export const ${n} = none("${n}");`).join("\n")}`,
      loader: "ts",
      resolveDir: process.cwd(),
    }));
  },
};
const entry = `
  export { JsPromise, runMicrotasks } from "./platform/web/promise";
  export { createMachine, CONTEXT_BYTES } from "./platform/web/machine";
  export { openUserland } from "./platform/web/userland";
  export { startFiles } from "./src/fs/boot";
  export { layoutFiles } from "./src/layout-files";
  export { Posix } from "./src/posix/kernel";
  export { LocalPort } from "./src/posix/localport";
`;
const out = path.join(
  os.tmpdir(),
  process.env.KEEP ?? `jsos-userland-${process.pid}.mjs`,
);
await esbuild.build({
  stdin: { contents: entry, resolveDir: process.cwd(), loader: "ts" },
  bundle: true,
  format: "esm",
  platform: "node",
  define: { __JSOS_ARCH__: '"web"', __JSOS_USER_ARCH__: '"x86_64"' },
  alias: {
    "@": "./src",
    "piecemeal.js": "../packages/piecemeal.js/src/index.ts",
    "x86-64.js": "../packages/x86-64.js/dist/index.js",
  },
  // (Async functions await through the kernel's promises, as on the web.)
  supported: {
    "async-await": false,
    "async-generator": false,
    "for-await": false,
  },
  outfile: out,
  plugins: [shims],
  logLevel: "error",
});
const k = await import(out);
if (!process.env.KEEP) fs.unlinkSync(out);

const NodePromise = globalThis.Promise;
const kernelPromises = (on) =>
  (globalThis.Promise = on ? k.JsPromise : NodePromise);
/** What a promise of the kernel's gives. */
function settled(p) {
  let r = null;
  p.then(
    (v) => (r = { v }),
    (e) => (r = { e }),
  );
  while (r === null) k.runMicrotasks();
  if ("e" in r) throw r.e;
  return r.v;
}

const FIRST = 0x10000000;
let nextBlock = 2 ** 32;
const blocks = [];
function block(bytes) {
  const b = {
    bytes: new Uint8Array(bytes),
    lo: nextBlock % 2 ** 32,
    hi: Math.floor(nextBlock / 2 ** 32),
    phys: nextBlock,
  };
  nextBlock += Math.ceil(bytes / 4096) * 4096;
  blocks.push(b);
  return b;
}

/** A system, and its terminal: what it prints goes to `show`. */
function boot(show) {
  kernelPromises(true);
  const bytes = new Uint8Array(new SharedArrayBuffer(512 << 20));
  const memory = { bytes, lo: FIRST, hi: 0, phys: FIRST };
  const streamed = settled(
    k.openUserland((name) => {
      const f = `${PIECES}/${name}`;
      return k.JsPromise.resolve(
        fs.existsSync(f) ? new Uint8Array(fs.readFileSync(f)) : null,
      );
    }),
  );
  const files = settled(
    k.startFiles({
      memory: () => bytes,
      root: null,
      clock: () => Date.now(),
      current: k.layoutFiles(),
      streamed,
    }),
  );
  const at = (lo, hi) => hi * 2 ** 32 + lo;
  const machine = k.createMachine(
    memory,
    (a) => {
      const b = blocks.find((b) => a >= b.phys && a < b.phys + b.bytes.length);
      return { bytes: b.bytes, offset: a - b.phys };
    },
    () => performance.now(),
    () => false,
  );
  const posix = new k.Posix({
    now: () => performance.now(),
    wallClock: () => Date.now(),
    files: new k.LocalPort(files, memory),
    memory: block,
    contextBytes: k.CONTEXT_BYTES,
    random: (b) => void crypto.getRandomValues(b),
    log: (line) => console.error(`kernel: ${line}`),
    network: () => {},
    sound: () => {},
    serial: () => {},
    run: (cpu, until) => {
      const { pool, root } = cpu.space;
      return machine.run(
        at(cpu.lo, cpu.hi),
        at(pool.lo(root), pool.hi(root)),
        until,
      );
    },
    machine: {
      root: () => {},
      forget: (lo, hi) => machine.forget(at(lo, hi)),
      flush: machine.flush,
      flushAll: machine.flushAll,
    },
    code: (lo, hi) => machine.code(at(lo, hi)),
  });
  posix.kernel.trace = trace;
  kernelPromises(false);
  return {
    /** Runs a program on a terminal until it ends: its status. */
    async run(argv, input = null) {
      kernelPromises(true);
      const tty = posix.openTerminal(24, 80);
      let failed = null;
      const p = posix.start(
        argv[0].includes("/") ? argv[0] : `/usr/bin/${argv[0]}`,
        argv,
        [
          "TERM=xterm-256color",
          "PATH=/usr/bin",
          "HOME=/root",
          "LANG=C.UTF-8",
          "USER=root",
        ],
        tty,
        "/root",
        undefined,
        0,
        (e) => (failed = e),
      );
      const typed = (b) => tty.input(new Uint8Array(b));
      input?.(typed);
      while (p.status === null || tty.output.length > 0) {
        const busy = posix.kernel.step(20);
        k.runMicrotasks();
        if (tty.output.length > 0) show(tty.takeOutput(65536));
        kernelPromises(false);
        // (Node's own turn: what's typed.)
        await new NodePromise((go) =>
          busy ? setImmediate(go) : setTimeout(go, 1),
        );
        kernelPromises(true);
        k.runMicrotasks();
      }
      posix.closeTerminal(tty);
      kernelPromises(false);
      if (failed !== null) throw new Error(`${argv[0]}: ${failed}`);
      return p.status;
    },
  };
}

if (args.length > 0) {
  const system = boot((b) => process.stdout.write(b));
  const status = await system.run(args, (typed) => {
    if (process.stdin.isTTY) process.stdin.setRawMode(true);
    process.stdin.on("data", typed);
  });
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  process.exit(status & 0x7f ? 128 + (status & 0x7f) : status >> 8);
}

// ------------------------------------------------------------ the test

/** What's run, by Bash, and what it prints. */
const TESTS = [
  [
    "builtins",
    "x=0; for ((i=0;i<1000;i++)); do ((x+=i)); done; echo $x",
    "499500\n",
  ],
  ["a program", "uname -sm", "TypeScriptOS x86_64\n"],
  ["pipes", "printf '3\\n1\\n2\\n' | sort -n | tr '\\n' ' '; echo", "1 2 3 \n"],
  ["files", "cd /tmp; echo one > a; ln -s a b; cat b; rm a b; ls", "one\n"],
  [
    "links into /usr",
    "readlink /bin; [ /bin/ls -ef /usr/bin/ls ] && echo same",
    "usr/bin\nsame\n",
  ],
  ["/usr can't be written", "touch /usr/x 2>/dev/null || echo no", "no\n"],
  [
    "what's on /etc",
    "head -c 5 /etc/passwd; echo; [ -s /etc/ssl/openssl.cnf ] && echo ssl",
    "root:\nssl\n",
  ],
  ["the kernel's own files", "ls /usr/share/tsos", "keyboard\n"],
  [
    "signals",
    "trap 'echo caught' USR1; kill -USR1 $$; bash -c 'kill -SEGV $$' 2>&1 | cat; echo ${PIPESTATUS[0]}",
    "caught\n139\n",
  ],
  [
    "jobs",
    "sleep 0.1 & wait $!; echo $?; false | true; echo ${PIPESTATUS[0]}",
    "0\n1\n",
  ],
  ["a big file, whole", "sha256sum /usr/lib/libc.so.6 | cut -c1-16", null],
  [
    "Python, its child and threads",
    `python3 -c '
import subprocess, threading
print(subprocess.run(["echo", "child"], capture_output=True).stdout)
n = []
t = [threading.Thread(target=lambda i=i: n.append(i)) for i in range(5)]
[x.start() for x in t]; [x.join() for x in t]
print(sorted(n), 2 ** 100, 0.1 + 0.2)'`,
    "b'child\\n'\n[0, 1, 2, 3, 4] 1267650600228229401496703205376 0.30000000000000004\n",
  ],
  [
    "GCC",
    `cd /tmp; printf '#include <stdio.h>\\n#include <math.h>\\nint main(int c, char **v) { printf("%%.6f\\\\n", sqrt(c)); return 3; }\\n' > a.c
gcc -O2 a.c -o a -lm && ./a x; echo $?`,
    "1.414214\n3\n",
  ],
];
if (args.length === 0) {
  let shown = "";
  const system = boot((b) => (shown += Buffer.from(b).toString()));
  let failed = 0;
  for (const [name, script, wanted] of TESTS) {
    shown = "";
    const start = performance.now();
    await system.run(["/usr/bin/bash", "-c", script]);
    const got = shown.replaceAll("\r\n", "\n");
    const right =
      wanted ??
      `${(await sha256(`${process.env.SYSROOT ?? "../ports/build-x86_64/sysroot"}/usr/lib/libc.so.6`)).slice(0, 16)}\n`;
    const ok = got === right;
    if (!ok) failed++;
    console.log(
      `${ok ? "ok" : "WRONG"}: ${name} (${Math.round(performance.now() - start)} ms)${ok ? "" : `\n  got ${JSON.stringify(got)}\n  not ${JSON.stringify(right)}`}`,
    );
  }
  console.log(
    failed === 0 ? "userland: all right" : `userland: ${failed} WRONG`,
  );
  process.exit(failed === 0 ? 0 : 1);
}
async function sha256(file) {
  const { createHash } = await import("crypto");
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}
