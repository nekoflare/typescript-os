// The aero look's logon screen, Windows 7's: on a light blue background a
// framed picture of who logs on, their name, and a password with a round
// button beside it; with more than one account, everybody's pictures first.
// The red button in the corner shuts the computer down.
import { useMemo, useState } from "react";
import type { ReactNode } from "react";
import type { Account } from "@/accounts";
import { hostname } from "@/config";
import { Text, View } from "@/react-fb";
import type { KeyEvent, Style } from "@/react-fb";
import type { Surface } from "@/fb";
import { FormView, TextInput, useForm } from "../form";
import type { FieldLook } from "../form";
import { pictureOf } from "../logon";
import { artWallpaper } from "./controls";
import { CAPTION_CLOSE, GLASS_HOT } from "./glass";
import { UserTile } from "./user-tile";

/** What logon.tsx's useLogon gives. */
type LogonState = {
  users: Account[];
  who: Account | undefined;
  choose: (name: string) => void;
  password: string;
  setPassword: (p: string) => void;
  error: string | null;
  busy: boolean;
  submit: () => void;
};

const nameOf = (u: Account): string => u.fullName || u.name;
/** White text on the picture, with the shadow Windows 7's has. */
const onPicture: Style = {
  color: 0xffffff,
  textGlow: { color: 0x0a2a50, alpha: 190, radius: 4 },
  paddingHorizontal: 6,
  paddingVertical: 4,
};

const FIELD: FieldLook = {
  family: "segoe",
  size: 12,
  height: 25,
  color: 0x000000,
  background: 0xffffff,
  mark: 0x3399ff,
  markText: 0xffffff,
  dot: "●",
  edge: { borderWidth: 1, borderColor: 0x5a7fa8, borderRadius: 2 },
};

/** Somebody's picture, big: lit under the pointer. */
function Person({
  user,
  size,
  onClick,
  testID,
}: {
  user: Account;
  size: number;
  onClick?: () => void;
  testID?: string;
}): ReactNode {
  const [hover, setHover] = useState(false);
  const room = 12;
  const lit = hover && onClick !== undefined;
  return (
    <View
      testID={testID}
      style={{
        alignItems: "center",
        padding: room,
        borderWidth: 1,
        borderColor: GLASS_HOT.edge.color,
        borderAlpha: lit ? 170 : 0,
        borderRadius: 6,
        innerBorder: lit ? GLASS_HOT.light : undefined,
        gradient: lit ? GLASS_HOT.gradient : undefined,
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onClick={onClick}
    >
      <UserTile icon={pictureOf(user)} size={size} />
      {onClick === undefined ? null : (
        <Text numberOfLines={1} style={{ ...onPicture, fontSize: 15 }}>
          {nameOf(user)}
        </Text>
      )}
    </View>
  );
}

/** The round blue button with an arrow. */
function Go({ onClick }: { onClick: () => void }): ReactNode {
  const [hover, setHover] = useState(false);
  const [down, setDown] = useState(false);
  const k = down ? 0 : hover ? 2 : 1;
  const [top, middle, bottom, light] = [
    [0x5f8fb4, 0x1f5f95, 0x2a7ab0, 0x3fb0d8],
    [0xa8d0ee, 0x2f7fc4, 0x3a98d8, 0x7fe0ff],
    [0xd0ecff, 0x46a4e8, 0x4fbcf4, 0xb0f6ff],
  ][k];
  return (
    <View
      testID="logon-ok"
      style={{
        width: 30,
        height: 30,
        borderRadius: 15,
        borderWidth: 1,
        borderColor: 0x0c3058,
        borderAlpha: 220,
        innerBorder: { color: 0xffffff, alpha: hover ? 230 : 170 },
        gradient: [
          { at: 0, color: top, alpha: 255 },
          { at: 0.48, color: middle, alpha: 255 },
          { at: 0.5, color: middle, alpha: 255 },
          { at: 1, color: bottom, alpha: 255 },
        ],
        glow: { color: light, alpha: 190, radius: 14 },
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => {
        setHover(false);
        setDown(false);
      }}
      onMouseDown={() => setDown(true)}
      onMouseUp={() => setDown(false)}
      onClick={onClick}
    >
      {ARROW.map(([y, x0, x1]) => (
        <View
          key={y}
          style={{
            position: "absolute",
            left: 7 + x0,
            top: 8 + y,
            width: x1 - x0,
            height: 1,
            backgroundColor: 0xffffff,
          }}
        />
      ))}
    </View>
  );
}
/** Its arrow, by rows: from where to where. */
const ARROW: [number, number, number][] = [
  [0, 7, 9],
  [1, 7, 10],
  [2, 8, 11],
  [3, 9, 12],
  [4, 9, 13],
  [5, 0, 14],
  [6, 0, 15],
  [7, 0, 14],
  [8, 9, 13],
  [9, 9, 12],
  [10, 8, 11],
  [11, 7, 10],
  [12, 7, 9],
];

/** A button of glass on the picture: Switch User. */
function GlassButton({
  label,
  onClick,
  testID,
}: {
  label: string;
  onClick: () => void;
  testID: string;
}): ReactNode {
  const [hover, setHover] = useState(false);
  return (
    <View
      testID={testID}
      style={{
        height: 28,
        minWidth: 93,
        paddingHorizontal: 12,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: 1,
        borderColor: 0x0c2c50,
        borderAlpha: 200,
        borderRadius: 3,
        innerBorder: { color: 0xffffff, alpha: hover ? 190 : 110 },
        gradient: [
          { at: 0, color: 0xffffff, alpha: hover ? 150 : 95 },
          { at: 0.5, color: 0xffffff, alpha: hover ? 70 : 35 },
          { at: 0.5, color: 0x08305c, alpha: hover ? 30 : 70 },
          { at: 1, color: 0x4aa0dc, alpha: hover ? 120 : 60 },
        ],
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onClick={onClick}
    >
      <Text style={{ fontSize: 12, color: 0xffffff }}>{label}</Text>
    </View>
  );
}

/** The red button that shuts down. */
function PowerButton({ onClick }: { onClick: () => void }): ReactNode {
  const [hover, setHover] = useState(false);
  const [down, setDown] = useState(false);
  const look = CAPTION_CLOSE[down ? "pressed" : hover ? "hover" : "rest"];
  const sign = usePowerSign();
  return (
    <View
      testID="logon-shutdown"
      style={{
        width: 38,
        height: 28,
        alignItems: "center",
        justifyContent: "center",
        borderWidth: 1,
        borderColor: look.edge.color,
        borderAlpha: look.edge.alpha,
        borderRadius: 4,
        innerBorder: look.inner,
        gradient: look.gradient,
        glow: look.glow,
      }}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => {
        setHover(false);
        setDown(false);
      }}
      onMouseDown={() => setDown(true)}
      onMouseUp={() => setDown(false)}
      onClick={onClick}
    >
      <View image={sign} style={{ width: sign.width, height: sign.height }} />
    </View>
  );
}
/** The sign for on and off (an open ring with a line in the gap), white. */
function usePowerSign(): Surface {
  return useMemo(() => {
    const n = 17;
    const pixels = new Uint32Array(n * n);
    const mid = (n - 1) / 2;
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++) {
        const [dx, dy] = [x - mid, y - mid - 0.5];
        const r = Math.hypot(dx, dy);
        // How much of the pixel the ring, less its gap, and the line cover.
        const ring = Math.max(0, Math.min(1, 1.6 - Math.abs(r - 6)));
        const gap = dy < 0 && Math.abs(dx) < 3.2;
        const bar =
          dy < 0.5 && dy > -8.5
            ? Math.max(0, Math.min(1, 1.5 - Math.abs(dx)))
            : 0;
        const a = Math.round(255 * Math.max(gap ? 0 : ring, bar));
        pixels[y * n + x] = ((a << 24) | (a << 16) | (a << 8) | a) >>> 0;
      }
    return { pixels, width: n, height: n };
  }, []);
}

export function AeroLogon({
  width,
  height,
  logon: l,
  onShutdown,
}: {
  width: number;
  height: number;
  logon: LogonState;
  onShutdown: () => void;
}): ReactNode {
  const form = useForm(["password"]);
  // (Everybody's pictures first, if there are many.)
  const [picked, setPicked] = useState(l.users.length < 2);
  const background = useMemo(
    () => artWallpaper("logon", width, height),
    [width, height],
  );
  const pick = (u: Account): void => {
    l.choose(u.name);
    setPicked(true);
  };
  const keys = (e: KeyEvent): void => {
    const at = l.users.findIndex((u) => u === l.who);
    if (!picked && (e.key === "ArrowRight" || e.key === "ArrowDown"))
      l.choose(l.users[Math.min(l.users.length - 1, at + 1)].name);
    else if (!picked && (e.key === "ArrowLeft" || e.key === "ArrowUp"))
      l.choose(l.users[Math.max(0, at - 1)].name);
    else if (e.key === "Escape" && l.users.length > 1) setPicked(false);
    else if (e.key !== "Enter") return;
    else if (picked) l.submit();
    else setPicked(true);
    e.stopPropagation();
  };
  const who = l.who;
  const top = Math.floor(height * 0.24);
  const wide = Math.min(width, 640);
  return (
    <View
      style={{ width, height, fontFamily: "segoe", fontSize: 12 }}
      onKeyDown={keys}
    >
      <View
        image={background}
        style={{ position: "absolute", left: 0, top: 0, width, height }}
      />
      {/* (Windows 7's picture is darker at its edges.) */}
      <View
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          width,
          height,
          gradient: [
            { at: 0, color: 0x03204a, alpha: 110 },
            { at: 0.3, color: 0x03204a, alpha: 20 },
            { at: 0.7, color: 0x03204a, alpha: 20 },
            { at: 1, color: 0x03204a, alpha: 130 },
          ],
        }}
      />
      {!picked ? (
        <View
          testID="logon-users"
          autoFocus
          onKeyDown={keys}
          style={{
            position: "absolute",
            left: 0,
            top: top + 40,
            width,
            flexDirection: "row",
            flexWrap: "wrap",
            justifyContent: "center",
            gap: 30,
          }}
        >
          {l.users.map((u) => (
            <Person
              key={u.name}
              testID={`logon-users-${u.name}`}
              user={u}
              size={122}
              onClick={() => pick(u)}
            />
          ))}
        </View>
      ) : who === undefined ? null : (
        <View
          style={{
            position: "absolute",
            left: Math.floor((width - wide) / 2),
            top,
            width: wide,
            alignItems: "center",
          }}
        >
          <Person user={who} size={162} />
          <Text
            style={{ ...onPicture, fontSize: 24, color: 0xffffff }}
            numberOfLines={1}
          >
            {nameOf(who)}
          </Text>
          <FormView
            form={form}
            onEnter={l.submit}
            style={{ alignItems: "center", gap: 14, paddingTop: 6 }}
          >
            {l.busy ? (
              <View style={{ height: 30, justifyContent: "center" }}>
                <Text style={{ ...onPicture, fontSize: 17 }}>Welcome</Text>
              </View>
            ) : (
              <View
                style={{
                  height: 30,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                }}
              >
                {who.password === "none" ? null : (
                  <>
                    {/* (As wide as the button, so the field is in the middle.) */}
                    <View style={{ width: 30 }} />
                    <TextInput
                      form={form}
                      name="password"
                      testID="logon-password"
                      value={l.password}
                      onChange={l.setPassword}
                      width={225}
                      password
                      look={FIELD}
                      placeholder="Password"
                    />
                  </>
                )}
                <Go onClick={l.submit} />
              </View>
            )}
            <View style={{ height: 34, alignItems: "center" }}>
              <Text testID="logon-error" style={{ ...onPicture, fontSize: 13 }}>
                {l.error ?? ""}
              </Text>
            </View>
            {l.users.length > 1 && !l.busy ? (
              <GlassButton
                testID="logon-switch"
                label="Switch User"
                onClick={() => setPicked(false)}
              />
            ) : null}
          </FormView>
        </View>
      )}
      <View
        style={{
          position: "absolute",
          left: 0,
          bottom: 26,
          width,
          alignItems: "center",
        }}
      >
        <Text style={{ ...onPicture, fontSize: 26 }}>
          {hostname() === "tsos" ? "TypeScriptOS" : hostname()}
        </Text>
      </View>
      <View style={{ position: "absolute", right: 34, bottom: 34 }}>
        <PowerButton onClick={onShutdown} />
      </View>
    </View>
  );
}
