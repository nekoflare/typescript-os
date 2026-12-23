// Minesweeper's rules, as winmine plays them: the mines are laid when the
// game is new, and if the first square opened is one, that mine moves to
// the first free square from the top left. Opening an empty square opens
// its neighbors, and theirs; opening a number whose flags are all placed
// (both buttons, or the middle one) opens the squares around it. The time
// starts at 1 with the first square opened and stops at 999.

export type Field = { rows: number; cols: number; mines: number };
export type Level = "beginner" | "intermediate" | "expert" | "custom";

export const LEVELS: Record<Exclude<Level, "custom">, Field> = {
  beginner: { rows: 9, cols: 9, mines: 10 },
  intermediate: { rows: 16, cols: 16, mines: 40 },
  expert: { rows: 16, cols: 30, mines: 99 },
};

/** Custom Field's limits: 9-24 rows, 9-30 columns, 10 mines up to (rows - 1) x (cols - 1). */
export function customField(rows: number, cols: number, mines: number): Field {
  const r = Math.max(9, Math.min(24, rows | 0));
  const c = Math.max(9, Math.min(30, cols | 0));
  return {
    rows: r,
    cols: c,
    mines: Math.max(10, Math.min((r - 1) * (c - 1), mines | 0)),
  };
}

export const NONE = 0;
export const FLAG = 1;
export const QUESTION = 2;

export type Status = "ready" | "playing" | "won" | "lost";

export type Game = {
  rows: number;
  cols: number;
  mines: number;
  mine: Uint8Array;
  open: Uint8Array;
  /** NONE, FLAG or QUESTION. */
  mark: Uint8Array;
  /** Mines around each square. */
  near: Uint8Array;
  status: Status;
  /** What the timer shows. */
  time: number;
  flags: number;
  opened: number;
  /** The mine that went off, or -1. */
  boom: number;
};

export function neighbors(g: Game, i: number): number[] {
  const r = Math.floor(i / g.cols);
  const c = i % g.cols;
  const out: number[] = [];
  for (let dr = -1; dr <= 1; dr++)
    for (let dc = -1; dc <= 1; dc++) {
      const rr = r + dr;
      const cc = c + dc;
      if ((dr || dc) && rr >= 0 && rr < g.rows && cc >= 0 && cc < g.cols)
        out.push(rr * g.cols + cc);
    }
  return out;
}

function count(g: Game): void {
  for (let i = 0; i < g.near.length; i++) {
    let n = 0;
    for (const j of neighbors(g, i)) n += g.mine[j];
    g.near[i] = n;
  }
}

export function newGame(f: Field): Game {
  const n = f.rows * f.cols;
  const g: Game = {
    rows: f.rows,
    cols: f.cols,
    mines: f.mines,
    mine: new Uint8Array(n),
    open: new Uint8Array(n),
    mark: new Uint8Array(n),
    near: new Uint8Array(n),
    status: "ready",
    time: 0,
    flags: 0,
    opened: 0,
    boom: -1,
  };
  for (let laid = 0; laid < f.mines;) {
    const i = Math.floor(Math.random() * n);
    if (!g.mine[i]) {
      g.mine[i] = 1;
      laid++;
    }
  }
  count(g);
  return g;
}

/** `g`'s mines once more, with nothing opened. */
export function sameMines(g: Game): Game {
  const n = g.mine.length;
  return {
    ...g,
    open: new Uint8Array(n),
    mark: new Uint8Array(n),
    status: "ready",
    time: 0,
    flags: 0,
    opened: 0,
    boom: -1,
  };
}

export const over = (g: Game): boolean =>
  g.status === "won" || g.status === "lost";

/** Opens a square and floods out from empty ones; a mine loses the game. */
function reveal(g: Game, i: number): void {
  if (g.mine[i]) {
    g.status = "lost";
    g.boom = i;
    return;
  }
  const todo = [i];
  while (todo.length) {
    const j = todo.pop() as number;
    if (g.open[j] || g.mark[j] === FLAG) continue;
    g.open[j] = 1;
    g.mark[j] = NONE;
    g.opened++;
    if (g.near[j] === 0)
      for (const k of neighbors(g, j)) if (!g.open[k]) todo.push(k);
  }
}

/** Won when every square without a mine is open: the rest get flags. */
function settle(g: Game): void {
  if (g.status !== "playing" || g.opened !== g.rows * g.cols - g.mines) return;
  g.status = "won";
  for (let i = 0; i < g.mine.length; i++) if (g.mine[i]) g.mark[i] = FLAG;
  g.flags = g.mines;
}

/** A left click on square i. */
export function openSquare(g: Game, i: number): void {
  if (over(g) || g.open[i] || g.mark[i] === FLAG) return;
  if (g.status === "ready") {
    if (g.mine[i]) {
      for (let j = 0; j < g.mine.length; j++)
        if (!g.mine[j]) {
          g.mine[j] = 1;
          break;
        }
      g.mine[i] = 0;
      count(g);
    }
    g.status = "playing";
    g.time = 1;
  }
  reveal(g, i);
  settle(g);
}

/** Both buttons (or the middle one) on square i: opens around a number whose flags are all placed. */
export function chord(g: Game, i: number): void {
  if (g.status !== "playing" || !g.open[i] || g.near[i] === 0) return;
  const around = neighbors(g, i);
  let flags = 0;
  for (const j of around) if (g.mark[j] === FLAG) flags++;
  if (flags !== g.near[i]) return;
  for (const j of around) {
    if (g.open[j] || g.mark[j] === FLAG) continue;
    reveal(g, j);
    if (over(g)) return;
  }
  settle(g);
}

/** A right click: nothing, a flag, a question mark (with Marks on), nothing again. */
export function cycleMark(g: Game, i: number, marks: boolean): void {
  if (over(g) || g.open[i]) return;
  if (g.mark[i] === NONE) {
    g.mark[i] = FLAG;
    g.flags++;
  } else if (g.mark[i] === FLAG) {
    g.mark[i] = marks ? QUESTION : NONE;
    g.flags--;
  } else g.mark[i] = NONE;
}

/** A second on the clock. */
export function tick(g: Game): boolean {
  if (g.status !== "playing" || g.time >= 999) return false;
  g.time++;
  return true;
}
