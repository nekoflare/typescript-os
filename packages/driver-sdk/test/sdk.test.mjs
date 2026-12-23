// The package as somebody has it who installed it: npm pack's archive, unpacked
// into node_modules of a folder outside the repository, and its commands run
// there. QEMU is a script that says what the system would (what a real one does
// with a driver is for tsos-driver try to show).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";

const sdk = path.join(import.meta.dirname, "..");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsos-driver-"));
const modules = path.join(dir, "node_modules");
const cli = path.join(modules, "tsos-driver/dist/cli.js");
after(() => fs.rmSync(dir, { recursive: true, force: true }));

/** Runs a command to its end. */
function run(command, args, options = {}) {
  const r = spawnSync(command, args, {
    cwd: dir,
    encoding: "utf8",
    ...options,
  });
  assert.ifError(r.error);
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const tsos = (args, { env = {}, ...o } = {}) =>
  run(process.execPath, [cli, ...args], {
    ...o,
    env: { ...process.env, TSOS_IMAGE: "", ...env },
  });
function ok(r) {
  assert.equal(r.code, 0, r.out + r.err);
  return r.out;
}
function fails(r, code, message) {
  assert.equal(r.code, code, r.out + r.err);
  assert.match(r.err, message);
}
const at = (...p) => path.join(dir, ...p);
const read = (...p) => fs.readFileSync(at(...p));

before(() => {
  ok(run("npm", ["pack", "--silent", "--pack-destination", dir], { cwd: sdk }));
  const [archive] = fs.readdirSync(dir).filter((f) => f.endsWith(".tgz"));
  ok(run("tar", ["xzf", archive]));
  fs.mkdirSync(modules);
  fs.renameSync(at("package"), path.join(modules, "tsos-driver"));
  // What npm would install with it: this package's, or the repository's.
  const { dependencies } = JSON.parse(
    fs.readFileSync(path.join(sdk, "package.json")),
  );
  for (const name of Object.keys(dependencies)) {
    const from = [
      sdk,
      path.join(sdk, "../../kernel"),
      path.join(sdk, "../../compiler"),
    ]
      .map((d) => path.join(d, "node_modules", name))
      .find((d) => fs.existsSync(d));
    assert.ok(from, `${name} isn't installed`);
    fs.symlinkSync(fs.realpathSync(from), path.join(modules, name));
  }
});

test("each template gives a driver that builds, and that a kernel would take", () => {
  for (const [template, id] of [
    ["edu", "PCI\\VEN_1234&DEV_11E8"],
    ["net", "PCI\\VEN_8086&DEV_10D3"],
    ["sound", "PCI\\VEN_8086&DEV_2415"],
    ["usb", "USB\\VID_0403&PID_6001"],
  ]) {
    const name = `my-${template}`;
    ok(tsos(["new", name, "--template", template]));
    assert.match(
      ok(tsos(["build", "-C", name])),
      new RegExp(`^${name}\\.sys: \\d+ KB, driver interface 1$`, "m"),
    );
    assert.deepEqual(fs.readdirSync(at(name, "dist")).sort(), [
      `${name}.inf`,
      `${name}.sys`,
      `${name}.sys.debug`,
      "obj",
    ]);
    const said = ok(tsos(["check", "-C", name]));
    assert.ok(
      said.includes(id) && said.includes("right, for driver interface 1"),
      said,
    );
  }
});

test("the same source gives the same files, wherever it is", () => {
  fs.cpSync(at("my-net"), at("elsewhere/deeper"), { recursive: true });
  fs.symlinkSync(modules, at("elsewhere/node_modules"));
  fs.rmSync(at("elsewhere/deeper/dist"), { recursive: true });
  ok(tsos(["build"], { cwd: at("elsewhere/deeper") }));
  for (const f of ["my-net.sys", "my-net.inf", "my-net.sys.debug"])
    assert.ok(
      read("my-net/dist", f).equals(read("elsewhere/deeper/dist", f)),
      f,
    );
  assert.ok(!read("my-net/dist/my-net.sys.debug").includes(dir));
});

test("new: what it doesn't make", () => {
  fails(tsos(["new", "my-edu"]), 1, /my-edu is there already/);
  fails(tsos(["new", "My_Driver"]), 1, /a driver's name is a-z, 0-9 and -/);
  fails(
    tsos(["new", "x", "--template", "disk"]),
    1,
    /no template disk: there are edu, net, sound, usb/,
  );
  fails(tsos(["new", "strings"]), 1, /can't be called strings/);
  assert.ok(!fs.existsSync(at("x")));
});

test("new: the SDK is had from where this one was", () => {
  const spec = (name) =>
    JSON.parse(read(name, "package.json")).devDependencies["tsos-driver"];
  assert.equal(spec("my-edu"), "^0.1.0");
  const lock = path.join(modules, ".package-lock.json");
  const packages = {
    "node_modules/tsos-driver": { resolved: "file:sdk/tsos-driver-0.1.0.tgz" },
  };
  fs.writeFileSync(lock, JSON.stringify({ packages }));
  ok(tsos(["new", "local"]));
  fs.rmSync(lock);
  assert.equal(
    spec("local"),
    `file:${fs.realpathSync(dir)}/sdk/tsos-driver-0.1.0.tgz`,
  );
});

test("commands and options that aren't there", () => {
  fails(tsos([]), 2, /tsos-driver new NAME/);
  fails(tsos(["frob"]), 2, /no command frob/);
  fails(tsos(["build", "--image", "x"]), 2, /build has no --image/);
  fails(tsos(["build", "x"]), 2, /build: what's x\?/);
  fails(tsos(["build"]), 1, /there's no package\.json in/);
  fails(tsos(["try", "-C", "my-edu"]), 1, /which image\?/);
  assert.match(ok(tsos(["--version"])), /^0\.1\.0$/m);
});

const DRIVER = `import { defineDriver, sleep } from "tsos:driver";
defineDriver({ name: "wrong", title: "Wrong", manufacturer: "Nobody", class: "System",
  matches: [{ vendor: 1, device: 2 }], start: () => null });
`;
test("build: errors say the line of the TypeScript", () => {
  ok(tsos(["new", "wrong"]));
  const build = (source) => {
    fs.writeFileSync(at("wrong/src/main.ts"), source);
    return tsos(["build", "-C", "wrong"]);
  };
  for (const [source, message] of [
    [
      `${DRIVER}const n: number = "a";`,
      /^src\/main\.ts:4:7: error: TS2322: Type 'string'/,
    ],
    [
      `${DRIVER}// @ts-ignore\nimport "nowhere";`,
      /^src\/main\.ts:5:8: error: Could not resolve "nowhere"/,
    ],
    [
      `${DRIVER}// @ts-ignore\nimport "node:fs";`,
      /^src\/main\.ts:5:8: error: .*nothing of Node's/,
    ],
    [`${DRIVER}await sleep(1);`, /^src\/main\.ts:4:1: error: top-level await/],
    [
      `${DRIVER}const f = (): void => {\n  throw new Error("oh");\n};\nf();`,
      /^src\/main\.ts:5:9: error: the driver's top level threw: Error: oh/,
    ],
    [
      `${DRIVER}void sleep(1);`,
      /^src\/main\.ts:4:6: error: .*sleep: not at the top level/,
    ],
    [
      "export {};",
      /^error: the driver calls neither defineDriver nor defineUsbDriver/,
    ],
    [
      DRIVER.replace("vendor: 1, ", ""),
      /^error: a match has `device` without `vendor`/,
    ],
    [
      DRIVER.replace('"wrong"', '"Wrong"'),
      /^src\/main\.ts:2:1: error: .*RangeError: defineDriver: name is a-z/,
    ],
    // (What tsc doesn't see, and no kernel takes.)
    [
      `const m = { vendor: 1, device: 2, quirk: 3 };\n${DRIVER.replace("{ vendor: 1, device: 2 }", "m")}`,
      /^src\/main\.ts:3:1: error: .*a match: unknown option "quirk"/,
    ],
    [
      DRIVER.replace('"System"', '"Foo" as "System"'),
      /error: .*defineDriver: class is "Net", "Media", "System", not Foo/,
    ],
    [
      `${DRIVER}[1].findLast(() => true);`,
      /^src\/main\.ts:4:5: error: TS2550: /,
    ],
    [
      `${DRIVER}([1] as any).findLast(() => true);`,
      /^src\/main\.ts:4:14: error: driver interface 1 has no findLast\(\)/,
    ],
  ])
    fails(build(source), 1, message);
  assert.ok(!fs.existsSync(at("wrong/dist/wrong.sys")));
  fails(
    tsos(["build", "-C", "my-edu"], {
      env: { TSOS_CLANG: "clang-of-no-kind" },
    }),
    1,
    /needs clang-of-no-kind, which isn't installed/,
  );
});

test("build: what npm packages expect, and what esbuild makes of the rest", () => {
  ok(tsos(["new", "globals"]));
  fs.writeFileSync(
    at("globals/src/main.ts"),
    `${DRIVER.replace('"wrong"', '"globals"').replace(
      "start: () => null",
      `start() {
    queueMicrotask(() => console.log((12345).toLocaleString()));
    clearTimeout(setTimeout(() => {}, 1));
    clearInterval(setInterval((x: number) => console.error(x), 1, 2));
    return null;
  }`,
    )}
export class Counter {
  static last = 0;
  static {
    this.last = 1;
  }
}
console.info(typeof TextEncoder, Counter.last);
declare const TextEncoder: unknown;`,
  );
  ok(tsos(["build", "-C", "globals"]));
});

test("check: a file that isn't what its .inf says", () => {
  fs.cpSync(at("my-edu/dist"), at("damaged"), { recursive: true });
  const sys = read("damaged/my-edu.sys");
  const check = () => tsos(["check", "damaged/my-edu.inf"]);
  fs.writeFileSync(at("damaged/my-edu.sys"), sys.subarray(0, 9000));
  fails(check(), 1, /damaged\/my-edu\.sys: error: damaged/);
  sys[sys.indexOf("10! is") + 1]++;
  fs.writeFileSync(at("damaged/my-edu.sys"), sys);
  fails(check(), 1, /it isn't what its \.inf's Sha256 says/);
});

/** A disk with a boot partition at 1 MiB, with /drivers. */
function image() {
  const file = at("disk.hdd");
  fs.writeFileSync(file, "");
  fs.truncateSync(file, 9 << 20);
  ok(
    run("mformat", [
      "-i",
      `${file}@@1M`,
      "-T",
      "16384",
      "-h",
      "16",
      "-s",
      "32",
      "::",
    ]),
  );
  return file;
}

test("install: into the image's drivers from outside, beside the system's own", () => {
  const disk = image();
  const install = () => tsos(["install", "-C", "my-edu", "--image", disk]);
  fails(install(), 1, /no boot partition with \/drivers/);
  ok(run("mmd", ["-i", `${disk}@@1M`, "::/drivers"]));
  // The system's own of that name stays as it is.
  const own = "[Version]\nAbi=1234\n[x]\nDriver=my-edu\n";
  fs.writeFileSync(at("my-edu.inf"), own);
  ok(run("mcopy", ["-o", "-i", `${disk}@@1M`, "my-edu.inf", "::/drivers/"]));
  const there = (file) =>
    run("mtype", ["-i", `${disk}@@1M`, `::/drivers/${file}`], {
      encoding: "buffer",
    }).out;
  ok(install());
  ok(install());
  assert.ok(there("other/my-edu.sys").equals(read("my-edu/dist/my-edu.sys")));
  assert.equal(there("my-edu.inf").toString(), own);
  // One from outside, in another file, that's called the same.
  fs.writeFileSync(
    at("more.inf"),
    "[Version]\nInterface=1\n[x]\nDriver=my-edu\nServiceBinary=more.sys\n",
  );
  ok(
    run("mcopy", ["-o", "-i", `${disk}@@1M`, "more.inf", "::/drivers/other/"]),
  );
  fails(install(), 1, /more\.inf has a driver called my-edu already/);
});

/** What the log of a crash says of an address in the driver's code: that of `text` in its TypeScript. */
function addressOf(name, line) {
  const debug = at(name, "dist", `${name}.sys.debug`);
  const addresses = Array.from(
    { length: 2000 },
    (_, i) => `0x${(i * 4).toString(16)}`,
  );
  const out = ok(
    run("llvm-symbolizer", [
      `--obj=${debug}`,
      "--no-inlines",
      "--relativenames",
      ...addresses,
    ]),
  );
  const i = out
    .split("\n\n")
    .findIndex((f) => f.includes(`src/main.ts:${line}:`));
  assert.ok(i >= 0, `there's no code of line ${line}`);
  return `0x${(0xffffffffc0023000n + BigInt(i * 4)).toString(16)}`;
}

test("try and symbolize: what the log says", () => {
  const disk = image();
  ok(run("mmd", ["-i", `${disk}@@1M`, "::/drivers"]));
  const before = fs.readFileSync(disk);
  const qemu = at("qemu.sh");
  // It logs what LOG says and stays, as a system does.
  fs.writeFileSync(
    qemu,
    '#!/bin/sh\necho "$@" > args.txt\necho $$ > pid.txt\nprintf "%s\\n" "$LOG"\n[ "$ENDS" ] || sleep 60 & wait\n',
    { mode: 0o755 },
  );
  const loaded =
    "drivers: loaded /boot/drivers/other/my-edu.sys at 0xffffffffc0023000, 8192 bytes of code";
  const attempt = (log, args = [], env = {}) =>
    tsos(["try", "-C", "my-edu", "--image", disk, "--headless", ...args], {
      env: { TSOS_QEMU: qemu, LOG: log.join("\n"), ...env },
      timeout: 30000,
    });
  const started = "my-edu: /PCI0/00:04.0: started";

  assert.match(
    ok(attempt([loaded, started], ["--", "-m", "8G"])),
    /^my-edu: started, on \/PCI0\/00:04\.0$/m,
  );
  assert.match(read("my-edu/args.txt").toString(), /-device edu -m 8G$/m);
  assert.throws(
    () => process.kill(Number(read("my-edu/pid.txt")), 0),
    "QEMU still runs",
  );
  assert.ok(!fs.existsSync(at("my-edu/dist/obj/try.hdd")));
  assert.ok(
    fs.readFileSync(disk).equals(before),
    "the image itself was changed",
  );

  const failed = "my-edu: /PCI0/00:04.0: failed: Error: not an edu";
  fails(attempt([loaded, failed]), 1, /my-edu: failed: Error: not an edu/);
  const damaged =
    'drivers: /boot/drivers/other/my-edu.inf: line 3: a " is missing';
  fails(attempt([damaged]), 1, /my-edu\.inf: line 3/);
  fails(
    attempt(["Linux"], ["--timeout", "1"]),
    1,
    /hasn't started after 1 s: the log has nothing of my-edu\. Is its device there/,
  );
  fails(
    attempt([loaded], ["--timeout", "1"]),
    1,
    /it was loaded, and its start isn't done/,
  );
  fails(attempt(["Linux"], [], { ENDS: "1" }), 1, /the log has nothing/);
  const threw =
    "my-edu: /PCI0/00:04.0: status: TypeError: undefined is not a function";
  fails(
    attempt([loaded, started, threw], ["--stay", "5"]),
    1,
    /status threw TypeError/,
  );
  ok(attempt([loaded, started], ["--stay", "1"]));
  for (const [line, message] of [
    ["my-edu: timer: TypeError: oops", /my-edu: timer: TypeError: oops/],
    ["my-edu: /PCI0/00:04.0: problem: the cable", /problem: the cable/],
    ["my-edu: it hangs, and is ended", /it hangs, and is ended/],
  ])
    fails(attempt([loaded, started, line], ["--stay", "5"]), 1, message);

  const source = read("my-edu/src/main.ts").toString().split("\n");
  const line =
    source.findIndex((l) => l.includes("regs.write32(IRQ_ACK, why)")) + 1;
  const address = addressOf("my-edu", line);
  const crash = [
    loaded,
    started,
    `CPU exception 0xe (page fault) at rip ${address}, address 0x10`,
    "jsos trap: CPU exception",
  ];
  const where = new RegExp(
    `^    ${address} .*\\(src/main\\.ts:${line}\\)$`,
    "m",
  );
  const r = attempt(crash, ["--stay", "5"]);
  fails(r, 1, /the system crashed: CPU exception/);
  assert.match(r.out, where);
  assert.match(
    ok(tsos(["symbolize", "-C", "my-edu"], { input: crash.join("\n") })),
    where,
  );
  fs.writeFileSync(at("log.txt"), crash.join("\r\n"));
  assert.match(ok(tsos(["symbolize", "-C", "my-edu", "log.txt"])), where);
  fails(
    tsos(["symbolize", "-C", "my-edu"], { input: "nothing" }),
    1,
    /doesn't say where a driver is/,
  );
});
