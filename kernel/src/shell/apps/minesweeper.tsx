// Minesweeper: 9 x 9, 10 mines. Left click opens, right click flags; the
// first click is never a mine.
import { useEffect, useReducer, useState } from "react";
import { Text, View } from "../../react-fb";
import { performance } from "../../globals";
import type { AppProps } from "../apps";
import { log } from "../log";
import { useColors, useTheme } from "../theme";
import type { Role } from "../theme";
import { Button } from "../ui";

const N = 9;
const MINES = 10;
const CELL = 28;

type Cell = { mine: boolean; open: boolean; flag: boolean; near: number };
type Game = { cells: Cell[]; status: "ready" | "playing" | "won" | "lost"; started: number; ended: number };
type Action = { type: "open"; i: number; mines: number[]; now: number } | { type: "flag"; i: number } | { type: "reset" };

const fresh = (): Game => ({
  cells: Array.from({ length: N * N }, () => ({ mine: false, open: false, flag: false, near: 0 })),
  status: "ready",
  started: 0,
  ended: 0,
});

function neighbors(i: number): number[] {
  const r = Math.floor(i / N);
  const c = i % N;
  const out: number[] = [];
  for (let dr = -1; dr <= 1; dr++)
    for (let dc = -1; dc <= 1; dc++) {
      const rr = r + dr;
      const cc = c + dc;
      if ((dr || dc) && rr >= 0 && rr < N && cc >= 0 && cc < N) out.push(rr * N + cc);
    }
  return out;
}

/** Mine positions away from `safe` (random: the reducer gets them, so it stays pure). */
function layMines(safe: number): number[] {
  const out: number[] = [];
  while (out.length < MINES) {
    const i = Math.floor(Math.random() * N * N);
    if (i !== safe && !out.includes(i)) out.push(i);
  }
  return out;
}

function reducer(g: Game, a: Action): Game {
  if (a.type === "reset") return fresh();
  if (g.status === "won" || g.status === "lost") return g;
  const cells = g.cells.map((c) => ({ ...c }));
  if (a.type === "flag") {
    if (!cells[a.i].open) cells[a.i].flag = !cells[a.i].flag;
    return { ...g, cells };
  }
  let status: Game["status"] = g.status;
  let { started, ended } = g;
  if (status === "ready") {
    for (const m of a.mines) cells[m].mine = true;
    cells.forEach((c, i) => (c.near = neighbors(i).filter((j) => cells[j].mine).length));
    status = "playing";
    started = a.now;
  }
  const c = cells[a.i];
  if (c.flag || c.open) return { ...g, cells };
  if (c.mine) {
    for (const x of cells) if (x.mine) x.open = true;
    return { cells, status: "lost", started, ended: a.now };
  }
  // Open the cell, and flood out from empty ones.
  const todo = [a.i];
  while (todo.length) {
    const i = todo.pop()!;
    if (cells[i].open || cells[i].flag) continue;
    cells[i].open = true;
    if (cells[i].near === 0) for (const j of neighbors(i)) if (!cells[j].open) todo.push(j);
  }
  if (cells.every((x) => x.open || x.mine)) {
    status = "won";
    ended = a.now;
  }
  return { cells, status, started, ended };
}

const NUMBER_COLORS: Role[] = ["text", "blue", "green", "red", "mauve", "maroon", "teal", "text", "overlay1"];

export function Minesweeper(_props: AppProps) {
  const C = useColors();
  const [g, dispatch] = useReducer(reducer, undefined, fresh);
  const [now, setNow] = useState(0);
  const { theme } = useTheme();
  const classic = theme.look === "classic";
  useEffect(() => {
    if (g.status !== "playing") return;
    const t = setInterval(() => setNow(performance.now()), 1000);
    return () => clearInterval(t);
  }, [g.status]);
  const opened = g.cells.filter((c) => c.open).length;
  const flagged = g.cells.filter((c) => c.flag).length;
  useEffect(() => {
    if (g.status === "ready") return;
    const how = g.status === "won" ? ", cleared the field" : g.status === "lost" ? ", hit a mine" : "";
    log("minesweeper", `${opened} open, ${flagged} flagged${how}`);
  }, [opened, flagged, g.status]);

  const flags = flagged;
  const seconds = g.status === "ready" ? 0 : Math.floor(((g.status === "playing" ? Math.max(now, g.started) : g.ended) - g.started) / 1000);
  const face = g.status === "won" ? "☺ You win!" : g.status === "lost" ? "✗ Boom" : "☺ New game";
  const counter = (v: number) => (
    <View style={{ backgroundColor: C.crust, borderRadius: 6, paddingX: 8, paddingY: 2, width: 56, alignItems: "center", bevel: classic ? "status" : undefined }}>
      <Text style={{ fontFamily: "monospace", color: C.red, fontSize: 18, fontWeight: "bold" }}>{String(v).padStart(3, "0")}</Text>
    </View>
  );
  return (
    <View style={{ flexGrow: 1, padding: 12, gap: 10, alignItems: "center" }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
        {counter(MINES - flags)}
        <Button testID="mines-reset" onClick={() => dispatch({ type: "reset" })} color={C.surface1} style={{ width: 140 }}>
          {face}
        </Button>
        {counter(Math.min(999, seconds))}
      </View>
      <View style={{ gap: 2 }}>
        {Array.from({ length: N }, (_, r) => (
          <View key={r} style={{ flexDirection: "row", gap: 2 }}>
            {Array.from({ length: N }, (_, c) => {
              const i = r * N + c;
              const cell = g.cells[i];
              const shown = cell.open ? (cell.mine ? "✱" : cell.near ? String(cell.near) : "") : cell.flag ? "⚑" : "";
              return (
                <View
                  key={c}
                  testID={`mine-${r}-${c}`}
                  style={{
                    width: CELL,
                    height: CELL,
                    borderRadius: 4,
                    alignItems: "center",
                    justifyContent: "center",
                    ...(classic
                      ? cell.open
                        ? { backgroundColor: cell.mine ? 0xff0000 : C.base, borderWidth: 1, borderColor: C.surface2 }
                        : { backgroundColor: C.base, bevel: "raised" as const }
                      : { backgroundColor: cell.open ? (cell.mine ? C.red : C.mantle) : C.surface1 }),
                    color: cell.flag && !cell.open ? (classic ? C.red : theme.accent) : cell.mine ? C.crust : C[NUMBER_COLORS[cell.near]],
                  }}
                  onMouseDown={(e) => {
                    if (e.button === 2) dispatch({ type: "flag", i });
                  }}
                  onClick={() => dispatch({ type: "open", i, mines: g.status === "ready" ? layMines(i) : [], now: performance.now() })}
                >
                  {shown ? <Text style={{ fontWeight: "bold" }}>{shown}</Text> : null}
                </View>
              );
            })}
          </View>
        ))}
      </View>
    </View>
  );
}
