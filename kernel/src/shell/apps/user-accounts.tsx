// Users in the aero look: Windows 7's User Accounts, a page of the Control
// Panel. The accounts are tiles; one that's clicked has a page of what can be
// changed about it, and so have the groups. The dialogs that do it, and who
// may, are ./users.tsx's.
import { useState } from "react";
import type { ReactNode } from "react";
import type { Account, Group } from "@/accounts";
import { Text, View } from "@/react-fb";
import { SEVEN_TEXT } from "@/shell/aero/controls";
import {
  PageBar,
  PageLink,
  PageText,
  PageTitle,
  usePages,
} from "@/shell/aero/controls-pages";
import { HOT } from "@/shell/aero/glass";
import { UserTile } from "@/shell/aero/user-tile";
import { USERS } from "@/shell/art";
import type { Art } from "@/shell/art";
import { pictureOf } from "@/shell/logon";
import { AppIcon, ScrollView } from "@/shell/ui";
import { useWM } from "@/shell/wm";
import type { DialogKind } from "./users";

const PAGES = ["home", "account", "groups", "group"] as const;

/** Whom somebody logs on as: the others are the system's own. */
const isPerson = (a: Account): boolean =>
  a.uid === 0 || (a.uid >= 1000 && a.uid < 60000);
const kindOf = (a: Account): string =>
  a.uid === 0
    ? "Administrator"
    : isPerson(a)
      ? "Standard user"
      : "System account";
const passwordOf = (a: Account): string =>
  a.password === "disabled"
    ? "Account is off"
    : a.password === "none"
      ? "No password"
      : "Password protected";

/** An account's or a group's picture and name, and what it is. */
function Who({
  icon,
  name,
  facts,
}: {
  icon: Art;
  name: string;
  facts: string[];
}) {
  return (
    <View style={{ flexDirection: "row", gap: 14, alignItems: "center" }}>
      <UserTile icon={icon} size={60} />
      <View style={{ width: 160 }}>
        <Text numberOfLines={1} style={{ ...SEVEN_TEXT, fontSize: 15 }}>
          {name}
        </Text>
        {facts.map((f) => (
          <PageText key={f} lines={1}>
            {f}
          </PageText>
        ))}
      </View>
    </View>
  );
}
function WhoTile({
  onClick,
  testID,
  ...who
}: {
  icon: Art;
  name: string;
  facts: string[];
  onClick: () => void;
  testID: string;
}) {
  const [hover, setHover] = useState(false);
  return (
    <View
      testID={testID}
      style={{
        width: 250,
        height: 77,
        justifyContent: "center",
        paddingLeft: 12,
        borderWidth: 1,
        borderRadius: 2,
        borderColor: 0xb8d6fb,
        borderAlpha: hover ? 255 : 0,
        ...(hover ? { gradient: HOT.gradient } : {}),
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onClick={onClick}
    >
      <Who {...who} />
    </View>
  );
}

/** A link that takes the administrator, with Windows' shield before it while whoever asks isn't. */
function Task({
  label,
  onClick,
  shield,
  testID,
}: {
  label: string;
  onClick: () => void;
  shield: boolean;
  testID: string;
}) {
  return (
    <View
      style={{
        height: 22,
        flexDirection: "row",
        alignItems: "center",
        gap: 4,
      }}
    >
      {shield ? <AppIcon icon="aero_shield" size={16} /> : null}
      <PageLink onClick={onClick} testID={testID}>
        {label}
      </PageLink>
    </View>
  );
}

function Sheet({ title, children }: { title: string; children: ReactNode }) {
  return (
    <View style={{ width: 580, marginLeft: 115, paddingTop: 19 }}>
      <PageTitle>{title}</PageTitle>
      <View style={{ height: 12 }} />
      {children}
    </View>
  );
}
function Box({ children }: { children: ReactNode }) {
  return (
    <View
      style={{
        height: 282,
        borderWidth: 1,
        borderColor: 0xcdcdcd,
        flexShrink: 0,
      }}
    >
      <ScrollView>
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            columnGap: 32,
            rowGap: 12,
            paddingX: 8,
            paddingY: 10,
          }}
        >
          {children}
        </View>
      </ScrollView>
    </View>
  );
}

export function UserAccounts({
  width,
  users,
  groups,
  me,
  admin,
  busy,
  ask,
  removeGroup,
  members,
}: {
  width: number;
  users: readonly Account[];
  groups: readonly Group[];
  me: string | null;
  /** Whoever is there may change everything. */
  admin: boolean;
  busy: boolean;
  /** Opens a dialog, or the one that asks for the administrator's password first. */
  ask: (d: DialogKind) => void;
  removeGroup: (name: string) => void;
  members: (g: Group) => string[];
}) {
  const wm = useWM();
  const { page, go, back, forward } = usePages("users", PAGES);
  const [who, setWho] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const account = users.find((u) => u.name === who);
  const group = groups.find((g) => g.name === who);
  const others = users.filter((u) => !isPerson(u));
  const shield = !admin;
  // (One that was renamed or deleted isn't there any more: back to them all.)
  const shown =
    page === "account" && account === undefined
      ? "home"
      : page === "group" && group === undefined
        ? "groups"
        : page;
  const names = {
    home: "Manage Accounts",
    account: "Change an Account",
    groups: "Manage Groups",
    group: "Change a Group",
  };
  return (
    <>
      <PageBar
        width={width}
        icon={USERS}
        crumbs={[
          { label: "Control Panel", go: () => wm.open("settings") },
          { label: "User Accounts", go: () => go("home") },
          { label: names[shown], go: () => {} },
        ]}
        back={back}
        forward={forward}
        testID="users"
      />
      <View style={{ flexGrow: 1, flexShrink: 1, backgroundColor: 0xffffff }}>
        {shown === "home" ? (
          <Sheet title="Choose the account you would like to change">
            <Box>
              {[...users]
                .filter((u) => all || isPerson(u))
                .sort((a, b) => a.uid - b.uid)
                .map((u) => (
                  <WhoTile
                    key={u.name}
                    icon={pictureOf(u)}
                    name={u.fullName === "" ? u.name : u.fullName}
                    facts={[
                      // (By a full name, the name they log on with.)
                      u.fullName === ""
                        ? kindOf(u)
                        : `${u.name}, ${kindOf(u).toLowerCase()}`,
                      passwordOf(u),
                    ]}
                    onClick={() => {
                      setWho(u.name);
                      go("account");
                    }}
                    testID={`users-account-${u.name}`}
                  />
                ))}
            </Box>
            <View style={{ height: 4 }} />
            <Task
              label="Create a new account"
              shield={shield}
              onClick={() => ask({ kind: "new-user" })}
              testID="users-new"
            />
            {others.length === 0 ? null : (
              <Task
                label={
                  all
                    ? "Hide the system's accounts"
                    : "Show the system's accounts"
                }
                shield={false}
                onClick={() => setAll(!all)}
                testID="users-all"
              />
            )}
            <View style={{ height: 14 }} />
            <PageText style={{ fontWeight: "bold" }}>
              Additional things you can do
            </PageText>
            <View style={{ height: 3 }} />
            <Task
              label="Manage groups"
              shield={false}
              onClick={() => go("groups")}
              testID="users-to-groups"
            />
            {admin ? null : (
              <Task
                label="Unlock, to change more than your own password"
                shield
                onClick={() => ask({ kind: "unlock" })}
                testID="users-unlock-button"
              />
            )}
          </Sheet>
        ) : shown === "account" && account !== undefined ? (
          <Sheet title={`Make changes to ${account.name}'s account`}>
            <View style={{ flexDirection: "row", alignItems: "start" }}>
              <View style={{ width: 300, gap: 4, paddingTop: 4 }}>
                <Task
                  label="Change the account name"
                  shield={shield}
                  onClick={() =>
                    ask({ kind: "rename", name: account.name, group: false })
                  }
                  testID="users-rename"
                />
                <Task
                  label={
                    account.password === "none"
                      ? "Create a password"
                      : "Change the password"
                  }
                  shield={shield && account.name !== me}
                  onClick={() => ask({ kind: "password", name: account.name })}
                  testID="users-password"
                />
                <Task
                  label="Change its full name, home folder, shell and groups"
                  shield={shield}
                  onClick={() => ask({ kind: "user", name: account.name })}
                  testID="users-properties"
                />
                {account.uid === 0 ? null : (
                  <Task
                    label="Delete the account"
                    shield={shield}
                    onClick={() => ask({ kind: "delete", name: account.name })}
                    testID="users-delete"
                  />
                )}
                <View style={{ height: 14 }} />
                <Task
                  label="Manage another account"
                  shield={false}
                  onClick={() => go("home")}
                  testID="users-another"
                />
              </View>
              <Who
                icon={pictureOf(account)}
                name={account.fullName === "" ? account.name : account.fullName}
                facts={[kindOf(account), passwordOf(account)]}
              />
            </View>
          </Sheet>
        ) : shown === "groups" ? (
          <Sheet title="Choose the group you would like to change">
            <Box>
              {groups.map((g) => (
                <WhoTile
                  key={g.name}
                  icon={USERS}
                  name={g.name}
                  facts={[members(g).join(", ") || "No members"]}
                  onClick={() => {
                    setWho(g.name);
                    go("group");
                  }}
                  testID={`users-group-${g.name}`}
                />
              ))}
            </Box>
            <View style={{ height: 4 }} />
            <Task
              label="Create a new group"
              shield={shield}
              onClick={() => ask({ kind: "new-group" })}
              testID="users-new-group"
            />
          </Sheet>
        ) : group === undefined ? null : (
          <Sheet title={`Make changes to the group ${group.name}`}>
            <View style={{ flexDirection: "row", alignItems: "start" }}>
              <View style={{ width: 300, gap: 4, paddingTop: 4 }}>
                <Task
                  label="Change its members"
                  shield={shield}
                  onClick={() => ask({ kind: "group", name: group.name })}
                  testID="users-group-members"
                />
                <Task
                  label="Change the group name"
                  shield={shield}
                  onClick={() =>
                    ask({ kind: "rename", name: group.name, group: true })
                  }
                  testID="users-group-rename"
                />
                <Task
                  label="Delete the group"
                  shield={shield}
                  onClick={() => removeGroup(group.name)}
                  testID="users-group-delete"
                />
              </View>
              <Who
                icon={USERS}
                name={group.name}
                facts={[members(group).join(", ") || "No members"]}
              />
            </View>
          </Sheet>
        )}
        {busy ? (
          <View style={{ position: "absolute", left: 115, bottom: 10 }}>
            <PageText gray testID="users-status">
              Please wait...
            </PageText>
          </View>
        ) : null}
      </View>
    </>
  );
}
