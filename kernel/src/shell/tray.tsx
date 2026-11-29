// The taskbar's notification area: an icon for each applet, beside the
// clock. A click opens the applet's flyout over the taskbar (a press
// elsewhere closes it); a double click opens its app. The volume applet is
// Windows 98's: its speaker (crossed out when muted), a flyout with the
// master volume and mute, and Volume Control on a double click.
import type { ReactNode } from "react";
import { Text, View } from "../react-fb";
import type { IconName } from "../fb";
import { defaultMixer } from "../aud/mixer";
import { systemSound } from "../aud/sounds";
import { BLACK, CheckBox, FACE, FONT, Trackbar } from "./apps/paint/widgets";
import { useLevels } from "./apps/volume";
import type { WM } from "./wm";

export type TrayApplet = {
  id: string;
  /** Its icon as things are now (drawn at 16 x 16). */
  icon(): IconName;
  /** Whether it shows (the volume applet: there is a sound device). */
  available(): boolean;
  /** What a click opens over the taskbar. */
  Flyout(props: { close: () => void }): ReactNode;
  /** What a double click opens. */
  app: string;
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
      style={{ width: 72, backgroundColor: FACE, bevel: "window", padding: 6, gap: 6, alignItems: "center", color: BLACK, fontFamily: "pixel", fontSize: FONT }}
      onMouseDown={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.key === "Escape" && close()}
    >
      <Text style={{ fontSize: FONT }}>Volume</Text>
      <Trackbar value={m.volume} length={100} onChange={(v) => m.setVolume(v, m.muted)} onDone={() => systemSound("ding")} testID="tray-volume-slider" />
      <CheckBox label="&Mute" on={m.muted} onToggle={() => m.setVolume(m.volume, !m.muted)} testID="tray-volume-mute" />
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

export const APPLETS: TrayApplet[] = [volume];

// ---- The area ----

/** The applets' icons; `open` is the applet whose flyout is open. */
export function Tray({ open, setOpen, wm }: { open: string | null; setOpen: (id: string | null) => void; wm: WM }) {
  useLevels();
  const shown = APPLETS.filter((a) => a.available());
  if (!shown.length) return null;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
      {shown.map((a) => (
        <View
          key={a.id}
          testID={`tray-${a.id}`}
          style={{ width: 16, height: 16, icon: a.icon() }}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={() => setOpen(open === a.id ? null : a.id)}
          onDoubleClick={() => {
            setOpen(null);
            wm.open(a.app);
          }}
        />
      ))}
    </View>
  );
}

/** The open applet's flyout, at the bottom right over the taskbar (`bottom` is its height). */
export function TrayFlyout({ open, close, bottom }: { open: string | null; close: () => void; bottom: number }) {
  const a = APPLETS.find((x) => x.id === open);
  if (a === undefined) return null;
  return (
    <View style={{ position: "absolute", right: 4, bottom: bottom + 2 }}>
      <a.Flyout close={close} />
    </View>
  );
}
