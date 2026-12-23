// tsos-driver try: a copy of a TypeScriptOS image with the driver in it, in
// QEMU, with the device package.json says ("tsos": { "qemu": [...] }). What the
// system logs, on its serial port, says how the driver did.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Project } from "./build.ts";
import { putInto } from "./image.ts";
import { said } from "./log.ts";
import { Symbolizer } from "./symbolize.ts";
import { tool, whyNot } from "./tools.ts";

export type TryOptions = {
  image: string;
  /** No window: it ends once it's known how the driver did. */
  headless: boolean;
  /** Without a window: how long it goes on after the driver has started, in seconds. */
  stay: number;
  /** Without a window: how long the driver has for its start, in seconds. */
  timeout: number;
  /** QEMU's, after the others. */
  args: string[];
};

/** Tries it: 0 if it started, 1 if not, 130 if it was interrupted before that's known. */
export async function tryDriver(
  p: Project,
  d: { name: string; sys: string; inf: string },
  o: TryOptions,
): Promise<number> {
  const copy = path.join(p.dir, "dist/obj/try.hdd");
  fs.copyFileSync(o.image, copy, fs.constants.COPYFILE_FICLONE);
  fs.chmodSync(copy, 0o600);
  let kill = (): void => {};
  let stopped = false;
  const interrupted = (): void => {
    stopped = true;
    kill();
  };
  process.on("SIGINT", interrupted);
  process.on("SIGTERM", interrupted);
  try {
    putInto(copy, d);
    return await new Promise<number>((resolve, reject) => {
      const qemu = spawn(
        tool.qemu(),
        [
          ...["-M", "q35", "-enable-kvm", "-cpu", "host", "-m", "4G"],
          // (Not -nodefaults: that takes the sound a device plays by, too.)
          ...["-nic", "none", "-vga", "std", "-no-reboot"],
          ...["-serial", "stdio", "-monitor", "none"],
          ...(o.headless
            ? ["-display", "none", "-audio", "none"]
            : ["-device", "qemu-xhci", "-device", "usb-tablet"]),
          ...[
            "-drive",
            `if=none,id=disk0,format=raw,cache=unsafe,file=${copy.replaceAll(",", ",,")}`,
          ],
          ...["-device", "ide-hd,bus=ide.0,drive=disk0,bootindex=0"],
          ...["-fw_cfg", "name=opt/jsos/logon,string=user"],
          ...p.qemu,
          ...o.args,
        ],
        // (A group of its own: TSOS_QEMU may be a script that runs it.)
        { cwd: p.dir, stdio: ["ignore", "pipe", "pipe"], detached: true },
      );
      let result: { ok: boolean; why: string } | null = null;
      let seen = `the log has nothing of ${d.name}`;
      let ending = false;
      let timer: NodeJS.Timeout | undefined;
      kill = () => {
        ending = true;
        try {
          process.kill(-qemu.pid!, "SIGTERM");
        } catch {
          // It has ended by itself.
        }
      };
      const after = (seconds: number, f: () => void): void => {
        clearTimeout(timer);
        timer = setTimeout(f, seconds * 1000);
      };
      const symbols = new Symbolizer(p.dir);
      // (But that it was ended, which it says too.)
      qemu.stderr.on("data", (text: Buffer) => {
        if (!ending) process.stderr.write(text);
      });
      const lines = createInterface({ input: qemu.stdout });
      lines.once("line", () => {
        if (o.headless && result === null)
          after(o.timeout, () => {
            seen = `it hasn't started after ${o.timeout} s: ${seen}`;
            kill();
          });
      });
      lines.on("line", (line) => {
        if (ending) return;
        console.log([line, ...symbols.line(line)].join("\n"));
        if (
          line.startsWith(`drivers: loaded /boot/drivers/other/${d.name}.sys`)
        )
          seen = "it was loaded, and its start isn't done";
        else if (
          /^\S+: \/\S+: not taken$/.test(line) &&
          line.startsWith(`${d.name}: `)
        )
          seen = `its start gave null: ${line.slice(d.name.length + 2)}`;
        const s = said(d.name, line);
        // (What's wrong counts, whenever it's said.)
        if (s === null || (result !== null && (s.ok || !result.ok))) return;
        result = s;
        if (!o.headless) console.log(`>>> ${d.name}: ${s.why}`);
        else if (s.ok && o.stay > 0) after(o.stay, kill);
        else kill();
      });
      qemu.once("error", (e) => reject(whyNot(tool.qemu(), "try", e)));
      qemu.once("close", (code) => {
        clearTimeout(timer);
        const r = result as { ok: boolean; why: string } | null;
        if (r?.ok) {
          console.log(`${d.name}: ${r.why}`);
          resolve(0);
          return;
        }
        if (stopped && r === null) {
          resolve(130); // as a shell has it
          return;
        }
        const ended = !ending && code !== 0 ? `QEMU ended with ${code}; ` : "";
        const device =
          r === null && seen.includes("the log has nothing")
            ? '. Is its device there (package.json\'s "tsos", "qemu"), and does it match it?'
            : "";
        console.error(`error: ${ended}${d.name}: ${r?.why ?? seen}${device}`);
        resolve(1);
      });
    });
  } finally {
    process.off("SIGINT", interrupted);
    process.off("SIGTERM", interrupted);
    fs.rmSync(copy, { force: true });
  }
}
