// What /etc says of the system, for all of it: its name (/etc/hostname), and what's asked
// of other machines' names (/etc/hosts, /etc/resolv.conf). Programs read the same files.
import { Files, FsError } from "./fs/client";
import { ROOT } from "./fs/vnode";
import { parseIp } from "./net/addr";
import type { IpAddress } from "./net/addr";
import { setHostnameOption } from "./net/dhcp";
import { setHosts, setServers } from "./net/dns";
import { setHostname as tellPosix, whenHostname } from "./posix/service";
import { create } from "zustand";

const FILE_MAX = 1 << 20;
const SERVERS_MAX = 3;
const NAME = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

const files = new Files(ROOT);

export const useHostname = create<{ name: string }>()(() => ({ name: "tsos" }));
export const hostname = (): string => useHostname.getState().name;

/** A file's lines, without comments, by their words. */
async function words(path: string): Promise<string[][]> {
  try {
    const text = await files.readText(path, FILE_MAX);
    return text
      .split("\n")
      .map((l) =>
        l
          .replace(/[#;].*$/, "")
          .split(/\s+/)
          .filter((w) => w !== ""),
      )
      .filter((w) => w.length > 0);
  } catch (e) {
    if (e instanceof FsError) return [];
    throw e;
  }
}

/** What /etc/hostname said last: programs may have given the system another name meanwhile. */
let said = "";
async function read(): Promise<void> {
  const name = (await words("/etc/hostname"))[0]?.[0] ?? "";
  if (name !== said) {
    said = name;
    if (NAME.test(name)) rename(name);
  }
  const hosts = new Map<string, IpAddress[]>();
  for (const [address, ...names] of await words("/etc/hosts")) {
    const ip = parseIp(address);
    if (ip !== null)
      for (const n of names) {
        const key = n.toLowerCase();
        hosts.set(key, [...(hosts.get(key) ?? []), ip]);
      }
  }
  setHosts(hosts);
  const servers = (await words("/etc/resolv.conf")).flatMap(
    ([what, address]) =>
      what === "nameserver" && address !== undefined
        ? (parseIp(address) ?? [])
        : [],
  );
  setServers(servers.slice(0, SERVERS_MAX));
}
function rename(name: string): void {
  useHostname.setState({ name });
  setHostnameOption(name);
  tellPosix(name);
}

/** Reads it, now and whenever it changes. */
export async function startConfig(): Promise<void> {
  whenHostname((name) => useHostname.setState({ name }));
  await read();
  await files.watch("/etc", () => void read().catch(() => {}));
}
