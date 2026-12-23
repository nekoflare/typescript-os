// Drivers that were built once with the driver SDK, on a system of today: the files
// kept in sdk/N/ (sdkcompat.mjs says what's kept) are put, as they are, into a copy of
// a disk image, which is started in QEMU with their devices. Each has to start: edu
// copies memory both ways by DMA, with interrupts; pro1000 has the network, whose
// DHCP server gives it an address; ft232 has a serial port. pro1000 is in files
// called ps2 there, as a driver of the system's own is: both have their devices.
//
//   node tests/sdkboot.mjs [IMAGE]     (from kernel/; ../tsos-x86_64.hdd)
//
// Needs KVM and mtools. TSOS_QEMU is another program than qemu-system-x86_64.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { said } from "../../packages/driver-sdk/src/log.ts";

const HERE = path.resolve("tests/sdk");
const image = path.resolve(process.argv[2] ?? "../tsos-x86_64.hdd");
const SECONDS = 60;
const LOADED = "drivers: loaded /boot/drivers";
const DEVICES = {
  edu: ["-device", "edu"],
  pro1000: ["-netdev", "user,id=net", "-device", "e1000,netdev=net"],
  ft232: [
    ...["-device", "qemu-xhci,id=usb", "-chardev", "null,id=line"],
    ...["-device", "usb-serial,bus=usb.0,chardev=line,always-plugged=on"],
  ],
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jsos-sdkboot-"));
process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));

/** Starts the image with interface n's drivers: what of them didn't come. */
async function boot(n) {
  const disk = path.join(dir, `${n}.hdd`);
  fs.copyFileSync(image, disk, fs.constants.COPYFILE_FICLONE);
  fs.chmodSync(disk, 0o600);
  const names = Object.keys(DEVICES);
  const files = names.flatMap((d) =>
    ["sys", "inf"].map((x) => {
      const file = path.join(HERE, `${n}/${d}.${x}`);
      if (d !== "pro1000") return file;
      const other = path.join(dir, `ps2.${x}`);
      if (x === "sys") fs.copyFileSync(file, other);
      else
        fs.writeFileSync(
          other,
          fs
            .readFileSync(file, "utf8")
            .replace("ServiceBinary=pro1000.sys", "ServiceBinary=ps2.sys"),
        );
      return other;
    }),
  );
  spawnSync("mmd", ["-i", `${disk}@@1M`, "::/drivers/other"]);
  const put = spawnSync(
    "mcopy",
    ["-o", "-i", `${disk}@@1M`, ...files, "::/drivers/other/"],
    { encoding: "utf8" },
  );
  if (put.status !== 0) throw put.error ?? new Error(put.stderr);
  const wanted = new Map([
    ...names.map((d) => [`${d}: started`, (l) => said(d, l)?.ok === true]),
    ["edu: DMA", (l) => l === "edu: 10! is 3628800, and DMA works"],
    ["both ps2.sys: the one", (l) => l.startsWith(`${LOADED}/other/ps2.sys`)],
    ["both ps2.sys: the other", (l) => l === `${LOADED}/ps2.sys`],
    ["pro1000: an address", (l) => /^eth0: DHCP: 10\.0\.2\.\d+\//.test(l)],
  ]);
  const wrong = [];
  const log = [];
  const qemu = spawn(
    process.env.TSOS_QEMU ?? "qemu-system-x86_64",
    [
      ...["-M", "q35", "-enable-kvm", "-cpu", "host", "-m", "4G"],
      ...["-nic", "none", "-display", "none", "-audio", "none"],
      ...["-no-reboot", "-serial", "stdio", "-monitor", "none"],
      ...["-drive", `if=none,id=disk0,format=raw,cache=unsafe,file=${disk}`],
      ...["-device", "ide-hd,bus=ide.0,drive=disk0,bootindex=0"],
      ...["-fw_cfg", "name=opt/jsos/logon,string=user"],
      ...Object.values(DEVICES).flat(),
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const late = setTimeout(() => qemu.kill(), SECONDS * 1000);
  createInterface({ input: qemu.stdout }).on("line", (line) => {
    log.push(line);
    for (const [what, is] of wanted) if (is(line)) wanted.delete(what);
    for (const d of names)
      if (said(d, line)?.ok === false) wrong.push(said(d, line).why);
    if (wanted.size === 0 || wrong.length > 0) qemu.kill();
  });
  await new Promise((done, failed) => {
    qemu.once("close", done);
    qemu.once("error", failed);
  });
  clearTimeout(late);
  fs.rmSync(disk);
  if (wanted.size === 0 && wrong.length === 0) return true;
  console.log(log.join("\n"));
  console.log(
    `FAIL: interface ${n}'s drivers: ${[...wrong, ...[...wanted.keys()].map((w) => `not ${w}`)].join("; ")}`,
  );
  return false;
}

let ok = true;
for (const n of fs.readdirSync(HERE).filter((f) => /^\d+$/.test(f))) {
  if (await boot(n))
    console.log(
      `interface ${n}'s drivers, built once, work: edu, pro1000, ft232`,
    );
  else ok = false;
}
process.exit(ok ? 0 : 1);
