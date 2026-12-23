// A terminal window on the POSIX side of the system (posix/): an
// xterm-256color (term/vt.ts) with a shell in it, the user's or root's. The screen is drawn cell by
// cell into a surface, from a cache of each character's coverage.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { font, newSurface } from "@/fb";
import type { Surface } from "@/fb";
import { clearInterval, setInterval, setTimeout } from "@/globals";
import { Text, View, redraw } from "@/react-fb";
import type { KeyEvent, PointerEvent } from "@/react-fb";
import { basename } from "@/fs/names";
import { hasUserland } from "@/fs/service";
import { openSession } from "@/posix/service";
import { currentUser, rootUser } from "@/session";
import type { Session } from "@/posix/service";
import { glyph, metrics, shape } from "@/text";
import {
  BOLD,
  CONTINUED,
  DIM,
  HIDDEN,
  REVERSE,
  STRIKE,
  UNDERLINE,
  Vt,
  keyBytes,
  rgb,
} from "@/term/vt";
import type { Row } from "@/term/vt";
import type { AppProps } from "@/shell/app-list";
import { useAccounts } from "@/accounts";
import { useAero, useClassic, useTerminalColors } from "@/shell/theme";
import { Unlock } from "@/shell/unlock";
import { useWM } from "@/shell/wm";
import { ScrollBar } from "./paint/widgets";

// The 16 colors: VGA's in the classic and the aero look, gentler ones otherwise.
const VGA = [
  0x000000, 0xaa0000, 0x00aa00, 0xaa5500, 0x0000aa, 0xaa00aa, 0x00aaaa,
  0xaaaaaa, 0x555555, 0xff5555, 0x55ff55, 0xffff55, 0x5555ff, 0xff55ff,
  0x55ffff, 0xffffff,
];
const MOCHA = [
  0x45475a, 0xf38ba8, 0xa6e3a1, 0xf9e2af, 0x89b4fa, 0xf5c2e7, 0x94e2d5,
  0xbac2de, 0x585b70, 0xf38ba8, 0xa6e3a1, 0xf9e2af, 0x89b4fa, 0xf5c2e7,
  0x94e2d5, 0xa6adc8,
];

const PAD = 4;

/** A font's cells: their size, and each character's coverage in one. */
class Cells {
  readonly width: number;
  readonly height: number;
  private readonly baseline: number;
  private readonly cache = new Map<number, Uint8Array>();
  constructor(
    private readonly family: "pixel-mono" | "monospace",
    private readonly size: number,
  ) {
    const f = font(family, false, false);
    const m = metrics(f, size);
    this.height = m.lineHeight;
    this.baseline = m.baseline;
    this.width = Math.max(1, Math.round(shape(["M"], [f], size, false).width));
  }
  /** Coverage of character `c`, `cells` cells wide. */
  coverage(c: number, bold: boolean, cells: number): Uint8Array {
    const key = c * 4 + (bold ? 2 : 0) + (cells - 1);
    let out = this.cache.get(key);
    if (out !== undefined) return out;
    const w = this.width * cells;
    out = new Uint8Array(w * this.height);
    const line = shape(
      [String.fromCodePoint(c)],
      [font(this.family, bold, false)],
      this.size,
      false,
    );
    for (let i = 0; i < line.count; i++) {
      const o = 1 + 8 * i;
      const g = glyph(
        line.glyphs[o + 1],
        line.glyphs[o],
        line.glyphs[o + 2],
        0,
      );
      if (g.coverage === null) continue;
      const x0 = Math.round(line.glyphs[o + 4] + line.glyphs[o + 5]) + g.x;
      const y0 =
        Math.floor(this.baseline) - Math.round(line.glyphs[o + 6]) + g.y;
      for (let y = 0; y < g.h; y++)
        for (let x = 0; x < g.w; x++) {
          const tx = x0 + x;
          const ty = y0 + y;
          if (tx >= 0 && tx < w && ty >= 0 && ty < this.height)
            out[ty * w + tx] = Math.max(
              out[ty * w + tx],
              g.coverage[y * g.w + x],
            );
        }
    }
    this.cache.set(key, out);
    return out;
  }
}

/** Draws a character's coverage in `fg` over `bg`. */
function blit(
  pixels: Uint32Array,
  stride: number,
  x: number,
  y: number,
  cov: Uint8Array,
  w: number,
  h: number,
  fg: number,
  bg: number,
): void {
  const fr = (fg >> 16) & 255;
  const fgr = (fg >> 8) & 255;
  const fb = fg & 255;
  const br = (bg >> 16) & 255;
  const bgr = (bg >> 8) & 255;
  const bb = bg & 255;
  for (let j = 0; j < h; j++) {
    const o = (y + j) * stride + x;
    for (let i = 0; i < w; i++) {
      const a = cov[j * w + i];
      const r = br + (((fr - br) * a) >> 8);
      const g = bgr + (((fgr - bgr) * a) >> 8);
      const b = bb + (((fb - bb) * a) >> 8);
      pixels[o + i] =
        a > 252 ? fg | 0xff000000 : 0xff000000 | (r << 16) | (g << 8) | b;
    }
  }
}

/** Root's, for whoever can say root's password, once there's one: nothing but the desktop's menu opens it. */
export function AdminBash(p: AppProps) {
  const locked =
    useAccounts((s) => s.users.find((u) => u.uid === 0)?.password ?? "none") !==
    "none";
  const [open, setOpen] = useState(() => !locked || currentUser()?.uid === 0);
  return open ? (
    <Bash {...p} admin />
  ) : (
    <Unlock
      text="This is the administrator's. Type the administrator's password:"
      onUnlock={() => setOpen(true)}
      onCancel={null}
    />
  );
}

/** What's run instead of a shell (a window's `arg`): a program, its arguments, and where it starts. */
export type Run = { argv: string[]; cwd?: string };
export const runArg = (r: Run): string => JSON.stringify(r);

export function Bash({
  id,
  width,
  height,
  arg,
  admin = false,
}: AppProps & { admin?: boolean }) {
  const wm = useWM();
  const colors = useTerminalColors();
  const seven = useAero();
  /** A Windows console, of whichever Windows: its font, colors and cursor. */
  const pixel = useClassic() || seven;
  const classic = pixel;
  const cells = useMemo(
    () => (pixel ? new Cells("pixel-mono", 15) : new Cells("monospace", 14)),
    [pixel],
  );
  /** Windows 7's has a scroll bar. */
  const shownW = width - (seven ? 16 : 0);
  const cols = Math.max(20, Math.floor((shownW - 2 * PAD) / cells.width));
  const rows = Math.max(4, Math.floor((height - 2 * PAD) / cells.height));
  const [ended, setEnded] = useState<string | null>(null);
  const box = useRef<unknown>(null);
  const session = useRef<Session | null>(null);
  const vt = useRef<Vt | null>(null);
  const scroll = useRef(0);
  /** What the scroll bar shows: how many rows are above the screen, and how many of them it's scrolled back. */
  const [bar, setBar] = useState({ back: 0, offset: 0 });
  const blink = useRef(true);
  const drawing = useRef(false);
  const surface = useMemo(
    () => newSurface(Math.max(1, shownW), Math.max(1, height)),
    [shownW, height],
  );
  const theme = classic ? VGA : MOCHA;
  const background = classic ? 0x000000 : colors.background;
  const foreground = classic ? 0xaaaaaa : 0xcdd6f4;

  const drawRow = (
    s: Surface,
    v: Vt,
    row: Row,
    y: number,
    cursor: number,
  ): void => {
    const py = PAD + y * cells.height;
    for (let x = 0; x < row.cols && x < cols; x++) {
      const a = row.attrs[x];
      if (a & CONTINUED) continue;
      const wide =
        x + 1 < row.cols && (row.attrs[x + 1] & CONTINUED) !== 0 ? 2 : 1;
      let fgIndex = row.fg[x];
      // Bold brightens the first eight colors, as xterm's does.
      if (a & BOLD && fgIndex >= 0 && fgIndex < 8) fgIndex += 8;
      let fg = rgb(
        fgIndex,
        theme,
        a & BOLD && classic && row.fg[x] < 0 ? 0xffffff : foreground,
      );
      let bg = rgb(row.bg[x], theme, background);
      if (a & REVERSE) [fg, bg] = [bg, fg];
      if (a & DIM)
        fg = (((fg & 0xfefefe) >> 1) + ((bg & 0xfefefe) >> 1)) & 0xffffff;
      if (a & HIDDEN) fg = bg;
      if (x === cursor && !classic) [fg, bg] = [bg, fg];
      const c = row.chars[x];
      const px = PAD + x * cells.width;
      const w = cells.width * wide;
      if (px + w > s.width || py + cells.height > s.height) continue;
      if (c === 32) {
        for (let j = 0; j < cells.height; j++)
          s.pixels.fill(
            bg | 0xff000000,
            (py + j) * s.width + px,
            (py + j) * s.width + px + w,
          );
      } else
        blit(
          s.pixels,
          s.width,
          px,
          py,
          cells.coverage(c, (a & BOLD) !== 0, wide),
          w,
          cells.height,
          fg,
          bg,
        );
      const line = (at: number, color: number, n = 1): void => {
        for (let j = 0; j < n; j++)
          s.pixels.fill(
            color | 0xff000000,
            (py + at + j) * s.width + px,
            (py + at + j) * s.width + px + w,
          );
      };
      if (a & UNDERLINE) line(cells.height - 2, fg);
      if (a & STRIKE) line(cells.height >> 1, fg);
      // The classic cursor is a blinking underscore.
      if (x === cursor && classic) line(cells.height - 3, foreground, 2);
    }
  };
  const draw = (all: boolean): void => {
    const v = vt.current;
    if (v === null) return;
    if (all) surface.pixels.fill(background | 0xff000000);
    const back = v.scrollback.length;
    const offset = Math.min(scroll.current, back);
    for (let y = 0; y < Math.min(rows, v.height); y++) {
      const at = back - offset + y;
      const row = at < back ? v.scrollback[at] : v.rows[at - back];
      if (row === undefined || (!all && !row.dirty && offset === 0)) continue;
      const here =
        offset === 0 && y === v.y && v.cursorVisible && blink.current;
      drawRow(surface, v, row, y, here ? v.x : -1);
      if (offset === 0) row.dirty = false;
      if (box.current !== null && !all)
        redraw(
          box.current,
          0,
          PAD + y * cells.height,
          surface.width,
          cells.height,
        );
    }
    v.dirty = false;
    if (all && box.current !== null) redraw(box.current);
    if (seven)
      setBar((b) =>
        b.back === back && b.offset === offset ? b : { back, offset },
      );
  };
  // What comes in faster than it can be seen is drawn once.
  const later = (): void => {
    if (drawing.current) return;
    drawing.current = true;
    setTimeout(() => {
      drawing.current = false;
      draw(scroll.current > 0);
    }, 16);
  };
  const latest = useRef(later);
  latest.current = later;

  useEffect(() => {
    if (!hasUserland()) return;
    const v = new Vt(cols, rows, (s) =>
      session.current?.input(new TextEncoder().encode(s)),
    );
    vt.current = v;
    const run = arg === undefined ? null : (JSON.parse(arg) as Run);
    if (run !== null)
      wm.setTitle(id, [basename(run.argv[0]), ...run.argv.slice(2)].join(" "));
    const user = admin ? rootUser() : (currentUser() ?? rootUser());
    const events = {
      onOutput: (data: Uint8Array) => {
        v.write(data);
        session.current?.ack(data.length);
        latest.current();
      },
      onExit: (message: string) => {
        v.write(
          new TextEncoder().encode(
            `\r\n[process ended${message === "" ? "" : `: ${message}`}]\r\n`,
          ),
        );
        v.cursorVisible = false;
        latest.current();
        setEnded(message);
      },
    };
    session.current = openSession(
      rows,
      cols,
      user,
      events,
      run?.argv,
      run?.cwd,
    );
    const t = setInterval(() => {
      blink.current = !blink.current;
      v.rows[v.y].dirty = true;
      latest.current();
    }, 530);
    return () => {
      clearInterval(t);
      session.current?.close();
      session.current = null;
      vt.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    const v = vt.current;
    if (v !== null && (v.cols !== cols || v.height !== rows)) {
      v.resize(cols, rows);
      session.current?.resize(rows, cols);
    }
    if (v === null) surface.pixels.fill(background | 0xff000000);
    draw(true);
  }, [surface, cells, background]);

  if (!hasUserland())
    return (
      <View
        testID="bash"
        style={{ flexGrow: 1, backgroundColor: background, padding: 12 }}
      >
        <Text
          style={{ color: foreground, fontFamily: "monospace", fontSize: 13 }}
        >
          {
            "This image has no userland. Build one in ports/ (see ports/README.md), then start the system again with `make run`."
          }
        </Text>
      </View>
    );

  const onKeyDown = (e: KeyEvent): void => {
    const v = vt.current;
    if (v === null || ended !== null) return;
    if (e.shiftKey && (e.key === "PageUp" || e.key === "PageDown")) {
      e.stopPropagation();
      scrollBy(e.key === "PageUp" ? rows - 1 : 1 - rows);
      return;
    }
    const s = keyBytes(e, v.cursorKeys);
    if (s === null) return;
    e.stopPropagation();
    if (scroll.current !== 0) {
      scroll.current = 0;
      draw(true);
    }
    blink.current = true;
    session.current?.input(new TextEncoder().encode(s));
  };
  const scrollBy = (n: number): void => {
    const v = vt.current;
    if (v === null) return;
    const was = scroll.current;
    scroll.current = Math.max(0, Math.min(v.scrollback.length, was + n));
    if (scroll.current !== was) draw(true);
  };
  const onWheel = (e: PointerEvent): void => {
    const v = vt.current;
    if (v === null) return;
    const lines = e.deltaY < 0 ? 3 : -3;
    // Full-screen programs scroll by themselves: the wheel is arrow keys.
    if (v.alternate) {
      const key = lines > 0 ? "A" : "B";
      session.current?.input(
        new TextEncoder().encode(
          (v.cursorKeys ? `\x1bO${key}` : `\x1b[${key}`).repeat(3),
        ),
      );
    } else scrollBy(lines);
  };
  return (
    <View
      testID="bash"
      ref={(b) => void (box.current = b)}
      autoFocus
      image={surface}
      style={{ width, height, backgroundColor: background }}
      onKeyDown={onKeyDown}
      onWheel={onWheel}
    >
      {seven ? (
        <View style={{ position: "absolute", right: 0, top: 0 }}>
          <ScrollBar
            vertical
            length={height}
            view={rows}
            content={bar.back + rows}
            pos={bar.back - bar.offset}
            line={1}
            onScroll={(p) => {
              scroll.current = Math.max(0, bar.back - p);
              draw(true);
            }}
            testID="bash-bar"
          />
        </View>
      ) : null}
    </View>
  );
}
