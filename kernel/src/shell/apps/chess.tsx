// Chess against js-chess-engine (an npm package: minimax with alpha-beta,
// plain JS). You play white; click a piece, then one of its marked squares.
// Pawns promote to queens (the engine's rule). The engine searches in a
// worker (chess-engine.ts), so the desktop goes on while it thinks. In the
// aero look the window is as Windows 7's Chess Titans has it (Table7).
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Game } from "js-chess-engine/lib/js-chess-engine.mjs";
import { Text, View } from "@/react-fb";
import type { KeyEvent } from "@/react-fb";
import type { Reply, Request } from "./chess-engine";
import { SEVEN_TEXT, useSeven } from "@/shell/aero/controls";
import { StatusBar } from "@/shell/aero/controls-pages";
import type { AppProps } from "@/shell/app-list";
import { log } from "@/shell/log";
import { mix, useClassic, useColors, useTheme } from "@/shell/theme";
import { Button, FILL } from "@/shell/ui";
import { useWM } from "@/shell/wm";
import { MenuBar, MenuPopup } from "./paint/widgets";
import type { Menu } from "./paint/widgets";

const SQ = 40;
const FILES = ["A", "B", "C", "D", "E", "F", "G", "H"];
const LIGHT = 0xf0d9b5;
const DARK = 0xb58863;
const LEVELS = [
  { name: "Easy", level: 1 },
  { name: "Normal", level: 2 },
  { name: "Hard", level: 3 },
];

// Filled shapes for both colors; white pieces get the outline drawn over.
const FILLED: Record<string, string> = {
  k: "♚",
  q: "♛",
  r: "♜",
  b: "♝",
  n: "♞",
  p: "♟",
};
const OUTLINE: Record<string, string> = {
  k: "♔",
  q: "♕",
  r: "♖",
  b: "♗",
  n: "♘",
  p: "♙",
};

type State = {
  turn: "white" | "black";
  isFinished: boolean;
  check: boolean;
  checkMate: boolean;
  pieces: Record<string, string>;
};
type Move = { from: string; to: string };

function status(s: State, thinking: boolean): string {
  if (s.checkMate)
    return s.turn === "white"
      ? "Checkmate. TypeScriptOS wins"
      : "Checkmate. You win!";
  if (s.isFinished) return "Stalemate";
  if (thinking) return "Thinking…";
  return s.check ? "Check! Your move" : "Your move";
}

function Piece({ piece }: { piece: string }) {
  const kind = piece.toLowerCase();
  const white = piece !== kind;
  const glyph = { fontSize: 30, fontFamily: "sans-serif" as const };
  return (
    <View
      style={{
        width: SQ,
        height: SQ,
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <Text style={{ ...glyph, color: white ? 0xffffff : 0x202020 }}>
        {FILLED[kind]}
      </Text>
      {white ? (
        <View
          style={{
            position: "absolute",
            left: 0,
            top: 0,
            width: SQ,
            height: SQ,
            alignItems: "center",
            justifyContent: "center",
          }}
        >
          <Text style={{ ...glyph, color: 0x202020 }}>{OUTLINE[kind]}</Text>
        </View>
      ) : null}
    </View>
  );
}

export function Chess({ id }: AppProps) {
  const C = useColors();
  const classic = useClassic();
  const seven = useSeven();
  const { theme } = useTheme();
  const game = useRef<Game | null>(null);
  if (game.current === null) game.current = new Game();
  // The moves so far, and the engine's state before each of yours (Undo).
  const played = useRef<Move[]>([]);
  const undo = useRef<{ state: string; played: number }[]>([]);
  const engine = useRef<Worker | null>(null);
  // The request whose answer counts (Undo and New Game make older ones stale).
  const request = useRef(0);
  const [, setVersion] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [last, setLast] = useState<Move | null>(null);
  const [thinking, setThinking] = useState(false);
  const [level, setLevel] = useState(2);
  const bump = () => setVersion((v) => v + 1);
  const stopEngine = () => {
    engine.current?.terminate();
    engine.current = null;
  };
  useEffect(() => stopEngine, []);

  const g = game.current;
  const s: State = g.exportJson();
  const moves: Record<string, string[]> =
    s.turn === "white" && !s.isFinished && !thinking ? g.moves() : {};
  const targets = selected === null ? [] : (moves[selected] ?? []);
  const history = played.current;

  const answer = (r: Reply) => {
    if (r.id !== request.current) return;
    const from = Object.keys(r.move)[0];
    const to = r.move[from];
    g.move(from, to);
    played.current.push({ from, to });
    setLast({ from, to });
    setThinking(false);
    const after = g.exportJson();
    log("chess", `TypeScriptOS plays ${from}-${to}: ${status(after, false)}`);
  };

  const reply = () => {
    setThinking(true);
    if (engine.current === null)
      engine.current = new Worker(
        new URL("./chess-engine.ts", import.meta.url),
      );
    engine.current.onmessage = (e: MessageEvent<Reply>) => answer(e.data);
    const r: Request = { id: ++request.current, game: g.exportJson(), level };
    engine.current.postMessage(r);
  };

  const press = (sq: string) => {
    if (selected !== null && targets.includes(sq)) {
      undo.current.push({
        state: JSON.stringify(g.exportJson()),
        played: played.current.length,
      });
      g.move(selected, sq);
      played.current.push({ from: selected, to: sq });
      setLast({ from: selected, to: sq });
      setSelected(null);
      const after = g.exportJson();
      log("chess", `you play ${selected}-${sq}: ${status(after, false)}`);
      if (!after.isFinished) reply();
      else bump();
      return;
    }
    setSelected(moves[sq] !== undefined && sq !== selected ? sq : null);
  };

  const restart = (to?: { state: string; played: number }) => {
    // A search that no longer counts: stop it rather than wait it out.
    if (thinking) stopEngine();
    request.current++;
    game.current =
      to === undefined ? new Game() : new Game(JSON.parse(to.state));
    played.current = played.current.slice(0, to === undefined ? 0 : to.played);
    if (to === undefined) undo.current = [];
    setSelected(null);
    setLast(null);
    setThinking(false);
    bump();
  };

  const label = { color: seven ? 0xffffff : C.subtext, fontSize: 11 };
  const pairs: string[] = [];
  for (let i = 0; i < history.length; i += 2) {
    const w = history[i];
    const b = history[i + 1];
    pairs.push(
      `${i / 2 + 1}. ${w.from.toLowerCase()}-${w.to.toLowerCase()}${b ? `  ${b.from.toLowerCase()}-${b.to.toLowerCase()}` : ""}`,
    );
  }

  const takeBack = (): void => {
    const prev = undo.current.pop();
    if (prev !== undefined) restart(prev);
  };
  const board = (
    <View style={{ gap: 2 }}>
      <View
        style={{
          bevel: classic ? "sunken" : undefined,
          borderRadius: 4,
          padding: classic ? 2 : 0,
        }}
      >
        {[7, 6, 5, 4, 3, 2, 1, 0].map((r) => (
          <View key={r} style={{ flexDirection: "row" }}>
            {FILES.map((f, c) => {
              const sq = `${f}${r + 1}`;
              const piece = s.pieces[sq];
              const base = (r + c) % 2 === 1 ? LIGHT : DARK;
              const bg =
                sq === selected
                  ? mix(base, theme.accent, 0.55)
                  : last !== null && (sq === last.from || sq === last.to)
                    ? mix(base, 0xf6f669, 0.5)
                    : base;
              const target = targets.includes(sq);
              return (
                <View
                  key={f}
                  testID={`chess-${sq}`}
                  style={{ width: SQ, height: SQ, backgroundColor: bg }}
                  onMouseDown={() => press(sq)}
                >
                  {piece !== undefined ? <Piece piece={piece} /> : null}
                  {target ? (
                    <View
                      style={{
                        position: "absolute",
                        left: 0,
                        top: 0,
                        width: SQ,
                        height: SQ,
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      {piece !== undefined ? (
                        <View
                          style={{
                            width: SQ - 4,
                            height: SQ - 4,
                            borderRadius: SQ / 2,
                            borderWidth: 3,
                            borderColor: 0x3a6b35,
                          }}
                        />
                      ) : (
                        <View
                          style={{
                            width: 12,
                            height: 12,
                            borderRadius: 6,
                            backgroundColor: 0x3a6b35,
                          }}
                        />
                      )}
                    </View>
                  ) : null}
                </View>
              );
            })}
            <View
              style={{
                width: 14,
                height: SQ,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text style={label}>{String(r + 1)}</Text>
            </View>
          </View>
        ))}
      </View>
      <View style={{ flexDirection: "row", paddingX: classic ? 2 : 0 }}>
        {FILES.map((f) => (
          <View key={f} style={{ width: SQ, alignItems: "center" }}>
            <Text style={label}>{f.toLowerCase()}</Text>
          </View>
        ))}
      </View>
    </View>
  );
  if (seven)
    return (
      <Table7
        id={id}
        board={board}
        status={status(s, thinking)}
        moves={pairs}
        level={level}
        setLevel={setLevel}
        restart={() => restart()}
        undo={undo.current.length > 0 ? takeBack : null}
      />
    );

  return (
    <View style={{ flexGrow: 1, flexDirection: "row", padding: 12, gap: 14 }}>
      {board}
      <View style={{ ...FILL, gap: 8 }}>
        <View
          testID="chess-status"
          style={{
            backgroundColor: classic ? 0xffffff : C.mantle,
            bevel: classic ? "sunken" : undefined,
            borderRadius: 6,
            paddingX: 8,
            paddingY: 6,
          }}
        >
          <Text
            style={{
              fontWeight: "bold",
              color:
                s.checkMate || s.check ? C.red : classic ? 0x000000 : C.text,
            }}
          >
            {status(s, thinking)}
          </Text>
        </View>
        <Text style={{ color: C.subtext }}>Level</Text>
        <View style={{ flexDirection: "row", gap: 4 }}>
          {LEVELS.map((l) => (
            <Button
              key={l.name}
              testID={`chess-level-${l.name}`}
              onClick={() => setLevel(l.level)}
              color={level === l.level ? theme.accent : C.surface1}
              textColor={level === l.level && !classic ? C.crust : undefined}
              style={{ ...FILL, paddingX: 2 }}
            >
              <Text
                style={{ fontWeight: level === l.level ? "bold" : "normal" }}
              >
                {l.name}
              </Text>
            </Button>
          ))}
        </View>
        <View style={{ flexDirection: "row", gap: 4 }}>
          <Button
            testID="chess-new"
            onClick={() => restart()}
            color={C.surface1}
            style={FILL}
          >
            New game
          </Button>
          <Button
            testID="chess-undo"
            onClick={takeBack}
            color={C.surface1}
            style={FILL}
          >
            Undo
          </Button>
        </View>
        <Text style={{ color: C.subtext }}>Moves</Text>
        <View
          style={{
            ...FILL,
            backgroundColor: classic ? 0xffffff : C.mantle,
            bevel: classic ? "sunken" : undefined,
            borderRadius: 6,
            padding: 6,
            gap: 1,
            overflow: "hidden",
          }}
        >
          {pairs.slice(-14).map((p) => (
            <Text
              key={p}
              numberOfLines={1}
              style={{
                fontFamily: "monospace",
                fontSize: 12,
                color: classic ? 0x000000 : C.text,
              }}
            >
              {p}
            </Text>
          ))}
        </View>
      </View>
    </View>
  );
}

/** What's behind the board in the aero look: light through water, as Chess Titans has. */
const WATER = [
  { at: 0, color: 0x6abfcf, alpha: 255 },
  { at: 0.3, color: 0x62b6bc, alpha: 255 },
  { at: 0.5, color: 0x4c8c92, alpha: 255 },
  { at: 0.72, color: 0x345a63, alpha: 255 },
  { at: 1, color: 0x3f5255, alpha: 255 },
];
/** The game in the aero look: what the buttons do is in the menu, and how it stands in a status bar. */
function Table7({
  id,
  board,
  status,
  moves,
  level,
  setLevel,
  restart,
  undo,
}: {
  id: number;
  board: ReactNode;
  status: string;
  /** Each two of them a line. */
  moves: string[];
  level: number;
  setLevel: (level: number) => void;
  restart: () => void;
  /** Null: there's nothing to take back. */
  undo: (() => void) | null;
}) {
  const wm = useWM();
  const [menu, setMenu] = useState<string | null>(null);
  const [menuX, setMenuX] = useState<Record<string, number>>({});
  const MENUS: Menu[] = [
    {
      name: "&Game",
      testID: "chess-menu-game",
      items: [
        {
          label: "&New Game",
          shortcut: "F2",
          onClick: restart,
          testID: "chess-new",
        },
        {
          label: "&Undo",
          shortcut: "Ctrl+Z",
          disabled: undo === null,
          onClick: () => undo?.(),
          testID: "chess-undo",
        },
        { label: "", separator: true },
        ...LEVELS.map((l) => ({
          label: l.name,
          checked: l.level === level,
          onClick: () => setLevel(l.level),
          testID: `chess-level-${l.name}`,
        })),
        { label: "", separator: true },
        { label: "E&xit", onClick: () => wm.close(id) },
      ],
    },
  ];
  const open = MENUS.find((m) => m.name === menu);
  const onKeyDown = (e: KeyEvent): void => {
    if (e.key === "F2") restart();
    else if (e.ctrlKey && e.key.toLowerCase() === "z") undo?.();
    else return;
    e.stopPropagation();
  };
  return (
    <View style={{ flexGrow: 1 }} autoFocus onKeyDown={onKeyDown}>
      <MenuBar
        menus={MENUS}
        open={menu}
        setOpen={setMenu}
        onPlace={(name, x) =>
          setMenuX((m) => (m[name] === x ? m : { ...m, [name]: x }))
        }
      />
      <View
        style={{
          flexGrow: 1,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 14,
          gradient: WATER,
        }}
      >
        {board}
        <View
          style={{
            width: 170,
            height: 338,
            borderWidth: 1,
            borderColor: 0xffffff,
            borderAlpha: 90,
            borderRadius: 4,
            backgroundColor: 0xffffff,
            backgroundAlpha: 46,
            paddingX: 9,
            paddingY: 7,
            gap: 2,
            overflow: "hidden",
          }}
        >
          <Text style={{ ...SEVEN_TEXT, color: 0xffffff, fontWeight: "bold" }}>
            Moves
          </Text>
          {moves.slice(-18).map((p) => (
            <Text
              key={p}
              numberOfLines={1}
              style={{ ...SEVEN_TEXT, color: 0xffffff }}
            >
              {p}
            </Text>
          ))}
        </View>
      </View>
      <StatusBar
        parts={[
          { text: status, testID: "chess-status" },
          {
            text: `Level: ${LEVELS.find((l) => l.level === level)?.name ?? ""}`,
            width: 110,
          },
        ]}
      />
      {open === undefined ? null : (
        <MenuPopup
          menu={open}
          x={menuX[open.name] ?? 0}
          onClose={() => setMenu(null)}
          onHelp={() => {}}
        />
      )}
    </View>
  );
}
