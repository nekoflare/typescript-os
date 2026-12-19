// Dial-Up Networking, as Windows 95's: a folder of connections and Make
// New Connection; Connect To (the user name, the password, whether it's
// saved, the number) dials one, and a window says how far it got. Once it's
// connected, Connected To (the tray's two computers open it too) says at
// what speed, for how long and what it moved, and disconnects. The call is
// net/dialup.ts's.
import { useEffect, useReducer, useRef, useState } from "react";
import type { ReactNode } from "react";
import { timeNow } from "jsos:intrinsics";
import { Text, View } from "@/react-fb";
import {
  DIAL_SPEED,
  defaultNumber,
  deleteConnection,
  dial,
  dialStats,
  hangUp,
  saveConnection,
  useDialUp,
} from "@/net/dialup";
import type { Connection, DialState } from "@/net/dialup";
import type { AppProps } from "@/shell/apps";
import { FormView, TextInput, useForm } from "@/shell/form";
import { OwnedWindow } from "@/shell/owned-window";
import { AppIcon, bytes } from "@/shell/ui";
import { useWM } from "@/shell/wm";
import type { IconName } from "@/fb";
import {
  BLACK,
  CheckBox,
  FACE,
  FONT,
  MessageBox,
  Mnemonic,
  NAVY,
  PushButton,
  WHITE,
} from "./paint/widgets";
import type { MessageSpec } from "./paint/widgets";

const TOOL_H = 30;
const STATUS_H = 22;
const ICON_W = 78;
const ICON_H = 74;
const LABEL_W = 96;
const FIELD_W = 200;
const NEW = "\u0000new";

const SAYS: Record<DialState, string> = {
  idle: "Idle",
  dialing: "Dialing...",
  verifying: "Verifying user name and password...",
  "logging-on": "Logging on to network...",
  connected: "Connected",
};

type Sheet =
  { kind: "edit"; was: string | null } | { kind: "connect"; name: string };

export function DialUpNetworking({ width, height }: AppProps) {
  const wm = useWM();
  const connections = useDialUp((s) => s.connections);
  const state = useDialUp((s) => s.state);
  const error = useDialUp((s) => s.error);
  const calling = useDialUp((s) => s.name);
  const [sel, setSel] = useState<string | null>(null);
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [message, setMessage] = useState<MessageSpec | null>(null);
  const was = useRef<DialState>(state);
  // What became of a call made here: connected, or why it wasn't.
  useEffect(() => {
    const before = was.current;
    was.current = state;
    if (before === state) return;
    if (state === "connected") wm.open("dialup-status");
    else if (state === "idle" && before !== "connected" && error !== "")
      setMessage({
        title: "Dial-Up Networking",
        text: wrap(error),
        icon: "error",
        buttons: [{ label: "OK", onClick: () => {} }],
      });
  }, [state]);

  const say = (text: string): void =>
    setMessage({
      title: "Dial-Up Networking",
      text: wrap(text),
      icon: "error",
      buttons: [{ label: "OK", onClick: () => {} }],
    });
  const open = (name: string): void => {
    if (name === NEW) setSheet({ kind: "edit", was: null });
    else setSheet({ kind: "connect", name });
  };
  const chosen = connections.find((c) => c.name === sel);
  const remove = (): void => {
    if (chosen === undefined) return;
    setMessage({
      title: "Confirm Connection Delete",
      text: `Are you sure you want to delete '${chosen.name}'?`,
      icon: "question",
      buttons: [
        {
          label: "Yes",
          onClick: () => {
            void deleteConnection(chosen.name).catch((e: Error) =>
              say(e.message),
            );
            setSel(null);
          },
        },
        { label: "No", onClick: () => {} },
      ],
    });
  };

  const items: { key: string; title: string; icon: IconName }[] = [
    { key: NEW, title: "Make New Connection", icon: "dialup_new" },
    ...connections.map((c) => ({
      key: c.name,
      title: c.name,
      icon: "dialup_conn" as IconName,
    })),
  ];
  const paneH = Math.max(40, height - TOOL_H - STATUS_H);
  const perLine = Math.max(1, Math.floor((width - 8) / ICON_W));
  const busy = state !== "idle" && state !== "connected";

  return (
    <View style={{ width, height, backgroundColor: FACE, fontFamily: "pixel" }}>
      <View
        style={{
          height: TOOL_H,
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          paddingX: 4,
          flexShrink: 0,
        }}
      >
        <PushButton
          label="Connect"
          onClick={() => chosen && open(chosen.name)}
          disabled={chosen === undefined}
          width={70}
          testID="dialup-connect"
        />
        <PushButton
          label="Properties"
          onClick={() => chosen && setSheet({ kind: "edit", was: chosen.name })}
          disabled={chosen === undefined}
          width={76}
          testID="dialup-properties"
        />
        <PushButton
          label="Delete"
          onClick={remove}
          disabled={chosen === undefined}
          width={60}
          testID="dialup-delete"
        />
      </View>
      <View
        testID="dialup-pane"
        style={{
          width,
          height: paneH,
          backgroundColor: WHITE,
          bevel: "sunken",
        }}
        onMouseDown={() => setSel(null)}
      >
        {items.map((it, i) => {
          const on = it.key === sel;
          return (
            <View
              key={it.key}
              testID={`dialup-item-${it.key === NEW ? "new" : it.key}`}
              style={{
                position: "absolute",
                left: 4 + (i % perLine) * ICON_W,
                top: 4 + Math.floor(i / perLine) * ICON_H,
                width: ICON_W,
                height: ICON_H,
                alignItems: "center",
                gap: 3,
              }}
              onMouseDown={(e) => {
                e.stopPropagation();
                setSel(it.key);
              }}
              onDoubleClick={(e) => {
                e.stopPropagation();
                open(it.key);
              }}
            >
              <AppIcon icon={it.icon} size={32} select={on ? 1 : undefined} />
              <View
                style={{
                  backgroundColor: on ? NAVY : WHITE,
                  paddingX: 2,
                  maxWidth: ICON_W - 4,
                }}
              >
                <Text
                  numberOfLines={2}
                  style={{ fontSize: FONT, color: on ? WHITE : 0 }}
                >
                  {it.title}
                </Text>
              </View>
            </View>
          );
        })}
      </View>
      <View
        style={{
          height: STATUS_H,
          flexDirection: "row",
          alignItems: "center",
          paddingX: 2,
          flexShrink: 0,
        }}
      >
        <View
          style={{
            height: 18,
            flexGrow: 1,
            flexShrink: 1,
            bevel: "status",
            paddingX: 5,
            justifyContent: "center",
          }}
        >
          <Text
            testID="dialup-status"
            numberOfLines={1}
            style={{ fontSize: FONT }}
          >
            {state === "connected"
              ? `Connected to ${calling}`
              : `${items.length} object(s)`}
          </Text>
        </View>
      </View>
      {sheet?.kind === "edit" ? (
        <EditSheet
          connection={
            sheet.was === null
              ? null
              : (connections.find((c) => c.name === sheet.was) ?? null)
          }
          onClose={() => setSheet(null)}
          onError={say}
          onDone={setSel}
        />
      ) : null}
      {sheet?.kind === "connect" ? (
        <ConnectSheet
          connection={connections.find((c) => c.name === sheet.name) ?? null}
          onClose={() => setSheet(null)}
          onError={say}
        />
      ) : null}
      {busy ? <Progress name={calling} state={state} /> : null}
      {message !== null ? (
        <MessageBox
          spec={message}
          area={{ w: width, h: height }}
          onClose={() => setMessage(null)}
        />
      ) : null}
    </View>
  );
}

/** Make New Connection, or a connection's Properties: its name and number. */
function EditSheet({
  connection,
  onClose,
  onError,
  onDone,
}: {
  connection: Connection | null;
  onClose: () => void;
  onError: (why: string) => void;
  onDone: (name: string) => void;
}) {
  const form = useForm(["name", "number"]);
  const [name, setName] = useState(connection?.name ?? "TypeScriptOS Online");
  const [number, setNumber] = useState(connection?.number ?? defaultNumber());
  const ok = (): void => {
    const c: Connection = {
      name: name.trim(),
      number: number.trim(),
      user: connection?.user ?? "",
      password: connection?.password ?? "",
    };
    if (c.number === "") return onError("Type the number to dial.");
    saveConnection(c, connection?.name ?? c.name).then(
      () => {
        onDone(c.name);
        onClose();
      },
      (e: Error) => onError(e.message),
    );
  };
  return (
    <Sheet
      title={connection === null ? "Make New Connection" : connection.name}
      icon={connection === null ? "dialup_new" : "dialup_conn"}
      intro={
        connection === null
          ? "Type a name for the computer you are dialing, and its number."
          : ""
      }
      form={form}
      okLabel="OK"
      onOk={ok}
      onClose={onClose}
      testID="dialup-edit"
    >
      <Row label="&Name:">
        <TextInput
          form={form}
          name="name"
          value={name}
          onChange={setName}
          width={FIELD_W}
          testID="dialup-edit-name"
        />
      </Row>
      <Row label="&Telephone number:">
        <TextInput
          form={form}
          name="number"
          value={number}
          onChange={setNumber}
          width={FIELD_W}
          testID="dialup-edit-number"
        />
      </Row>
    </Sheet>
  );
}

/** Connect To: who, their password, and the number, then it dials. */
function ConnectSheet({
  connection,
  onClose,
  onError,
}: {
  connection: Connection | null;
  onClose: () => void;
  onError: (why: string) => void;
}) {
  const form = useForm(
    ["user", "password", "number"],
    connection?.user ? "password" : "user",
  );
  const [user, setUser] = useState(connection?.user ?? "");
  const [password, setPassword] = useState(connection?.password ?? "");
  const [keep, setKeep] = useState((connection?.password ?? "") !== "");
  const [number, setNumber] = useState(connection?.number ?? "");
  if (connection === null) return null;
  const go = (): void => {
    const c: Connection = {
      ...connection,
      user: user.trim(),
      number: number.trim(),
      password: keep ? password : "",
    };
    void saveConnection(c).catch((e: Error) => onError(e.message));
    dial(c, password);
    onClose();
  };
  return (
    <Sheet
      title="Connect To"
      icon="dialup_conn"
      intro={connection.name}
      form={form}
      okLabel="Connect"
      onOk={go}
      onClose={onClose}
      testID="dialup-connect-to"
    >
      <Row label="&User name:">
        <TextInput
          form={form}
          name="user"
          value={user}
          onChange={setUser}
          width={FIELD_W}
          testID="dialup-user"
        />
      </Row>
      <Row label="&Password:">
        <TextInput
          form={form}
          name="password"
          value={password}
          onChange={setPassword}
          width={FIELD_W}
          password
          testID="dialup-password"
        />
      </Row>
      <View style={{ paddingLeft: LABEL_W + 6 }}>
        <CheckBox
          label="&Save password"
          on={keep}
          onToggle={() => setKeep(!keep)}
          testID="dialup-save-password"
        />
      </View>
      <Row label="Phone &number:">
        <TextInput
          form={form}
          name="number"
          value={number}
          onChange={setNumber}
          width={FIELD_W}
          testID="dialup-number"
        />
      </Row>
    </Sheet>
  );
}

/** "Connecting to ...": how far the call got, and Cancel. */
function Progress({ name, state }: { name: string; state: DialState }) {
  return (
    <OwnedWindow
      title={`Connecting to ${name}`}
      width={300}
      height={96}
      onClose={hangUp}
      testID="dialup-progress"
    >
      <View
        style={{
          flexGrow: 1,
          flexDirection: "row",
          padding: 12,
          gap: 12,
          backgroundColor: FACE,
          fontFamily: "pixel",
          color: BLACK,
        }}
      >
        <AppIcon icon="dialup_conn" size={32} />
        <View style={{ flexGrow: 1, flexShrink: 1, gap: 14 }}>
          <Text testID="dialup-progress-state" style={{ fontSize: FONT }}>
            {`Status: ${SAYS[state]}`}
          </Text>
          <View style={{ alignItems: "flex-end" }}>
            <PushButton
              label="Cancel"
              isDefault
              onClick={hangUp}
              width={84}
              testID="dialup-progress-cancel"
            />
          </View>
        </View>
      </View>
    </OwnedWindow>
  );
}

/** "000:01:23". */
export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${String(Math.floor(s / 3600)).padStart(3, "0")}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}`;
}

/** Re-renders every second while `on`. */
export function useTicker(on: boolean, ms = 1000): void {
  const [, tick] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (!on) return;
    const t = setInterval(tick, ms);
    return () => clearInterval(t);
  }, [on, ms]);
}

/** What's said of a connection that's up: for Connected To and the tray's flyout. */
export function ConnectionFacts() {
  const state = useDialUp((s) => s.state);
  const since = useDialUp((s) => s.since);
  const address = useDialUp((s) => s.address);
  const banner = useDialUp((s) => s.banner);
  useTicker(state === "connected");
  const { received, sent } = dialStats();
  const line = (label: string, value: string, id: string): ReactNode => (
    <View key={id} style={{ flexDirection: "row", gap: 6 }}>
      <Text style={{ fontSize: FONT, width: 90 }}>{label}</Text>
      <Text testID={`dialup-fact-${id}`} style={{ fontSize: FONT }}>
        {value}
      </Text>
    </View>
  );
  if (state !== "connected")
    return <Text style={{ fontSize: FONT }}>Not connected.</Text>;
  return (
    <View style={{ gap: 3 }}>
      {line("Connected at", DIAL_SPEED, "speed")}
      {line("Duration:", duration(timeNow() - since), "duration")}
      {line("Address:", address, "address")}
      {line("Received:", bytes(received), "received")}
      {line("Sent:", bytes(sent), "sent")}
      {banner !== "" ? (
        <Text style={{ fontSize: FONT, marginTop: 4 }}>{banner}</Text>
      ) : null}
    </View>
  );
}

/** Connected To: the connection that's up, and Disconnect. */
export function DialUpStatus({ id }: AppProps) {
  const wm = useWM();
  const state = useDialUp((s) => s.state);
  const name = useDialUp((s) => s.name);
  useEffect(() => {
    wm.setTitle(
      id,
      state === "connected" ? `Connected to ${name}` : "Dial-Up Networking",
    );
    wm.fit(id, 330, 150);
  }, [state, name]);
  // It goes when the connection does.
  useEffect(() => {
    if (state === "idle") wm.close(id);
  }, [state]);
  return (
    <View
      style={{
        width: 330,
        height: 150,
        flexDirection: "row",
        padding: 12,
        gap: 12,
        backgroundColor: FACE,
        fontFamily: "pixel",
        color: BLACK,
      }}
    >
      <AppIcon icon="dialup_conn" size={32} />
      <View style={{ flexGrow: 1, flexShrink: 1 }}>
        <ConnectionFacts />
      </View>
      <View style={{ gap: 6 }}>
        <PushButton
          label="OK"
          isDefault
          onClick={() => wm.minimize(id)}
          width={84}
          testID="dialup-status-ok"
        />
        <PushButton
          label="Disconnect"
          onClick={hangUp}
          width={84}
          testID="dialup-disconnect"
        />
      </View>
    </View>
  );
}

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

/** A dialog: an icon and a line over rows of fields, its buttons down the right. */
function Sheet({
  title,
  icon,
  intro,
  form,
  okLabel,
  onOk,
  onClose,
  children,
  testID,
}: {
  title: string;
  icon: IconName;
  intro: string;
  form: ReturnType<typeof useForm>;
  okLabel: string;
  onOk: () => void;
  onClose: () => void;
  children?: ReactNode;
  testID: string;
}) {
  // Its height is its content's: the window fits it.
  return (
    <OwnedWindow title={title} onClose={onClose} testID={testID}>
      <FormView
        form={form}
        onEnter={onOk}
        onEscape={onClose}
        style={{
          width: LABEL_W + FIELD_W + 6 + 3 * 12 + 84,
          flexDirection: "row",
          padding: 12,
          gap: 12,
          backgroundColor: FACE,
          fontFamily: "pixel",
          color: BLACK,
        }}
      >
        <View style={{ gap: 7, flexGrow: 1 }}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 10,
              height: 36,
            }}
          >
            <AppIcon icon={icon} size={32} />
            <Text style={{ fontSize: FONT, flexShrink: 1 }}>{intro}</Text>
          </View>
          {children}
        </View>
        <View style={{ gap: 6 }}>
          <PushButton
            label={okLabel}
            isDefault
            onClick={onOk}
            testID={`${testID}-ok`}
            width={84}
          />
          <PushButton
            label="Cancel"
            onClick={onClose}
            testID={`${testID}-cancel`}
            width={84}
          />
        </View>
      </FormView>
    </OwnedWindow>
  );
}

function wrap(text: string): string {
  const out: string[] = [];
  let line = "";
  for (const w of text.split(" ")) {
    if (line !== "" && line.length + w.length + 1 > 56) {
      out.push(line);
      line = w;
    } else line = line === "" ? w : `${line} ${w}`;
  }
  return [...out, line].join("\n");
}
