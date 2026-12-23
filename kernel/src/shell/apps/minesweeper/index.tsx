// Windows 95's Minesweeper, in its own Win95 chrome whatever the look (but
// aero, where it's Windows 7's: ./art7, ./seven): the Game and Help menus, Beginner/Intermediate/Expert/Custom fields, Marks (?),
// Color, the LED counters, the face, chording with both buttons (or the
// middle one), the fastest times, and a window that fits the field. The
// client area is one surface drawn with winmine's bitmaps (./art, ./sprites)
// and repainted without React when only the field changes.
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
} from "react";
import { newSurface } from "@/fb";
import { Text, View, redraw } from "@/react-fb";
import type { KeyEvent, PointerEvent } from "@/react-fb";
import { clearInterval, setInterval } from "@/globals";
import type { AppProps } from "@/shell/app-list";
import { log } from "@/shell/log";
import { useClassic } from "@/shell/theme";
import { useWM } from "@/shell/wm";
import {
  BLACK,
  Dialog,
  FACE,
  FONT,
  MenuBar,
  MenuPopup,
  MessageBox,
  Mnemonic,
  PushButton,
  SHADOW,
  TextField,
  WHITE,
  accessKey,
} from "@/shell/apps/paint/widgets";
import type { Menu, MessageSpec } from "@/shell/apps/paint/widgets";
import { SEVEN_TEXT, useSeven } from "@/shell/aero/controls";
import {
  FIELD_X,
  FIELD_Y,
  SQUARE,
  clientSize,
  drawClient,
  faceAt,
} from "./art";
import type { FaceName } from "./art";
import {
  SQUARE_7,
  blastsTake,
  clientSize7,
  drawClient7,
  drawSquare7,
  layout7,
} from "./art7";
import {
  About7,
  GameOver,
  OptionsDialog,
  Statistics,
  noTally,
  tallied,
} from "./seven";
import type { Chosen, Named, Tally } from "./seven";
import {
  LEVELS,
  chord,
  customField,
  cycleMark,
  neighbors,
  newGame,
  openSquare,
  over,
  sameMines,
  tick,
} from "./game";
import type { Field, Game, Level } from "./game";

const MENU_H = 19;
/** Windows 7's menu bar has a light line under it. */
const MENU_H_7 = 20;

// What winmine keeps in its .ini, kept for the session.
const prefs = {
  level: "beginner" as Level,
  field: LEVELS.beginner as Field,
  marks: true,
  color: true,
  sound: false,
  animations: true,
};
type Best = { time: number; name: string };
const best: Record<Exclude<Level, "custom">, Best> = {
  beginner: { time: 999, name: "Anonymous" },
  intermediate: { time: 999, name: "Anonymous" },
  expert: { time: 999, name: "Anonymous" },
};
/** The aero look's statistics. */
const tallies: Record<Named, Tally> = {
  beginner: noTally(),
  intermediate: noTally(),
  expert: noTally(),
};
const resetBest = () => {
  for (const k of Object.keys(best))
    best[k as keyof typeof best] = { time: 999, name: "Anonymous" };
};

/** What the buttons are doing: "open" (left held), "chord" (both or the middle one), on the face, or nothing until they are all up. */
type Hold = {
  mode: "none" | "open" | "chord" | "face" | "right" | "ignore";
  cell: number;
  onFace: boolean;
};

type DialogName =
  "custom" | "best" | "name" | "about" | "over" | "statistics" | "options";

export function Minesweeper({ id, width, height }: AppProps) {
  const wm = useWM();
  const classic = useClassic();
  const seven = useSeven();
  const [game, setGame] = useState<Game>(() => newGame(prefs.field));
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const [menu, setMenu] = useState<string | null>(null);
  const [menuX, setMenuX] = useState<Record<string, number>>({});
  const [dialog, setDialog] = useState<DialogName | null>(null);
  const [message, setMessage] = useState<MessageSpec | null>(null);
  const hold = useRef<Hold>({ mode: "none", cell: -1, onFace: false });
  const box = useRef<unknown>(null);

  // Windows 7's window may be any size, and its squares go with it.
  const menuH = seven ? MENU_H_7 : MENU_H;
  const place = useMemo(
    () => layout7(game.rows, game.cols, width, Math.max(1, height - MENU_H_7)),
    [game.rows, game.cols, width, height],
  );
  const { w: W, h: H } = seven
    ? { w: place.w, h: place.h }
    : clientSize(game.rows, game.cols);
  const surface = useMemo(() => newSurface(W, H), [W, H]);
  const face = faceAt(W);

  // ---- Painting ----

  const faceName = (): FaceName => {
    const u = hold.current;
    if (game.status === "won") return "cool";
    if (game.status === "lost") return "dead";
    if (u.mode === "face" && u.onFace) return "down";
    if (u.mode === "open" || u.mode === "chord") return "oh";
    return "smile";
  };
  const pressed = (): number[] => {
    const u = hold.current;
    if (over(game) || u.cell < 0) return [];
    if (u.mode === "open") return [u.cell];
    if (u.mode === "chord") return [u.cell, ...neighbors(game, u.cell)];
    return [];
  };
  /** The square under the pointer, and when the game was lost (the aero look's). */
  const hover = useRef(-1);
  const lostAt = useRef(-Infinity);
  const shown = () => ({
    pressed: pressed(),
    hover: hover.current,
    since:
      performance.now() - lostAt.current < blastsTake(game)
        ? performance.now() - lostAt.current
        : Infinity,
  });
  const paint = () => {
    if (seven) drawClient7(surface, game, place, shown());
    else drawClient(surface, game, faceName(), pressed(), !prefs.color);
    if (box.current !== null) redraw(box.current);
  };
  useLayoutEffect(paint);

  // ---- The window: its size follows the field ----

  const [fitW, fitH] = seven ? [0, 0] : [W, H];
  useLayoutEffect(() => {
    if (!seven) wm.fit(id, fitW, MENU_H + fitH);
  }, [fitW, fitH, classic, seven]);
  // Windows 7's keeps the size of its squares when the field is another.
  const cell = useRef(0);
  useLayoutEffect(() => {
    if (!seven) return void (cell.current = 0);
    const to = clientSize7(game.rows, game.cols, cell.current || SQUARE_7);
    wm.fit(id, to.w, MENU_H_7 + to.h);
  }, [game.rows, game.cols, seven]);
  useLayoutEffect(() => {
    if (seven) cell.current = place.cell;
  }, [seven, width, height]);

  // The clock: a second at a time while the game is on.
  useEffect(() => {
    if (game.status !== "playing") return;
    const t = setInterval(() => {
      if (tick(game)) paint();
    }, 1000);
    return () => clearInterval(t);
  }, [game, game.status, surface]);

  // The mines go off one after the other, and then it's said that the game is lost.
  const [blasts, setBlasts] = useState(false);
  useEffect(() => {
    if (!blasts) return;
    const t = setInterval(() => {
      paint();
      if (performance.now() - lostAt.current >= blastsTake(game)) ended();
    }, 40);
    return () => clearInterval(t);
  }, [blasts, game, surface]);
  const ended = () => {
    lostAt.current = -Infinity;
    setBlasts(false);
    setDialog("over");
  };

  // ---- Playing ----

  const begin = (g: Game) => {
    hold.current = { mode: "none", cell: -1, onFace: false };
    lostAt.current = -Infinity;
    setBlasts(false);
    setGame(g);
  };
  const start = (f: Field) => begin(newGame(f));
  const level = (l: Level, f: Field) => {
    prefs.level = l;
    prefs.field = f;
    log("minesweeper", `${l}: ${f.cols}x${f.rows}, ${f.mines} mines`);
    start(f);
  };
  /** After a move: the log, and React when the game started or ended. */
  const moved = (before: Game["status"]) => {
    const g = game;
    const how =
      g.status === "won"
        ? `, cleared the field in ${g.time} seconds`
        : g.status === "lost"
          ? ", hit a mine"
          : "";
    log("minesweeper", `${g.opened} open, ${g.flags} flagged${how}`);
    if (g.status !== before) {
      rerender();
      if (seven && over(g)) {
        const l = prefs.level;
        if (l !== "custom")
          tallies[l] = tallied(tallies[l], g.status === "won", g.time);
        if (g.status === "lost" && prefs.animations) {
          lostAt.current = performance.now();
          setBlasts(true);
        } else setDialog("over");
      } else if (
        g.status === "won" &&
        prefs.level !== "custom" &&
        g.time < best[prefs.level].time
      )
        setDialog("name");
    }
    paint();
  };

  const squareAt = (e: PointerEvent): number => {
    if (seven) {
      const c = Math.floor((e.localX - place.x) / place.cell);
      const r = Math.floor((e.localY - place.y) / place.cell);
      return c >= 0 && r >= 0 && c < game.cols && r < game.rows
        ? r * game.cols + c
        : -1;
    }
    const c = Math.floor((e.localX - FIELD_X) / SQUARE);
    const r = Math.floor((e.localY - FIELD_Y) / SQUARE);
    return e.localX >= FIELD_X &&
      e.localY >= FIELD_Y &&
      c < game.cols &&
      r < game.rows
      ? r * game.cols + c
      : -1;
  };
  /** The pointer is on square `i` now (-1: on none): only it, and where it was, are drawn. */
  const hoverOn = (i: number) => {
    const was = hover.current;
    if (i === was || !seven) return;
    hover.current = i;
    if (over(game)) return;
    for (const j of [was, i]) {
      if (j < 0 || j >= game.rows * game.cols) continue;
      drawSquare7(surface, game, place, j, shown());
      if (box.current !== null)
        redraw(
          box.current,
          place.x + (j % game.cols) * place.cell,
          place.y + Math.floor(j / game.cols) * place.cell,
          place.cell,
          place.cell,
        );
    }
  };
  const onFaceAt = (e: PointerEvent) =>
    !seven &&
    e.localX >= face.x &&
    e.localX < face.x + face.size &&
    e.localY >= face.y &&
    e.localY < face.y + face.size;

  const onMouseDown = (e: PointerEvent) => {
    const u = hold.current;
    if (blasts) return ended();
    if (e.button === 0 && u.mode === "none" && onFaceAt(e)) {
      hold.current = { mode: "face", cell: -1, onFace: true };
      return paint();
    }
    if (u.mode === "face" || over(game)) return;
    const i = squareAt(e);
    const both = (e.buttons & 3) === 3;
    if (e.button === 1 || both)
      hold.current = { mode: "chord", cell: i, onFace: false };
    else if (e.button === 0)
      hold.current = { mode: "open", cell: i, onFace: false };
    else if (e.button === 2) {
      // The right button marks as it goes down.
      hold.current = { mode: "right", cell: -1, onFace: false };
      if (i >= 0) {
        const before = game.status;
        cycleMark(game, i, prefs.marks);
        return moved(before);
      }
    }
    paint();
  };
  const onMouseMove = (e: PointerEvent) => {
    const u = hold.current;
    hoverOn(squareAt(e));
    if (u.mode === "face") {
      const on = onFaceAt(e);
      if (on !== u.onFace) {
        u.onFace = on;
        paint();
      }
    } else if (u.mode === "open" || u.mode === "chord") {
      const i = squareAt(e);
      if (i !== u.cell) {
        u.cell = i;
        paint();
      }
    }
  };
  const onMouseUp = (e: PointerEvent) => {
    const u = hold.current;
    const rest = (): Hold => ({
      mode: e.buttons ? "ignore" : "none",
      cell: -1,
      onFace: false,
    });
    if (u.mode === "face") {
      if (e.button !== 0) return;
      hold.current = rest();
      if (onFaceAt(e)) return start(prefs.field);
      return paint();
    }
    if (u.mode === "open" && e.button === 0) {
      const i = squareAt(e);
      const before = game.status;
      hold.current = rest();
      if (i >= 0) {
        openSquare(game, i);
        return moved(before);
      }
      return paint();
    }
    if (u.mode === "chord") {
      const i = squareAt(e);
      const before = game.status;
      hold.current = rest();
      if (i >= 0) {
        chord(game, i);
        return moved(before);
      }
      return paint();
    }
    if (!e.buttons) hold.current = rest();
  };

  // ---- Menus ----

  const help = (text: string) =>
    setMessage({
      title: "Minesweeper Help",
      icon: "info",
      text,
      buttons: [{ label: "OK", onClick: () => {} }],
    });
  const HOW =
    "Uncover the squares without mines as fast as you can.\nLeft-click a square to uncover it; a number is how many mines touch it.\nRight-click to flag a mine (again for a question mark, with Marks on).\nClick a number with both buttons to uncover around it once its flags are placed.";
  const HOW_7 =
    "Uncover the squares without mines as fast as you can.\nLeft-click a square to uncover it; a number is how many mines touch it.\nRight-click to flag a mine.\nClick a number with both buttons to uncover around it once its flags are placed.\nHow many squares and mines there are is chosen in Game > Options.";
  const MENUS_7: Menu[] = [
    {
      name: "&Game",
      testID: "mines-menu-game",
      items: [
        {
          label: "&New Game",
          shortcut: "F2",
          onClick: () => start(prefs.field),
          testID: "mines-new",
        },
        { separator: true, label: "" },
        {
          label: "&Statistics",
          shortcut: "F4",
          onClick: () => setDialog("statistics"),
          testID: "mines-statistics-item",
        },
        {
          label: "&Options",
          shortcut: "F5",
          onClick: () => setDialog("options"),
          testID: "mines-options-item",
        },
        { separator: true, label: "" },
        { label: "E&xit", onClick: () => wm.close(id) },
      ],
    },
    {
      name: "&Help",
      testID: "mines-menu-help",
      items: [
        { label: "&View Help", shortcut: "F1", onClick: () => help(HOW_7) },
        { separator: true, label: "" },
        { label: "&About Minesweeper", onClick: () => setDialog("about") },
      ],
    },
  ];
  const MENUS_95: Menu[] = [
    {
      name: "&Game",
      testID: "mines-menu-game",
      items: [
        {
          label: "&New",
          shortcut: "F2",
          onClick: () => start(prefs.field),
          testID: "mines-new",
        },
        { separator: true, label: "" },
        {
          label: "&Beginner",
          checked: prefs.level === "beginner",
          onClick: () => level("beginner", LEVELS.beginner),
          testID: "mines-beginner",
        },
        {
          label: "&Intermediate",
          checked: prefs.level === "intermediate",
          onClick: () => level("intermediate", LEVELS.intermediate),
          testID: "mines-intermediate",
        },
        {
          label: "&Expert",
          checked: prefs.level === "expert",
          onClick: () => level("expert", LEVELS.expert),
          testID: "mines-expert",
        },
        {
          label: "&Custom...",
          checked: prefs.level === "custom",
          onClick: () => setDialog("custom"),
          testID: "mines-custom",
        },
        { separator: true, label: "" },
        {
          label: "&Marks (?)",
          checked: prefs.marks,
          onClick: () => ((prefs.marks = !prefs.marks), rerender()),
        },
        {
          label: "Co&lor",
          checked: prefs.color,
          onClick: () => ((prefs.color = !prefs.color), rerender()),
        },
        {
          label: "&Sound",
          checked: prefs.sound,
          onClick: () => ((prefs.sound = !prefs.sound), rerender()),
        },
        { separator: true, label: "" },
        {
          label: "Best &Times...",
          onClick: () => setDialog("best"),
          testID: "mines-best",
        },
        { separator: true, label: "" },
        { label: "E&xit", onClick: () => wm.close(id) },
      ],
    },
    {
      name: "&Help",
      testID: "mines-menu-help",
      items: [
        { label: "&Contents", shortcut: "F1", onClick: () => help(HOW) },
        { label: "&Search for Help on...", onClick: () => help(HOW) },
        {
          label: "&How to Use Help",
          onClick: () =>
            help(
              "There is no WinHelp in TypeScriptOS: this box is all the help there is.",
            ),
        },
        { separator: true, label: "" },
        { label: "&About Minesweeper...", onClick: () => setDialog("about") },
      ],
    },
  ];
  const MENUS = seven ? MENUS_7 : MENUS_95;
  const openMenu = MENUS.find((m) => m.name === menu);

  // Menus and dialogs are windows of their own, so they may be bigger than winmine's.
  const screen = wm.state().area;
  let overlay = null;
  if (openMenu !== undefined)
    overlay = (
      <MenuPopup
        menu={openMenu}
        x={menuX[openMenu.name] ?? 0}
        y={menuH}
        onClose={() => setMenu(null)}
        onHelp={() => {}}
      />
    );
  else if (message !== null)
    overlay = (
      <MessageBox
        spec={message}
        area={screen}
        onClose={() => setMessage(null)}
      />
    );
  else if (seven && dialog !== null) {
    const l = prefs.level;
    const close = () => setDialog(null);
    if (dialog === "statistics" || dialog === "best")
      overlay = (
        <Statistics
          area={screen}
          tallies={tallies}
          first={l === "custom" ? "beginner" : l}
          onReset={() => {
            for (const k of Object.keys(tallies) as Named[])
              tallies[k] = noTally();
            rerender();
          }}
          onClose={close}
        />
      );
    else if (dialog === "options" || dialog === "custom")
      overlay = (
        <OptionsDialog
          area={screen}
          now={prefs}
          onClose={close}
          onOk={(c: Chosen) => {
            close();
            prefs.marks = c.marks;
            prefs.animations = c.animations;
            const { rows, cols, mines } = prefs.field;
            const same =
              c.field.rows === rows &&
              c.field.cols === cols &&
              c.field.mines === mines;
            if (c.level !== l || !same) level(c.level, c.field);
          }}
        />
      );
    else if (dialog === "about")
      overlay = <About7 area={screen} onClose={close} />;
    else if (over(game))
      overlay = (
        <GameOver
          area={screen}
          won={game.status === "won"}
          time={game.time}
          tally={l === "custom" ? null : tallies[l]}
          onClose={close}
          onAgain={() => (close(), start(prefs.field))}
          onRestart={() => (close(), begin(sameMines(game)))}
          onExit={() => wm.close(id)}
        />
      );
  } else if (dialog === "custom")
    overlay = (
      <CustomField
        area={screen}
        field={game}
        onClose={() => setDialog(null)}
        onOk={(f) => {
          setDialog(null);
          level("custom", f);
        }}
      />
    );
  else if (dialog === "best")
    overlay = <BestTimes area={screen} onClose={() => setDialog(null)} />;
  else if (dialog === "name" && prefs.level !== "custom") {
    const l = prefs.level;
    overlay = (
      <NameEntry
        area={screen}
        level={l}
        onOk={(name) => {
          best[l] = { time: game.time, name };
          log(
            "minesweeper",
            `fastest ${l} time: ${game.time} seconds, ${name}`,
          );
          setDialog("best");
        }}
      />
    );
  } else if (dialog === "about")
    overlay = (
      <AboutMinesweeper area={screen} onClose={() => setDialog(null)} />
    );

  const onKeyDown = (e: KeyEvent) => {
    const k = e.key;
    if (k === "Escape" && menu !== null) {
      e.stopPropagation();
      setMenu(null);
    } else if (e.altKey && k.length === 1) {
      const m = MENUS.find((x) => accessKey(x.name) === k.toLowerCase());
      if (m !== undefined) {
        e.stopPropagation();
        setMenu(m.name);
      }
    } else if (k === "F2") {
      e.stopPropagation();
      setMenu(null);
      start(prefs.field);
    } else if (k === "F1") {
      e.stopPropagation();
      help(seven ? HOW_7 : HOW);
    } else if (seven && (k === "F5" || (k === "F4" && !e.altKey))) {
      e.stopPropagation();
      setDialog(k === "F4" ? "statistics" : "options");
    }
  };

  return (
    <View
      testID="minesweeper"
      // The keys come back here when a menu or dialog closes.
      autoFocus={menu === null && dialog === null && message === null}
      style={{
        flexGrow: 1,
        backgroundColor: FACE,
        color: BLACK,
        ...(seven ? SEVEN_TEXT : { fontFamily: "pixel", fontSize: FONT }),
      }}
      onKeyDown={onKeyDown}
    >
      <MenuBar
        menus={MENUS}
        open={menu}
        setOpen={setMenu}
        onPlace={(name, x) =>
          setMenuX((m) => (m[name] === x ? m : { ...m, [name]: x }))
        }
      />
      {seven ? (
        <View style={{ height: 1, flexShrink: 0, backgroundColor: 0xf0f0f1 }} />
      ) : null}
      <View
        testID="mines-field"
        ref={(b) => void (box.current = b)}
        image={surface}
        style={{ width: W, height: H, flexShrink: 0 }}
        onMouseDown={onMouseDown}
        onMouseMove={onMouseMove}
        onMouseUp={onMouseUp}
        onMouseLeave={() => hoverOn(-1)}
      />
      {overlay}
    </View>
  );
}

// ---- Dialogs ----

type Area = { w: number; h: number };

function CustomField({
  area,
  field,
  onClose,
  onOk,
}: {
  area: Area;
  field: Field;
  onClose: () => void;
  onOk: (f: Field) => void;
}) {
  const [rows, setRows] = useState(String(field.rows));
  const [cols, setCols] = useState(String(field.cols));
  const [mines, setMines] = useState(String(field.mines));
  const ok = () =>
    onOk(
      customField(
        parseInt(rows, 10) || 0,
        parseInt(cols, 10) || 0,
        parseInt(mines, 10) || 0,
      ),
    );
  const row = (
    label: string,
    value: string,
    set: (v: string) => void,
    testID: string,
    first?: boolean,
  ) => (
    <View style={{ flexDirection: "row", alignItems: "center", height: 26 }}>
      <View style={{ width: 52 }}>
        <Mnemonic label={label} />
      </View>
      <TextField
        value={value}
        onChange={(v) => set(v.replace(/[^0-9]/g, "").slice(0, 3))}
        width={38}
        autoFocus={first}
        testID={testID}
        onEnter={ok}
      />
    </View>
  );
  return (
    <Dialog
      title="Custom Field"
      area={area}
      width={190}
      height={130}
      onClose={onClose}
      onEnter={ok}
      testID="mines-customdlg"
    >
      <View style={{ flexDirection: "row", flexGrow: 1, gap: 14 }}>
        <View style={{ paddingTop: 2 }}>
          {row("&Height:", rows, setRows, "mines-height", true)}
          {row("&Width:", cols, setCols, "mines-width")}
          {row("&Mines:", mines, setMines, "mines-mines")}
        </View>
        <View style={{ gap: 30, paddingTop: 4 }}>
          <PushButton
            label="OK"
            isDefault
            onClick={ok}
            width={60}
            testID="mines-custom-ok"
          />
          <PushButton label="Cancel" onClick={onClose} width={60} />
        </View>
      </View>
    </Dialog>
  );
}

function BestTimes({ area, onClose }: { area: Area; onClose: () => void }) {
  const line = (label: string, b: Best) => (
    <View style={{ flexDirection: "row", height: 16 }}>
      <View style={{ width: 82 }}>
        <Text style={{ fontSize: FONT }}>{label}</Text>
      </View>
      <View style={{ width: 82 }}>
        <Text style={{ fontSize: FONT }}>{`${b.time} seconds`}</Text>
      </View>
      <Text style={{ fontSize: FONT }}>{b.name}</Text>
    </View>
  );
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  return (
    <Dialog
      title="Fastest Mine Sweepers"
      area={area}
      width={290}
      height={140}
      onClose={onClose}
      onEnter={onClose}
      testID="mines-bestdlg"
    >
      <View style={{ flexGrow: 1, paddingLeft: 6, paddingTop: 4 }}>
        {line("Beginner:", best.beginner)}
        {line("Intermediate:", best.intermediate)}
        {line("Expert:", best.expert)}
      </View>
      <View style={{ flexDirection: "row", justifyContent: "space-around" }}>
        <PushButton
          label="&Reset Scores"
          width={86}
          onClick={() => (resetBest(), rerender())}
          testID="mines-reset-scores"
        />
        <PushButton
          label="OK"
          isDefault
          onClick={onClose}
          testID="mines-best-ok"
        />
      </View>
    </Dialog>
  );
}

function NameEntry({
  area,
  level,
  onOk,
}: {
  area: Area;
  level: Level;
  onOk: (name: string) => void;
}) {
  const [name, setName] = useState(best[level as keyof typeof best].name);
  const ok = () => onOk(name || "Anonymous");
  return (
    <Dialog
      title="Congratulations"
      area={area}
      width={200}
      height={150}
      onClose={ok}
      onEnter={ok}
      testID="mines-namedlg"
    >
      <View style={{ flexGrow: 1, alignItems: "center", gap: 8 }}>
        <View style={{ alignItems: "center" }}>
          <Text style={{ fontSize: FONT }}>You have the fastest time</Text>
          <Text style={{ fontSize: FONT }}>{`for ${level} level.`}</Text>
          <Text style={{ fontSize: FONT }}>Please enter your name.</Text>
        </View>
        <TextField
          value={name}
          onChange={(v) => setName(v.slice(0, 32))}
          width={140}
          autoFocus
          testID="mines-name"
          onEnter={ok}
        />
      </View>
      <View style={{ alignItems: "center" }}>
        <PushButton label="OK" isDefault onClick={ok} testID="mines-name-ok" />
      </View>
    </Dialog>
  );
}

function AboutMinesweeper({
  area,
  onClose,
}: {
  area: Area;
  onClose: () => void;
}) {
  return (
    <Dialog
      title="About Minesweeper"
      area={area}
      width={360}
      height={190}
      onClose={onClose}
      onEnter={onClose}
      testID="mines-about"
    >
      <View style={{ flexDirection: "row", gap: 14, flexGrow: 1 }}>
        <View style={{ width: 32, height: 32, icon: "minesweeper" }} />
        <View style={{ gap: 3, flexGrow: 1, flexShrink: 1 }}>
          <Text style={{ fontSize: FONT }}>Minesweeper</Text>
          <Text style={{ fontSize: FONT }}>TypeScriptOS 0.1</Text>
          <Text style={{ fontSize: FONT }}>
            After Windows' Minesweeper, by Robert Donner and Curt Johnson.
          </Text>
          <View style={{ height: 1, backgroundColor: SHADOW, marginTop: 6 }} />
          <View
            style={{ height: 1, backgroundColor: WHITE, marginBottom: 6 }}
          />
          <Text style={{ fontSize: FONT }}>
            Best times are kept until shutdown.
          </Text>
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
