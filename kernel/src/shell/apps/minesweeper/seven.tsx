// Windows 7's Minesweeper's dialogs, for the aero look: what's said when a
// game ends, the statistics, and the options, where the field is chosen
// (Windows 95's chose it in its menu).
import { useState } from "react";
import type { ReactNode } from "react";
import { Text, View } from "@/react-fb";
import { AppIcon } from "@/shell/ui";
import {
  CheckBox,
  Dialog,
  Group,
  PushButton,
  Radio,
  TextField,
} from "@/shell/apps/paint/widgets";
import { VIEW_EDGE, rowStyle } from "@/shell/aero/controls";
import { LEVELS, customField } from "./game";
import type { Field, Level } from "./game";

type Area = { w: number; h: number };
export type Named = Exclude<Level, "custom">;
export const LEVEL_NAMES: Record<Named, string> = {
  beginner: "Beginner",
  intermediate: "Intermediate",
  expert: "Advanced",
};

/** How games of one level went, since the app was opened. */
export type Tally = {
  played: number;
  won: number;
  /** The best times, best first. */
  best: { time: number; when: Date }[];
  /** Games won in a row (or lost, below 0), now and at most. */
  streak: number;
  mostWon: number;
  mostLost: number;
};
const BEST_KEPT = 5;
export const noTally = (): Tally => ({
  played: 0,
  won: 0,
  best: [],
  streak: 0,
  mostWon: 0,
  mostLost: 0,
});
/** A game is over: `t` with it. */
export function tallied(t: Tally, won: boolean, time: number): Tally {
  const streak = won ? Math.max(0, t.streak) + 1 : Math.min(0, t.streak) - 1;
  return {
    played: t.played + 1,
    won: t.won + (won ? 1 : 0),
    best: won
      ? [...t.best, { time, when: new Date() }]
          .sort((a, b) => a.time - b.time)
          .slice(0, BEST_KEPT)
      : t.best,
    streak,
    mostWon: Math.max(t.mostWon, streak),
    mostLost: Math.max(t.mostLost, -streak),
  };
}
const percent = (t: Tally): string =>
  `${t.played === 0 ? 0 : Math.floor((100 * t.won) / t.played)}%`;
const date = (d: Date): string =>
  `${d.getMonth() + 1}/${d.getDate()}/${d.getFullYear()}`;

const Line = ({ children }: { children: string }): ReactNode => (
  <Text numberOfLines={1}>{children}</Text>
);

/** Said when a game is over. (A custom field's games aren't counted.) */
export function GameOver({
  area,
  won,
  time,
  tally,
  onAgain,
  onRestart,
  onExit,
  onClose,
}: {
  area: Area;
  won: boolean;
  time: number;
  tally: Tally | null;
  onAgain: () => void;
  /** The same mines once more. */
  onRestart: () => void;
  onExit: () => void;
  onClose: () => void;
}): ReactNode {
  const best = tally?.best[0];
  const fastest = won && best !== undefined && best.time === time;
  return (
    <Dialog
      title={won ? "Game Won" : "Game Lost"}
      area={area}
      width={won ? 387 : 476}
      height={won ? 262 : 252}
      onClose={onClose}
      onEnter={onAgain}
      testID="mines-over"
    >
      <View style={{ alignItems: "center", gap: 12, paddingTop: 10 }}>
        <Line>
          {won
            ? "Congratulations, you won the game!"
            : "Sorry, you lost this game. Better luck next time!"}
        </Line>
        {fastest ? (
          <Line>You have the fastest time for this difficulty level!</Line>
        ) : null}
      </View>
      <View style={{ flexGrow: 1, paddingTop: 22, paddingLeft: 5, gap: 9 }}>
        <Line>{`Time: ${time} seconds`}</Line>
        {tally === null ? null : (
          <>
            {best === undefined ? null : (
              <View style={{ flexDirection: "row" }}>
                <View style={{ width: 186 }}>
                  <Line>{`Best time: ${best.time} seconds`}</Line>
                </View>
                <Line>{`Date: ${date(best.when)}`}</Line>
              </View>
            )}
            <Line>{`Games played: ${tally.played}`}</Line>
            <View style={{ flexDirection: "row" }}>
              <View style={{ width: 186 }}>
                <Line>{`Games won: ${tally.won}`}</Line>
              </View>
              <Line>{`Percentage: ${percent(tally)}`}</Line>
            </View>
          </>
        )}
      </View>
      <View style={{ flexDirection: "row", gap: 9 }}>
        <PushButton
          label="E&xit"
          width={won ? 176 : 144}
          onClick={onExit}
          testID="mines-over-exit"
        />
        {won ? null : (
          <PushButton
            label="&Restart this game"
            width={144}
            onClick={onRestart}
            testID="mines-over-restart"
          />
        )}
        <PushButton
          label="&Play again"
          width={won ? 176 : 144}
          isDefault
          onClick={onAgain}
          testID="mines-over-again"
        />
      </View>
    </Dialog>
  );
}

export function Statistics({
  area,
  tallies,
  first,
  onReset,
  onClose,
}: {
  area: Area;
  tallies: Record<Named, Tally>;
  first: Named;
  onReset: () => void;
  onClose: () => void;
}): ReactNode {
  const [level, setLevel] = useState<Named>(first);
  const t = tallies[level];
  return (
    <Dialog
      title="Minesweeper Statistics"
      area={area}
      width={560}
      height={244}
      onClose={onClose}
      onEnter={onClose}
      testID="mines-statistics"
    >
      <View style={{ flexDirection: "row", gap: 14, flexGrow: 1 }}>
        <View
          style={{
            width: 130,
            height: 84,
            backgroundColor: 0xffffff,
            padding: 1,
            ...VIEW_EDGE,
          }}
        >
          {(Object.keys(LEVEL_NAMES) as Named[]).map((l) => (
            <View
              key={l}
              testID={`mines-statistics-${l}`}
              style={{
                height: 19,
                paddingLeft: 4,
                justifyContent: "center",
                ...rowStyle({ on: l === level }),
              }}
              onMouseDown={() => setLevel(l)}
            >
              <Line>{LEVEL_NAMES[l]}</Line>
            </View>
          ))}
        </View>
        <Group label="Best Times" style={{ width: 190, height: 134 }}>
          {t.best.map((b, i) => (
            <View key={i} style={{ flexDirection: "row", height: 18 }}>
              <View style={{ width: 52 }}>
                <Line>{String(b.time)}</Line>
              </View>
              <Line>{date(b.when)}</Line>
            </View>
          ))}
        </Group>
        <View style={{ gap: 7, paddingTop: 2 }}>
          <Line>{`Games played: ${t.played}`}</Line>
          <Line>{`Games won: ${t.won}`}</Line>
          <Line>{`Win percentage: ${percent(t)}`}</Line>
          <Line>{`Longest winning streak: ${t.mostWon}`}</Line>
          <Line>{`Longest losing streak: ${t.mostLost}`}</Line>
          <Line>{`Current streak: ${Math.abs(t.streak)}`}</Line>
        </View>
      </View>
      <View style={{ flexDirection: "row", justifyContent: "end", gap: 8 }}>
        <PushButton
          label="&Close"
          isDefault
          width={110}
          onClick={onClose}
          testID="mines-statistics-close"
        />
        <PushButton
          label="&Reset"
          width={110}
          onClick={onReset}
          testID="mines-statistics-reset"
        />
      </View>
    </Dialog>
  );
}

const SIZES: Record<Named, string[]> = {
  beginner: ["10 mines", "9 x 9 tile grid"],
  intermediate: ["40 mines", "16 x 16 tile grid"],
  expert: ["99 mines", "16 x 30 tile grid"],
};
export type Chosen = {
  level: Level;
  field: Field;
  marks: boolean;
  animations: boolean;
};
export function OptionsDialog({
  area,
  now,
  onOk,
  onClose,
}: {
  area: Area;
  now: Chosen;
  onOk: (c: Chosen) => void;
  onClose: () => void;
}): ReactNode {
  const [level, setLevel] = useState<Level>(now.level);
  const [rows, setRows] = useState(String(now.field.rows));
  const [cols, setCols] = useState(String(now.field.cols));
  const [mines, setMines] = useState(String(now.field.mines));
  const [marks, setMarks] = useState(now.marks);
  const [animations, setAnimations] = useState(now.animations);
  const n = (s: string): number => parseInt(s, 10) || 0;
  const ok = (): void =>
    onOk({
      level,
      field:
        level === "custom"
          ? customField(n(rows), n(cols), n(mines))
          : LEVELS[level],
      marks,
      animations,
    });
  const field = (
    label: string,
    value: string,
    set: (v: string) => void,
    testID: string,
  ): ReactNode => (
    <View style={{ flexDirection: "row", alignItems: "center", height: 26 }}>
      <View style={{ width: 94 }}>
        <Text style={{ color: level === "custom" ? 0x000000 : 0x6d6d6d }}>
          {label}
        </Text>
      </View>
      {level === "custom" ? (
        <TextField
          value={value}
          onChange={(v) => set(v.replace(/[^0-9]/g, "").slice(0, 3))}
          width={44}
          testID={testID}
          onEnter={ok}
        />
      ) : (
        <View
          style={{
            width: 44,
            height: 21,
            borderWidth: 1,
            borderColor: 0xafafaf,
            backgroundColor: 0xf0f0f0,
            paddingLeft: 5,
            justifyContent: "center",
          }}
        >
          <Text style={{ color: 0x6d6d6d }}>{value}</Text>
        </View>
      )}
    </View>
  );
  return (
    <Dialog
      title="Options"
      area={area}
      width={372}
      height={362}
      onClose={onClose}
      onEnter={ok}
      testID="mines-options"
    >
      <Group label="Difficulty" style={{ height: 212 }}>
        <View style={{ flexDirection: "row" }}>
          <View style={{ width: 146, gap: 6 }}>
            {(Object.keys(LEVEL_NAMES) as Named[]).map((l) => (
              <View key={l}>
                <Radio
                  label={`${l === "expert" ? "Ad&vanced" : `&${LEVEL_NAMES[l]}`}`}
                  on={level === l}
                  onPick={() => setLevel(l)}
                  testID={`mines-option-${l}`}
                />
                <View style={{ paddingLeft: 18 }}>
                  {SIZES[l].map((s) => (
                    <Line key={s}>{s}</Line>
                  ))}
                </View>
              </View>
            ))}
          </View>
          <View>
            <Radio
              label="C&ustom"
              on={level === "custom"}
              onPick={() => setLevel("custom")}
              testID="mines-option-custom"
            />
            <View style={{ paddingLeft: 18, paddingTop: 2 }}>
              {field("Height (9-24):", rows, setRows, "mines-height")}
              {field("Width (9-30):", cols, setCols, "mines-width")}
              {field("Mines (10-667):", mines, setMines, "mines-mines")}
            </View>
          </View>
        </View>
      </Group>
      <View style={{ paddingTop: 10, flexGrow: 1, gap: 4 }}>
        <CheckBox
          label="&Display animations"
          on={animations}
          onToggle={() => setAnimations(!animations)}
          testID="mines-option-animations"
        />
        <CheckBox
          label="Allow &question marks (on double right-click)"
          on={marks}
          onToggle={() => setMarks(!marks)}
          testID="mines-option-marks"
        />
      </View>
      <View style={{ flexDirection: "row", justifyContent: "end", gap: 8 }}>
        <PushButton
          label="OK"
          isDefault
          width={75}
          onClick={ok}
          testID="mines-options-ok"
        />
        <PushButton label="Cancel" width={75} onClick={onClose} />
      </View>
    </Dialog>
  );
}

export function About7({
  area,
  onClose,
}: {
  area: Area;
  onClose: () => void;
}): ReactNode {
  return (
    <Dialog
      title="About Minesweeper"
      area={area}
      width={360}
      height={150}
      onClose={onClose}
      onEnter={onClose}
      testID="mines-about"
    >
      <View style={{ flexDirection: "row", gap: 14, flexGrow: 1 }}>
        <AppIcon icon="minesweeper" size={32} />
        <View style={{ gap: 3 }}>
          <Line>Minesweeper</Line>
          <Line>TypeScriptOS 0.1</Line>
          <Line>After Windows 7's Minesweeper.</Line>
        </View>
      </View>
      <View style={{ alignItems: "end" }}>
        <PushButton
          label="OK"
          isDefault
          onClick={onClose}
          testID="mines-about-ok"
        />
      </View>
    </Dialog>
  );
}
