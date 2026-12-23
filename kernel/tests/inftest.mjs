// Drivers' .inf files (src/loader/inf.ts) on the host: a whole one, every
// form of hardware ID, what's skipped and what's refused (with the line it
// says), and random damage, which an InfError has to come of, or a driver
// that's as it should be.
//
//   node tests/inftest.mjs [SEED] [ROUNDS] [FILE.inf]     (from kernel/)
import esbuild from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";

const seed = Number(process.argv[2] ?? 1);
const ROUNDS = Number(process.argv[3] ?? 5000);

const out = path.join(os.tmpdir(), `jsos-inftest-${process.pid}.mjs`);
await esbuild.build({
  entryPoints: ["src/loader/inf.ts"],
  bundle: true,
  format: "esm",
  platform: "node",
  outfile: out,
  logLevel: "error",
});
const { parseInf, matchOf, isDriverFile, InfError } = await import(out);
fs.unlinkSync(out);

let failures = 0;
let checks = 0;
function fail(msg) {
  failures++;
  if (failures <= 50) console.log(`FAIL: ${msg}`);
}
function same(what, got, want) {
  checks++;
  const [g, w] = [JSON.stringify(got), JSON.stringify(want)];
  if (g !== w) fail(`${what}: ${g}, not ${w}`);
}
const parse = (s) => parseInf(new TextEncoder().encode(s));

const SUM = "0123456789abcdef".repeat(4);
const GOOD = `; Intel PRO/1000 Ethernet. Made by the build.
[Version]
Signature="$TypeScriptOS$"
Class=Net
Provider=%TSOS%
Abi=x86_64-1

[Manufacturer]
%Mfg%=Models

[Models]
%e1000.100E%=e1000, PCI\\VEN_8086&DEV_100E
%e1000.10D3%=e1000, PCI\\VEN_8086&DEV_10D3 ; the e1000e

[e1000]
Driver=e1000
ServiceBinary=e1000.sys
Module=drivers/e1000/main
Sha256=${SUM.toUpperCase()}

[Strings]
TSOS="TypeScriptOS"
Mfg="Intel"
e1000.100E="Intel 82540EM; ""Gigabit"", Ethernet"
e1000.10D3="Intel 82574L Gigabit Ethernet"
`;

const good = {
  class: "Net",
  provider: "TypeScriptOS",
  abi: "x86_64-1",
  interface: null,
  drivers: [
    {
      name: "e1000",
      file: "e1000.sys",
      module: "drivers/e1000/main",
      interface: null,
      agent: null,
      class: "Net",
      sha256: SUM,
      firmware: [],
      matches: [
        { pci: { vendor: 0x8086, device: 0x100e } },
        { pci: { vendor: 0x8086, device: 0x10d3 } },
      ],
      models: [
        {
          name: 'Intel 82540EM; "Gigabit", Ethernet',
          manufacturer: "Intel",
          ids: ["PCI\\VEN_8086&DEV_100E"],
        },
        {
          name: "Intel 82574L Gigabit Ethernet",
          manufacturer: "Intel",
          ids: ["PCI\\VEN_8086&DEV_10D3"],
        },
      ],
    },
  ],
};
same("a whole one", parse(GOOD), good);
same(
  "with CR LF and a BOM",
  parse("\ufeff" + GOOD.replaceAll("\n", "\r\n")),
  good,
);
same(
  "in other cases",
  parse(
    GOOD.replace("[Version]", "[VERSION]")
      .replace("[Models]", "[ MODELS ]")
      .replace("Driver=", "DRIVER = ")
      .replace("%Mfg%", "%MFG%")
      .replace("PCI\\VEN", "pci\\ven"),
  ).drivers[0].matches,
  good.drivers[0].matches,
);
same(
  "with what isn't known",
  parse(
    GOOD +
      "\n[SourceDisksNames]\n1 = %Disk%,,,\nfoo\n[Version]\nDriverVer=1/2/3, 4\n",
  ),
  good,
);
same(
  "a section in two parts",
  parse(
    GOOD.replace("Module=drivers/e1000/main\n", "") +
      "[E1000]\nModule=drivers/e1000/main\n",
  ),
  good,
);
same(
  "without a sum",
  parse(GOOD.replace(/Sha256.*\n/, "")).drivers[0].sha256,
  null,
);
{
  const two = parse(
    GOOD.replace(
      "[e1000]",
      "%TSOS% 100%%=xhci, PCI\\CC_0C0330, ACPI\\PNP0D10, OF\\generic-xhci\n[xhci]\nDriver=xhci\nServiceBinary=usb.sys\nModule=drivers/usb\n[e1000]",
    ),
  );
  same(
    "two drivers",
    two.drivers.map((d) => [d.name, d.file, d.matches.length]),
    [
      ["e1000", "e1000.sys", 2],
      ["xhci", "usb.sys", 3],
    ],
  );
  same(
    "each one's class",
    two.drivers.map((d) => d.class),
    ["Net", "Net"],
  );
  same("a string and a %", two.drivers[1].models[0].name, "TypeScriptOS 100%");
}
{
  const [d] = parse(
    GOOD.replace("Driver=e1000\n", "Driver=e1000\nAgent=usb\nClass=Ports\n"),
  ).drivers;
  same(
    "one that joins an agent, of a class of its own",
    [d.agent, d.class],
    ["usb", "Ports"],
  );
}

// One that's made with the driver SDK, as tsos-driver writes it.
const SDK = GOOD.replace(
  "Abi=x86_64-1",
  "Interface=1\nDriverVer=1.0.0",
).replace("Module=drivers/e1000/main\n", "");
same("one of the SDK's", parse(SDK), {
  ...good,
  abi: null,
  interface: 1,
  drivers: [{ ...good.drivers[0], module: "", interface: 1 }],
});

for (const [id, want] of [
  ["PCI\\VEN_8086&DEV_100E", { pci: { vendor: 0x8086, device: 0x100e } }],
  ["PCI\\VEN_8086", { pci: { vendor: 0x8086 } }],
  ["PCI\\CC_01", { pci: { classCode: 1 } }],
  ["PCI\\CC_0106", { pci: { classCode: 1, subclass: 6 } }],
  ["pci\\cc_0c0330", { pci: { classCode: 12, subclass: 3, progIf: 0x30 } }],
  [
    "PCI\\VEN_1B36&CC_0108",
    { pci: { vendor: 0x1b36, classCode: 1, subclass: 8 } },
  ],
  ["USB\\VID_0403&PID_6001", { usb: { vendor: 0x403, product: 0x6001 } }],
  [
    "USB\\Class_08&SubClass_06&Prot_50",
    { usb: { class: 8, subclass: 6, protocol: 0x50 } },
  ],
  ["ACPI\\PNP0303", { acpi: "PNP0303" }],
  ["ACPI\\QEMU0002", { acpi: "QEMU0002" }],
  ["OF\\brcm,bcm2835-aux-uart", { compatible: "brcm,bcm2835-aux-uart" }],
  ["PCI\\", null],
  ["PCI\\DEV_100E", null],
  ["PCI\\VEN_8086&DEV_100E&SUBSYS_00000000", null],
  ["PCI\\VEN_8086&VEN_8087", null],
  ["PCI\\VEN_80860", null],
  ["PCI\\CC_010", null],
  ["PCI/VEN_8086", null],
  ["USB\\PID_6001", null],
  ["USB\\SUBCLASS_06", null],
  ["ACPI\\", null],
  ["ACPI\\PNP03", null],
  ["OF\\", null],
  ["OF\\a b", null],
  ["ISAPNP\\X", null],
  ["", null],
])
  same(id, matchOf(id), want);
for (const [name, want] of [
  ["e1000.sys", true],
  ["E1000.SYS", true],
  [".sys", false],
  ["..sys", false],
  ["../e1000.sys", false],
  ["a/b.sys", false],
  ["a\\b.sys", false],
  ["e1000.inf", false],
  ["e1000.sys\0", false],
])
  same(name, isDriverFile(name), want);

/** One changed has to be refused, saying `why`. */
function refused(what, why, from, to) {
  checks++;
  const s =
    typeof from === "string" ? GOOD.replace(from, () => to) : from(GOOD);
  if (s === GOOD) return fail(`${what}: nothing changed`);
  try {
    parse(s);
    fail(`${what}: taken`);
  } catch (e) {
    if (!(e instanceof InfError) || !why.test(e.message))
      fail(`${what}: ${e.stack ?? e}`);
  }
}
refused("nothing", /no Signature/, () => "");
const sdk = (from, to) => () => SDK.replace(from, () => to);
refused(
  "both Abi and Interface",
  /both Abi and Interface/,
  "Abi=",
  "Interface=1\nAbi=",
);
for (const n of ["0", "01", "1.0", "-1", "x", "9999999999"])
  refused(
    `interface ${n}`,
    /line 6: Interface isn't a number/,
    sdk("Interface=1", `Interface=${n}`),
  );
refused(
  "the SDK's with a module",
  /Module isn't for one with Interface/,
  sdk("Driver=", "Module=a/b\nDriver="),
);
refused(
  "the SDK's with an agent",
  /Agent isn't for one with Interface/,
  sdk("Driver=", "Agent=usb\nDriver="),
);
refused("the SDK's without a sum", /has no Sha256/, sdk(/Sha256.*\n/, ""));
refused(
  "the SDK's for both buses",
  /is for PCI or USB, not both/,
  sdk("PCI\\VEN_8086&DEV_100E", "USB\\VID_0403"),
);
refused(
  "the SDK's for something else",
  /is for PCI or USB$/,
  sdk("PCI\\VEN_8086&DEV_100E", "ACPI\\PNP0303"),
);
// One for a later interface: had for the devices that are known here, so that they say
// what it needs; and nothing else is wrong with it, whatever it says.
const LATER = SDK.replace("Interface=1", "Interface=1000");
{
  const later = parse(
    LATER.replace(
      "PCI\\VEN_8086&DEV_100E",
      "ACPI\\PNP0501, PCI\\VEN_8086&DEV_100E&SUBSYS_00010002, USB\\VID_0403, PCI\\CC_02, HDAUDIO\\FUNC_01",
    ),
  );
  same("a later one's interface", later.interface, 1000);
  same("a later one's bus", later.drivers[0].matches[0], {
    usb: { vendor: 0x403 },
  });
  same("and no other", later.drivers[0].matches.length, 1);
  same("a later one", parse(LATER).drivers[0].matches, good.drivers[0].matches);
}
for (const [what, from, to] of [
  ["no ID that's known", /PCI\\[^,\n]*/g, "ACPI\\PNP0501"],
  ["another file", "ServiceBinary=", "Firmware="],
  ["other sections", "[Manufacturer]", "[Makers]"],
])
  refused(
    `a later one with ${what}`,
    /^needs driver interface 1000; this kernel has \d+$/,
    () => LATER.replace(from, to),
  );
same(
  "the SDK's for USB",
  parse(SDK.replace(/PCI\\VEN_8086/g, "USB\\VID_0403").replace(/DEV_/g, "PID_"))
    .drivers[0].matches[1],
  { usb: { vendor: 0x403, product: 0x10d3 } },
);
refused(
  "the SDK's with two drivers",
  /e1000\.sys has a driver already/,
  () =>
    `${SDK.replace("[Models]", '[Models]\n"x"=other, PCI\\VEN_1234')}\n[other]\nDriver=other\nServiceBinary=e1000.sys\nSha256=${SUM}\n`,
);
refused(
  "an agent that's a path",
  /Agent isn't/,
  "Driver=e1000\n",
  "Driver=e1000\nAgent=a/b\n",
);
refused(
  "another signature",
  /line 3: Signature is \$CHICAGO\$/,
  "$TypeScriptOS$",
  "$CHICAGO$",
);
refused("no Abi", /\[Version\] has no Abi/, "Abi=", "Abj=");
refused(
  "no manufacturer",
  /for no device/,
  "[Manufacturer]",
  "[Manufacturers]",
);
refused(
  "no models",
  /line 9: there's no section \[Modells\]/,
  "=Models",
  "=Modells",
);
refused(
  "no such driver",
  /line 12: there's no section \[e100\]/,
  "=e1000, PCI",
  "=e100, PCI",
);
refused("no ID", /line 12: a model is/, ", PCI\\VEN_8086&DEV_100E", "");
refused(
  "an ID that isn't one",
  /line 12: PCI\\VEN_80 isn't/,
  "VEN_8086&DEV_100E",
  "VEN_80",
);
refused("no such string", /line 5: there's no string TSOZ/, "%TSOS%", "%TSOZ%");
refused("half a string", /line 5: a % is missing/, "%TSOS%", "%TSOS");
refused("half a quote", /line 3: a " is missing/, 'OS$"', "OS$");
refused("a quote in the middle", /line 4: a " in/, "=Net", '=N"e"t');
refused(
  "a path",
  /line 17: ServiceBinary isn't/,
  "=e1000.sys",
  "=../e1000.sys",
);
refused(
  "another file",
  /line 17: ServiceBinary isn't/,
  "=e1000.sys",
  "=e1000.exe",
);
refused("no file", /line 17: ServiceBinary is empty/, "=e1000.sys", "=");
refused("no module", /has no Module/, "Module=", "Modul=");
refused(
  "a module that's none",
  /line 18: Module isn't/,
  "drivers/e1000",
  "/drivers//e1000",
);
{
  const with_ = (line) => GOOD.replace("Sha256=", `${line}\nSha256=`);
  const of = (line) => parse(with_(line)).drivers[0].firmware;
  same("no firmware", parse(GOOD).drivers[0].firmware, []);
  same("firmware", of("Firmware=a_70.bin"), ["a_70.bin"]);
  same("two files", of('firmware=a.bin, "b.bin"'), ["a.bin", "b.bin"]);
  for (const bad of ["../jsos", "a/b", "", "x.sys", "X.INF", ".x"])
    refused(
      `firmware ${bad}`,
      /line 19: Firmware isn't/,
      "Sha256=",
      `Firmware=${bad}\nSha256=`,
    );
  refused(
    "firmware twice",
    /line 20: \[e1000\] has Firmware already/,
    "Sha256=",
    "Firmware=a\nFirmware=b\nSha256=",
  );
}
refused("half a sum", /line 19: Sha256 isn't/, "Sha256=0", "Sha256=");
refused(
  "twice",
  /line 17: \[e1000\] has Driver already/,
  "Driver=e1000\n",
  "Driver=e1000\nDriver=e1000\n",
);
refused("outside a section", /line 1: it's in no section/, "; Intel", "Intel");
refused(
  "a section's name",
  /line 2: a section's name/,
  "[Version]",
  "[Version",
);
refused("a NUL", /line 4: a character/, "=Net", "=N\0t");
refused("not UTF-8", /line 4: a character/, "=Net", "=N\ufffdt");
refused("a long line", /line 4: longer/, "=Net", "=" + "N".repeat(2000));
refused("many lines", /more than 4096 lines/, (s) => s + "\n".repeat(5000));
refused(
  "a big one",
  /bigger than 64 KiB/,
  (s) => s + (" ".repeat(1000) + "\n").repeat(80),
);
refused(
  "many IDs",
  /more than 4096 IDs/,
  "PCI\\VEN_8086&DEV_100E\n",
  ("OF\\a,".repeat(200) + "OF\\a\n%Mfg%=e1000, ").repeat(24) + "OF\\a\n",
);

// Damage at random.
let state = seed >>> 0 || 1;
const random = (n) => {
  state ^= state << 13;
  state >>>= 0;
  state ^= state >>> 17;
  state ^= state << 5;
  state >>>= 0;
  return state % n;
};
const PIECES = [
  "=",
  ",",
  ";",
  '"',
  "%",
  "[",
  "]",
  "\n",
  "\\",
  "&",
  "\0",
  "%%",
  '""',
  "..",
  "/",
  "[Version]\n",
];
function fuzz(what, text) {
  let taken = 0;
  for (let i = 0; i < ROUNDS; i++) {
    checks++;
    let s = text;
    for (let n = 1 + random(3); n > 0; n--) {
      const at = random(s.length);
      const cut = random(3) === 0 ? random(30) : random(2);
      s =
        s.slice(0, at) +
        (random(3) ? PIECES[random(PIECES.length)] : "") +
        s.slice(at + cut);
    }
    try {
      const inf = parse(s);
      taken++;
      for (const d of inf.drivers)
        if (
          !isDriverFile(d.file) ||
          !d.matches.length ||
          d.matches.some((m) => Object.values(Object.values(m)[0]).length === 0)
        )
          fail(`${what}, round ${i}: ${JSON.stringify(d)}`);
    } catch (e) {
      if (!(e instanceof InfError))
        fail(`${what}, round ${i}: ${e.stack ?? e}`);
    }
  }
  console.log(`${what}: ${ROUNDS} damaged ones, ${ROUNDS - taken} refused`);
}
fuzz("the example", GOOD);
if (process.argv[4] !== undefined) {
  const text = fs.readFileSync(process.argv[4], "utf8");
  console.log(JSON.stringify(parse(text), null, 2));
  fuzz(process.argv[4], text);
}

console.log(`${checks} checks, ${failures} failures`);
process.exit(failures ? 1 : 0);
