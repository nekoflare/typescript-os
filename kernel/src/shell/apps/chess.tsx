// Chess against js-chess-engine (an npm package: minimax with alpha-beta,
// plain JS). You play white; click a piece, then one of its marked squares.
// Pawns promote to queens (the engine's rule). The engine runs on the one
// thread there is, so a hard move holds the desktop for a few seconds.
import { useEffect, useRef, useState } from "react";
import { Game } from "js-chess-engine/lib/js-chess-engine.mjs";
import { Text, View } from "../../react-fb";
import { clearTimeout, setTimeout } from "../../globals";
import type { AppProps } from "../apps";
import { log } from "../log";
import { mix, useClassic, useColors, useTheme } from "../theme";
import { Button, FILL } from "../ui";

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
const FILLED: Record<string, string> = { k: "♚", q: "♛", r: "♜", b: "♝", n: "♞", p: "♟" };
const OUTLINE: Record<string, string> = { k: "♔", q: "♕", r: "♖", b: "♗", n: "♘", p: "♙" };

type State = {
  turn: "white" | "black";
  isFinished: boolean;
  check: boolean;
  checkMate: boolean;
  pieces: Record<string, string>;
};
type Move = { from: string; to: string };

function status(s: State, thinking: boolean): string {
  if (s.checkMate) return s.turn === "white" ? "Checkmate. TypeScriptOS wins" : "Checkmate. You win!";
  if (s.isFinished) return "Stalemate";
  if (thinking) return "Thinking…";
  return s.check ? "Check! Your move" : "Your move";
}

function Piece({ piece }: { piece: string }) {
  const kind = piece.toLowerCase();
  const white = piece !== kind;
  const glyph = { fontSize: 30, fontFamily: "sans-serif" as const };
  return (
    <View style={{ width: SQ, height: SQ, alignItems: "center", justifyContent: "center" }}>
      <Text style={{ ...glyph, color: white ? 0xffffff : 0x202020 }}>{FILLED[kind]}</Text>
      {white ? (
        <View style={{ position: "absolute", left: 0, top: 0, width: SQ, height: SQ, alignItems: "center", justifyContent: "center" }}>
          <Text style={{ ...glyph, color: 0x202020 }}>{OUTLINE[kind]}</Text>
        </View>
      ) : null}
    </View>
  );
}

export function Chess(_props: AppProps) {
  const C = useColors();
  const classic = useClassic();
  const { theme } = useTheme();
  const game = useRef<Game | null>(null);
  if (game.current === null) game.current = new Game();
  // The moves so far, and the engine's state before each of yours (Undo).
  const played = useRef<Move[]>([]);
  const undo = useRef<{ state: string; played: number }[]>([]);
  const timer = useRef<number | null>(null);
  const [, setVersion] = useState(0);
  const [selected, setSelected] = useState<string | null>(null);
  const [last, setLast] = useState<Move | null>(null);
  const [thinking, setThinking] = useState(false);
  const [level, setLevel] = useState(2);
  const bump = () => setVersion((v) => v + 1);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  const g = game.current;
  const s: State = g.exportJson();
  const moves: Record<string, string[]> = s.turn === "white" && !s.isFinished && !thinking ? g.moves() : {};
  const targets = selected === null ? [] : moves[selected] ?? [];
  const history = played.current;

  const reply = () => {
    setThinking(true);
    // Late enough for a frame to show "Thinking…" first.
    timer.current = setTimeout(() => {
      timer.current = null;
      const m = g.aiMove(level);
      const from = Object.keys(m)[0];
      played.current.push({ from, to: m[from] });
      setLast({ from, to: m[from] });
      setThinking(false);
      const after = g.exportJson();
      log("chess", `TypeScriptOS plays ${from}-${m[from]}: ${status(after, false)}`);
    }, 60);
  };

  const press = (sq: string) => {
    if (selected !== null && targets.includes(sq)) {
      undo.current.push({ state: JSON.stringify(g.exportJson()), played: played.current.length });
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
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    game.current = to === undefined ? new Game() : new Game(JSON.parse(to.state));
    played.current = played.current.slice(0, to === undefined ? 0 : to.played);
    if (to === undefined) undo.current = [];
    setSelected(null);
    setLast(null);
    setThinking(false);
    bump();
  };

  const label = { color: C.subtext, fontSize: 11 };
  const pairs: string[] = [];
  for (let i = 0; i < history.length; i += 2) {
    const w = history[i];
    const b = history[i + 1];
    pairs.push(`${i / 2 + 1}. ${w.from.toLowerCase()}-${w.to.toLowerCase()}${b ? `  ${b.from.toLowerCase()}-${b.to.toLowerCase()}` : ""}`);
  }

  return (
    <View style={{ flexGrow: 1, flexDirection: "row", padding: 12, gap: 14 }}>
      <View style={{ gap: 2 }}>
        <View style={{ bevel: classic ? "sunken" : undefined, borderRadius: 4, padding: classic ? 2 : 0 }}>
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
                  <View key={f} testID={`chess-${sq}`} style={{ width: SQ, height: SQ, backgroundColor: bg }} onMouseDown={() => press(sq)}>
                    {piece !== undefined ? <Piece piece={piece} /> : null}
                    {target ? (
                      <View style={{ position: "absolute", left: 0, top: 0, width: SQ, height: SQ, alignItems: "center", justifyContent: "center" }}>
                        {piece !== undefined ? (
                          <View style={{ width: SQ - 4, height: SQ - 4, borderRadius: SQ / 2, borderWidth: 3, borderColor: 0x3a6b35 }} />
                        ) : (
                          <View style={{ width: 12, height: 12, borderRadius: 6, backgroundColor: 0x3a6b35 }} />
                        )}
                      </View>
                    ) : null}
                  </View>
                );
              })}
              <View style={{ width: 14, height: SQ, alignItems: "center", justifyContent: "center" }}>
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
          <Text style={{ fontWeight: "bold", color: s.checkMate || s.check ? C.red : classic ? 0x000000 : C.text }}>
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
              <Text style={{ fontWeight: level === l.level ? "bold" : "normal" }}>{l.name}</Text>
            </Button>
          ))}
        </View>
        <View style={{ flexDirection: "row", gap: 4 }}>
          <Button testID="chess-new" onClick={() => restart()} color={C.surface1} style={FILL}>
            New game
          </Button>
          <Button
            testID="chess-undo"
            onClick={() => {
              const prev = undo.current.pop();
              if (prev !== undefined) restart(prev);
            }}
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
            <Text key={p} numberOfLines={1} style={{ fontFamily: "monospace", fontSize: 12, color: classic ? 0x000000 : C.text }}>
              {p}
            </Text>
          ))}
        </View>
      </View>
    </View>
  );
}
