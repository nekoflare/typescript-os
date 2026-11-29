// Chess's engine, in a worker (globals.ts Worker): the search takes
// seconds at the hard level, and the desktop goes on meanwhile. A request
// is the game (js-chess-engine's exportJson()) and the level; the answer
// is the engine's move, with the request's id.
import { Game } from "js-chess-engine/lib/js-chess-engine.mjs";

export type Request = { id: number; game: object; level: number };
export type Reply = { id: number; move: Record<string, string> };

onmessage = (e: MessageEvent<Request>) => {
  const { id, game, level } = e.data;
  const reply: Reply = { id, move: new Game(game).aiMove(level) };
  postMessage(reply);
};
