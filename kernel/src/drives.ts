// What's on the disks, as the desktop shows it: what the system didn't mount (the root,
// and what /etc/fstab says). Who's logged on mounts it (a double click on its icon) on
// /mnt/NAME, as theirs, until they unmount it or log off.
import { print } from "jsos:intrinsics";
import { create } from "zustand";
import { Files, FsError } from "./fs/client";
import type { Device } from "./fs/protocol";
import { ROOT } from "./fs/vnode";
import { setTimeout } from "./globals";
import { currentUser, onSession } from "./session";

const PLACE = "/mnt";
/** How long it's tried to unmount what programs that are ending still use, and how often (ms). */
const PATIENCE = 8000;
const AGAIN = 250;

/** What can be mounted: what isn't, and what this session mounted. */
export const useDrives = create<{ drives: Device[] }>()(() => ({ drives: [] }));
/** The disk the root is on: what else there is on that is root's. */
let systemDisk = "";
/** What this session mounted. */
const mine = new Set<string>();

const system = new Files(ROOT);

async function look(): Promise<void> {
  const all = await system.devices();
  systemDisk = all.find((d) => d.mounted === "/")?.disk ?? "";
  useDrives.setState({
    drives: all.filter(
      (d) => d.type !== null && (d.mounted === null || mine.has(d.name)),
    ),
  });
  // What was pulled out is nowhere any more (nor is it another disk that has its name now).
  const pulled = [...mine].filter(
    (name) => (all.find((d) => d.name === name)?.mounted ?? null) === null,
  );
  for (const name of pulled) mine.delete(name);
  if (pulled.length > 0) void unmountAll(pulled);
}
let looking: Promise<void> | null = null;
let news = false;
/** Looks what there is, once more if there's news meanwhile. */
function lookAgain(): Promise<void> {
  news = true;
  looking ??= (async () => {
    try {
      while (news) {
        news = false;
        await look();
      }
    } catch (e) {
      print(`drives: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      looking = null;
    }
  })();
  return looking;
}

/** Mounts it, if it isn't: where it is. */
export async function mountDrive(d: Device): Promise<string> {
  if (d.mounted !== null) return d.mounted;
  const user = currentUser();
  if (user === null || d.type === null) throw new FsError("EPERM");
  const place = `${PLACE}/${d.name}`;
  const options: Record<string, string> = { nosuid: "", nodev: "" };
  if (d.readOnly) options.ro = "";
  // Files without owners are theirs alone. (On the disk the system is on they're root's, so
  // that what it's booted from is.)
  if (d.ownerless)
    Object.assign(
      options,
      d.disk === systemDisk
        ? { uid: "0", gid: "0", dmask: "022", fmask: "133" }
        : {
            uid: `${user.uid}`,
            gid: `${user.gid}`,
            dmask: "077",
            fmask: "177",
          },
    );
  await system.mkdirs(place);
  try {
    await system.mount(d.type, `/dev/${d.name}`, place, options);
  } catch (e) {
    await system.rmdir(place).catch(() => {});
    throw e;
  }
  mine.add(d.name);
  await lookAgain();
  return place;
}

async function unmount(name: string, place: string): Promise<void> {
  try {
    await system.umount(place);
    mine.delete(name);
  } finally {
    // (It's gone, too, where not all of it could be written. A place that's in use stays.)
    if (place === `${PLACE}/${name}`) await system.rmdir(place).catch(() => {});
  }
}
/** Unmounts it, if that's for them to do. */
export async function unmountDrive(d: Device): Promise<void> {
  if (d.mounted === null) return;
  if (!mine.has(d.name) && currentUser()?.uid !== 0) throw new FsError("EPERM");
  await unmount(d.name, d.mounted);
  await lookAgain();
}
/** The same of all that a session mounted, whose programs are ending. */
async function unmountAll(names: string[]): Promise<void> {
  const end = performance.now() + PATIENCE;
  for (const name of names) {
    for (;;) {
      try {
        await unmount(name, `${PLACE}/${name}`);
      } catch (e) {
        if (
          e instanceof FsError &&
          e.code === "EBUSY" &&
          performance.now() < end
        ) {
          await new Promise<void>(
            (resolve) => void setTimeout(() => resolve(), AGAIN),
          );
          continue;
        }
        print(`drives: ${name}: ${e instanceof Error ? e.message : String(e)}`);
      }
      break;
    }
  }
}

let ending: Promise<void> = Promise.resolve();
/** Settles once what the last session mounted is unmounted, or can't be. */
export const unmounted = (): Promise<void> => ending;

let watching = false;
onSession({
  begin: async () => {
    if (!watching) {
      watching = true;
      await system.watchDevices(() => void lookAgain());
    }
    await lookAgain();
  },
  end: () => {
    const names = [...mine];
    mine.clear();
    ending = ending.then(() => unmountAll(names));
  },
});
