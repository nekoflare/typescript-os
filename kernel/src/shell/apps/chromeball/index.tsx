// Chromeball: a ball, a paddle and bricks, all of it ray traced, 60 times a
// second, by @/gfx: the GPU where there is one, and else the CPU, coarsely.
// In Windows 95's chrome, but in the aero look, whose games have Windows 7's.
import { useControlColors, useSeven } from "@/shell/aero/controls";
import { STATUS_H as STATUS_H_7, StatusBar } from "@/shell/aero/controls-pages";
import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { Cursor } from "@/fb";
import { SwapChain } from "@/gfx";
import type { AdapterDesc, DeviceContext, FrameStatistics } from "@/gfx";
import { Text, View } from "@/react-fb";
import type { KeyEvent, PointerEvent } from "@/react-fb";
import type { AppProps } from "@/shell/app-list";
import {
  BLACK,
  FACE,
  FONT,
  MenuBar,
  MenuPopup,
  MessageBox,
  accessKey,
} from "@/shell/apps/paint/widgets";
import type { Menu, MessageSpec } from "@/shell/apps/paint/widgets";
import { useWM } from "@/shell/wm";
import { Game } from "./game";
import { Scene, pointed } from "./scene";

const MENU_H = 19;
const STATUS_H = 21;
export const CHROMEBALL_W = 640;
export const CHROMEBALL_H = MENU_H + 480 + STATUS_H;

/** No pointer over the field: the paddle's it. */
const NONE: Cursor = {
  pixels: new Uint32Array(1),
  width: 1,
  height: 1,
  hotX: 0,
  hotY: 0,
};

/** The best score, for the session. */
let best = 0;

export function Chromeball({ id, width, height }: AppProps) {
  const { FACE, STATUS, FONT, BLACK } = useControlColors();
  const seven = useSeven();
  const statusH = seven ? STATUS_H_7 : STATUS_H;
  const wm = useWM();
  const [game, setGame] = useState(() => new Game());
  const scene = useMemo(() => new Scene(), []);
  const [, rerender] = useReducer((n: number) => n + 1, 0);
  const [paused, setPaused] = useState(false);
  const [menu, setMenu] = useState<string | null>(null);
  const [menuX, setMenuX] = useState<Record<string, number>>({});
  const [message, setMessage] = useState<MessageSpec | null>(null);
  const [adapter, setAdapter] = useState<AdapterDesc | null>(null);
  const [rate, setRate] = useState("");
  const last = useRef<number | null>(null);
  /** What the status bar said last, which React hears of when it changes. */
  const said = useRef("");
  const held = useRef({ left: false, right: false });
  const frames = useRef({ since: -1, count: 0, gpu: 0, timed: 0 });
  const W = Math.max(1, Math.floor(width));
  const H = Math.max(1, Math.floor(height) - MENU_H - statusH);
  const stopped = paused || menu !== null || message !== null;

  const start = (): void => {
    setGame(new Game());
    setPaused(false);
  };
  // (Time that passed while it was stopped didn't.)
  useEffect(() => void (last.current = null), [stopped, game]);

  const render = (context: DeviceContext, ms: number): void => {
    game.step(last.current === null ? 0 : (ms - last.current) / 1000);
    last.current = ms;
    best = Math.max(best, game.score);
    scene.draw(context, game);
    const now = `${game.phase} ${game.score} ${game.lives} ${game.level}`;
    if (now === said.current) return;
    said.current = now;
    rerender();
  };
  const onPresent = (s: FrameStatistics): void => {
    const f = frames.current;
    f.count++;
    if (s.GpuTime !== null) {
      f.gpu += s.GpuTime;
      f.timed++;
    }
    const now = last.current ?? 0;
    if (f.since < 0 || now < f.since)
      frames.current = { since: now, count: 0, gpu: 0, timed: 0 };
    else if (now - f.since >= 1000) {
      const gpu = f.timed > 0 ? `, ${(f.gpu / f.timed).toFixed(1)} ms GPU` : "";
      setRate(`${Math.round((f.count * 1000) / (now - f.since))} FPS${gpu}`);
      frames.current = { since: now, count: 0, gpu: 0, timed: 0 };
    }
  };

  const go = (): void => {
    if (paused) setPaused(false);
    else if (game.phase === "over" || game.phase === "won") start();
    else game.launch();
  };
  const aim = (e: PointerEvent): void => {
    game.aim = pointed(e.localX, W, H);
  };
  const key = (e: KeyEvent, down: boolean): boolean => {
    const h = held.current;
    if (e.code === "ArrowLeft" || e.code === "KeyA") h.left = down;
    else if (e.code === "ArrowRight" || e.code === "KeyD") h.right = down;
    else return false;
    game.push = Number(h.right) - Number(h.left);
    // (From then on it stays where the keys left it, until the mouse moves.)
    game.aim = null;
    return true;
  };
  const onKeyDown = (e: KeyEvent): void => {
    if (e.altKey) {
      const m = MENUS.find((x) => accessKey(x.name) === e.key.toLowerCase());
      if (m !== undefined) setMenu(m.name);
      return;
    }
    if (key(e, true) || e.repeat) return;
    if (e.code === "Space" || e.code === "Enter") go();
    else if (e.code === "KeyP" || e.code === "Escape") setPaused(!paused);
    else if (e.code === "F2") start();
    else if (e.code === "F1") help();
  };

  const help = (): void =>
    setMessage({
      title: "Chromeball Help",
      icon: "info",
      text: "Break all the bricks, and don't let the ball get past you.\nMove the paddle with the mouse, or with the arrow keys. A click or Space launches the ball, which goes where it's hit: from the paddle's ends, aside.\nChrome bricks take two hits. Gold balls join yours.\nP pauses the game.",
      buttons: [{ label: "OK", onClick: () => {} }],
    });
  const MENUS: Menu[] = [
    {
      name: "&Game",
      testID: "chromeball-menu-game",
      items: [
        {
          label: "&New",
          shortcut: "F2",
          onClick: start,
          testID: "chromeball-new",
        },
        {
          label: "&Pause",
          shortcut: "P",
          checked: paused,
          onClick: () => setPaused(!paused),
        },
        { separator: true, label: "" },
        { label: "E&xit", onClick: () => wm.close(id) },
      ],
    },
    {
      name: "&Help",
      testID: "chromeball-menu-help",
      items: [{ label: "&How to Play", shortcut: "F1", onClick: help }],
    },
  ];
  const open = MENUS.find((m) => m.name === menu);

  const what = paused
    ? "Paused. P goes on."
    : {
        ready: "Click, or press Space, to launch the ball",
        playing: "",
        over: "Game over. Click for another",
        won: "You broke them all! Click to play again",
      }[game.phase];
  const cells: [text: string, wide: number | null][] = [
    [`Score ${game.score}`, 86],
    [`Best ${best}`, 86],
    [`Balls ${game.lives}`, 54],
    [`Level ${Math.min(game.level + 1, Game.levels)}`, 54],
    [what || (adapter?.Description ?? ""), null],
    [rate, 130],
  ];

  return (
    <View
      style={{ width, height, backgroundColor: FACE }}
      autoFocus
      onKeyDown={onKeyDown}
      onKeyUp={(e) => void key(e, false)}
    >
      <MenuBar
        menus={MENUS}
        open={menu}
        setOpen={setMenu}
        onPlace={(name, x) =>
          setMenuX((m) => (m[name] === x ? m : { ...m, [name]: x }))
        }
      />
      <View
        style={{ width: W, height: H }}
        cursor={NONE}
        onMouseMove={aim}
        onMouseDown={(e) => {
          aim(e);
          if (e.button === 0) go();
        }}
        testID="chromeball-field"
      >
        <SwapChain
          width={W}
          height={H}
          running={!stopped}
          onRender={render}
          onDevice={setAdapter}
          onPresent={onPresent}
        />
      </View>
      {seven ? (
        <StatusBar
          parts={cells.map(([text, wide]) => ({
            text,
            width: wide === null ? undefined : wide + 6,
          }))}
        />
      ) : (
        <View
          style={{
            flexDirection: "row",
            width,
            height: STATUS_H,
            padding: 1,
            gap: 2,
          }}
        >
          {cells.map(([text, wide], i) => (
            <View
              key={i}
              style={{
                ...STATUS,
                justifyContent: "center",
                paddingHorizontal: 4,
                ...(wide === null
                  ? { flexGrow: 1, flexShrink: 1 }
                  : { width: wide }),
              }}
            >
              <Text numberOfLines={1} style={{ fontSize: FONT, color: BLACK }}>
                {text}
              </Text>
            </View>
          ))}
        </View>
      )}
      {open === undefined ? null : (
        <MenuPopup
          menu={open}
          x={menuX[open.name] ?? 0}
          y={MENU_H}
          onClose={() => setMenu(null)}
          onHelp={() => {}}
        />
      )}
      {message === null ? null : (
        <MessageBox
          spec={message}
          area={wm.state().area}
          onClose={() => setMessage(null)}
        />
      )}
    </View>
  );
}
