// Who's logged on at the desktop: whose windows, files and programs they are.
import { print } from "jsos:intrinsics";
import { create } from "zustand";
import { useAccounts, findAccount, groupIds } from "./accounts";
import type { Account } from "./accounts";
import { Files, FsError } from "./fs/client";
import { ROOT } from "./fs/vnode";
import type { Credentials } from "./fs/vnode";
import { setSession } from "./posix/service";
import type { User } from "./posix/protocol";

type SessionState = {
  /** Counts them: a new one's desktop is a new one. */
  number: number;
  /** Whose it is (null: nobody is logged on). */
  user: User | null;
};
export const useSession = create<SessionState>()(() => ({
  number: 0,
  user: null,
}));

/** Files, as who's logged on has them. */
let own: Files = new Files({ uid: 65534, gid: 65534, groups: [] });
export const sessionFiles = (): Files => own;
export const credentials = (u: User): Credentials => ({
  uid: u.uid,
  gid: u.gid,
  groups: u.groups,
});
export const currentUser = (): User | null => useSession.getState().user;

/** An account, as programs are started for it. */
export function userOf(a: Account): User {
  return {
    name: a.name,
    uid: a.uid,
    gid: a.gid,
    groups: groupIds(a),
    home: a.home,
    shell: a.shell,
  };
}
/** Root's. */
export function rootUser(): User {
  const a = useAccounts.getState().users.find((u) => u.uid === 0);
  return a === undefined
    ? {
        name: "root",
        uid: 0,
        gid: 0,
        groups: [],
        home: "/root",
        shell: "/bin/sh",
      }
    : userOf(a);
}

/** What's told when somebody has logged on, and (first) when they log off. */
type Hook = {
  begin?(user: User): void | Promise<void>;
  end?(): void | Promise<void>;
};
const hooks: Hook[] = [];
export function onSession(h: Hook): void {
  hooks.push(h);
}

/** Somebody (who may: accounts.ts's authenticate) is logged on from now on. */
export async function logOn(name: string): Promise<void> {
  const a = findAccount(name);
  if (a === undefined) return;
  const user = userOf(a);
  const { number } = useSession.getState();
  own = new Files(credentials(user));
  // A place for its programs' sockets, its alone.
  try {
    const system = new Files(ROOT);
    await system.mkdirs(`/run/user/${user.uid}`, 0o700, user.uid, user.gid);
  } catch (e) {
    if (!(e instanceof FsError)) throw e;
    print(`session: ${e.message}`);
  }
  for (const h of hooks) await h.begin?.(user);
  setSession(number + 1, user);
  useSession.setState({ number: number + 1, user });
}
/** (In an app's agent:) whose it is. */
export function adopt(user: User): void {
  own = new Files(credentials(user));
  useSession.setState({ number: 1, user });
}
export async function logOff(): Promise<void> {
  for (const h of hooks) await h.end?.();
  useSession.setState({ user: null });
  setSession(0, null);
  own = new Files({ uid: 65534, gid: 65534, groups: [] });
}

// What's known of who's logged on changes with their account.
useAccounts.subscribe(({ users }) => {
  const { user } = useSession.getState();
  const a = user === null ? undefined : users.find((x) => x.uid === user.uid);
  if (user === null || a === undefined) return;
  const now = userOf(a);
  if (JSON.stringify(now) !== JSON.stringify(user))
    useSession.setState({ user: now });
});
