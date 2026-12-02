// net: Windows 95's command for the network's files, as it said it. net view (the
// computers there are), net view \\COMPUTER (its shares), net use \\COMPUTER\SHARE
// (mounted on /net/COMPUTER/SHARE: there are no drive letters), net use (what's
// mounted), net share (what's shared from here), net share NAME=path [/readonly|/full]
// [/remark:"..."] and net share NAME /delete.
import { Files } from "@/fs/client";
import { ROOT } from "@/fs/vnode";
import {
  lookForComputers,
  mountShare,
  share,
  sharesOf,
  unshare,
  useShares,
} from "@/shares";
import { pathOf } from "./terminal-files";
import type { Ctx } from "./terminal";

/** A line as wide as Windows 95's, or as the terminal. */
const rule = (c: Ctx): string =>
  "-".repeat(Math.max(20, Math.min(79, c.cols - 1)));
const OK = "The command was completed successfully.";
/** How long computers have to announce themselves (ms). */
const LOOK = 2500;

const pad = (s: string, n: number): string =>
  s.length >= n ? `${s} ` : s.padEnd(n);
const computerOf = (s: string): string => s.replace(/^[\\/]+/, "");
const why = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

export async function netCommand(a: string[], c: Ctx): Promise<void> {
  const [sub, ...rest] = a.map((x, i) => (i === 0 ? x.toLowerCase() : x));
  switch (sub) {
    case "view":
      return rest.length === 0 ? view(c) : viewShares(c, computerOf(rest[0]));
    case "use":
      return use(c, rest);
    case "share":
      return shares(c, rest);
    default:
      c.out("The syntax of this command is:");
      c.out("");
      c.out("NET [ VIEW | USE | SHARE ]");
      c.out("");
      c.out("  net view                     the computers on the network");
      c.out("  net view \\\\computer          its shares");
      c.out(
        "  net use \\\\computer\\share     mounts it, on /net/COMPUTER/SHARE",
      );
      c.out("  net use                      what's mounted");
      c.out("  net share                    what's shared from here");
      c.out('  net share name=path [/readonly | /full] [/remark:"text"]');
      c.out("  net share name /delete");
  }
}

async function view(c: Ctx): Promise<void> {
  lookForComputers();
  await new Promise<void>((resolve) => void setTimeout(() => resolve(), LOOK));
  const all = useShares.getState().computers;
  c.out(`${pad("Server Name", 23)}Remark`);
  c.out("");
  c.out(rule(c));
  for (const x of all) c.out(`${pad(`\\\\${x.name}`, 23)}${x.comment}`);
  c.out(OK);
}

async function viewShares(c: Ctx, computer: string): Promise<void> {
  let list;
  try {
    list = await sharesOf(computer);
  } catch (e) {
    return c.out(`Error: ${why(e)}`, "red");
  }
  c.out(`Shared resources at \\\\${computer.toUpperCase()}`);
  c.out("");
  c.out(`${pad("Sharename", 13)}${pad("Type", 13)}Comment`);
  c.out(rule(c));
  for (const s of list)
    c.out(`${pad(s.name, 13)}${pad("Disk", 13)}${s.comment}`);
  c.out(OK);
}

async function use(c: Ctx, rest: string[]): Promise<void> {
  if (rest.length === 0) {
    const mounts = (await new Files(ROOT).mounts()).filter(
      (m) => m.type === "smbfs",
    );
    c.out(`${pad("Status", 13)}${pad("Remote", 26)}Mounted on`);
    c.out(rule(c));
    for (const m of mounts)
      c.out(
        `${pad("OK", 13)}${pad(m.source.replace(/\//g, "\\"), 26)}${m.path}`,
      );
    return c.out(OK);
  }
  const parts = computerOf(rest[0]).split(/[\\/]+/);
  if (parts.length !== 2 || parts[0] === "" || parts[1] === "")
    return c.out("Use net use \\\\computer\\share.", "red");
  try {
    const place = await mountShare(parts[0], parts[1]);
    c.out(`\\\\${parts[0].toUpperCase()}\\${parts[1]} is ${place}`);
    c.out(OK);
  } catch (e) {
    c.out(`Error: ${why(e)}`, "red");
  }
}

async function shares(c: Ctx, rest: string[]): Promise<void> {
  const all = useShares.getState().shares;
  if (rest.length === 0) {
    c.out(`${pad("Share name", 13)}${pad("Resource", 34)}Remark`);
    c.out(rule(c));
    for (const s of all)
      c.out(
        `${pad(s.name, 13)}${pad(s.path, 34)}${s.readOnly ? "(read-only) " : ""}${s.comment}`,
      );
    return c.out(OK);
  }
  const flags = rest.filter((r) => r.startsWith("/"));
  const words = rest.filter((r) => !r.startsWith("/"));
  try {
    if (flags.some((f) => f.toLowerCase() === "/delete")) {
      const s = all.find(
        (x) => x.name.toUpperCase() === (words[0] ?? "").toUpperCase(),
      );
      if (s === undefined)
        return c.out("This shared resource does not exist.", "red");
      await unshare(s.path);
      return c.out(`${s.name} was deleted successfully.`);
    }
    const eq = (words[0] ?? "").indexOf("=");
    if (eq <= 0) return c.out("Use net share name=path.", "red");
    const name = words[0].slice(0, eq);
    const path = pathOf(c, words[0].slice(eq + 1) || ".");
    const remark =
      flags
        .find((f) => f.toLowerCase().startsWith("/remark:"))
        ?.slice(8)
        .replace(/^"|"$/g, "") ?? "";
    await share(path, {
      name,
      readOnly: !flags.some((f) => f.toLowerCase() === "/full"),
      comment: remark,
    });
    c.out(`${name} was shared successfully.`);
  } catch (e) {
    c.out(`Error: ${why(e)}`, "red");
  }
}
