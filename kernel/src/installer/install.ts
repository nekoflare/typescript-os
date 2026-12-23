// The installer's work (shell/apps/installer.tsx shows it): TypeScriptOS put on a
// disk of this computer's, or on a partition of one, with the packages this system
// has, from the repository its image brought (/usr/share/tsos/repository). The new
// system starts as this one did: by UEFI, from a GPT disk, with Limine's EFI loader
// on the EFI system partition; or by BIOS, from an MBR disk, with Limine's BIOS side.
// Either way the boot partition (FAT) is /boot, and the root is ext2.
import { machineInfo } from "jsos:intrinsics";
import { allDisks, findDisk, formatSize } from "@/block/disk";
import type { Disk, PartitionInfo } from "@/block/disk";
import { Files, FsError } from "@/fs/client";
import { newSerial } from "@/fs/fat/layout";
import { ROOT } from "@/fs/vnode";
import { openSession } from "@/posix/service";
import type { Session } from "@/posix/service";
import { rootUser } from "@/session";
import { encrypt } from "@/shacrypt";
import {
  ESP_TYPE,
  LINUX_FS_TYPE,
  MBR_FAT32_LBA,
  MBR_LINUX,
  clearing,
  gpt,
  gptUsable,
  mbr,
  newGuid,
} from "./tables";
import type { Write } from "./tables";

export type Firmware = "bios" | "uefi";
/** What started this system, as the new one is to be started. */
export function firmware(): Firmware {
  if (__JSOS_ARCH__ !== "x86_64") return "uefi";
  return machineInfo().firmware ?? "bios";
}

export const REPOSITORY = "/usr/share/tsos/repository";
/** Where the new system is while it's made. */
const TARGET = "/run/install";
const MIB = 1048576;
/** The boot partition a whole disk gets. */
const BOOT_MIB = 256;
/** What the root needs at least. */
const ROOT_MIN = 3 * 1024 * MIB;
const EFI_LOADER =
  __JSOS_ARCH__ === "aarch64"
    ? "BOOTAA64.EFI"
    : __JSOS_ARCH__ === "loongarch64"
      ? "BOOTLOONGARCH64.EFI"
      : "BOOTX64.EFI";
/** Device nodes the packages' scripts may use, there while they run. */
const NODES = ["null", "zero", "full", "random", "urandom"];

export class InstallError extends Error {}

/** Where it can go: a whole disk (all of it erased), or a partition (erased), with the disk's EFI system partition as /boot. */
export type Choice = {
  /** "sdb", "sdb2". */
  name: string;
  whole: boolean;
  size: number;
  /** What it is, for people. */
  what: string;
  /** A partition's: the boot partition (kept). */
  boot: string | null;
  /** Why it can't be (null: it can). */
  why: string | null;
};

const isEsp = (p: Disk): boolean =>
  p.partition !== null &&
  (p.partition.type.toUpperCase() === ESP_TYPE ||
    p.partition.type.toLowerCase() === "ef");
const EXTENDED = new Set(["05", "0f", "85"]);

/** The disk this system runs from. */
async function systemDisk(files: Files): Promise<string | null> {
  const root = (await files.mounts()).find((m) => m.path === "/");
  if (root === undefined || !root.source.startsWith("/dev/")) return null;
  const d = findDisk(root.source.slice(5));
  return d === null ? null : (d.parent ?? d).name;
}

/** The disks and partitions there are, and whether it can go there. */
export async function choices(fw: Firmware): Promise<Choice[]> {
  const files = new Files(ROOT);
  const system = await systemDisk(files);
  const out: Choice[] = [];
  for (const d of allDisks()) {
    if (
      d.parent !== null ||
      d.gone ||
      d.device === null ||
      d.writeProtected ||
      d.sectorSize > 4096
    )
      continue;
    const runs =
      d.name === system
        ? "TypeScriptOS runs from this disk now."
        : d.spared
          ? "The system was started with disks=root: it writes no disk but its own."
          : null;
    const size = d.sectors * d.sectorSize;
    out.push({
      name: d.name,
      whole: true,
      size,
      what: `${d.model || "Disk"}${d.removable ? " (removable)" : ""}`,
      boot: null,
      why:
        runs ??
        (size < (BOOT_MIB + 2) * MIB + ROOT_MIN
          ? `It's too small: TypeScriptOS needs ${formatSize((BOOT_MIB + 2) * MIB + ROOT_MIN)}.`
          : null),
    });
    const esp = d.partitions.find(isEsp) ?? null;
    for (const p of d.partitions) {
      if (
        p.partition === null ||
        (p.partition.scheme === "mbr" &&
          EXTENDED.has(p.partition.type.toLowerCase()))
      )
        continue;
      const psize = p.sectors * p.sectorSize;
      out.push({
        name: p.name,
        whole: false,
        size: psize,
        what: p.partition.typeName || p.partition.type,
        boot: esp?.name ?? null,
        why:
          runs ??
          (isEsp(p)
            ? "It's its disk's EFI system partition, which TypeScriptOS boots from."
            : esp === null
              ? "Its disk has no EFI system partition for Limine and the kernel."
              : fw === "bios" && p.partition.scheme === "gpt"
                ? "Limine's BIOS side needs an MBR here: use the whole disk."
                : psize < ROOT_MIN
                  ? `It's too small: TypeScriptOS needs ${formatSize(ROOT_MIN)}.`
                  : null),
      });
    }
  }
  return out;
}

/** What it's told as it goes. */
export type Progress = { step(text: string): void; output(text: string): void };
export type Plan = {
  choice: Choice;
  firmware: Firmware;
  hostname: string;
  rootPassword: string;
  userPassword: string;
};

/** Runs a program of /usr/bin's as root, on a terminal of its own: what it prints goes to `out`; throws if it fails. */
function run(argv: string[], out: (text: string) => void): Promise<string> {
  // (A session's argv is the program's path, then its own argv.)
  argv = [`/usr/bin/${argv[0]}`, ...argv];
  return new Promise((resolve, reject) => {
    const decoder = new TextDecoder();
    let all = "";
    let session: Session | null = null;
    session = openSession(
      25,
      100,
      rootUser(),
      {
        onOutput: (data) => {
          // (Without the terminal's colors and carriage returns.)
          const text = decoder
            .decode(data, { stream: true })
            .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
            .replace(/\r/g, "");
          all += text;
          out(text);
          session?.ack(data.length);
        },
        onExit: (message) => {
          session?.close();
          if (message === "") resolve(all);
          else
            reject(
              new InstallError(
                message.startsWith("cannot run")
                  ? message
                  : `${argv[0].slice(9)}: ${message}`,
              ),
            );
        },
      },
      argv,
      "/",
    );
  });
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Writes a disk's sectors through /dev, as root. */
async function writeSectors(
  files: Files,
  disk: Disk,
  writes: Write[],
): Promise<void> {
  for (const w of writes)
    await files.write(`/dev/${disk.name}`, w.lba * disk.sectorSize, w.data);
  await files.sync();
}

/** How root= and /etc/fstab name a partition, by its table's kind of ID, where what's on it has none. */
const partitionSpec = (p: PartitionInfo): string =>
  `${p.scheme === "gpt" ? "UUID" : "MBRID"}=${p.id.toLowerCase()}`;

/** A FAT volume ID, at random: as mkfs.fat takes it (8 hex digits) and as FATID= names it. */
function newFatId(): { hex: string; spec: string } {
  const hex = newSerial().toString(16).toUpperCase().padStart(8, "0");
  return { hex, spec: `FATID=${hex.slice(0, 4)}-${hex.slice(4)}` };
}

/** Waits until the disk's table is read again and its partitions are in /dev: these starts, and identities. */
async function partitionsThere(
  files: Files,
  disk: Disk,
  want: { start: number; id: string }[],
): Promise<string[]> {
  for (let tries = 0; tries < 100; tries++) {
    const d = findDisk(disk.name);
    const ps = d?.partitions ?? [];
    const right =
      ps.length === want.length &&
      want.every(
        (w, i) =>
          ps[i].partition?.start === w.start &&
          ps[i].partition?.id.toLowerCase() === w.id.toLowerCase(),
      );
    if (right) {
      const names = ps.map((p) => p.name);
      if (
        (await Promise.all(names.map((n) => files.find(`/dev/${n}`)))).every(
          (s) => s !== null,
        )
      )
        return names;
    }
    await sleep(100);
  }
  throw new InstallError(`${disk.name}'s new partitions didn't come`);
}

// Mounts and unmounts are the POSIX programs': the POSIX kernel lets go of the files
// it keeps (mkfs's disk, what was installed) before they are.
const mount = (
  type: string,
  source: string,
  on: string,
  p: Progress,
): Promise<string> => run(["mount", "-t", type, source, on], p.output);
const umount = (on: string, p: Progress): Promise<string> =>
  run(["umount", on], p.output);

/** Unmounts whatever's mounted from a disk (deepest first). */
async function unmountAll(
  files: Files,
  disk: string,
  p: Progress,
): Promise<void> {
  const on = (s: string): boolean =>
    s === `/dev/${disk}` ||
    (s.startsWith(`/dev/${disk}`) && /^[0-9p]/.test(s.slice(5 + disk.length)));
  const mounts = (await files.mounts())
    .filter((m) => on(m.source))
    .sort((a, b) => b.path.length - a.path.length);
  for (const m of mounts) await umount(m.path, p);
}

/** Days since 1970, as /etc/shadow counts them. */
const days = (): number => Math.floor(Date.now() / 86400000);

/** Gives accounts of the new system's /etc/shadow their passwords (an empty one is none). */
async function setPasswords(
  files: Files,
  passwords: Record<string, string>,
): Promise<void> {
  const path = `${TARGET}/etc/shadow`;
  const lines = (await files.readText(path)).split("\n");
  for (const [name, password] of Object.entries(passwords)) {
    const i = lines.findIndex((l) => l.split(":")[0] === name);
    if (i < 0) continue;
    const f = lines[i].split(":");
    while (f.length < 9) f.push("");
    f[1] = password === "" ? "" : await encrypt(password);
    f[2] = String(days());
    lines[i] = f.join(":");
  }
  await files.writeFile(path, lines.join("\n"), { mode: 0o600 });
}

const FSTAB = `# What's mounted as the system starts, besides the root (which root= on the
# kernel's command line names): the boot partition, with Limine and the kernel,
# on /boot.
#
# what                where   type    options         dump    pass
`;

/** Limine's configuration: this system's, with the new root. */
async function limineConf(files: Files, root: string): Promise<string> {
  let conf: string;
  try {
    conf = await files.readText("/boot/limine/limine.conf");
  } catch (e) {
    if (!(e instanceof FsError)) throw e;
    conf =
      "timeout: 0\n\n/TSOS\n    protocol: limine\n    path: boot():/jsos\n    cmdline: root=\n";
  }
  // (Without what the image's says of its own root.)
  return conf
    .replace(/^[ \t]*# Where the root is.*\n/m, "")
    .replace(/root=\S*/g, `root=${root}`);
}

/** Puts TypeScriptOS where the plan says. */
export async function install(plan: Plan, p: Progress): Promise<void> {
  const files = new Files(ROOT);
  const { choice, firmware: fw } = plan;
  const part = findDisk(choice.name);
  if (part === null)
    throw new InstallError(`${choice.name} isn't there any more`);
  const disk = part.parent ?? part;
  if (choice.why !== null) throw new InstallError(choice.why);
  if ((await files.find(REPOSITORY)) === null)
    throw new InstallError(`there are no packages to install (${REPOSITORY})`);

  p.step(`Unmounting what's mounted from ${disk.name}`);
  await unmountAll(files, disk.name, p);

  let bootName: string;
  let rootName: string;
  let bootId: string;
  let rootId: string;
  if (choice.whole) {
    const ss = disk.sectorSize;
    const align = MIB / ss;
    const bootStart = align;
    const bootSectors = BOOT_MIB * align;
    const rootStart = bootStart + bootSectors;
    const last =
      fw === "uefi"
        ? gptUsable(disk.sectors, ss).last
        : Math.min(disk.sectors - 1, 0xffffffff);
    const rootSectors = Math.floor((last + 1 - rootStart) / align) * align;
    let table: Write[];
    let want: { start: number; id: string }[];
    if (fw === "uefi") {
      p.step(
        `Making a GPT on ${disk.name}: an EFI system partition (${BOOT_MIB} MiB) and the root`,
      );
      const [esp, root] = [newGuid(), newGuid()];
      table = gpt(disk.sectors, ss, newGuid(), [
        {
          start: bootStart,
          sectors: bootSectors,
          type: ESP_TYPE,
          uuid: esp,
          name: "EFI system partition",
        },
        {
          start: rootStart,
          sectors: rootSectors,
          type: LINUX_FS_TYPE,
          uuid: root,
          name: "TypeScriptOS",
        },
      ]);
      want = [
        { start: bootStart, id: esp },
        { start: rootStart, id: root },
      ];
    } else {
      p.step(
        `Making an MBR on ${disk.name}: a boot partition (${BOOT_MIB} MiB) and the root`,
      );
      const id = new Uint32Array(1);
      while (id[0] === 0) crypto.getRandomValues(id);
      const sig = id[0].toString(16).padStart(8, "0");
      table = mbr(ss, id[0], [
        {
          start: bootStart,
          sectors: bootSectors,
          type: MBR_FAT32_LBA,
          bootable: true,
        },
        { start: rootStart, sectors: rootSectors, type: MBR_LINUX },
      ]);
      want = [
        { start: bootStart, id: `${sig}-01` },
        { start: rootStart, id: `${sig}-02` },
      ];
    }
    await writeSectors(files, disk, [...clearing(disk.sectors, ss), ...table]);
    [bootName, rootName] = await partitionsThere(files, disk, want);
    // The filesystems name themselves, by IDs new each time.
    const fat = newFatId();
    bootId = fat.spec;
    p.step(`Making a FAT filesystem on ${bootName}`);
    await run(
      [
        "mkfs.fat",
        "-F",
        "32",
        "-n",
        "TSOS_BOOT",
        "-i",
        fat.hex,
        `/dev/${bootName}`,
      ],
      p.output,
    );
  } else {
    if (choice.boot === null)
      throw new InstallError(`${disk.name} has no EFI system partition`);
    bootName = choice.boot;
    rootName = part.name;
    // The EFI system partition that's there, by its volume's ID.
    const esp = (await files.devices()).find((d) => d.name === bootName);
    bootId =
      esp !== undefined && esp.idKind === "FATID"
        ? `FATID=${esp.id}`
        : partitionSpec(findDisk(bootName)!.partition!);
  }
  const rootUuid = newGuid().toLowerCase();
  rootId = `UUID=${rootUuid}`;
  p.step(`Making an ext2 filesystem on ${rootName}`);
  await run(
    [
      "mke2fs",
      "-q",
      "-F",
      "-t",
      "ext2",
      "-L",
      "TSOS",
      "-U",
      rootUuid,
      `/dev/${rootName}`,
    ],
    p.output,
  );

  p.step(
    `Mounting ${rootName} on ${TARGET}, and ${bootName} on ${TARGET}/boot`,
  );
  await files.mkdirs(TARGET, 0o700);
  await mount("ext2", `/dev/${rootName}`, TARGET, p);
  const made: string[] = [];
  try {
    await files.mkdirs(`${TARGET}/boot`, 0o755);
    await mount("vfat", `/dev/${bootName}`, `${TARGET}/boot`, p);
    try {
      await files.mkdirs(`${TARGET}/dev`, 0o755);
      for (const n of NODES) {
        const s = await files.find(`/dev/${n}`);
        if (s === null) continue;
        await files.mknod(`${TARGET}/dev/${n}`, s.mode, s.rdev);
        made.push(`${TARGET}/dev/${n}`);
      }

      p.step("Installing the packages this system has");
      const manual = (await run(["xbps-query", "-m"], () => {}))
        .split("\n")
        .map((l) => l.trim().replace(/-[^-]*$/, ""))
        .filter((n) => n !== "");
      if (!manual.includes("base")) manual.unshift("base");
      await run(
        ["xbps-install", "-y", "-i", "-R", REPOSITORY, "-r", TARGET, ...manual],
        p.output,
      );

      p.step("Configuring the new system");
      if ((await files.find(`${TARGET}/boot/jsos`)) === null)
        throw new InstallError("the kernel's package put no kernel on /boot");
      await files.writeFile(
        `${TARGET}/etc/fstab`,
        `${FSTAB}${bootId}  /boot   vfat    defaults        0       2\n`,
        { mode: 0o644 },
      );
      await files.writeFile(`${TARGET}/etc/hostname`, `${plan.hostname}\n`, {
        mode: 0o644,
      });
      await setPasswords(files, {
        root: plan.rootPassword,
        user: plan.userPassword,
      });
      await files.mkdirs(`${TARGET}/boot/limine`, 0o755);
      await files.writeFile(
        `${TARGET}/boot/limine/limine.conf`,
        await limineConf(files, rootId),
        { mode: 0o644 },
      );

      const limine = `${TARGET}/usr/share/limine`;
      if (fw === "uefi") {
        p.step(`Putting Limine's EFI loader on ${bootName}`);
        await files.mkdirs(`${TARGET}/boot/EFI/BOOT`, 0o755);
        await files.copy(
          `${limine}/${EFI_LOADER}`,
          `${TARGET}/boot/EFI/BOOT/${EFI_LOADER}`,
        );
      } else {
        p.step(`Putting Limine's BIOS side on ${bootName}`);
        await files.copy(
          `${limine}/limine-bios.sys`,
          `${TARGET}/boot/limine/limine-bios.sys`,
        );
      }
    } finally {
      for (const n of made) await files.unlink(n).catch(() => {});
      await files.sync();
      await umount(`${TARGET}/boot`, p);
    }
  } finally {
    await umount(TARGET, p);
  }
  if (fw === "bios") {
    p.step(`Putting Limine's BIOS side in ${disk.name}'s MBR`);
    await run(["limine", "bios-install", `/dev/${disk.name}`], p.output);
  }
  p.step("Done");
}
