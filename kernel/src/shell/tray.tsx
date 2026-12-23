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
import type { Style } from "@/react-fb";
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
  WHITE,
} from "./apps/paint/widgets";
import { useLevels } from "./apps/volume";
import type { WM } from "./wm";
import { useSystem } from "@/store";
import { dialStats, hangUp, useDialUp } from "@/net/dialup";
import { ConnectionFacts, useTicker } from "./apps/dialup";
import { allNics } from "@/net/nic";
import { route } from "@/net/stack";
import { aeroName } from "./aero/controls-names";
import { AeroFlyout, AeroTrayIcon, FlyoutPage, trayText } from "./aero/tray";
import { VolumePopup } from "./aero/volume";
import { useAero } from "./theme";

export type TrayApplet = {
  id: string;
  /** Its icon as things are now (drawn at 16 x 16), a picture of its own, or what it says instead. */
  icon(): IconName | { text: string } | { image: Surface };
  /** Its icon in the aero look, if that's another; null is the triangle for hidden icons. */
  aeroIcon?(): IconName | null;
  /** Whether it shows (the volume applet: there is a sound device). */
  available(): boolean;
  /** What a click opens over the taskbar. */
  Flyout(props: { close: () => void; wm: WM }): ReactNode;
  /** What a double click opens (nothing, without one). */
  app?: string;
};

/** What a flyout is on: Windows 95's gray panel, or in the aero look white, in a frame of glass that's drawn around it (AeroFlyout). */
function usePanel(): Style {
  return useAero()
    ? { ...trayText, backgroundColor: WHITE }
    : {
        backgroundColor: FACE,
        bevel: "window",
        color: BLACK,
        fontFamily: "pixel",
        fontSize: FONT,
      };
}

// ---- Volume ----

function VolumeFlyout({ close, wm }: { close: () => void; wm: WM }) {
  const panel = usePanel();
  const aero = useAero();
  useLevels();
  const m = defaultMixer();
  if (m === null) return null;
  if (aero) return <VolumePopup m={m} close={close} wm={wm} />;
  return (
    <View
      testID="tray-volume-flyout"
      focusScope
      autoFocus
      style={{
        width: 72,
        ...panel,
        padding: 6,
        gap: 6,
        alignItems: "center",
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
  aeroIcon: () => {
    const m = defaultMixer();
    if (m === null) return "aero_tray_speaker_none";
    if (m.muted) return "aero_tray_speaker_muted";
    if (m.volume === 0) return "aero_tray_speaker_0";
    return m.volume <= 33
      ? "aero_tray_speaker_1"
      : m.volume <= 66
        ? "aero_tray_speaker_2"
        : "aero_tray_speaker_3";
  },
  available: () => defaultMixer() !== null,
  Flyout: VolumeFlyout,
  app: "volume",
};

// ---- Keyboard layouts ----

function KeyboardFlyout({ close }: { close: () => void }) {
  const panel = usePanel();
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
        ...panel,
        padding: 3,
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
  const panel = usePanel();
  usePower();
  const ac = onAc();
  const present = powerSupplies().batteries;
  return (
    <View
      testID="tray-power-flyout"
      focusScope
      autoFocus
      style={{
        ...panel,
        padding: 6,
        gap: 4,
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
  const panel = usePanel();
  const name = useDialUp((s) => s.name);
  return (
    <View
      testID="tray-dialup-flyout"
      focusScope
      autoFocus
      style={{
        ...panel,
        padding: 8,
        gap: 8,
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

// ---- What only Windows 7's area has ----

const hidden: TrayApplet = {
  id: "hidden",
  icon: () => "settings",
  aeroIcon: () => null,
  available: () => true,
  // (None are hidden.)
  Flyout: ({ close, wm }) => (
    <FlyoutPage
      testID="tray-hidden-flyout"
      width={148}
      link="Customize..."
      onLink={() => wm.open("settings")}
      close={close}
    >
      <View style={{ height: 24 }} />
    </FlyoutPage>
  ),
};

const actions: TrayApplet = {
  id: "actions",
  icon: () => "settings",
  aeroIcon: () => "aero_tray_flag",
  available: () => true,
  Flyout: ({ close, wm }) => {
    const name = "System Properties";
    const system = useAero() ? aeroName("devices", name) : name;
    return (
      <FlyoutPage
        testID="tray-actions-flyout"
        width={290}
        link={`Open ${system}`}
        onLink={() => wm.open("devices")}
        close={close}
      >
        <Text style={{ color: 0x0066cc, fontWeight: "bold" }}>
          No current issues detected
        </Text>
        <Text>There are no messages for you to look at.</Text>
      </FlyoutPage>
    );
  },
};

/** Whether a packet to the Internet would go anywhere. */
const online = (): boolean => route(0x08080808) !== null;
const network: TrayApplet = {
  id: "network",
  icon: () => "dialup_idle",
  aeroIcon: () =>
    online()
      ? "aero_tray_network"
      : allNics().some((n) => n.link)
        ? "aero_tray_network_limited"
        : "aero_tray_network_none",
  available: () => true,
  Flyout: ({ close, wm }) => {
    const aero = useAero();
    const dialed = useDialUp((s) => s.state) === "connected";
    if (dialed) return <DialUpFlyout close={close} />;
    const wired = allNics().some((n) => n.link);
    const [id, name] = wired
      ? ["network", "Network Neighborhood"]
      : ["dialup", "Dial-Up Networking"];
    return (
      <FlyoutPage
        testID="tray-network-flyout"
        width={290}
        link={`Open ${aero ? aeroName(id, name) : name}`}
        onLink={() => wm.open(id)}
        close={close}
      >
        <Text style={{ color: 0x1e3287 }}>
          {wired ? "Currently connected to:" : "Not connected"}
        </Text>
        <Text>
          {wired
            ? `Network: ${online() ? "Internet access" : "No Internet access"}`
            : "Connections are available"}
        </Text>
      </FlyoutPage>
    );
  },
};

/** The aero look's, in Windows 7's order. The network's is Dial-Up Networking's, too. */
const AERO_APPLETS: TrayApplet[] = [
  hidden,
  keyboard,
  actions,
  power,
  network,
  volume,
];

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
  const aero = useAero();
  const connected = useDialUp((s) => s.state) === "connected";
  // (In the aero look the network's icon says whether it's there.)
  useTicker(connected || aero, connected ? 300 : 2000);
  const shown = (aero ? AERO_APPLETS : APPLETS).filter((a) => a.available());
  if (!shown.length) return null;
  if (aero)
    return (
      <View style={{ flexDirection: "row", alignItems: "center" }}>
        {shown.map((a) => {
          const icon = a.aeroIcon !== undefined ? a.aeroIcon() : a.icon();
          return (
            <AeroTrayIcon
              key={a.id}
              id={a.id}
              icon={
                icon !== null && typeof icon === "object" && "image" in icon
                  ? icon.image
                  : icon
              }
              open={open === a.id}
              onClick={() => setOpen(open === a.id ? null : a.id)}
              onDoubleClick={() => {
                setOpen(null);
                if (a.app !== undefined) wm.open(a.app);
              }}
            />
          );
        })}
      </View>
    );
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
  wm,
}: {
  open: string | null;
  close: () => void;
  wm: WM;
  bottom: number;
}) {
  const aero = useAero();
  const a = (aero ? AERO_APPLETS : APPLETS).find((x) => x.id === open);
  if (a === undefined) return null;
  if (aero)
    return (
      <AeroFlyout bottom={bottom} right={a === hidden ? 120 : undefined}>
        <a.Flyout close={close} wm={wm} />
      </AeroFlyout>
    );
  return (
    <View style={{ position: "absolute", right: 4, bottom: bottom + 2 }}>
      <a.Flyout close={close} wm={wm} />
    </View>
  );
}
