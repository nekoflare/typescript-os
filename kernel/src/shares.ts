// Sharing files with other computers on the network, as Windows 95 did, both ways:
//
// - Who's logged on shares folders of theirs (a folder's Sharing): their shares are kept
//   in ~/.config/tsos/shares.json, and served (net/smb/server.ts), as them, while their
//   session lasts. Whoever reaches one from the network is a guest there.
// - Network Neighborhood shows the computers on the LAN and their shares; opening a
//   share mounts it (smbfs) on /net/COMPUTER/SHARE as theirs, until they log off.
import { print } from "jsos:intrinsics";
import { create } from "zustand";
import { Files, FsError } from "./fs/client";
import { ROOT } from "./fs/vnode";
import { TcpSocket } from "./net/socket";
import { Session, SmbError } from "./net/smb/client";
import type { Connect, Share, Stream } from "./net/smb/client";
import {
  askForAnnouncements,
  knownComputers,
  ourName,
  resolveName,
  setServing,
  startNetbios,
  watchComputers,
} from "./net/smb/netbios";
import type { Computer } from "./net/smb/netbios";
import { SHARE_NAME, SmbServer } from "./net/smb/server";
import type { ShareSpec } from "./net/smb/server";
import { credentials, currentUser, onSession, sessionFiles } from "./session";
import type { User } from "./posix/protocol";

export type { Computer, Share, ShareSpec };
export { SHARE_NAME };

const PLACE = "/net";
const FILE = ".config/tsos/shares.json";
const SHARES_MAX = 64;
/** How long a computer has to answer when its shares are asked for (ms). */
const CONNECT_TIMEOUT = 5000;
/** How long it's tried to unmount what programs that are ending still use, and how often (ms). */
const PATIENCE = 8000;
const AGAIN = 250;

/** What who's logged on shares, and the computers that are on the network. */
export const useShares = create<{
  shares: ShareSpec[];
  computers: Computer[];
}>()(() => ({ shares: [], computers: [] }));

const system = new Files(ROOT);
let server: SmbServer | null = null;
/** Shares mounted in this session: their places. */
const mounted = new Set<string>();

// ------------------------------------------------------------ sharing

function sharesFile(u: User): string {
  return `${u.home}/${FILE}`;
}
async function load(u: User): Promise<ShareSpec[]> {
  try {
    const raw = JSON.parse(
      await sessionFiles().readText(sharesFile(u), 1 << 20),
    ) as unknown;
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(
        (s): s is ShareSpec =>
          typeof s === "object" &&
          s !== null &&
          typeof s.name === "string" &&
          typeof s.path === "string" &&
          SHARE_NAME.test(s.name),
      )
      .map((s) => ({
        name: s.name,
        path: s.path,
        readOnly: s.readOnly !== false,
        comment: typeof s.comment === "string" ? s.comment.slice(0, 64) : "",
      }))
      .slice(0, SHARES_MAX);
  } catch {
    return [];
  }
}
async function save(): Promise<void> {
  const u = currentUser();
  if (u === null) return;
  const files = sessionFiles();
  await files
    .mkdirs(`${u.home}/.config/tsos`, 0o755, u.uid, u.gid)
    .catch(() => {});
  await files.writeFile(
    sharesFile(u),
    JSON.stringify(useShares.getState().shares, null, 2) + "\n",
  );
}

/** The share of a folder, if it's shared. */
export function shareOf(path: string): ShareSpec | null {
  return useShares.getState().shares.find((s) => s.path === path) ?? null;
}
/** Shares a folder (or shares it otherwise): refused with why. */
export async function share(
  path: string,
  spec: { name: string; readOnly: boolean; comment: string },
): Promise<void> {
  if (currentUser() === null) throw new FsError("EPERM");
  if (!SHARE_NAME.test(spec.name) || spec.name.toUpperCase() === "IPC$")
    throw new Error(
      "A share's name is up to 12 characters, none of \\ / : * ? \" < > |.",
    );
  const { shares } = useShares.getState();
  if (
    shares.some(
      (s) =>
        s.name.toUpperCase() === spec.name.toUpperCase() && s.path !== path,
    )
  )
    throw new Error(`There's a share called ${spec.name} already.`);
  if (shares.length >= SHARES_MAX && !shares.some((s) => s.path === path))
    throw new Error("There are too many shares.");
  const st = await sessionFiles().stat(path);
  if ((st.mode & 0o170000) !== 0o040000) throw new FsError("ENOTDIR");
  const next = [
    ...shares.filter((s) => s.path !== path),
    {
      name: spec.name,
      path,
      readOnly: spec.readOnly,
      comment: spec.comment.slice(0, 64),
    },
  ];
  useShares.setState({ shares: next });
  await save();
}
/** Shares it no more. */
export async function unshare(path: string): Promise<void> {
  useShares.setState({
    shares: useShares.getState().shares.filter((s) => s.path !== path),
  });
  await save();
}

// ------------------------------------------------------------ the network

/** A connection from here (agent 0), as smb/client.ts takes one. */
const connect: Connect = async (ip, port) => {
  const s = await TcpSocket.connect(ip, port, { timeout: CONNECT_TIMEOUT });
  const stream: Stream = {
    write: (data) => void s.write(data).catch(() => s.abort()),
    close: () => s.abort(),
    receive: () => {},
    closed: () => {},
  };
  void (async () => {
    try {
      for await (const chunk of s) stream.receive(chunk);
      stream.closed("The server closed the connection");
    } catch (e) {
      stream.closed(e instanceof Error ? e.message : String(e));
    }
  })();
  return stream;
};

/** Looks for the computers there are (they answer within a few seconds). */
export function lookForComputers(): void {
  startNetbios();
  askForAnnouncements();
  useShares.setState({ computers: knownComputers() });
}
watchComputers(() => useShares.setState({ computers: knownComputers() }));

/** The shares a computer has (by its name, or address), disks only. */
export async function sharesOf(computer: string): Promise<Share[]> {
  const ip = await resolveName(computer);
  if (ip === null)
    throw new Error(`${computer} can't be found on the network.`);
  const name = /^\d+\.\d+\.\d+\.\d+$/.test(computer)
    ? ""
    : computer.toUpperCase();
  const s = await Session.open(connect, ip, name, ourName());
  try {
    return (await s.shares(name || computer))
      .filter((x) => x.type === 0)
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } finally {
    s.close();
  }
}

/** Where a share of a computer is mounted, once it is (by whoever's logged on). */
export const placeOf = (computer: string, shareName: string): string =>
  `${PLACE}/${computer.toUpperCase()}/${shareName}`;

/** Mounts a computer's share, if it isn't: where it is. */
export async function mountShare(
  computer: string,
  shareName: string,
): Promise<string> {
  const user = currentUser();
  if (user === null) throw new FsError("EPERM");
  const place = placeOf(computer, shareName);
  if ((await system.mounts()).some((m) => m.path === place)) return place;
  const ip = await resolveName(computer);
  if (ip === null)
    throw new Error(`${computer} can't be found on the network.`);
  const ipText = `${ip >>> 24}.${(ip >>> 16) & 255}.${(ip >>> 8) & 255}.${ip & 255}`;
  await system.mkdirs(place);
  try {
    await system.mount(
      "smbfs",
      `//${computer.toUpperCase()}/${shareName}`,
      place,
      {
        nosuid: "",
        nodev: "",
        ip: ipText,
        server: /^\d+\.\d+\.\d+\.\d+$/.test(computer)
          ? ""
          : computer.toUpperCase(),
        share: shareName,
        ours: ourName(),
        uid: `${user.uid}`,
        gid: `${user.gid}`,
        dmask: "077",
        fmask: "177",
      },
    );
  } catch (e) {
    await system.rmdir(place).catch(() => {});
    await system.rmdir(place.slice(0, place.lastIndexOf("/"))).catch(() => {});
    if (e instanceof FsError && e.code === "ENODEV")
      throw new Error(`${computer} can't be reached.`);
    if (e instanceof FsError && e.code === "ENOENT")
      throw new Error(`${computer} has no share called ${shareName}.`);
    if (e instanceof FsError && e.code === "EACCES")
      throw new Error(`${computer} won't let us use ${shareName}.`);
    throw e;
  }
  mounted.add(place);
  return place;
}

async function unmountAll(places: string[]): Promise<void> {
  const end = performance.now() + PATIENCE;
  for (const place of places) {
    for (;;) {
      try {
        await system.umount(place);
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
        if (!(e instanceof FsError && e.code === "EINVAL"))
          print(
            `shares: ${place}: ${e instanceof Error ? e.message : String(e)}`,
          );
      }
      break;
    }
    await system.rmdir(place).catch(() => {});
    await system.rmdir(place.slice(0, place.lastIndexOf("/"))).catch(() => {});
  }
}

let ending: Promise<void> = Promise.resolve();
/** Settles once what the last session mounted is unmounted, or can't be. */
export const sharesUnmounted = (): Promise<void> => ending;

onSession({
  begin: async (user) => {
    useShares.setState({ shares: await load(user) });
    server = new SmbServer(
      credentials(user),
      () => useShares.getState().shares,
    );
    server.start();
    setServing(true);
  },
  end: () => {
    setServing(false);
    server?.stop();
    server = null;
    useShares.setState({ shares: [] });
    const places = [...mounted];
    mounted.clear();
    ending = ending.then(() => unmountAll(places));
  },
});

export { SmbError };
