// mIRC's dialogs: Options (its categories as a tree: Connect and its
// servers, Options, Identd, Perform, IRC, Logging), the server editor, the
// Channels Folder, List Channels, the scripts editor, Notify, the URL list,
// a channel's modes, the prompts identifiers ask with, and About.
import { useState } from "react";
import type { ReactNode } from "react";
import { Text, View } from "@/react-fb";
import type { Style } from "@/react-fb";
import { ARCH_NAME } from "@/archname";
import {
  BLACK,
  CheckBox,
  Dialog,
  FACE,
  FONT,
  Mnemonic,
  NAVY,
  Pixels,
  PushButton,
  Radio,
  ScrollBar,
  SHADOW,
  TabControl,
  TextField,
  WHITE,
} from "@/shell/apps/paint/widgets";
import { MIRC_ICON } from "./art";
import { modeString } from "./client";
import type { Win } from "./client";
import { MultiLine } from "./editor";
import { POPUP_KINDS } from "./settings";
import type { PopupKind, Server, Settings } from "./settings";

const NONE = { w: 0, h: 0 };
const abs = (left: number, top: number, extra?: Style): Style => ({
  position: "absolute",
  left,
  top,
  ...extra,
});
const Label = ({ at, text }: { at: [number, number]; text: string }) => (
  <View style={abs(at[0], at[1])}>
    <Mnemonic label={text} />
  </View>
);

// ---- a list box

const ROW = 16;
export function ListView({
  items,
  selected,
  onSelect,
  onOpen,
  width,
  height,
  testID,
}: {
  items: string[];
  selected: number;
  onSelect: (i: number) => void;
  onOpen?: (i: number) => void;
  width: number;
  height: number;
  testID?: string;
}) {
  const [top, setTop] = useState(0);
  const visible = Math.max(1, Math.floor((height - 4) / ROW));
  const max = Math.max(0, items.length - visible);
  const t = Math.min(top, max);
  const scrolls = items.length > visible;
  return (
    <View
      testID={testID}
      style={{
        width,
        height,
        flexShrink: 0,
        flexDirection: "row",
        bevel: "sunken",
        backgroundColor: WHITE,
      }}
      onKeyDown={(e) => {
        const d = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
        if (d === 0 || items.length === 0) return;
        e.stopPropagation();
        const n = Math.max(0, Math.min(items.length - 1, selected + d));
        onSelect(n);
        if (n < t) setTop(n);
        else if (n >= t + visible) setTop(n - visible + 1);
      }}
    >
      <View
        style={{ flexGrow: 1, flexShrink: 1 }}
        onMouseDown={(e) => {
          const i = t + Math.floor(e.localY / ROW);
          if (i < items.length) onSelect(i);
        }}
        onDoubleClick={(e) => {
          const i = t + Math.floor(e.localY / ROW);
          if (i < items.length && onOpen) onOpen(i);
        }}
        onWheel={(e) =>
          setTop(Math.max(0, Math.min(max, t + (e.deltaY > 0 ? 3 : -3))))
        }
      >
        {items.slice(t, t + visible).map((s, i) => (
          <View
            key={t + i}
            style={{
              height: ROW,
              paddingLeft: 2,
              justifyContent: "center",
              backgroundColor: t + i === selected ? NAVY : WHITE,
            }}
          >
            <Text
              numberOfLines={1}
              style={{
                fontSize: FONT,
                color: t + i === selected ? WHITE : BLACK,
              }}
            >
              {s}
            </Text>
          </View>
        ))}
      </View>
      {scrolls ? (
        <ScrollBar
          vertical
          length={height - 4}
          view={visible}
          content={items.length}
          pos={t}
          line={1}
          onScroll={setTop}
        />
      ) : null}
    </View>
  );
}

// ---- a drop-down list (its list opens over what's below it: put it last)

function ComboField({
  text,
  width,
  onPress,
}: {
  text: string;
  width: number;
  onPress: () => void;
}) {
  return (
    <View
      style={{
        width,
        height: 21,
        flexDirection: "row",
        bevel: "sunken",
        backgroundColor: WHITE,
      }}
      onMouseDown={(e) => (e.stopPropagation(), onPress())}
    >
      <View
        style={{
          flexGrow: 1,
          flexShrink: 1,
          paddingLeft: 2,
          justifyContent: "center",
        }}
      >
        <Text numberOfLines={1} style={{ fontSize: FONT, color: BLACK }}>
          {text}
        </Text>
      </View>
      <View
        style={{
          width: 16,
          height: 17,
          backgroundColor: FACE,
          bevel: "window",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <View style={{ width: 7, height: 4 }}>
          {[0, 1, 2, 3].map((i) => (
            <View
              key={i}
              style={{
                position: "absolute",
                left: i,
                top: i,
                width: 7 - 2 * i,
                height: 1,
                backgroundColor: BLACK,
              }}
            />
          ))}
        </View>
      </View>
    </View>
  );
}
function ComboList({
  items,
  selected,
  width,
  onPick,
}: {
  items: string[];
  selected: number;
  width: number;
  onPick: (i: number) => void;
}) {
  const [hover, setHover] = useState(selected);
  const shown = Math.min(items.length, 10);
  const [top, setTop] = useState(
    Math.max(0, Math.min(selected, items.length - shown)),
  );
  return (
    <View
      style={{
        width,
        height: shown * ROW + 2,
        flexDirection: "row",
        borderWidth: 1,
        borderColor: BLACK,
        backgroundColor: WHITE,
      }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <View
        style={{ flexGrow: 1, flexShrink: 1 }}
        onWheel={(e) =>
          setTop(
            Math.max(
              0,
              Math.min(items.length - shown, top + (e.deltaY > 0 ? 3 : -3)),
            ),
          )
        }
      >
        {items.slice(top, top + shown).map((s, i) => (
          <View
            key={top + i}
            style={{
              height: ROW,
              paddingLeft: 2,
              justifyContent: "center",
              backgroundColor: top + i === hover ? NAVY : WHITE,
            }}
            onMouseEnter={() => setHover(top + i)}
            onMouseUp={() => onPick(top + i)}
          >
            <Text
              numberOfLines={1}
              style={{
                fontSize: FONT,
                color: top + i === hover ? WHITE : BLACK,
              }}
            >
              {s}
            </Text>
          </View>
        ))}
      </View>
      {items.length > shown ? (
        <ScrollBar
          vertical
          length={shown * ROW}
          view={shown}
          content={items.length}
          pos={top}
          line={1}
          onScroll={setTop}
        />
      ) : null}
    </View>
  );
}

// ---- prompts

export function PromptDialog({
  title,
  text,
  onDone,
}: {
  title: string;
  text: string;
  onDone: (v: string | null) => void;
}) {
  const [v, setV] = useState("");
  return (
    <Dialog
      title={title}
      area={NONE}
      width={330}
      height={118}
      onClose={() => onDone(null)}
      onEnter={() => onDone(v)}
      testID="mirc-prompt"
    >
      <Text style={{ fontSize: FONT }}>{text}</Text>
      <View style={{ height: 6 }} />
      <TextField
        value={v}
        onChange={setV}
        width={304}
        autoFocus
        testID="mirc-prompt-field"
      />
      <View style={{ flexGrow: 1 }} />
      <View style={{ flexDirection: "row", justifyContent: "end", gap: 6 }}>
        <PushButton
          label="OK"
          isDefault
          onClick={() => onDone(v)}
          testID="mirc-prompt-ok"
        />
        <PushButton label="Cancel" onClick={() => onDone(null)} />
      </View>
    </Dialog>
  );
}

// ---- About

export function AboutDialog({ onClose }: { onClose: () => void }) {
  return (
    <Dialog
      title="About mIRC"
      area={NONE}
      width={360}
      height={236}
      onClose={onClose}
      onEnter={onClose}
      testID="mirc-about"
    >
      <View style={{ flexDirection: "row", gap: 14 }}>
        <Pixels img={MIRC_ICON} />
        <View style={{ gap: 2, flexShrink: 1 }}>
          <Text style={{ fontSize: 24, fontWeight: "bold", color: NAVY }}>
            mIRC
          </Text>
          <Text style={{ fontSize: FONT }}>
            mIRC32 v5.91, as TypeScriptOS has it
          </Text>
        </View>
      </View>
      <View style={{ height: 10 }} />
      <View style={{ gap: 3 }}>
        <Text style={{ fontSize: FONT }}>
          An Internet Relay Chat client, after Khaled Mardam-Bey's
        </Text>
        <Text style={{ fontSize: FONT }}>
          mIRC for Windows 95: its windows, menus, toolbar,
        </Text>
        <Text style={{ fontSize: FONT }}>
          switchbar, colors, commands, aliases, popups and remote.
        </Text>
        <Text style={{ fontSize: FONT }}>
          Written in TypeScript, compiled ahead of time to {ARCH_NAME}.
        </Text>
      </View>
      <View style={{ flexGrow: 1 }} />
      <View style={{ alignItems: "center" }}>
        <PushButton
          label="OK"
          isDefault
          onClick={onClose}
          testID="mirc-about-ok"
        />
      </View>
    </Dialog>
  );
}

// ---- Options

type Category =
  "Connect" | "Options" | "Identd" | "Perform" | "IRC" | "Logging";
const TREE: { name: Category; depth: number; parent: boolean }[] = [
  { name: "Connect", depth: 0, parent: true },
  { name: "Options", depth: 1, parent: false },
  { name: "Identd", depth: 1, parent: false },
  { name: "Perform", depth: 1, parent: false },
  { name: "IRC", depth: 0, parent: true },
  { name: "Logging", depth: 1, parent: false },
];

function Tree({
  selected,
  onSelect,
}: {
  selected: Category;
  onSelect: (c: Category) => void;
}) {
  return (
    <View
      style={{
        width: 118,
        height: 254,
        bevel: "sunken",
        backgroundColor: WHITE,
        paddingTop: 3,
      }}
    >
      {TREE.map((t, i) => {
        const on = t.name === selected;
        const x = 4 + t.depth * 16;
        return (
          <View
            key={t.name}
            style={{ height: 18, flexDirection: "row", alignItems: "center" }}
            onMouseDown={(e) => (e.stopPropagation(), onSelect(t.name))}
          >
            {/* The tree's dotted lines, and a parent's [-] box. */}
            {t.depth > 0 ? (
              <View
                style={{
                  position: "absolute",
                  left: 8,
                  top: 0,
                  width: 1,
                  height: TREE[i + 1]?.depth === 1 ? 18 : 9,
                  dither: [SHADOW, WHITE],
                }}
              />
            ) : null}
            {t.depth > 0 ? (
              <View
                style={{
                  position: "absolute",
                  left: 9,
                  top: 9,
                  width: 9,
                  height: 1,
                  dither: [SHADOW, WHITE],
                }}
              />
            ) : null}
            {t.parent ? (
              <View
                style={{
                  position: "absolute",
                  left: 4,
                  top: 5,
                  width: 9,
                  height: 9,
                  borderWidth: 1,
                  borderColor: SHADOW,
                  backgroundColor: WHITE,
                }}
              >
                <View
                  style={{
                    position: "absolute",
                    left: 1,
                    top: 3,
                    width: 5,
                    height: 1,
                    backgroundColor: BLACK,
                  }}
                />
              </View>
            ) : null}
            <View
              style={{
                marginLeft: x + 14,
                paddingX: 2,
                height: 16,
                justifyContent: "center",
                backgroundColor: on ? NAVY : WHITE,
              }}
            >
              <Text style={{ fontSize: FONT, color: on ? WHITE : BLACK }}>
                {t.name}
              </Text>
            </View>
          </View>
        );
      })}
    </View>
  );
}

export function OptionsDialog({
  settings,
  connected,
  localIp,
  onOk,
  onCancel,
}: {
  settings: Settings;
  connected: boolean;
  localIp: string;
  onOk: (s: Settings, connect: boolean) => void;
  onCancel: () => void;
}) {
  const [s, setS] = useState<Settings>(() => ({
    ...settings,
    servers: settings.servers.map((x) => ({ ...x })),
    performLines: [...settings.performLines],
  }));
  const [cat, setCat] = useState<Category>("Connect");
  const [combo, setCombo] = useState(false);
  const [server, setServer] = useState<{ index: number; s: Server } | null>(
    null,
  );
  const [problem, setProblem] = useState<string | null>(null);
  const put = (p: Partial<Settings>) => setS({ ...s, ...p });
  const field = (
    y: number,
    label: string,
    key: "name" | "email" | "nick" | "anick",
    id: string,
  ) => (
    <>
      <Label at={[0, y + 3]} text={label} />
      <View style={abs(100, y)}>
        <TextField
          value={s[key]}
          onChange={(v) => put({ [key]: v } as Partial<Settings>)}
          width={200}
          testID={`mirc-opt-${id}`}
        />
      </View>
    </>
  );
  const ready = (): boolean => {
    const missing =
      s.name.trim() === ""
        ? "Full Name"
        : s.email.trim() === ""
          ? "E-mail Address"
          : s.nick.trim() === ""
            ? "Nickname"
            : null;
    if (missing !== null) {
      setCat("Connect");
      setProblem(`Please enter your ${missing}`);
      return false;
    }
    return true;
  };
  const ok = (connect: boolean) => {
    if (connect && !ready()) return;
    onOk(
      {
        ...s,
        nick: s.nick.trim().split(" ")[0],
        anick: s.anick.trim().split(" ")[0],
        firstRun: false,
      },
      connect,
    );
  };
  const cur = s.servers[s.server];
  let page: ReactNode = null;
  if (cat === "Connect")
    page = (
      <>
        <Label at={[0, 0]} text="IRC &Server:" />
        <View style={abs(0, 16)}>
          <ComboField
            text={cur === undefined ? "" : cur.desc}
            width={300}
            onPress={() => setCombo(!combo)}
          />
        </View>
        <View style={abs(0, 44, { flexDirection: "row", gap: 6 })}>
          <PushButton
            label="&Add"
            width={52}
            onClick={() =>
              setServer({
                index: -1,
                s: { desc: "", host: "", ports: "6667", group: "" },
              })
            }
          />
          <PushButton
            label="&Edit"
            width={52}
            disabled={cur === undefined}
            onClick={() => cur && setServer({ index: s.server, s: { ...cur } })}
          />
          <PushButton
            label="&Delete"
            width={52}
            disabled={cur === undefined}
            onClick={() => {
              const servers = s.servers.filter((_, i) => i !== s.server);
              put({
                servers,
                server: Math.max(0, Math.min(s.server, servers.length - 1)),
              });
            }}
          />
          <PushButton
            label="S&ort"
            width={52}
            onClick={() => {
              const chosen = cur;
              const servers = [...s.servers].sort((a, b) =>
                a.desc.toLowerCase() < b.desc.toLowerCase()
                  ? -1
                  : a.desc.toLowerCase() > b.desc.toLowerCase()
                    ? 1
                    : 0,
              );
              put({
                servers,
                server: chosen === undefined ? 0 : servers.indexOf(chosen),
              });
            }}
          />
        </View>
        {field(82, "&Full Name:", "name", "name")}
        {field(108, "E-&mail Address:", "email", "email")}
        {field(134, "&Nickname:", "nick", "nick")}
        {field(160, "Al&ternative:", "anick", "anick")}
        <View style={abs(0, 196)}>
          <CheckBox
            label="&Invisible mode"
            on={s.invisible}
            onToggle={() => put({ invisible: !s.invisible })}
          />
        </View>
        <View style={abs(150, 192)}>
          <PushButton
            label="&Connect to IRC Server"
            width={150}
            onClick={() => ok(true)}
            testID="mirc-opt-connect"
          />
        </View>
        {combo ? (
          <View style={abs(0, 37)}>
            <ComboList
              items={s.servers.map((x) => x.desc)}
              selected={s.server}
              width={300}
              onPick={(i) => {
                put({ server: i });
                setCombo(false);
              }}
            />
          </View>
        ) : null}
      </>
    );
  else if (cat === "Options")
    page = (
      <>
        <View style={abs(0, 0)}>
          <CheckBox
            label="&Connect on startup"
            on={s.connectOnStartup}
            onToggle={() => put({ connectOnStartup: !s.connectOnStartup })}
          />
        </View>
        <View style={abs(0, 22)}>
          <CheckBox
            label="&Reconnect on disconnection"
            on={s.reconnect}
            onToggle={() => put({ reconnect: !s.reconnect })}
          />
        </View>
        <View style={abs(0, 44)}>
          <CheckBox
            label="Re&try connection:"
            on={s.retry}
            onToggle={() => put({ retry: !s.retry })}
          />
        </View>
        <View style={abs(126, 43)}>
          <TextField
            value={String(s.retries)}
            onChange={(v) =>
              put({ retries: Math.min(999, Number(v.replace(/\D/g, "")) || 0) })
            }
            width={36}
          />
        </View>
        <Label at={[168, 46]} text="times, delay" />
        <View style={abs(234, 43)}>
          <TextField
            value={String(s.retryDelay)}
            onChange={(v) =>
              put({
                retryDelay: Math.min(999, Number(v.replace(/\D/g, "")) || 0),
              })
            }
            width={36}
          />
        </View>
        <Label at={[274, 46]} text="secs" />
        <Label at={[0, 84]} text="&Quit message:" />
        <View style={abs(0, 100)}>
          <TextField
            value={s.quitMessage}
            onChange={(v) => put({ quitMessage: v })}
            width={300}
          />
        </View>
        <Label at={[0, 136]} text="&Local Info:" />
        <Text
          style={{ ...abs(16, 154), fontSize: FONT }}
        >{`IP Address: ${localIp}`}</Text>
      </>
    );
  else if (cat === "Identd")
    page = (
      <>
        <View style={abs(0, 0)}>
          <CheckBox
            label="&Enable Identd server"
            on={s.identd}
            onToggle={() => put({ identd: !s.identd })}
          />
        </View>
        <Label at={[0, 31]} text="&User ID:" />
        <View style={abs(70, 28)}>
          <TextField
            value={s.identUser}
            onChange={(v) => put({ identUser: v.replace(/\s/g, "") })}
            width={140}
          />
        </View>
        <Label at={[0, 57]} text="&System:" />
        <View style={abs(70, 54)}>
          <TextField
            value={s.identSystem}
            onChange={(v) => put({ identSystem: v.replace(/\s/g, "") })}
            width={140}
          />
        </View>
        <Label at={[0, 83]} text="Port: 113" />
        <Text style={{ ...abs(0, 112), fontSize: FONT }}>
          Some servers ask who you are on port 113
        </Text>
        <Text style={{ ...abs(0, 127), fontSize: FONT }}>
          when you connect; this answers them.
        </Text>
      </>
    );
  else if (cat === "Perform")
    page = (
      <>
        <View style={abs(0, 0)}>
          <CheckBox
            label="&On connect, perform these commands:"
            on={s.perform}
            onToggle={() => put({ perform: !s.perform })}
          />
        </View>
        <View style={abs(0, 24)}>
          <MultiLine
            value={s.performLines.join("\n")}
            onChange={(v) => put({ performLines: v.split("\n") })}
            width={300}
            height={200}
          />
        </View>
      </>
    );
  else if (cat === "IRC") {
    const box = (y: number, label: string, key: keyof Settings) => (
      <View style={abs(0, y)}>
        <CheckBox
          label={label}
          on={s[key] === true}
          onToggle={() => put({ [key]: !s[key] } as Partial<Settings>)}
        />
      </View>
    );
    page = (
      <>
        {box(0, "&Rejoin channel when kicked", "rejoinOnKick")}
        {box(22, "Auto-&join channel on invite", "joinOnInvite")}
        {box(44, "&Whois on query", "whoisOnQuery")}
        {box(66, "&Beep on query", "beepOnQuery")}
        {box(88, "&Timestamp events", "timestamp")}
        {box(110, "Whois results in &active window", "whoisInActive")}
        {box(132, "&Catch URLs", "urlCatcher")}
      </>
    );
  } else if (cat === "Logging")
    page = (
      <>
        <Label at={[0, 0]} text="Automatically log:" />
        <View style={abs(16, 18)}>
          <CheckBox
            label="&Channels"
            on={s.logChannels}
            onToggle={() => put({ logChannels: !s.logChannels })}
          />
        </View>
        <View style={abs(16, 40)}>
          <CheckBox
            label="C&hats"
            on={s.logQueries}
            onToggle={() => put({ logQueries: !s.logQueries })}
          />
        </View>
        <Label at={[0, 74]} text="Log &directory (in your home):" />
        <View style={abs(0, 90)}>
          <TextField
            value={s.logDir}
            onChange={(v) => put({ logDir: v.replace(/\.\./g, "") })}
            width={200}
          />
        </View>
      </>
    );
  return (
    <Dialog
      title="mIRC Options"
      area={NONE}
      width={460}
      height={340}
      onClose={onCancel}
      onEnter={() => ok(false)}
      testID="mirc-options"
    >
      <View style={{ flexDirection: "row", gap: 10, flexGrow: 1 }}>
        <View>
          <Text style={{ fontSize: FONT }}>Category:</Text>
          <View style={{ height: 3 }} />
          <Tree selected={cat} onSelect={(c) => (setCat(c), setCombo(false))} />
        </View>
        <View style={{ flexGrow: 1, paddingTop: 16 }}>
          <View style={{ flexGrow: 1 }}>{page}</View>
        </View>
      </View>
      <View
        style={{
          flexDirection: "row",
          justifyContent: "end",
          gap: 6,
          paddingTop: 6,
        }}
      >
        <PushButton
          label="OK"
          isDefault
          onClick={() => ok(false)}
          testID="mirc-opt-ok"
        />
        <PushButton label="Cancel" onClick={onCancel} />
        <PushButton
          label="&Help"
          onClick={() =>
            setProblem(
              "Connect: who you are and where to.\nIRC: how what happens is shown.\nPerform: commands run each time you connect.",
            )
          }
        />
      </View>
      {server !== null ? (
        <ServerDialog
          server={server.s}
          adding={server.index < 0}
          onCancel={() => setServer(null)}
          onOk={(v) => {
            const servers = [...s.servers];
            if (server.index < 0) servers.push(v);
            else servers[server.index] = v;
            put({
              servers,
              server: server.index < 0 ? servers.length - 1 : server.index,
            });
            setServer(null);
          }}
        />
      ) : null}
      {problem !== null ? (
        <Notice
          title="mIRC Options"
          text={problem}
          onClose={() => setProblem(null)}
        />
      ) : null}
    </Dialog>
  );
}

function ServerDialog({
  server,
  adding,
  onOk,
  onCancel,
}: {
  server: Server;
  adding: boolean;
  onOk: (s: Server) => void;
  onCancel: () => void;
}) {
  const [v, setV] = useState(server);
  const done = () =>
    v.host.trim() !== "" &&
    onOk({
      desc: v.desc.trim() || v.host.trim(),
      host: v.host.trim(),
      ports: v.ports.replace(/[^0-9,-]/g, "") || "6667",
      group: v.group.trim(),
    });
  const row = (y: number, label: string, key: keyof Server) => (
    <>
      <Label at={[0, y + 3]} text={label} />
      <View style={abs(90, y)}>
        <TextField
          value={v[key]}
          onChange={(x) => setV({ ...v, [key]: x })}
          width={200}
          autoFocus={key === "desc"}
        />
      </View>
    </>
  );
  return (
    <Dialog
      title={adding ? "Add Server" : "Edit Server"}
      area={NONE}
      width={316}
      height={190}
      onClose={onCancel}
      onEnter={done}
    >
      <View style={{ flexGrow: 1 }}>
        {row(0, "&Description:", "desc")}
        {row(26, "IRC &Server:", "host")}
        {row(52, "&Port(s):", "ports")}
        {row(78, "&Group:", "group")}
      </View>
      <View style={{ flexDirection: "row", justifyContent: "end", gap: 6 }}>
        <PushButton label={adding ? "&Add" : "OK"} isDefault onClick={done} />
        <PushButton label="Cancel" onClick={onCancel} />
      </View>
    </Dialog>
  );
}

/** A message with an OK button. */
export function Notice({
  title,
  text,
  onClose,
}: {
  title: string;
  text: string;
  onClose: () => void;
}) {
  const lines = text.split("\n");
  return (
    <Dialog
      title={title}
      area={NONE}
      width={Math.max(220, 60 + Math.max(...lines.map((l) => l.length)) * 6)}
      height={84 + lines.length * 14}
      onClose={onClose}
      onEnter={onClose}
    >
      <View style={{ flexGrow: 1, gap: 1 }}>
        {lines.map((l, i) => (
          <Text key={i} style={{ fontSize: FONT }}>
            {l || " "}
          </Text>
        ))}
      </View>
      <View style={{ alignItems: "center" }}>
        <PushButton label="OK" isDefault onClick={onClose} />
      </View>
    </Dialog>
  );
}

// ---- the Channels Folder

export function FolderDialog({
  settings,
  onJoin,
  onSave,
  onClose,
}: {
  settings: Settings;
  onJoin: (chan: string) => void;
  onSave: (folder: string[], onConnect: boolean) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState("#");
  const [list, setList] = useState(settings.folder);
  const [sel, setSel] = useState(-1);
  const [popup, setPopup] = useState(settings.folderOnConnect);
  const join = (c: string) => {
    const chan = c.trim();
    if (chan === "" || chan === "#") return;
    onSave(list, popup);
    onJoin(chan);
  };
  return (
    <Dialog
      title="mIRC Channels Folder"
      area={NONE}
      width={318}
      height={300}
      onClose={() => (onSave(list, popup), onClose())}
      onEnter={() => join(name)}
      testID="mirc-folder"
    >
      <Mnemonic label="&Enter name of channel to join:" />
      <View style={{ height: 4 }} />
      <View style={{ flexDirection: "row", gap: 8 }}>
        <View style={{ flexGrow: 1 }}>
          <TextField
            value={name}
            onChange={setName}
            width={200}
            autoFocus
            testID="mirc-folder-name"
          />
          <View style={{ height: 6 }} />
          <ListView
            items={list}
            selected={sel}
            width={200}
            height={176}
            onSelect={(i) => {
              setSel(i);
              setName(list[i]);
            }}
            onOpen={(i) => join(list[i])}
            testID="mirc-folder-list"
          />
        </View>
        <View style={{ gap: 6 }}>
          <PushButton
            label="&Join"
            isDefault
            onClick={() =>
              join(sel >= 0 && name === list[sel] ? list[sel] : name)
            }
            testID="mirc-folder-join"
          />
          <PushButton
            label="&Add"
            onClick={() => {
              const c = name.trim();
              if (
                c === "" ||
                c === "#" ||
                list.some((x) => x.toLowerCase() === c.toLowerCase())
              )
                return;
              setList([...list, c]);
              setSel(list.length);
            }}
          />
          <PushButton
            label="&Delete"
            disabled={sel < 0}
            onClick={() => {
              setList(list.filter((_, i) => i !== sel));
              setSel(-1);
            }}
          />
          <PushButton
            label="&Sort"
            onClick={() =>
              setList(
                [...list].sort((a, b) =>
                  a.toLowerCase() < b.toLowerCase() ? -1 : 1,
                ),
              )
            }
          />
        </View>
      </View>
      <View style={{ flexGrow: 1 }} />
      <View style={{ flexDirection: "row", alignItems: "center" }}>
        <View style={{ flexGrow: 1 }}>
          <CheckBox
            label="&Pop up folder on connect"
            on={popup}
            onToggle={() => setPopup(!popup)}
          />
        </View>
        <PushButton
          label="Done"
          onClick={() => (onSave(list, popup), onClose())}
          testID="mirc-folder-done"
        />
      </View>
    </Dialog>
  );
}

// ---- List Channels

export type ListFilter = { match: string; min: number; max: number };

export function ListDialog({
  filter,
  onList,
  onClose,
}: {
  filter: ListFilter;
  onList: (f: ListFilter) => void;
  onClose: () => void;
}) {
  const [f, setF] = useState(filter);
  return (
    <Dialog
      title="List Channels"
      area={NONE}
      width={300}
      height={170}
      onClose={onClose}
      onEnter={() => onList(f)}
    >
      <View style={{ flexGrow: 1 }}>
        <Label at={[0, 3]} text="&Match text:" />
        <View style={abs(90, 0)}>
          <TextField
            value={f.match}
            onChange={(v) => setF({ ...f, match: v })}
            width={180}
            autoFocus
          />
        </View>
        <Label at={[0, 33]} text="&Number of people:" />
        <Label at={[0, 59]} text="from" />
        <View style={abs(34, 56)}>
          <TextField
            value={String(f.min)}
            onChange={(v) =>
              setF({ ...f, min: Number(v.replace(/\D/g, "")) || 0 })
            }
            width={50}
          />
        </View>
        <Label at={[94, 59]} text="to" />
        <View style={abs(114, 56)}>
          <TextField
            value={f.max === 0 ? "" : String(f.max)}
            onChange={(v) =>
              setF({ ...f, max: Number(v.replace(/\D/g, "")) || 0 })
            }
            width={50}
          />
        </View>
        <Text style={{ ...abs(172, 59), fontSize: FONT, color: SHADOW }}>
          (empty: any)
        </Text>
      </View>
      <View style={{ flexDirection: "row", justifyContent: "end", gap: 6 }}>
        <PushButton
          label="&List Channels"
          width={96}
          isDefault
          onClick={() => onList(f)}
        />
        <PushButton label="Cancel" onClick={onClose} />
      </View>
    </Dialog>
  );
}

// ---- the scripts editor

export type EditorTab = "Aliases" | "Popups" | "Users" | "Variables" | "Remote";
const TABS: EditorTab[] = ["Aliases", "Popups", "Users", "Variables", "Remote"];
const KIND_NAMES: Record<PopupKind, string> = {
  status: "&Status",
  channel: "&Channel",
  query: "&Query",
  nicklist: "&Nickname List",
  menubar: "&Menu Bar",
};

export function EditorDialog({
  settings,
  tab,
  onOk,
  onCancel,
}: {
  settings: Settings;
  tab: EditorTab;
  onOk: (s: Settings) => void;
  onCancel: () => void;
}) {
  const [t, setT] = useState<EditorTab>(tab);
  const [kind, setKind] = useState<PopupKind>("status");
  const [s, setS] = useState<Settings>(() => ({
    ...settings,
    popups: { ...settings.popups },
  }));
  const text =
    t === "Aliases"
      ? s.aliases
      : t === "Popups"
        ? s.popups[kind]
        : t === "Users"
          ? s.users
          : t === "Variables"
            ? s.variables
            : s.remote;
  const change = (v: string) => {
    const lines = v.split("\n");
    if (t === "Aliases") setS({ ...s, aliases: lines });
    else if (t === "Popups")
      setS({ ...s, popups: { ...s.popups, [kind]: lines } });
    else if (t === "Users") setS({ ...s, users: lines });
    else if (t === "Variables") setS({ ...s, variables: lines });
    else setS({ ...s, remote: lines });
  };
  const clean = (l: string[]) => {
    const out = [...l];
    while (out.length > 0 && out[out.length - 1].trim() === "") out.pop();
    return out;
  };
  const ok = () =>
    onOk({
      ...s,
      aliases: clean(s.aliases),
      users: clean(s.users),
      variables: clean(s.variables),
      remote: clean(s.remote),
      popups: Object.fromEntries(
        POPUP_KINDS.map((k) => [k, clean(s.popups[k])]),
      ) as Record<PopupKind, string[]>,
    });
  return (
    <Dialog
      title="mIRC Editor"
      area={NONE}
      width={540}
      height={420}
      onClose={onCancel}
      testID="mirc-editor"
    >
      <TabControl
        tabs={TABS}
        selected={t}
        onSelect={(x) => setT(x as EditorTab)}
        testID="mirc-editor-tabs"
      >
        <View style={{ padding: 8, gap: 6, flexGrow: 1 }}>
          {t === "Popups" ? (
            <View
              style={{ flexDirection: "row", gap: 10, alignItems: "center" }}
            >
              <Text style={{ fontSize: FONT }}>View:</Text>
              {POPUP_KINDS.map((k) => (
                <Radio
                  key={k}
                  label={KIND_NAMES[k]}
                  on={kind === k}
                  onPick={() => setKind(k)}
                />
              ))}
            </View>
          ) : null}
          <MultiLine
            key={`${t}:${kind}`}
            value={text.join("\n")}
            onChange={change}
            width={500}
            height={t === "Popups" ? 284 : 310}
            autoFocus
            testID="mirc-editor-text"
          />
        </View>
      </TabControl>
      <View style={{ height: 8 }} />
      <View style={{ flexDirection: "row", justifyContent: "end", gap: 6 }}>
        <PushButton label="OK" onClick={ok} testID="mirc-editor-ok" />
        <PushButton label="Cancel" onClick={onCancel} />
      </View>
    </Dialog>
  );
}

// ---- Notify

export function NotifyDialog({
  settings,
  online,
  onOk,
  onCancel,
}: {
  settings: Settings;
  online: (nick: string) => boolean;
  onOk: (list: string[], on: boolean) => void;
  onCancel: () => void;
}) {
  const [list, setList] = useState(settings.notifyList);
  const [on, setOn] = useState(settings.notify);
  const [sel, setSel] = useState(-1);
  const [nick, setNick] = useState("");
  return (
    <Dialog
      title="Notify List"
      area={NONE}
      width={300}
      height={280}
      onClose={onCancel}
      onEnter={() => onOk(list, on)}
    >
      <View style={{ flexDirection: "row", gap: 8, flexGrow: 1 }}>
        <View style={{ gap: 6 }}>
          <TextField value={nick} onChange={setNick} width={180} autoFocus />
          <ListView
            items={list.map((n) => (online(n) ? `${n}  (on IRC)` : n))}
            selected={sel}
            onSelect={setSel}
            width={180}
            height={170}
          />
        </View>
        <View style={{ gap: 6 }}>
          <PushButton
            label="&Add"
            onClick={() => {
              const n = nick.trim().split(" ")[0];
              if (
                n !== "" &&
                !list.some((x) => x.toLowerCase() === n.toLowerCase())
              )
                setList([...list, n]);
              setNick("");
            }}
          />
          <PushButton
            label="&Delete"
            disabled={sel < 0}
            onClick={() => {
              setList(list.filter((_, i) => i !== sel));
              setSel(-1);
            }}
          />
        </View>
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <View style={{ flexGrow: 1 }}>
          <CheckBox
            label="&Enable notify"
            on={on}
            onToggle={() => setOn(!on)}
          />
        </View>
        <PushButton label="OK" isDefault onClick={() => onOk(list, on)} />
        <PushButton label="Cancel" onClick={onCancel} />
      </View>
    </Dialog>
  );
}

// ---- the URL list

export function UrlDialog({
  settings,
  onOpen,
  onChange,
  onClose,
}: {
  settings: Settings;
  onOpen: (url: string) => void;
  onChange: (urls: string[], catching: boolean) => void;
  onClose: () => void;
}) {
  const [sel, setSel] = useState(-1);
  const urls = settings.urls;
  return (
    <Dialog
      title="URL List"
      area={NONE}
      width={440}
      height={300}
      onClose={onClose}
      onEnter={() => sel >= 0 && onOpen(urls[sel])}
    >
      <ListView
        items={urls}
        selected={sel}
        onSelect={setSel}
        onOpen={(i) => onOpen(urls[i])}
        width={414}
        height={200}
      />
      <View style={{ flexGrow: 1 }} />
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <View style={{ flexGrow: 1 }}>
          <CheckBox
            label="&Catch URLs"
            on={settings.urlCatcher}
            onToggle={() => onChange(urls, !settings.urlCatcher)}
          />
        </View>
        <PushButton
          label="&Open"
          disabled={sel < 0}
          onClick={() => onOpen(urls[sel])}
        />
        <PushButton
          label="&Delete"
          disabled={sel < 0}
          onClick={() => {
            onChange(
              urls.filter((_, i) => i !== sel),
              settings.urlCatcher,
            );
            setSel(-1);
          }}
        />
        <PushButton label="Close" isDefault onClick={onClose} />
      </View>
    </Dialog>
  );
}

// ---- a channel's modes (double-click a channel's text)

export function ChannelDialog({
  win,
  onApply,
  onClose,
}: {
  win: Win;
  onApply: (commands: string[]) => void;
  onClose: () => void;
}) {
  const has = (m: string) => win.modes.includes(m);
  const [topic, setTopic] = useState(win.topic);
  const [m, setM] = useState({
    t: has("t"),
    n: has("n"),
    i: has("i"),
    m: has("m"),
    p: has("p"),
    s: has("s"),
    k: has("k"),
    l: has("l"),
  });
  const [key, setKey] = useState(win.key);
  const [limit, setLimit] = useState(win.limit);
  const [bans, setBans] = useState(win.bans.map((b) => b.mask));
  const [sel, setSel] = useState(-1);
  const apply = () => {
    const cmds: string[] = [];
    if (topic !== win.topic) cmds.push(`TOPIC ${win.name} :${topic}`);
    let plus = "";
    let minus = "";
    const args: string[] = [];
    for (const c of ["t", "n", "i", "m", "p", "s"] as const) {
      if (m[c] && !has(c)) plus += c;
      else if (!m[c] && has(c)) minus += c;
    }
    if (m.k && (!has("k") || key !== win.key) && key.trim() !== "") {
      if (has("k")) cmds.push(`MODE ${win.name} -k ${win.key}`);
      plus += "k";
      args.push(key.trim());
    } else if (!m.k && has("k")) {
      minus += "k";
      cmds.push(`MODE ${win.name} -k ${win.key}`);
      minus = minus.replace("k", "");
    }
    if (m.l && (!has("l") || limit !== win.limit) && Number(limit) > 0) {
      plus += "l";
      args.push(String(Number(limit)));
    } else if (!m.l && has("l")) minus += "l";
    if (plus !== "" || minus !== "")
      cmds.push(
        `MODE ${win.name} ${plus ? `+${plus}` : ""}${minus ? `-${minus}` : ""}${args.length > 0 ? ` ${args.join(" ")}` : ""}`,
      );
    for (const b of win.bans)
      if (!bans.includes(b.mask)) cmds.push(`MODE ${win.name} -b ${b.mask}`);
    onApply(cmds);
  };
  const box = (x: number, y: number, label: string, k: keyof typeof m) => (
    <View style={abs(x, y)}>
      <CheckBox
        label={label}
        on={m[k]}
        onToggle={() => setM({ ...m, [k]: !m[k] })}
      />
    </View>
  );
  return (
    <Dialog
      title={`${win.name} ${modeString(win)}`.trim()}
      area={NONE}
      width={420}
      height={330}
      onClose={onClose}
      onEnter={apply}
      testID="mirc-channel"
    >
      <View style={{ flexGrow: 1 }}>
        <Label at={[0, 0]} text="&Topic:" />
        <View style={abs(0, 16)}>
          <TextField value={topic} onChange={setTopic} width={394} autoFocus />
        </View>
        <Label at={[0, 46]} text="&Ban List:" />
        <View style={abs(0, 62)}>
          <ListView
            items={bans}
            selected={sel}
            onSelect={setSel}
            width={310}
            height={80}
          />
        </View>
        <View style={abs(318, 62)}>
          <PushButton
            label="&Remove"
            disabled={sel < 0}
            onClick={() => {
              setBans(bans.filter((_, i) => i !== sel));
              setSel(-1);
            }}
          />
        </View>
        {box(0, 154, "Only &Ops set Topic", "t")}
        {box(0, 176, "&No external messages", "n")}
        {box(0, 198, "&Invite Only", "i")}
        {box(0, 220, "&Moderated", "m")}
        {box(200, 154, "&Key:", "k")}
        <View style={abs(256, 153)}>
          <TextField value={key} onChange={setKey} width={110} />
        </View>
        {box(200, 176, "&Limit to", "l")}
        <View style={abs(270, 175)}>
          <TextField
            value={limit}
            onChange={(v) => setLimit(v.replace(/\D/g, ""))}
            width={40}
          />
        </View>
        <Label at={[316, 178]} text="people" />
        {box(200, 198, "&Private", "p")}
        {box(200, 220, "&Secret", "s")}
      </View>
      <View style={{ flexDirection: "row", justifyContent: "end", gap: 6 }}>
        <PushButton label="OK" isDefault onClick={apply} />
        <PushButton label="Cancel" onClick={onClose} />
      </View>
    </Dialog>
  );
}
