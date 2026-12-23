// Volume Control: Windows 98's sndvol32, in Win95 chrome whatever the look.
// A column for the output's master volume and mute, then one for each audio
// session that has played something: the system's sounds, and each app
// window the shell started (aud/mixer.ts: the session's name is the
// shell's, not the app's). The window fits its columns. Letting go of the
// master's or the system sounds' slider dings at the new level, as Windows'.
// (In the aero look: ../aero/volume.tsx.)
import { useControlColors, useSeven } from "@/shell/aero/controls";
import { VolumeMixer } from "@/shell/aero/volume";
import { useEffect, useLayoutEffect, useReducer } from "react";
import { Text, View } from "@/react-fb";
import {
  audioSessions,
  defaultMixer,
  onLevels,
  setSessionLevel,
  systemSession,
} from "@/aud/mixer";
import { systemSound } from "@/aud/sounds";
import type { AppProps } from "@/shell/app-list";
import { useWM } from "@/shell/wm";
import {
  BLACK,
  CheckBox,
  FACE,
  FONT,
  SHADOW,
  Trackbar,
  WHITE,
} from "./paint/widgets";

const COL_W = 96;
const H = 248;

type Column = {
  key: string;
  title: string;
  volume: number;
  muted: boolean;
  mute: string;
  set: (volume: number, muted: boolean) => void;
  beeps: boolean;
};

/** The columns: the output's, then each session's. */
export function volumeColumns(): Column[] {
  const m = defaultMixer();
  if (m === null) return [];
  return [
    {
      key: "master",
      title: "Volume Control",
      volume: m.volume,
      muted: m.muted,
      mute: "&Mute all",
      set: (v, mu) => m.setVolume(v, mu),
      beeps: true,
    },
    ...audioSessions().map((s, i) => ({
      key: `s${i}`,
      title: s.label,
      volume: s.volume,
      muted: s.muted,
      mute: "&Mute",
      set: (v: number, mu: boolean) => setSessionLevel(s, v, mu),
      beeps: s === systemSession,
    })),
  ];
}

/** Redraws when a level changes or a session comes or goes. */
export function useLevels(): void {
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  useEffect(() => onLevels(rerender), []);
}

/** In the aero look it's Windows 7's Volume Mixer. */
export function VolumeControl(props: AppProps) {
  useLevels();
  return useSeven() ? <VolumeMixer id={props.id} /> : <Control {...props} />;
}

function Control({ id }: AppProps) {
  const { FACE, BLACK, FAMILY, FONT, SHADOW, WHITE, STATUS } =
    useControlColors();
  const wm = useWM();
  const cols = volumeColumns();
  const m = defaultMixer();
  useLayoutEffect(
    () => wm.fit(id, Math.max(1, cols.length) * COL_W + 8, H),
    [cols.length],
  );
  return (
    <View
      testID="volume"
      style={{
        flexGrow: 1,
        backgroundColor: FACE,
        color: BLACK,
        fontFamily: FAMILY,
        fontSize: FONT,
      }}
    >
      {m === null ? (
        <View style={{ flexGrow: 1, padding: 12 }}>
          <Text style={{ fontSize: FONT }}>
            There are no active mixer devices available.
          </Text>
        </View>
      ) : (
        <View style={{ flexGrow: 1, flexDirection: "row", padding: 4 }}>
          {cols.map((c, i) => (
            <View key={c.key} style={{ width: COL_W, flexDirection: "row" }}>
              {/* Etched lines between the columns, and a gap after the master's, as sndvol32 has. */}
              {i > 0 ? (
                <View style={{ width: 2, flexDirection: "row" }}>
                  <View style={{ width: 1, backgroundColor: SHADOW }} />
                  <View style={{ width: 1, backgroundColor: WHITE }} />
                </View>
              ) : null}
              <View
                testID={`volume-col-${c.title}`}
                style={{
                  flexGrow: 1,
                  alignItems: "center",
                  gap: 6,
                  paddingTop: 4,
                }}
              >
                <Text
                  numberOfLines={1}
                  style={{
                    fontSize: FONT,
                    fontWeight: i === 0 ? "bold" : "normal",
                  }}
                >
                  {c.title}
                </Text>
                <Text
                  style={{ fontSize: FONT, alignSelf: "start", paddingLeft: 8 }}
                >
                  Volume:
                </Text>
                <Trackbar
                  value={c.volume}
                  length={130}
                  onChange={(v) => c.set(v, c.muted)}
                  onDone={c.beeps ? () => systemSound("ding") : undefined}
                  testID={`volume-slider-${c.title}`}
                />
                <CheckBox
                  label={c.mute}
                  on={c.muted}
                  onToggle={() => c.set(c.volume, !c.muted)}
                  testID={`volume-mute-${c.title}`}
                />
              </View>
            </View>
          ))}
        </View>
      )}
      <View
        style={{
          height: 20,
          ...STATUS,
          justifyContent: "center",
          paddingX: 4,
          margin: 2,
        }}
      >
        <Text numberOfLines={1} style={{ fontSize: FONT }}>
          {m === null ? "" : m.pcm.describe()}
        </Text>
      </View>
    </View>
  );
}
