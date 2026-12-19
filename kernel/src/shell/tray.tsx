// The taskbar's notification area: an icon for each applet, beside the
// clock. A click opens the applet's flyout over the taskbar (a press
// elsewhere closes it); a double click opens its app. The volume applet is
// Windows 98's: its speaker (crossed out when muted), a flyout with the
// master volume and mute, and Volume Control on a double click. The
// keyboard's, there for who has more than one layout, is the one in use's
// short name, a flyout to choose another, and Settings on a double click.
// The power applet, there for who has a battery, is Windows 98's Power
// Meter: a plug on AC power, else the battery as full as it is, and a
// flyout with the power source and each battery's charge.
import { useEffect, useReducer } from "react";
import type { ReactNode } from "react";
import { Text, View } from "@/react-fb";
import { bitmap } from "@/fb";
import type { IconName, Surface } from "@/fb";
import {
  batteryPercent,
  powerSupplies,
  watchPowerSupplies,
} from "@/hw/acpi/battery";
import { defaultMixer } from "@/aud/mixer";
import { systemSound } from "@/aud/sounds";
import {
  BLACK,
  CHECK,
  CheckBox,
  FACE,
  FONT,
  Pixels,
  PushButton,
  Trackbar,
} from "./apps/paint/widgets";
import { useLevels } from "./apps/volume";
import type { WM } from "./wm";
import { useSystem } from "@/store";
import { dialStats, hangUp, useDialUp } from "@/net/dialup";
import { ConnectionFacts, useTicker } from "./apps/dialup";

export type TrayApplet = {
  id: string;
  /** Its icon as things are now (drawn at 16 x 16), a picture of its own, or what it says instead. */
  icon(): IconName | { text: string } | { image: Surface };
  /** Whether it shows (the volume applet: there is a sound device). */
  available(): boolean;
  /** What a click opens over the taskbar. */
  Flyout(props: { close: () => void }): ReactNode;
  /** What a double click opens (nothing, without one). */
  app?: string;
};

// ---- Volume ----

function VolumeFlyout({ close }: { close: () => void }) {
  useLevels();
  const m = defaultMixer();
  if (m === null) return null;
  return (
    <View
      testID="tray-volume-flyout"
      focusScope
      autoFocus
      style={{
        width: 72,
        backgroundColor: FACE,
        bevel: "window",
        padding: 6,
        gap: 6,
        alignItems: "center",
        color: BLACK,
        fontFamily: "pixel",
        fontSize: FONT,
      }}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.key === "Escape" && close()}
    >
      <Text style={{ fontSize: FONT }}>Volume</Text>
      <Trackbar
        value={m.volume}
        length={100}
        onChange={(v) => m.setVolume(v, m.muted)}
        onDone={() => systemSound("ding")}
        testID="tray-volume-slider"
      />
      <CheckBox
        label="&Mute"
        on={m.muted}
        onToggle={() => m.setVolume(m.volume, !m.muted)}
        testID="tray-volume-mute"
      />
    </View>
  );
}

const volume: TrayApplet = {
  id: "volume",
  icon: () => (defaultMixer()?.muted ? "speaker_muted" : "speaker"),
  available: () => defaultMixer() !== null,
  Flyout: VolumeFlyout,
  app: "volume",
};

// ---- Keyboard layouts ----

function KeyboardFlyout({ close }: { close: () => void }) {
  const layouts = useSystem((s) => s.layouts);
  const keyboards = useSystem((s) => s.keyboards);
  const keyboard = useSystem((s) => s.keyboard);
  const setKeyboards = useSystem((s) => s.setKeyboards);
  return (
    <View
      testID="tray-keyboard-flyout"
      focusScope
      autoFocus
      style={{
        backgroundColor: FACE,
        bevel: "window",
        padding: 3,
        color: BLACK,
        fontFamily: "pixel",
        fontSize: FONT,
      }}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.key === "Escape" && close()}
    >
      {keyboards.map((id) => {
        const l = layouts.find((x) => x.id === id);
        if (l === undefined) return null;
        const on = id === keyboard;
        return (
          <View
            key={id}
            testID={`tray-keyboard-${id}`}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 6,
              paddingHorizontal: 6,
              paddingVertical: 2,
            }}
            onClick={() => {
              setKeyboards(keyboards, id);
              close();
            }}
          >
            <View style={{ width: 8 }}>
              {on ? <Pixels img={CHECK} /> : null}
            </View>
            <Text style={{ fontSize: FONT, width: 24, fontWeight: "bold" }}>
              {l.short}
            </Text>
            <Text style={{ fontSize: FONT }}>{l.name}</Text>
          </View>
        );
      })}
    </View>
  );
}

const keyboard: TrayApplet = {
  id: "keyboard",
  icon: () => {
    const { layouts, keyboard: id } = useSystem.getState();
    return {
      text: layouts.find((l) => l.id === id)?.short ?? id.toUpperCase(),
    };
  },
  available: () => useSystem.getState().keyboards.length > 1,
  Flyout: KeyboardFlyout,
  app: "settings",
};

// ---- Power ----

/** Re-renders when a battery, an AC adapter or a lid changes. */
function usePower(): void {
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  useEffect(() => watchPowerSupplies(rerender), []);
}

const PLUG = bitmap(
  [
    "................",
    "................",
    "....k...k.......",
    "....k...k.......",
    "....k...k.......",
    "..kkkkkkkkk.....",
    "..kwwwwwwwk.....",
    "..kwwwwwwwk.....",
    "..kwwwwwwwk.....",
    "...kwwwwwk......",
    "....kwwwk.......",
    ".....kkk........",
    "......k.........",
    "......kkkkkkkk..",
    "................",
    "................",
  ],
  { k: 0x000000, w: 0xc0c0c0 },
);

const batteries = new Map<number, Surface>();

/** A battery lying down, filled `level` of its ten columns: green, yellow under a third, red under a tenth. */
function batteryIcon(percent: number | null): Surface {
  const level = percent === null ? 0 : Math.round(percent / 10);
  const key = percent === null ? -1 : level;
  const had = batteries.get(key);
  if (had !== undefined) return had;
  const fill =
    percent === null ? "w" : percent < 10 ? "r" : percent < 33 ? "y" : "g";
  const inside = "".padEnd(level, fill).padEnd(10, "w");
  const row = `.k${inside}kk..`;
  const img = bitmap(
    [
      "................",
      "................",
      "................",
      "................",
      ".kkkkkkkkkkkk...",
      row.slice(0, 13) + "...",
      row,
      row,
      row,
      row.slice(0, 13) + "...",
      ".kkkkkkkkkkkk...",
      "................",
      "................",
      "................",
      "................",
      "................",
    ],
    { k: 0x000000, g: 0x00a000, y: 0xe0c000, r: 0xd00000, w: 0xffffff },
  );
  batteries.set(key, img);
  return img;
}

function onAc(): boolean | null {
  const a = powerSupplies().adapters;
  if (a.length === 0) return null;
  return a.some((x) => x.online === true);
}

function PowerFlyout({ close }: { close: () => void }) {
  usePower();
  const ac = onAc();
  const present = powerSupplies().batteries;
  return (
    <View
      testID="tray-power-flyout"
      focusScope
      autoFocus
      style={{
        backgroundColor: FACE,
        bevel: "window",
        padding: 6,
        gap: 4,
        color: BLACK,
        fontFamily: "pixel",
        fontSize: FONT,
      }}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.key === "Escape" && close()}
    >
      <Text style={{ fontSize: FONT }}>
        {`Power source: ${ac === null ? "unknown" : ac ? "AC power" : "Batteries"}`}
      </Text>
      {present.map((b, i) => {
        const pct = batteryPercent(b);
        const s = b.status;
        const what = !b.present
          ? "not present"
          : `${pct === null ? "charge unknown" : `${pct}% remaining`}${s?.charging ? " (charging)" : ""}${s?.critical ? " (critical)" : ""}`;
        return (
          <Text
            key={i}
            testID={`tray-power-battery-${i + 1}`}
            style={{ fontSize: FONT }}
          >
            {`Battery ${i + 1}: ${what}`}
          </Text>
        );
      })}
    </View>
  );
}

const power: TrayApplet = {
  id: "power",
  icon: () => {
    if (onAc() === true) return { image: PLUG };
    const first = powerSupplies().batteries.find((b) => b.present);
    return { image: batteryIcon(first ? batteryPercent(first) : null) };
  },
  available: () => powerSupplies().batteries.length > 0,
  Flyout: PowerFlyout,
};

// ---- Dial-Up Networking ----

/** The bytes when the icon was last drawn, for its lights. */
let lastReceived = 0;
let lastSent = 0;

function DialUpFlyout({ close }: { close: () => void }) {
  const name = useDialUp((s) => s.name);
  return (
    <View
      testID="tray-dialup-flyout"
      focusScope
      autoFocus
      style={{
        backgroundColor: FACE,
        bevel: "window",
        padding: 8,
        gap: 8,
        color: BLACK,
        fontFamily: "pixel",
        fontSize: FONT,
      }}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.key === "Escape" && close()}
    >
      <Text style={{ fontSize: FONT, fontWeight: "bold" }}>
        {`Connected to ${name}`}
      </Text>
      <ConnectionFacts />
      <View style={{ alignItems: "flex-end" }}>
        <PushButton
          label="Disconnect"
          width={84}
          onClick={() => {
            hangUp();
            close();
          }}
          testID="tray-dialup-disconnect"
        />
      </View>
    </View>
  );
}

const dialup: TrayApplet = {
  id: "dialup",
  icon: () => {
    const { received, sent } = dialStats();
    const rx = received !== lastReceived;
    const tx = sent !== lastSent;
    lastReceived = received;
    lastSent = sent;
    return rx && tx
      ? "dialup_both"
      : rx
        ? "dialup_rx"
        : tx
          ? "dialup_tx"
          : "dialup_idle";
  },
  available: () => useDialUp.getState().state === "connected",
  Flyout: DialUpFlyout,
  app: "dialup-status",
};

export const APPLETS: TrayApplet[] = [dialup, keyboard, power, volume];

// ---- The area ----

/** The applets' icons; `open` is the applet whose flyout is open. */
export function Tray({
  open,
  setOpen,
  wm,
}: {
  open: string | null;
  setOpen: (id: string | null) => void;
  wm: WM;
}) {
  useLevels();
  useSystem((s) => s.keyboard);
  useSystem((s) => s.keyboards);
  useSystem((s) => s.layouts);
  usePower();
  // The two computers light up as bytes go.
  useTicker(useDialUp((s) => s.state) === "connected", 300);
  const shown = APPLETS.filter((a) => a.available());
  if (!shown.length) return null;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
      {shown.map((a) => {
        const icon = a.icon();
        const text =
          typeof icon === "object" && "text" in icon ? icon.text : null;
        const image =
          typeof icon === "object" && "image" in icon ? icon.image : null;
        return (
          <View
            key={a.id}
            testID={`tray-${a.id}`}
            image={image ?? undefined}
            style={
              image !== null
                ? { width: 16, height: 16 }
                : text === null
                  ? { width: 16, height: 16, icon: icon as IconName }
                  : {
                      height: 16,
                      minWidth: 16,
                      justifyContent: "center",
                      alignItems: "center",
                    }
            }
            onMouseDown={(e) => e.stopPropagation()}
            onClick={() => setOpen(open === a.id ? null : a.id)}
            onDoubleClick={() => {
              setOpen(null);
              if (a.app !== undefined) wm.open(a.app);
            }}
          >
            {text === null ? null : (
              <Text style={{ fontWeight: "bold" }}>{text}</Text>
            )}
          </View>
        );
      })}
    </View>
  );
}

/** The open applet's flyout, at the bottom right over the taskbar (`bottom` is its height). */
export function TrayFlyout({
  open,
  close,
  bottom,
}: {
  open: string | null;
  close: () => void;
  bottom: number;
}) {
  const a = APPLETS.find((x) => x.id === open);
  if (a === undefined) return null;
  return (
    <View style={{ position: "absolute", right: 4, bottom: bottom + 2 }}>
      <a.Flyout close={close} />
    </View>
  );
}
