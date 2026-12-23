// Logging on: who there is, and a password for those who have one. The classic look's is a
// dialog like the ones Windows 9x logged families on with; the other looks' is a list of
// people, one of whom is in the middle of the screen.
import { useEffect, useLayoutEffect, useState } from "react";
import type { ReactNode } from "react";
import { authenticate, people, useAccounts } from "@/accounts";
import type { Account } from "@/accounts";
import { systemSound } from "@/aud/sounds";
import { compositeFor } from "@/compositor/use";
import { hostname } from "@/config";
import { Text, View, setSquareCorners } from "@/react-fb";
import type { KeyEvent } from "@/react-fb";
import { logOn } from "@/session";
import { ADMIN, DISABLED_USER, KEYS, USER } from "./art";
import type { Art } from "./art";
import { FormView, ListBox, TextInput, useForm } from "./form";
import type { FieldLook } from "./form";
import {
  BLACK,
  FACE,
  FONT,
  Mnemonic,
  PushButton,
  TitleBar,
} from "./apps/paint/widgets";
import { log } from "./log";
import {
  PALETTES,
  ThemeContext,
  mix,
  rootTextStyle,
  themeState,
} from "./theme";
import type { Theme } from "./theme";
import { AppIcon, Button } from "./ui";
import { AeroEnd } from "./aero/end";
import { AeroLogon } from "./aero/logon";

export const pictureOf = (a: Account): Art =>
  a.password === "disabled" ? DISABLED_USER : a.uid === 0 ? ADMIN : USER;

type Props = {
  width: number;
  height: number;
  theme: Theme;
  onShutdown: () => void;
};

/** What logging on takes: whom, the password so far, and what went wrong. */
function useLogon() {
  const users = people(useAccounts((s) => s.users));
  const [name, setName] = useState(
    () => (users.find((u) => u.uid !== 0) ?? users[0])?.name ?? "",
  );
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const who = users.find((u) => u.name === name) ?? users[0];
  const choose = (n: string): void => {
    if (busy) return;
    setName(n);
    setPassword("");
    setError(null);
  };
  const submit = (): void => {
    if (busy || who === undefined) return;
    setBusy(true);
    setError(null);
    void (async () => {
      let why: string | null;
      try {
        why = await authenticate(who.name, password);
        if (why === null) {
          log("shell", `${who.name} logs on`);
          return await logOn(who.name);
        }
      } catch (e) {
        why = e instanceof Error ? e.message : String(e);
      }
      log("shell", `${who.name} can't log on: ${why}`);
      systemSound("chord");
      setError(why);
      setPassword("");
      setBusy(false);
    })();
  };
  return { users, who, choose, password, setPassword, error, busy, submit };
}

export function Logon(props: Props) {
  const { theme, width, height } = props;
  const state = themeState(theme, () => {});
  const classic = theme.look === "classic";
  useLayoutEffect(() => setSquareCorners(classic), [classic]);
  useEffect(() => compositeFor(theme.look), [theme.look]);
  return (
    <ThemeContext.Provider value={state}>
      <View
        testID="logon"
        style={{
          width,
          height,
          ...rootTextStyle(theme.look, PALETTES[theme.look]),
          backgroundGradient: theme.wallpaper.colors,
        }}
      >
        {classic ? (
          <ClassicLogon {...props} />
        ) : theme.look === "aero" ? (
          <SevenLogon {...props} />
        ) : (
          <ModernLogon {...props} />
        )}
      </View>
    </ThemeContext.Provider>
  );
}

const LIST_W = 250;

function ClassicLogon({ width, height, onShutdown }: Props) {
  const l = useLogon();
  const form = useForm(["password", "users"]);
  const w = 440;
  const h = 290;
  const label = (text: string): ReactNode => <Mnemonic label={text} />;
  return (
    <View
      style={{
        position: "absolute",
        left: Math.floor((width - w) / 2),
        top: Math.floor((height - h) / 2),
        width: w,
        height: h,
        backgroundColor: FACE,
        bevel: "window",
        padding: 1,
        fontFamily: "pixel",
        color: BLACK,
      }}
    >
      <TitleBar
        title={`Welcome to ${hostname() === "tsos" ? "TypeScriptOS" : hostname()}`}
      />
      <FormView
        form={form}
        onEnter={l.submit}
        style={{ padding: 12, flexDirection: "row", gap: 14 }}
      >
        <AppIcon icon={KEYS} size={32} />
        <View style={{ gap: 8 }}>
          <View style={{ width: LIST_W, gap: 2 }}>
            <Text style={{ fontSize: FONT }}>
              Select your name and type your password, if you have one, to log
              on to TypeScriptOS.
            </Text>
          </View>
          {label("&User name:")}
          <ListBox
            form={form}
            name="users"
            testID="logon-users"
            items={l.users.map((u) => ({
              id: u.name,
              icon: pictureOf(u),
              cells: [u.name, u.fullName],
              dim: false,
            }))}
            widths={[110, LIST_W - 110 - 4]}
            rows={5}
            selected={l.who?.name ?? null}
            onSelect={l.choose}
            onOpen={l.submit}
            next="password"
          />
          {label("&Password:")}
          <TextInput
            form={form}
            name="password"
            testID="logon-password"
            value={l.password}
            onChange={l.setPassword}
            width={LIST_W}
            password
            disabled={l.who?.password === "none" && l.password === ""}
          />
          <View style={{ height: 30, width: LIST_W }}>
            <Text
              testID="logon-error"
              style={{ fontSize: FONT, color: 0x800000 }}
            >
              {l.busy ? "Checking the password..." : (l.error ?? "")}
            </Text>
          </View>
        </View>
        <View style={{ gap: 6 }}>
          <PushButton
            label="OK"
            isDefault
            disabled={l.busy}
            onClick={l.submit}
            testID="logon-ok"
            width={84}
          />
          <PushButton
            label="&Shut Down..."
            onClick={onShutdown}
            testID="logon-shutdown"
            width={84}
          />
        </View>
      </FormView>
    </View>
  );
}

function SevenLogon({ width, height, onShutdown }: Props) {
  return (
    <AeroLogon
      width={width}
      height={height}
      logon={useLogon()}
      onShutdown={onShutdown}
    />
  );
}

function ModernLogon({ width, height, theme, onShutdown }: Props) {
  const l = useLogon();
  const C = PALETTES[theme.look];
  const form = useForm(["password"]);
  const family = theme.look === "modern" ? "segoe" : "sans-serif";
  const field: FieldLook = {
    family,
    size: 15,
    height: 34,
    color: C.text,
    background: C.mantle,
    mark: theme.accent,
    markText: C.crust,
    dot: "●",
    edge: { borderWidth: 1, borderColor: C.surface2, borderRadius: 6 },
  };
  const keys = (e: KeyEvent): void => {
    const at = l.users.findIndex((u) => u === l.who);
    if (e.key === "ArrowDown")
      l.choose(l.users[Math.min(l.users.length - 1, at + 1)].name);
    else if (e.key === "ArrowUp") l.choose(l.users[Math.max(0, at - 1)].name);
    // (Without a password there's nothing to type it in, and nothing in the form has the keyboard.)
    else if (e.key === "Enter") l.submit();
    else return;
    e.stopPropagation();
  };
  const picture = (u: Account, size: number): ReactNode => (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: Math.floor(size / 2),
        backgroundGradient: [u.uid === 0 ? C.red : theme.accent, C.mauve],
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
      }}
    >
      <Text
        style={{
          color: C.crust,
          fontWeight: "bold",
          fontSize: Math.round(size * 0.42),
        }}
      >
        {(u.fullName || u.name)[0]?.toUpperCase()}
      </Text>
    </View>
  );
  const cardW = 320;
  return (
    <View style={{ width, height }} onKeyDown={keys}>
      <View
        style={{
          position: "absolute",
          left: Math.floor((width - cardW) / 2),
          top: Math.floor(height * 0.26),
          width: cardW,
        }}
      >
        <FormView
          form={form}
          onEnter={l.submit}
          style={{ alignItems: "center", gap: 14 }}
        >
          {l.who === undefined ? null : picture(l.who, 120)}
          <Text style={{ fontSize: 26, fontWeight: "bold", color: 0xffffff }}>
            {l.who === undefined ? "" : l.who.fullName || l.who.name}
          </Text>
          {l.who?.fullName ? (
            <Text
              style={{
                fontSize: 14,
                color: mix(0xffffff, theme.wallpaper.colors[0], 0.3),
              }}
            >
              {l.who.name}
            </Text>
          ) : null}
          {l.who?.password === "none" ? null : (
            <TextInput
              form={form}
              name="password"
              testID="logon-password"
              value={l.password}
              onChange={l.setPassword}
              width={260}
              password
              look={field}
              placeholder="Password"
            />
          )}
          <Button
            testID="logon-ok"
            onClick={l.submit}
            color={theme.accent}
            hoverColor={mix(theme.accent, 0xffffff, 0.25)}
            textColor={C.crust}
            style={{ width: 260, height: 34, borderRadius: 6 }}
          >
            <Text style={{ fontWeight: "bold" }}>
              {l.busy ? "Checking..." : "Log on"}
            </Text>
          </Button>
          <View style={{ width: cardW, height: 60, alignItems: "center" }}>
            <Text
              testID="logon-error"
              style={{ color: 0xffd0d0, fontSize: 14 }}
            >
              {l.error ?? ""}
            </Text>
          </View>
        </FormView>
      </View>
      <View
        testID="logon-users"
        style={{ position: "absolute", left: 24, bottom: 24, gap: 4 }}
      >
        {l.users.map((u) => (
          <Button
            key={u.name}
            testID={`logon-users-${u.name}`}
            onClick={() => l.choose(u.name)}
            color={
              u === l.who
                ? mix(theme.accent, theme.wallpaper.colors[1], 0.6)
                : undefined
            }
            hoverColor={mix(theme.accent, theme.wallpaper.colors[1], 0.75)}
            style={{
              width: 220,
              flexDirection: "row",
              justifyContent: "start",
              gap: 10,
              paddingX: 10,
              paddingY: 6,
              borderRadius: 8,
            }}
          >
            {picture(u, 30)}
            <Text numberOfLines={1} style={{ color: 0xffffff, flexShrink: 1 }}>
              {u.fullName || u.name}
            </Text>
          </Button>
        ))}
      </View>
      <View style={{ position: "absolute", right: 24, bottom: 24 }}>
        <Button
          testID="logon-shutdown"
          onClick={onShutdown}
          hoverColor={mix(C.red, theme.wallpaper.colors[1], 0.6)}
          style={{ paddingX: 14, paddingY: 8 }}
        >
          <Text style={{ color: 0xffffff }}>Shut down</Text>
        </Button>
      </View>
    </View>
  );
}

// ------------------------------------------------------------ the end of a session

export type End = "shutdown" | "restart" | "logoff";

/** Windows 9x's shutdown dialog, over a desktop that's out of reach; the other looks' in their colors. */
export function EndDialog({
  width,
  height,
  theme,
  first,
  onDone,
  onCancel,
}: {
  width: number;
  height: number;
  theme: Theme;
  first: End;
  onDone: (e: End) => void;
  onCancel: () => void;
}) {
  const [what, setWhat] = useState<End>(first);
  const classic = theme.look === "classic";
  const C = PALETTES[theme.look];
  const form = useForm(["ok"]);
  const choices: [End, string][] = [
    ["shutdown", "&Shut down the computer"],
    ["restart", "&Restart the computer"],
    ["logoff", "&Close all programs and log on as a different user"],
  ];
  useEffect(() => systemSound("chimes"), []);
  const keys = (e: KeyEvent): void => {
    const at = choices.findIndex(([c]) => c === what);
    const letter = choices.find(
      ([, t]) => t[t.indexOf("&") + 1].toLowerCase() === e.key.toLowerCase(),
    );
    if (e.key === "ArrowDown") setWhat(choices[(at + 1) % choices.length][0]);
    else if (e.key === "ArrowUp")
      setWhat(choices[(at + choices.length - 1) % choices.length][0]);
    else if (letter !== undefined) setWhat(letter[0]);
    else return;
    e.stopPropagation();
  };
  const w = classic ? 330 : 380;
  if (theme.look === "aero")
    return (
      <AeroEnd
        width={width}
        height={height}
        what={what}
        setWhat={setWhat}
        onDone={() => onDone(what)}
        onCancel={onCancel}
      />
    );
  const body = classic ? (
    <View
      style={{
        width: w,
        backgroundColor: FACE,
        bevel: "window",
        padding: 1,
        fontFamily: "pixel",
        color: BLACK,
      }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <TitleBar title="Shut Down TypeScriptOS" onClose={onCancel} />
      <FormView
        form={form}
        onEnter={() => onDone(what)}
        onEscape={onCancel}
        style={{ padding: 12, gap: 12 }}
      >
        <View style={{ flexDirection: "row", gap: 14 }}>
          <AppIcon icon="shutdown" size={32} />
          <View style={{ gap: 6 }} onKeyDown={keys}>
            <Text style={{ fontSize: FONT }}>
              What do you want the computer to do?
            </Text>
            {choices.map(([c, t]) => (
              <Choice
                key={c}
                label={t}
                on={what === c}
                onPick={() => setWhat(c)}
                testID={`end-${c}`}
              />
            ))}
          </View>
        </View>
        <View
          style={{ flexDirection: "row", justifyContent: "center", gap: 8 }}
          onKeyDown={keys}
        >
          <PushButton
            label="OK"
            isDefault
            onClick={() => onDone(what)}
            testID="end-ok"
          />
          <PushButton label="Cancel" onClick={onCancel} testID="end-cancel" />
          <KeyTaker />
        </View>
      </FormView>
    </View>
  ) : (
    <View
      style={{
        width: w,
        backgroundColor: C.base,
        borderWidth: 1,
        borderColor: C.surface1,
        borderRadius: 12,
        shadow: 16,
        padding: 18,
      }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      <FormView
        form={form}
        onEnter={() => onDone(what)}
        onEscape={onCancel}
        style={{ gap: 10 }}
      >
        <Text style={{ fontWeight: "bold", fontSize: 18 }}>
          What should the computer do?
        </Text>
        <View style={{ gap: 4 }} onKeyDown={keys}>
          {choices.map(([c, t]) => (
            <Button
              key={c}
              testID={`end-${c}`}
              onClick={() => setWhat(c)}
              color={what === c ? mix(theme.accent, C.base, 0.6) : C.surface0}
              style={{
                justifyContent: "start",
                alignItems: "start",
                paddingX: 12,
                paddingY: 8,
              }}
            >
              <Text>{t.replace("&", "")}</Text>
            </Button>
          ))}
          <KeyTaker />
        </View>
        <View style={{ flexDirection: "row", justifyContent: "end", gap: 8 }}>
          <Button
            testID="end-ok"
            onClick={() => onDone(what)}
            color={theme.accent}
            textColor={C.crust}
            style={{ width: 90, height: 32 }}
          >
            OK
          </Button>
          <Button
            testID="end-cancel"
            onClick={onCancel}
            color={C.surface0}
            style={{ width: 90, height: 32 }}
          >
            Cancel
          </Button>
        </View>
      </FormView>
    </View>
  );
  return (
    // (Classic: the desktop behind it is dithered, as Windows 95's was.)
    <View
      testID="end-dialog"
      focusScope
      image={classic ? VEIL : undefined}
      imageTile={classic}
      style={{
        position: "absolute",
        left: 0,
        top: 0,
        width,
        height,
        alignItems: "center",
        justifyContent: "center",
        ...(classic ? {} : { backgroundColor: 0x000000, backgroundAlpha: 130 }),
      }}
      onMouseDown={(e) => e.stopPropagation()}
    >
      {body}
    </View>
  );
}

/** Every other pixel black. */
const VEIL = {
  pixels: Uint32Array.of(0xff000000, 0, 0, 0xff000000),
  width: 2,
  height: 2,
};

/** Takes the keyboard for what's around it. */
function KeyTaker() {
  return (
    <View autoFocus style={{ width: 0, height: 0 }} onKeyDown={() => {}} />
  );
}

function Choice({
  label,
  on,
  onPick,
  testID,
}: {
  label: string;
  on: boolean;
  onPick: () => void;
  testID: string;
}) {
  return (
    <View
      testID={testID}
      style={{ flexDirection: "row", alignItems: "center", gap: 6, height: 18 }}
      onMouseDown={(e) => (e.stopPropagation(), onPick())}
    >
      <View
        style={{
          width: 12,
          height: 12,
          borderRadius: 6,
          borderWidth: 1,
          borderColor: 0x808080,
          backgroundColor: 0xffffff,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {on ? (
          <View style={{ width: 4, height: 4, backgroundColor: BLACK }} />
        ) : null}
      </View>
      <Mnemonic label={label} />
    </View>
  );
}
