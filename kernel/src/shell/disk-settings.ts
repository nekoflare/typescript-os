// Settings the desktop keeps across boots: <first disk volume>/JSOS/<name>.json
// (/mnt/sda1/JSOS/desktop.json). The system's own files are in memory, so
// what has to outlast a power off goes to a disk; without one it's only
// remembered until shutdown (by whoever holds it).
import { sessionFiles } from "../session";

const DIR = "JSOS";

/** Where the first disk volume is mounted (/mnt/sda1), or null with none. */
export async function firstVolume(): Promise<string | null> {
  try {
    const disks = (await sessionFiles().mounts()).filter((m) => m.source.startsWith("/dev/") && !m.readOnly).map((m) => m.path).sort();
    return disks[0] ?? null;
  } catch {
    return null;
  }
}

/** The settings saved as `name`, or null (none saved, no disk, not JSON). */
export async function loadSettings(name: string): Promise<unknown> {
  const root = await firstVolume();
  if (root === null) return null;
  try {
    return JSON.parse(await sessionFiles().readText(`${root}/${DIR}/${name}.json`));
  } catch {
    return null;
  }
}

/** Saves `value` as settings `name`; false if there's nowhere to (no disk) or it failed. */
export async function saveSettings(name: string, value: unknown): Promise<boolean> {
  const root = await firstVolume();
  if (root === null) return false;
  const files = sessionFiles();
  try {
    if ((await files.find(`${root}/${DIR}`)) === null) await files.mkdir(`${root}/${DIR}`);
    await files.writeFile(`${root}/${DIR}/${name}.json`, JSON.stringify(value, null, 1) + "\n");
    return true;
  } catch {
    return false;
  }
}
