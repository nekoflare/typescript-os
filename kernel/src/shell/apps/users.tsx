// Users: who may log on, and what groups they're in, as Windows NT's User Manager had
// them. The accounts are the system's (accounts.ts: /etc/passwd, /etc/shadow and
// /etc/group), and so the POSIX programs' too. Whoever isn't the administrator can change
// their own password, and the rest once they've typed the administrator's. In the
// aero look it's Windows 7's User Accounts (./user-accounts.tsx).
import { useControlColors, useSeven } from "@/shell/aero/controls";
import { PAGE_BAR_H, WizardPage } from "@/shell/aero/controls-pages";
import { useGlassTop } from "@/shell/aero/windows";
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import {
  AccountError,
  addGroup,
  addUser,
  authenticate,
  badName,
  changeGroup,
  changeUser,
  removeGroup,
  removeUser,
  setPassword,
  useAccounts,
} from "@/accounts";
import type { Account, Group } from "@/accounts";
import { FsError } from "@/fs/client";
import { Text, View } from "@/react-fb";
import type { KeyEvent } from "@/react-fb";
import { currentUser, sessionFiles, useSession } from "@/session";
import type { AppProps } from "@/shell/app-list";
import { KEYS, USERS } from "@/shell/art";
import { FormView, ListBox, TextInput, useForm } from "@/shell/form";
import { log } from "@/shell/log";
import { pictureOf } from "@/shell/logon";
import { OwnedWindow } from "@/shell/owned-window";
import { AppIcon } from "@/shell/ui";
import { Unlock } from "@/shell/unlock";
import { useWM } from "@/shell/wm";
import { ComboBox } from "./display/controls";
import { UserAccounts } from "./user-accounts";
import {
  BLACK,
  CheckBox,
  Etched,
  FACE,
  FONT,
  MenuBar,
  MenuPopup,
  MessageBox,
  Mnemonic,
  PushButton,
} from "./paint/widgets";
import type { Menu, MessageSpec } from "./paint/widgets";

export type DialogKind =
  | { kind: "new-user" }
  | { kind: "user"; name: string }
  | { kind: "password"; name: string }
  | { kind: "rename"; name: string; group: boolean }
  | { kind: "new-group" }
  | { kind: "group"; name: string }
  | { kind: "delete"; name: string }
  | { kind: "unlock" }
  | { kind: "about" };

const PAD = 8;
const MENU_H = 19;
const STATUS_H = 26;

const describe = (a: Account): string =>
  a.password === "disabled"
    ? "Disabled"
    : a.uid === 0
      ? "Administrator"
      : a.uid < 1000 || a.uid >= 60000
        ? "System account"
        : a.password === "none"
          ? "No password"
          : "Password set";

export function Users({ id, width, height }: AppProps) {
  const { FACE, BLACK, FAMILY, FONT } = useControlColors();
  const seven = useSeven();
  const wm = useWM();
  const { users, groups } = useAccounts();
  const me = useSession((s) => s.user);
  const [unlocked, setUnlocked] = useState(false);
  const admin = me?.uid === 0 || unlocked;
  const [user, setUser] = useState<string | null>(me?.name ?? null);
  const [group, setGroup] = useState<string | null>(null);
  const form = useForm(["users", "groups"]);
  const [menu, setMenu] = useState<string | null>(null);
  const [menuX, setMenuX] = useState<Record<string, number>>({});
  const [dialog, setDialog] = useState<DialogKind | null>(null);
  const [message, setMessage] = useState<MessageSpec | null>(null);
  const [busy, setBusy] = useState("");
  const area = { w: width, h: height };
  const close = (): void => setDialog(null);
  const chosen = users.find((u) => u.name === user);
  const onGroup = form.focus === "groups";

  /** Does something with the accounts: whether it could be done, which is said where it couldn't. */
  const run = async (
    what: string,
    f: () => Promise<void>,
  ): Promise<boolean> => {
    setBusy(what);
    try {
      await f();
      log("users", what);
      return true;
    } catch (e) {
      if (!(e instanceof AccountError || e instanceof FsError)) throw e;
      log("users", `${what}: ${e.message}`);
      setMessage({
        title: "Users",
        text: wrap(e.message),
        icon: "error",
        buttons: [{ label: "OK", onClick: () => {} }],
      });
      return false;
    } finally {
      setBusy("");
    }
  };
  /** What only the administrator may do. */
  const guarded = (f: () => void) => (): void =>
    admin ? f() : setDialog({ kind: "unlock" });
  const properties = guarded(() => {
    if (onGroup && group !== null) setDialog({ kind: "group", name: group });
    else if (user !== null) setDialog({ kind: "user", name: user });
  });
  const password = (): void => {
    if (chosen === undefined) return;
    if (admin || chosen.name === me?.name)
      setDialog({ kind: "password", name: chosen.name });
    else setDialog({ kind: "unlock" });
  };
  const askRemoveGroup = (group: string): void =>
    setMessage({
      title: "Users",
      text: `Do you want to delete the group ${group}?`,
      icon: "warning",
      buttons: [
        {
          label: "&Yes",
          onClick: () =>
            void run(`deleted the group ${group}`, () => removeGroup(group)),
        },
        { label: "&No", onClick: () => {} },
      ],
    });
  const remove = guarded(() => {
    if (onGroup && group !== null) askRemoveGroup(group);
    else if (user !== null) setDialog({ kind: "delete", name: user });
  });

  const menus: Menu[] = [
    {
      name: "&User",
      testID: "users-menu-user",
      items: [
        {
          label: "New &User...",
          onClick: guarded(() => setDialog({ kind: "new-user" })),
          testID: "users-new",
        },
        {
          label: "New &Group...",
          onClick: guarded(() => setDialog({ kind: "new-group" })),
          testID: "users-new-group",
        },
        { label: "", separator: true },
        {
          label: "&Properties...",
          shortcut: "Enter",
          onClick: properties,
          testID: "users-properties",
        },
        {
          label: "Set Pass&word...",
          onClick: password,
          disabled: onGroup || chosen === undefined,
          testID: "users-password",
        },
        {
          label: "&Rename...",
          shortcut: "F2",
          onClick: guarded(() =>
            onGroup
              ? group !== null &&
                setDialog({ kind: "rename", name: group, group: true })
              : user !== null &&
                setDialog({ kind: "rename", name: user, group: false }),
          ),
          testID: "users-rename",
        },
        {
          label: "&Delete",
          shortcut: "Del",
          onClick: remove,
          testID: "users-delete",
        },
        { label: "", separator: true },
        { label: "E&xit", onClick: () => wm.close(id), testID: "users-exit" },
      ],
    },
    {
      name: "&Options",
      testID: "users-menu-options",
      items: [
        {
          label: "Un&lock...",
          onClick: () => setDialog({ kind: "unlock" }),
          disabled: admin,
          testID: "users-unlock",
        },
      ],
    },
    {
      name: "&Help",
      testID: "users-menu-help",
      items: [
        { label: "&About Users", onClick: () => setDialog({ kind: "about" }) },
      ],
    },
  ];
  const openMenu = menus.find((m) => m.name === menu);
  const onKeyDown = (e: KeyEvent): void => {
    if (e.key === "Delete") remove();
    else if (e.key === "F2") menus[0].items[5].onClick?.();
    else if (e.key === "Enter") properties();
    else return;
    e.stopPropagation();
  };

  const dialogs = (
    <>
      {dialog?.kind === "new-user" ? (
        <NewUser groups={groups} run={run} onClose={close} />
      ) : null}
      {dialog?.kind === "user" ? (
        <UserProperties
          key={dialog.name}
          name={dialog.name}
          run={run}
          onClose={close}
          onPassword={() => setDialog({ kind: "password", name: dialog.name })}
        />
      ) : null}
      {dialog?.kind === "password" ? (
        <Password
          name={dialog.name}
          ask={!admin}
          run={run}
          onClose={close}
          onDone={(text) =>
            setMessage({
              title: "Users",
              text,
              icon: "info",
              buttons: [{ label: "OK", onClick: () => {} }],
            })
          }
        />
      ) : null}
      {dialog?.kind === "rename" ? (
        <Rename
          name={dialog.name}
          group={dialog.group}
          run={run}
          onClose={close}
          onDone={(n) => (dialog.group ? setGroup(n) : setUser(n))}
        />
      ) : null}
      {dialog?.kind === "new-group" ? (
        <GroupDialog group={null} users={users} run={run} onClose={close} />
      ) : null}
      {dialog?.kind === "group" ? (
        <GroupDialog
          group={groups.find((g) => g.name === dialog.name) ?? null}
          users={users}
          run={run}
          onClose={close}
        />
      ) : null}
      {dialog?.kind === "delete" ? (
        <Delete name={dialog.name} run={run} onClose={close} />
      ) : null}
      {dialog?.kind === "unlock" ? (
        <OwnedWindow
          title="Unlock Users"
          width={seven ? 460 : 410}
          height={seven ? 230 : 120}
          onClose={close}
          testID="users-unlock-dialog"
        >
          <Unlock
            text={
              useAccounts.getState().users.find((u) => u.uid === 0)
                ?.password === "none"
                ? "The administrator has no password: choose OK. (Give them one, so that nobody else does.)"
                : "To change accounts, type the administrator's password:"
            }
            onCancel={close}
            onUnlock={() => {
              setUnlocked(true);
              close();
            }}
          />
        </OwnedWindow>
      ) : null}
      {dialog?.kind === "about" ? (
        <OwnedWindow
          title="About Users"
          width={330}
          height={110}
          onClose={close}
        >
          <FormView
            form={form}
            onEnter={close}
            onEscape={close}
            style={{
              padding: 12,
              gap: 10,
              backgroundColor: FACE,
              fontFamily: FAMILY,
            }}
          >
            <View style={{ flexDirection: "row", gap: 14 }}>
              <AppIcon icon={USERS} size={32} />
              <View style={{ flexShrink: 1 }}>
                <Text style={{ fontSize: FONT }}>Users</Text>
                <Text style={{ fontSize: FONT }}>
                  The accounts are in /etc/passwd, /etc/shadow and /etc/group,
                  for every program on this system.
                </Text>
              </View>
            </View>
            <View style={{ alignItems: "center" }}>
              <PushButton label="OK" isDefault onClick={close} />
            </View>
          </FormView>
        </OwnedWindow>
      ) : null}
      {message !== null ? (
        <MessageBox
          spec={message}
          area={area}
          onClose={() => setMessage(null)}
        />
      ) : null}
    </>
  );
  useGlassTop(id, PAGE_BAR_H);
  if (seven)
    return (
      <View
        testID="users"
        style={{ flexGrow: 1, fontFamily: FAMILY, fontSize: FONT }}
      >
        <UserAccounts
          width={width}
          users={users}
          groups={groups}
          me={me?.name ?? null}
          admin={admin}
          busy={busy !== ""}
          ask={(d) =>
            setDialog(
              admin || (d.kind === "password" && d.name === me?.name)
                ? d
                : { kind: "unlock" },
            )
          }
          removeGroup={(name) => guarded(() => askRemoveGroup(name))()}
          members={(g) => membersOf(g, users)}
        />
        {dialogs}
      </View>
    );

  // Two thirds are the users', one the groups'.
  const listW = width - 2 * PAD - 4;
  const rows = Math.max(
    4,
    Math.floor((height - 19 - 2 - STATUS_H - 3 * PAD - 2 * 22) / 17),
  );
  const userRows = Math.max(3, Math.ceil(rows * 0.58));
  const groupRows = Math.max(2, rows - userRows);
  return (
    <View
      testID="users"
      style={{
        flexGrow: 1,
        backgroundColor: FACE,
        color: BLACK,
        fontFamily: FAMILY,
        fontSize: FONT,
      }}
      onKeyDown={onKeyDown}
    >
      <MenuBar
        menus={menus}
        open={menu}
        setOpen={setMenu}
        onPlace={(name, x) =>
          setMenuX((m) => (m[name] === x ? m : { ...m, [name]: x }))
        }
      />
      <Etched />
      <FormView form={form} style={{ padding: PAD, gap: PAD }}>
        <ListBox
          form={form}
          name="users"
          testID="users-list"
          headers={["Username", "Full Name", "Description"]}
          widths={[
            Math.floor(listW * 0.28),
            Math.floor(listW * 0.42),
            Math.floor(listW * 0.3),
          ]}
          rows={userRows}
          items={[...users]
            .sort((a, b) => a.uid - b.uid)
            .map((u) => ({
              id: u.name,
              icon: pictureOf(u),
              cells: [u.name, u.fullName, describe(u)],
            }))}
          selected={user}
          onSelect={setUser}
          onOpen={properties}
        />
        <ListBox
          form={form}
          name="groups"
          testID="users-groups"
          headers={["Groups", "Members"]}
          widths={[Math.floor(listW * 0.28), Math.floor(listW * 0.72)]}
          rows={groupRows}
          items={groups.map((g) => ({
            id: g.name,
            icon: USERS,
            cells: [g.name, membersOf(g, users).join(", ")],
          }))}
          selected={group}
          onSelect={setGroup}
          onOpen={properties}
        />
      </FormView>
      <View
        style={{
          height: STATUS_H,
          flexDirection: "row",
          alignItems: "center",
          paddingX: PAD,
          gap: 8,
          flexShrink: 0,
        }}
      >
        <View style={{ flexGrow: 1, flexShrink: 1 }}>
          <Text
            testID="users-status"
            numberOfLines={1}
            style={{ fontSize: FONT }}
          >
            {busy !== ""
              ? "Please wait..."
              : admin
                ? me?.uid === 0
                  ? "You are the administrator."
                  : "Unlocked."
                : "You can change your own password. Unlock to change more."}
          </Text>
        </View>
        {admin ? null : (
          <PushButton
            label="Un&lock..."
            onClick={() => setDialog({ kind: "unlock" })}
            testID="users-unlock-button"
          />
        )}
      </View>
      {openMenu !== undefined ? (
        <MenuPopup
          menu={openMenu}
          x={menuX[openMenu.name] ?? 0}
          y={MENU_H}
          onClose={() => setMenu(null)}
          onHelp={() => {}}
        />
      ) : null}
      {dialogs}
    </View>
  );
}

/** Who's in a group: those it names, and those whose own it is. */
const membersOf = (g: Group, users: readonly Account[]): string[] => [
  ...new Set([
    ...users.filter((u) => u.gid === g.gid).map((u) => u.name),
    ...g.members,
  ]),
];

/** In lines a message box has room for. */
function wrap(text: string): string {
  const out: string[] = [];
  let line = "";
  for (const w of text.split(" ")) {
    if (line !== "" && line.length + w.length + 1 > 60) {
      out.push(line);
      line = w;
    } else line = line === "" ? w : `${line} ${w}`;
  }
  return [...out, line].join("\n");
}

// ------------------------------------------------------------ dialogs

type Run = (what: string, f: () => Promise<void>) => Promise<boolean>;

const LABEL_W = 110;
const FIELD_W = 220;

function Row({ label, children }: { label: string; children?: ReactNode }) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
      <View style={{ width: LABEL_W, flexShrink: 0 }}>
        <Mnemonic label={label} />
      </View>
      {children}
    </View>
  );
}

/** A dialog of rows, with its buttons down the right. */
function Sheet({
  title,
  height,
  order,
  onOk,
  onClose,
  okLabel = "OK",
  buttons,
  children,
  testID,
  busy,
}: {
  title: string;
  height: number;
  order: ReturnType<typeof useForm>;
  onOk: () => void;
  onClose: () => void;
  okLabel?: string;
  buttons?: ReactNode;
  children?: ReactNode;
  testID: string;
  busy: boolean;
}) {
  const { FACE, FAMILY, BLACK } = useControlColors();
  const seven = useSeven();
  const ok = (): void => {
    if (!busy) onOk();
  };
  if (seven)
    return (
      <OwnedWindow
        title={title}
        width={LABEL_W + FIELD_W + 6 + 2 * 28}
        height={height + 74}
        onClose={onClose}
        testID={testID}
      >
        <FormView form={order} onEnter={ok} onEscape={onClose}>
          <WizardPage
            title={title}
            style={{ paddingLeft: 28, paddingBottom: 0 }}
            buttons={
              <>
                {buttons}
                <PushButton
                  label={busy ? "Wait..." : okLabel}
                  isDefault
                  disabled={busy}
                  onClick={ok}
                  testID={`${testID}-ok`}
                />
                <PushButton
                  label="Cancel"
                  onClick={onClose}
                  testID={`${testID}-cancel`}
                />
              </>
            }
          >
            <View style={{ gap: 7 }}>{children}</View>
          </WizardPage>
        </FormView>
      </OwnedWindow>
    );
  return (
    <OwnedWindow
      title={title}
      width={LABEL_W + FIELD_W + 6 + 3 * 12 + 84}
      height={height}
      onClose={onClose}
      testID={testID}
    >
      <FormView
        form={order}
        onEnter={ok}
        onEscape={onClose}
        style={{
          flexDirection: "row",
          padding: 12,
          gap: 12,
          backgroundColor: FACE,
          fontFamily: FAMILY,
          color: BLACK,
        }}
      >
        <View style={{ gap: 7, flexGrow: 1 }}>{children}</View>
        <View style={{ gap: 6 }}>
          <PushButton
            label={busy ? "Wait..." : okLabel}
            isDefault
            disabled={busy}
            onClick={ok}
            testID={`${testID}-ok`}
            width={84}
          />
          <PushButton
            label="Cancel"
            onClick={onClose}
            testID={`${testID}-cancel`}
            width={84}
          />
          {buttons}
        </View>
      </FormView>
    </OwnedWindow>
  );
}

/** The shells there are, by /etc/shells, as far as they're there. */
function useShells(now: string): string[] {
  const [shells, setShells] = useState<string[]>([]);
  useEffect(() => {
    let gone = false;
    void (async () => {
      const files = sessionFiles();
      const out: string[] = [];
      try {
        for (const l of (await files.readText("/etc/shells", 1 << 16)).split(
          "\n",
        )) {
          const s = l.trim();
          if (
            s.startsWith("/bin/") &&
            !out.includes(s) &&
            (await files.access(s, 1))
          )
            out.push(s);
        }
      } catch (e) {
        if (!(e instanceof FsError)) throw e;
      }
      if (!gone) setShells(out.length > 0 ? out : ["/bin/bash", "/bin/sh"]);
    })();
    return () => {
      gone = true;
    };
  }, []);
  return now !== "" && !shells.includes(now) ? [now, ...shells] : shells;
}

function Groups({
  form,
  groups,
  on,
  setOn,
  not,
}: {
  form: ReturnType<typeof useForm>;
  groups: readonly Group[];
  on: ReadonlySet<string>;
  setOn: (s: Set<string>) => void;
  not?: string;
}) {
  const [at, setAt] = useState<string | null>(null);
  const items = groups
    .filter((g) => g.name !== not)
    .map((g) => ({ id: g.name, cells: [g.name] }));
  const toggle = (name: string): void => {
    const next = new Set(on);
    if (!next.delete(name)) next.add(name);
    setOn(next);
  };
  return (
    <ListBox
      form={form}
      name="groups"
      testID="users-member-of"
      items={items}
      widths={[FIELD_W - 4]}
      rows={4}
      selected={at}
      onSelect={setAt}
      marks={{ on, toggle }}
    />
  );
}

function NewUser({
  groups,
  run,
  onClose,
}: {
  groups: readonly Group[];
  run: Run;
  onClose: () => void;
}) {
  const { FONT, BLACK } = useControlColors();
  const form = useForm([
    "name",
    "full",
    "password",
    "confirm",
    "home",
    "groups",
  ]);
  const [name, setName] = useState("");
  const [full, setFull] = useState("");
  const [password, setPass] = useState("");
  const [confirm, setConfirm] = useState("");
  const [home, setHome] = useState("");
  const shells = useShells("");
  const [shell, setShell] = useState(-1);
  const bash = Math.max(0, shells.indexOf("/bin/bash"));
  const [on, setOn] = useState<ReadonlySet<string>>(new Set());
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const ok = (): void => {
    const bad = badName(name);
    if (bad !== null) return setError(bad);
    if (password !== confirm)
      return setError("The passwords are not the same.");
    setError("");
    setBusy(true);
    void run(`added ${name}`, () =>
      addUser({
        name,
        fullName: full,
        password,
        home,
        shell: shells[shell < 0 ? bash : shell],
        groups: [...on],
      }),
    ).then((done) => {
      setBusy(false);
      if (done) onClose();
    });
  };
  return (
    <Sheet
      title="New User"
      height={340}
      order={form}
      onOk={ok}
      okLabel="Add"
      onClose={onClose}
      testID="users-newuser"
      busy={busy}
    >
      <Row label="&Username:">
        <TextInput
          form={form}
          name="name"
          value={name}
          onChange={setName}
          width={FIELD_W}
          testID="users-newuser-name"
        />
      </Row>
      <Row label="&Full Name:">
        <TextInput
          form={form}
          name="full"
          value={full}
          onChange={setFull}
          width={FIELD_W}
          testID="users-newuser-full"
        />
      </Row>
      <Row label="&Password:">
        <TextInput
          form={form}
          name="password"
          value={password}
          onChange={setPass}
          width={FIELD_W}
          password
          testID="users-newuser-password"
        />
      </Row>
      <Row label="&Confirm Password:">
        <TextInput
          form={form}
          name="confirm"
          value={confirm}
          onChange={setConfirm}
          width={FIELD_W}
          password
          testID="users-newuser-confirm"
        />
      </Row>
      <Row label="&Home Folder:">
        <TextInput
          form={form}
          name="home"
          value={home}
          onChange={setHome}
          width={FIELD_W}
          placeholder={`/home/${name || "name"}`}
        />
      </Row>
      <Row label="&Shell:">
        <ComboBox
          items={shells}
          value={shell < 0 ? bash : shell}
          onChange={setShell}
          width={FIELD_W}
        />
      </Row>
      <Row label="&Member Of:">
        <Groups form={form} groups={groups} on={on} setOn={setOn} />
      </Row>
      <View style={{ height: 40, width: LABEL_W + FIELD_W + 6 }}>
        <Text
          testID="users-newuser-error"
          style={{ fontSize: FONT, color: error === "" ? BLACK : 0x800000 }}
        >
          {error === ""
            ? "Without a password, anybody can log on as this user."
            : error}
        </Text>
      </View>
    </Sheet>
  );
}

function UserProperties({
  name,
  run,
  onClose,
  onPassword,
}: {
  name: string;
  run: Run;
  onClose: () => void;
  onPassword: () => void;
}) {
  const { FONT } = useControlColors();
  const { users, groups } = useAccounts();
  const a = users.find((u) => u.name === name);
  const form = useForm(["full", "home", "groups"]);
  const [full, setFull] = useState(a?.fullName ?? "");
  const [home, setHome] = useState(a?.home ?? "");
  const shells = useShells(a?.shell ?? "");
  const [shell, setShell] = useState<string>(a?.shell ?? "");
  const [disabled, setDisabled] = useState(a?.password === "disabled");
  const [on, setOn] = useState<ReadonlySet<string>>(new Set(a?.groups ?? []));
  const [busy, setBusy] = useState(false);
  if (a === undefined) return null;
  const own = groups.find((g) => g.gid === a.gid)?.name;
  const ok = (): void => {
    setBusy(true);
    const c = {
      ...(full !== a.fullName ? { fullName: full } : {}),
      ...(home !== a.home ? { home } : {}),
      ...(shell !== a.shell ? { shell } : {}),
      ...(disabled !== (a.password === "disabled") ? { disabled } : {}),
      ...([...on].sort().join() !== [...a.groups].sort().join()
        ? { groups: [...on] }
        : {}),
    };
    if (Object.keys(c).length === 0) return onClose();
    void run(`changed ${name}`, () => changeUser(name, c)).then((done) => {
      setBusy(false);
      if (done) onClose();
    });
  };
  return (
    <Sheet
      title={`Properties of ${name}`}
      height={300}
      order={form}
      onOk={ok}
      onClose={onClose}
      testID="users-props"
      busy={busy}
      buttons={
        <PushButton
          label="Pass&word..."
          onClick={onPassword}
          width={84}
          testID="users-props-password"
        />
      }
    >
      <Row label="Username:">
        <Text
          style={{ fontSize: FONT }}
        >{`${a.name} (user ${a.uid}, group ${own ?? a.gid})`}</Text>
      </Row>
      <Row label="&Full Name:">
        <TextInput
          form={form}
          name="full"
          value={full}
          onChange={setFull}
          width={FIELD_W}
          testID="users-props-full"
        />
      </Row>
      <Row label="&Home Folder:">
        <TextInput
          form={form}
          name="home"
          value={home}
          onChange={setHome}
          width={FIELD_W}
        />
      </Row>
      <Row label="&Shell:">
        <ComboBox
          items={shells}
          value={Math.max(0, shells.indexOf(shell))}
          onChange={(i) => setShell(shells[i])}
          width={FIELD_W}
        />
      </Row>
      <Row label="&Member Of:">
        <Groups form={form} groups={groups} on={on} setOn={setOn} not={own} />
      </Row>
      <Row label="">
        {a.uid === 0 ? (
          <View />
        ) : (
          <CheckBox
            label="Account &Disabled"
            on={disabled}
            onToggle={() => setDisabled(!disabled)}
            testID="users-props-disabled"
          />
        )}
      </Row>
    </Sheet>
  );
}

function Password({
  name,
  ask,
  run,
  onClose,
  onDone,
}: {
  name: string;
  ask: boolean;
  run: Run;
  onClose: () => void;
  onDone: (text: string) => void;
}) {
  const { FONT, BLACK } = useControlColors();
  const has =
    useAccounts.getState().users.find((u) => u.name === name)?.password ===
    "set";
  const old = ask && has;
  const form = useForm(
    old ? ["old", "password", "confirm"] : ["password", "confirm"],
  );
  const [now, setNow] = useState("");
  const [password, setPass] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const ok = (): void => {
    if (password !== confirm)
      return setError("The passwords are not the same.");
    setError("");
    setBusy(true);
    void (async () => {
      if (ask) {
        const why = await authenticate(name, old ? now : "");
        if (why !== null) {
          setError(why);
          return setBusy(false);
        }
      }
      const done = await run(
        password === ""
          ? `took the password of ${name} away`
          : `set the password of ${name}`,
        () => setPassword(name, password),
      );
      setBusy(false);
      if (!done) return;
      onClose();
      onDone(
        password === ""
          ? `${name} has no password now.`
          : `The password of ${name} has been changed.`,
      );
    })();
  };
  return (
    <Sheet
      title={`Password of ${name}`}
      height={old ? 160 : 132}
      order={form}
      onOk={ok}
      onClose={onClose}
      testID="users-password-dialog"
      busy={busy}
    >
      {old ? (
        <Row label="&Old Password:">
          <TextInput
            form={form}
            name="old"
            value={now}
            onChange={setNow}
            width={FIELD_W}
            password
            testID="users-password-old"
          />
        </Row>
      ) : null}
      <Row label="&New Password:">
        <TextInput
          form={form}
          name="password"
          value={password}
          onChange={setPass}
          width={FIELD_W}
          password
          testID="users-password-new"
        />
      </Row>
      <Row label="&Confirm Password:">
        <TextInput
          form={form}
          name="confirm"
          value={confirm}
          onChange={setConfirm}
          width={FIELD_W}
          password
          testID="users-password-confirm"
        />
      </Row>
      <View style={{ height: 40, width: LABEL_W + FIELD_W + 6 }}>
        <Text
          testID="users-password-error"
          style={{ fontSize: FONT, color: error === "" ? BLACK : 0x800000 }}
        >
          {busy
            ? "Please wait..."
            : error === ""
              ? "Leave both empty for no password: anybody can log on then."
              : error}
        </Text>
      </View>
    </Sheet>
  );
}

function Rename({
  name,
  group,
  run,
  onClose,
  onDone,
}: {
  name: string;
  group: boolean;
  run: Run;
  onClose: () => void;
  onDone: (n: string) => void;
}) {
  const { FONT } = useControlColors();
  const form = useForm(["name"]);
  const [to, setTo] = useState(name);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const ok = (): void => {
    if (to === name) return onClose();
    const bad = badName(to);
    if (bad !== null) return setError(bad);
    setBusy(true);
    void run(`renamed ${name} to ${to}`, () =>
      group
        ? changeGroup(name, { newName: to })
        : changeUser(name, { newName: to }),
    ).then((done) => {
      setBusy(false);
      if (!done) return;
      onDone(to);
      onClose();
    });
  };
  return (
    <Sheet
      title={`Rename ${name}`}
      height={100}
      order={form}
      onOk={ok}
      onClose={onClose}
      testID="users-rename-dialog"
      busy={busy}
    >
      <Row label="&Change To:">
        <TextInput
          form={form}
          name="name"
          value={to}
          onChange={setTo}
          width={FIELD_W}
          testID="users-rename-to"
        />
      </Row>
      <View style={{ height: 40, width: LABEL_W + FIELD_W + 6 }}>
        <Text style={{ fontSize: FONT, color: 0x800000 }}>{error}</Text>
      </View>
    </Sheet>
  );
}

function GroupDialog({
  group,
  users,
  run,
  onClose,
}: {
  group: Group | null;
  users: readonly Account[];
  run: Run;
  onClose: () => void;
}) {
  const { FONT, BLACK } = useControlColors();
  const form = useForm(group === null ? ["name", "members"] : ["members"]);
  const [name, setName] = useState(group?.name ?? "");
  const [on, setOn] = useState<ReadonlySet<string>>(
    new Set(group?.members ?? []),
  );
  const [at, setAt] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const toggle = (n: string): void => {
    const next = new Set(on);
    if (!next.delete(n)) next.add(n);
    setOn(next);
  };
  const ok = (): void => {
    const bad = group === null ? badName(name) : null;
    if (bad !== null) return setError(bad);
    setBusy(true);
    const f = (): Promise<void> =>
      group === null
        ? addGroup(name, [...on])
        : changeGroup(group.name, { members: [...on] });
    void run(
      group === null ? `added the group ${name}` : `changed the group ${name}`,
      f,
    ).then((done) => {
      setBusy(false);
      if (done) onClose();
    });
  };
  const own =
    group === null
      ? []
      : users.filter((u) => u.gid === group.gid).map((u) => u.name);
  return (
    <Sheet
      title={group === null ? "New Group" : `Properties of ${group.name}`}
      height={210}
      order={form}
      onOk={ok}
      onClose={onClose}
      testID="users-group"
      busy={busy}
    >
      <Row label="&Group Name:">
        {group === null ? (
          <TextInput
            form={form}
            name="name"
            value={name}
            onChange={setName}
            width={FIELD_W}
            testID="users-group-name"
          />
        ) : (
          <Text
            style={{ fontSize: FONT }}
          >{`${group.name} (${group.gid})`}</Text>
        )}
      </Row>
      <Row label="&Members:">
        <ListBox
          form={form}
          name="members"
          testID="users-group-members"
          items={users
            .filter((u) => !own.includes(u.name))
            .map((u) => ({ id: u.name, cells: [u.name] }))}
          widths={[FIELD_W - 4]}
          rows={5}
          selected={at}
          onSelect={setAt}
          marks={{ on, toggle }}
        />
      </Row>
      <View style={{ height: 40, width: LABEL_W + FIELD_W + 6 }}>
        <Text
          style={{ fontSize: FONT, color: error === "" ? BLACK : 0x800000 }}
        >
          {error !== ""
            ? error
            : own.length > 0
              ? `It's the own group of ${own.join(", ")}.`
              : ""}
        </Text>
      </View>
    </Sheet>
  );
}

function Delete({
  name,
  run,
  onClose,
}: {
  name: string;
  run: Run;
  onClose: () => void;
}) {
  const { FONT } = useControlColors();
  const form = useForm(["ok"]);
  const [home, setHome] = useState(true);
  const [busy, setBusy] = useState(false);
  const a = useAccounts.getState().users.find((u) => u.name === name);
  const ok = (): void => {
    setBusy(true);
    void run(`deleted ${name}`, () => {
      if (name === currentUser()?.name)
        throw new AccountError(
          "You can't delete the account you are logged on with.",
        );
      return removeUser(name, home);
    }).then(() => onClose());
  };
  return (
    <Sheet
      title={`Delete ${name}`}
      height={110}
      order={form}
      onOk={ok}
      okLabel="Delete"
      onClose={onClose}
      testID="users-delete-dialog"
      busy={busy}
    >
      <View style={{ flexDirection: "row", gap: 12 }}>
        <AppIcon icon={KEYS} size={32} />
        <View
          style={{ width: LABEL_W + FIELD_W - 46, gap: 8 }}
          onKeyDown={() => {}}
        >
          <Text
            style={{ fontSize: FONT }}
          >{`${name} won't be able to log on any more, and another user of that name wouldn't have what ${name} had.`}</Text>
          <CheckBox
            label={`Delete the home &folder too (${a?.home ?? ""})`}
            on={home}
            onToggle={() => setHome(!home)}
            testID="users-delete-home"
          />
        </View>
      </View>
    </Sheet>
  );
}
