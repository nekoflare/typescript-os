// A terminal emulator's screen: bytes a program writes, as xterm-256color
// understands them, to rows of cells. What's drawn and typed is the window's
// (shell/apps/bash.tsx).

/** Cell attributes. */
export const BOLD = 1;
export const DIM = 2;
export const ITALIC = 4;
export const UNDERLINE = 8;
export const BLINK = 16;
export const REVERSE = 32;
export const HIDDEN = 64;
export const STRIKE = 128;
/** The second cell of a wide character. */
export const CONTINUED = 256;

/** Colors: -1 the default, 0-255 the palette's, or RGB | 0x1000000. */
export const DEFAULT = -1;
const RGB = 0x1000000;

export class Row {
  readonly chars: Uint32Array;
  readonly fg: Int32Array;
  readonly bg: Int32Array;
  readonly attrs: Uint16Array;
  /** Continues on the next row. */
  wrapped = false;
  dirty = true;
  constructor(readonly cols: number) {
    this.chars = new Uint32Array(cols).fill(32);
    this.fg = new Int32Array(cols).fill(DEFAULT);
    this.bg = new Int32Array(cols).fill(DEFAULT);
    this.attrs = new Uint16Array(cols);
  }
  clear(from: number, to: number, bg: number): void {
    this.chars.fill(32, from, to);
    this.fg.fill(DEFAULT, from, to);
    this.bg.fill(bg, from, to);
    this.attrs.fill(0, from, to);
    this.dirty = true;
  }
  /** The same row at another width. */
  resized(cols: number): Row {
    const r = new Row(cols);
    const n = Math.min(cols, this.cols);
    r.chars.set(this.chars.subarray(0, n));
    r.fg.set(this.fg.subarray(0, n));
    r.bg.set(this.bg.subarray(0, n));
    r.attrs.set(this.attrs.subarray(0, n));
    return r;
  }
}

type Saved = {
  x: number;
  y: number;
  fg: number;
  bg: number;
  attrs: number;
  origin: boolean;
  charsets: number[];
  shift: number;
};

const SCROLLBACK = 2000;

/** DEC's line drawing characters, for ` to ~. */
const GRAPHICS = "◆▒␉␌␍␊°±␤␋┘┐┌└┼⎺⎻─⎼⎽├┤┴┬│≤≥π≠£·";

/** How many cells a character takes: 0 (combining), 1 or 2. */
export function width(c: number): number {
  if (c < 0x300) return 1;
  if (
    (c >= 0x300 && c <= 0x36f) ||
    (c >= 0x200b && c <= 0x200f) ||
    (c >= 0x20d0 && c <= 0x20ff) ||
    (c >= 0xfe00 && c <= 0xfe0f) ||
    (c >= 0xfe20 && c <= 0xfe2f)
  )
    return 0;
  if (
    (c >= 0x1100 && c <= 0x115f) ||
    (c >= 0x2e80 && c <= 0x303e) ||
    (c >= 0x3041 && c <= 0xa4cf) ||
    (c >= 0xac00 && c <= 0xd7a3) ||
    (c >= 0xf900 && c <= 0xfaff) ||
    (c >= 0xfe30 && c <= 0xfe6f) ||
    (c >= 0xff00 && c <= 0xff60) ||
    (c >= 0xffe0 && c <= 0xffe6) ||
    (c >= 0x1f300 && c <= 0x1f64f) ||
    (c >= 0x1f900 && c <= 0x1f9ff) ||
    (c >= 0x20000 && c <= 0x3fffd)
  )
    return 2;
  return 1;
}

const enum S {
  Ground,
  Escape,
  EscapeInter,
  Csi,
  Osc,
  OscEscape,
  String,
  StringEscape,
}

export class Vt {
  rows: Row[];
  scrollback: Row[] = [];
  x = 0;
  y = 0;
  cursorVisible = true;
  /** Cursor keys and the keypad send application codes. */
  cursorKeys = false;
  bracketedPaste = false;
  title = "";
  /** Anything changed since the window last drew. */
  dirty = true;
  bell = 0;

  private fg = DEFAULT;
  private bg = DEFAULT;
  private attrs = 0;
  private top = 0;
  private bottom: number;
  private wrapNext = false;
  private autowrap = true;
  private insert = false;
  private origin = false;
  private newline = false;
  private tabs: boolean[] = [];
  private charsets = [0, 0];
  private shift = 0;
  private saved: Saved | null = null;
  /** The screen not shown: the main one while the alternate is. */
  private other: Row[] | null = null;
  private savedMain: Saved | null = null;

  private state = S.Ground;
  private params: number[] = [];
  private colon: boolean[] = [];
  private prefix = "";
  private inter = "";
  private osc = "";
  private lastChar = 0;
  // UTF-8 being decoded.
  private utf = 0;
  private utfLeft = 0;

  constructor(
    public cols: number,
    public height: number,
    /** Sends to the program (answers to its questions). */
    private readonly reply: (s: string) => void,
  ) {
    this.rows = [];
    for (let i = 0; i < height; i++) this.rows.push(new Row(cols));
    this.bottom = height - 1;
    this.resetTabs();
  }
  get alternate(): boolean {
    return this.other !== null;
  }

  private resetTabs(): void {
    this.tabs = [];
    for (let i = 0; i < Math.max(this.cols, 512); i++)
      this.tabs.push(i % 8 === 0);
  }

  resize(cols: number, height: number): void {
    if (cols === this.cols && height === this.height) return;
    const fit = (rows: Row[], main: boolean): Row[] => {
      let list = cols === this.cols ? rows : rows.map((r) => r.resized(cols));
      if (list.length > height) {
        // Rows below the cursor go first, then the top ones scroll away.
        const below = Math.min(
          list.length - height,
          main ? list.length - 1 - this.y : list.length - height,
        );
        if (below > 0) list = list.slice(0, list.length - below);
        const over = list.length - height;
        if (over > 0) {
          if (main && !this.alternate) this.keep(list.slice(0, over));
          list = list.slice(over);
          if (main) this.y -= over;
        }
      }
      while (list.length < height) {
        const back =
          main && !this.alternate ? this.scrollback.pop() : undefined;
        if (back !== undefined) {
          list.unshift(back.resized(cols));
          this.y++;
        } else list.push(new Row(cols));
      }
      for (const r of list) r.dirty = true;
      return list;
    };
    this.rows = fit(this.rows, true);
    if (this.other !== null) this.other = fit(this.other, false);
    this.cols = cols;
    this.height = height;
    this.top = 0;
    this.bottom = height - 1;
    this.x = Math.min(this.x, cols - 1);
    this.y = Math.max(0, Math.min(this.y, height - 1));
    this.wrapNext = false;
    this.dirty = true;
  }
  private keep(rows: Row[]): void {
    for (const r of rows) this.scrollback.push(r);
    if (this.scrollback.length > SCROLLBACK)
      this.scrollback.splice(0, this.scrollback.length - SCROLLBACK);
  }

  // ------------------------------------------------------------ input

  write(data: Uint8Array): void {
    this.dirty = true;
    this.touchCursor();
    for (let i = 0; i < data.length; i++) {
      const b = data[i];
      if (this.utfLeft > 0) {
        if ((b & 0xc0) === 0x80) {
          this.utf = (this.utf << 6) | (b & 0x3f);
          if (--this.utfLeft === 0) this.char(this.utf);
          continue;
        }
        this.utfLeft = 0;
        this.char(0xfffd);
      }
      if (b < 0x80) {
        this.char(b);
      } else if (b >= 0xc2 && b < 0xe0) {
        this.utf = b & 0x1f;
        this.utfLeft = 1;
      } else if (b >= 0xe0 && b < 0xf0) {
        this.utf = b & 0x0f;
        this.utfLeft = 2;
      } else if (b >= 0xf0 && b < 0xf5) {
        this.utf = b & 0x07;
        this.utfLeft = 3;
      } else this.char(0xfffd);
    }
    this.touchCursor();
  }
  private touchCursor(): void {
    this.rows[this.y].dirty = true;
  }

  private char(c: number): void {
    switch (this.state) {
      case S.Osc:
        if (c === 7 || c === 0x9c) this.endOsc();
        else if (c === 27) this.state = S.OscEscape;
        else if (this.osc.length < 4096) this.osc += String.fromCodePoint(c);
        return;
      case S.OscEscape:
        this.endOsc();
        if (c !== 92) {
          this.state = S.Escape;
          this.escape(c);
        }
        return;
      case S.String:
        if (c === 27) this.state = S.StringEscape;
        else if (c === 0x9c || c === 7) this.state = S.Ground;
        return;
      case S.StringEscape:
        this.state = S.Ground;
        if (c !== 92) {
          this.state = S.Escape;
          this.escape(c);
        }
        return;
    }
    if (c < 32 || c === 127) {
      this.control(c);
      return;
    }
    switch (this.state) {
      case S.Ground:
        this.print(c);
        return;
      case S.Escape:
        this.escape(c);
        return;
      case S.EscapeInter:
        this.state = S.Ground;
        if (this.inter === "(" || this.inter === ")")
          this.charsets[this.inter === "(" ? 0 : 1] = c === 48 ? 1 : 0;
        else if (this.inter === "#" && c === 56)
          for (const r of this.rows) {
            r.clear(0, this.cols, DEFAULT);
            r.chars.fill(69);
          }
        return;
      case S.Csi:
        this.csiChar(c);
        return;
    }
  }

  private control(c: number): void {
    switch (c) {
      case 7:
        this.bell++;
        break;
      case 8:
        if (this.x > 0) this.x--;
        this.wrapNext = false;
        break;
      case 9:
        do this.x++;
        while (this.x < this.cols - 1 && !this.tabs[this.x]);
        this.x = Math.min(this.x, this.cols - 1);
        break;
      case 10:
      case 11:
      case 12:
        this.lineFeed();
        if (this.newline) this.x = 0;
        break;
      case 13:
        this.x = 0;
        this.wrapNext = false;
        break;
      case 14:
        this.shift = 1;
        break;
      case 15:
        this.shift = 0;
        break;
      case 24:
      case 26:
        this.state = S.Ground;
        break;
      case 27:
        this.state = S.Escape;
        this.inter = "";
        break;
    }
  }

  private print(c: number): void {
    if (this.charsets[this.shift] === 1 && c >= 0x60 && c <= 0x7e)
      c = GRAPHICS.charCodeAt(c - 0x60);
    const w = width(c);
    if (w === 0) return;
    if (
      this.wrapNext ||
      (w === 2 && this.x === this.cols - 1 && this.autowrap)
    ) {
      this.rows[this.y].wrapped = true;
      this.x = 0;
      this.lineFeed();
    }
    const row = this.rows[this.y];
    if (this.insert) this.shiftCells(row, this.x, w);
    this.put(row, this.x, c, 0);
    if (w === 2 && this.x + 1 < this.cols)
      this.put(row, this.x + 1, 32, CONTINUED);
    row.dirty = true;
    this.lastChar = c;
    this.x += w;
    if (this.x >= this.cols) {
      this.x = this.cols - 1;
      this.wrapNext = this.autowrap;
    }
  }
  private put(row: Row, x: number, c: number, extra: number): void {
    row.chars[x] = c;
    row.fg[x] = this.fg;
    row.bg[x] = this.bg;
    row.attrs[x] = this.attrs | extra;
  }
  private shiftCells(row: Row, x: number, n: number): void {
    const end = Math.max(x, this.cols - n);
    for (const a of [row.chars, row.fg, row.bg, row.attrs])
      a.copyWithin(x + n, x, end);
    row.clear(x, Math.min(this.cols, x + n), this.bg);
  }

  // ------------------------------------------------------------ scrolling

  private lineFeed(): void {
    this.wrapNext = false;
    if (this.y === this.bottom) this.scrollUp(1);
    else if (this.y < this.height - 1) this.y++;
  }
  private blank(): Row {
    const r = new Row(this.cols);
    if (this.bg !== DEFAULT) r.bg.fill(this.bg);
    return r;
  }
  private scrollUp(n: number): void {
    n = Math.min(n, this.bottom - this.top + 1);
    const gone = this.rows.splice(this.top, n);
    if (this.top === 0 && !this.alternate) this.keep(gone);
    for (let i = 0; i < n; i++)
      this.rows.splice(this.bottom - n + 1 + i, 0, this.blank());
    this.allDirty();
  }
  private scrollDown(n: number): void {
    n = Math.min(n, this.bottom - this.top + 1);
    this.rows.splice(this.bottom - n + 1, n);
    for (let i = 0; i < n; i++) this.rows.splice(this.top, 0, this.blank());
    this.allDirty();
  }
  allDirty(): void {
    for (const r of this.rows) r.dirty = true;
    this.dirty = true;
  }

  // ------------------------------------------------------------ escapes

  private escape(c: number): void {
    this.state = S.Ground;
    switch (String.fromCharCode(c)) {
      case "[":
        this.state = S.Csi;
        this.params = [];
        this.colon = [];
        this.prefix = "";
        this.inter = "";
        break;
      case "]":
        this.state = S.Osc;
        this.osc = "";
        break;
      case "P":
      case "X":
      case "^":
      case "_":
        this.state = S.String;
        break;
      case "(":
      case ")":
      case "*":
      case "+":
      case "#":
      case "%":
      case " ":
        this.state = S.EscapeInter;
        this.inter = String.fromCharCode(c);
        break;
      case "7":
        this.saved = this.save();
        break;
      case "8":
        this.restore(this.saved);
        break;
      case "D":
        this.lineFeed();
        break;
      case "E":
        this.x = 0;
        this.lineFeed();
        break;
      case "H":
        this.tabs[this.x] = true;
        break;
      case "M":
        this.wrapNext = false;
        if (this.y === this.top) this.scrollDown(1);
        else if (this.y > 0) this.y--;
        break;
      case "c":
        this.reset();
        break;
    }
  }
  private save(): Saved {
    return {
      x: this.x,
      y: this.y,
      fg: this.fg,
      bg: this.bg,
      attrs: this.attrs,
      origin: this.origin,
      charsets: [...this.charsets],
      shift: this.shift,
    };
  }
  private restore(s: Saved | null): void {
    this.wrapNext = false;
    if (s === null) {
      this.x = this.y = 0;
      return;
    }
    this.x = Math.min(s.x, this.cols - 1);
    this.y = Math.min(s.y, this.height - 1);
    this.fg = s.fg;
    this.bg = s.bg;
    this.attrs = s.attrs;
    this.origin = s.origin;
    this.charsets = [...s.charsets];
    this.shift = s.shift;
  }
  private reset(): void {
    this.other = null;
    this.rows = [];
    for (let i = 0; i < this.height; i++) this.rows.push(new Row(this.cols));
    this.x = this.y = 0;
    this.fg = this.bg = DEFAULT;
    this.attrs = 0;
    this.softReset();
    this.resetTabs();
    this.dirty = true;
  }
  private softReset(): void {
    this.top = 0;
    this.bottom = this.height - 1;
    this.cursorVisible = true;
    this.cursorKeys =
      this.insert =
      this.origin =
      this.newline =
      this.bracketedPaste =
        false;
    this.autowrap = true;
    this.charsets = [0, 0];
    this.shift = 0;
    this.saved = null;
    this.fg = this.bg = DEFAULT;
    this.attrs = 0;
    this.wrapNext = false;
  }

  private endOsc(): void {
    this.state = S.Ground;
    const semi = this.osc.indexOf(";");
    const n = semi < 0 ? this.osc : this.osc.slice(0, semi);
    if (n === "0" || n === "2") this.title = this.osc.slice(semi + 1);
  }

  private csiChar(c: number): void {
    if (c >= 48 && c <= 57) {
      if (this.params.length === 0) this.params.push(0);
      const i = this.params.length - 1;
      this.params[i] = Math.min(
        99999,
        Math.max(0, this.params[i]) * 10 + c - 48,
      );
    } else if (c === 59 || c === 58) {
      if (this.params.length === 0) this.params.push(-1);
      this.params.push(-1);
      this.colon[this.params.length - 1] = c === 58;
      if (this.params.length > 64) this.state = S.Ground;
    } else if (c >= 60 && c <= 63) this.prefix += String.fromCharCode(c);
    else if (c >= 32 && c <= 47) this.inter += String.fromCharCode(c);
    else if (c >= 64 && c <= 126) {
      this.state = S.Ground;
      this.csi(String.fromCharCode(c));
    } else this.state = S.Ground;
  }
  /** Parameter i, or `otherwise` when it's missing or 0. */
  private n(i: number, otherwise = 1): number {
    const v = this.params[i] ?? -1;
    return v > 0 ? v : otherwise;
  }
  private moveTo(x: number, y: number): void {
    const top = this.origin ? this.top : 0;
    const bottom = this.origin ? this.bottom : this.height - 1;
    this.x = Math.max(0, Math.min(this.cols - 1, x));
    this.y = Math.max(top, Math.min(bottom, y + top));
    this.wrapNext = false;
  }
  private csi(final: string): void {
    if (this.prefix === "?") {
      if (final === "h" || final === "l")
        for (const p of this.params) this.mode(p, final === "h");
      else if (final === "n" && this.params[0] === 6)
        this.reply(`\x1b[?${this.y + 1};${this.x + 1}R`);
      return;
    }
    if (this.prefix === ">") {
      if (final === "c") this.reply("\x1b[>0;0;0c");
      return;
    }
    if (this.prefix !== "") return;
    if (this.inter === "!" && final === "p") {
      this.softReset();
      return;
    }
    if (this.inter !== "") return;
    const row = this.rows[this.y];
    switch (final) {
      case "@":
        this.shiftCells(row, this.x, Math.min(this.n(0), this.cols - this.x));
        break;
      case "A":
        this.vertical(-this.n(0));
        break;
      case "B":
      case "e":
        this.vertical(this.n(0));
        break;
      case "C":
      case "a":
        this.x = Math.min(this.cols - 1, this.x + this.n(0));
        this.wrapNext = false;
        break;
      case "D":
        this.x = Math.max(0, this.x - this.n(0));
        this.wrapNext = false;
        break;
      case "E":
        this.vertical(this.n(0));
        this.x = 0;
        break;
      case "F":
        this.vertical(-this.n(0));
        this.x = 0;
        break;
      case "G":
      case "`":
        this.x = Math.min(this.cols - 1, this.n(0) - 1);
        this.wrapNext = false;
        break;
      case "H":
      case "f":
        this.moveTo(this.n(1) - 1, this.n(0) - 1);
        break;
      case "I":
        for (let i = this.n(0); i > 0; i--) this.control(9);
        break;
      case "J": {
        const k = Math.max(0, this.params[0] ?? 0);
        if (k === 0) row.clear(this.x, this.cols, this.bg);
        if (k === 1) row.clear(0, this.x + 1, this.bg);
        for (let i = 0; i < this.height; i++)
          if (k === 2 || (k === 0 && i > this.y) || (k === 1 && i < this.y))
            this.rows[i].clear(0, this.cols, this.bg);
        if (k === 3) this.scrollback = [];
        break;
      }
      case "K": {
        const k = Math.max(0, this.params[0] ?? 0);
        row.clear(
          k === 0 ? this.x : 0,
          k === 1 ? this.x + 1 : this.cols,
          this.bg,
        );
        break;
      }
      case "L":
        if (this.y < this.top || this.y > this.bottom) break;
        for (
          let i = Math.min(this.n(0), this.bottom - this.y + 1);
          i > 0;
          i--
        ) {
          this.rows.splice(this.bottom, 1);
          this.rows.splice(this.y, 0, this.blank());
        }
        this.allDirty();
        break;
      case "M":
        if (this.y < this.top || this.y > this.bottom) break;
        for (
          let i = Math.min(this.n(0), this.bottom - this.y + 1);
          i > 0;
          i--
        ) {
          this.rows.splice(this.y, 1);
          this.rows.splice(this.bottom, 0, this.blank());
        }
        this.allDirty();
        break;
      case "P": {
        const n = Math.min(this.n(0), this.cols - this.x);
        for (const a of [row.chars, row.fg, row.bg, row.attrs])
          a.copyWithin(this.x, this.x + n);
        row.clear(this.cols - n, this.cols, this.bg);
        break;
      }
      case "S":
        this.scrollUp(this.n(0));
        break;
      case "T":
        this.scrollDown(this.n(0));
        break;
      case "X":
        row.clear(this.x, Math.min(this.cols, this.x + this.n(0)), this.bg);
        break;
      case "Z":
        for (let i = this.n(0); i > 0; i--) {
          do this.x--;
          while (this.x > 0 && !this.tabs[this.x]);
          this.x = Math.max(0, this.x);
        }
        break;
      case "b":
        if (this.lastChar !== 0)
          for (let i = Math.min(this.n(0), this.cols * this.height); i > 0; i--)
            this.print(this.lastChar);
        break;
      case "c":
        this.reply("\x1b[?1;2c");
        break;
      case "d":
        this.moveTo(this.x, this.n(0) - 1);
        break;
      case "g":
        if ((this.params[0] ?? 0) === 3) this.tabs.fill(false);
        else this.tabs[this.x] = false;
        break;
      case "h":
      case "l":
        for (const p of this.params) {
          if (p === 4) this.insert = final === "h";
          else if (p === 20) this.newline = final === "h";
        }
        break;
      case "m":
        this.sgr();
        break;
      case "n":
        if (this.params[0] === 5) this.reply("\x1b[0n");
        else if (this.params[0] === 6)
          this.reply(
            `\x1b[${this.y + 1 - (this.origin ? this.top : 0)};${this.x + 1}R`,
          );
        break;
      case "r": {
        const top = this.n(0) - 1;
        const bottom = Math.min(this.height, this.n(1, this.height)) - 1;
        if (top < bottom) {
          this.top = top;
          this.bottom = bottom;
          this.moveTo(0, 0);
        }
        break;
      }
      case "s":
        this.saved = this.save();
        break;
      case "u":
        this.restore(this.saved);
        break;
    }
  }
  private vertical(d: number): void {
    const low = this.y >= this.top ? this.top : 0;
    const high = this.y <= this.bottom ? this.bottom : this.height - 1;
    this.y = Math.max(low, Math.min(high, this.y + d));
    this.wrapNext = false;
  }
  private mode(p: number, on: boolean): void {
    switch (p) {
      case 1:
        this.cursorKeys = on;
        break;
      case 5:
        this.allDirty();
        break;
      case 6:
        this.origin = on;
        this.moveTo(0, 0);
        break;
      case 7:
        this.autowrap = on;
        break;
      case 25:
        this.cursorVisible = on;
        break;
      case 47:
      case 1047:
        this.screen(on);
        break;
      case 1048:
        if (on) this.savedMain = this.save();
        else this.restore(this.savedMain);
        break;
      case 1049:
        if (on) {
          if (!this.alternate) this.savedMain = this.save();
          this.screen(true);
        } else {
          this.screen(false);
          this.restore(this.savedMain);
        }
        break;
      case 2004:
        this.bracketedPaste = on;
        break;
    }
  }
  /** Shows the alternate screen (blank), or the main one again. */
  private screen(alternate: boolean): void {
    if (alternate === this.alternate) return;
    if (alternate) {
      this.other = this.rows;
      this.rows = [];
      for (let i = 0; i < this.height; i++) this.rows.push(this.blank());
    } else {
      this.rows = this.other!;
      this.other = null;
    }
    this.allDirty();
  }

  private sgr(): void {
    const p = this.params.length === 0 ? [0] : this.params;
    for (let i = 0; i < p.length; i++) {
      const v = Math.max(0, p[i]);
      if (v === 0) {
        this.fg = this.bg = DEFAULT;
        this.attrs = 0;
      } else if (v === 1) this.attrs |= BOLD;
      else if (v === 2) this.attrs |= DIM;
      else if (v === 3) this.attrs |= ITALIC;
      else if (v === 4) {
        // 4:0 is off, 4:3 curly, ...
        if (this.colon[i + 1]) {
          if (p[++i] === 0) this.attrs &= ~UNDERLINE;
          else this.attrs |= UNDERLINE;
        } else this.attrs |= UNDERLINE;
      } else if (v === 5 || v === 6) this.attrs |= BLINK;
      else if (v === 7) this.attrs |= REVERSE;
      else if (v === 8) this.attrs |= HIDDEN;
      else if (v === 9) this.attrs |= STRIKE;
      else if (v === 21 || v === 22) this.attrs &= ~(BOLD | DIM);
      else if (v === 23) this.attrs &= ~ITALIC;
      else if (v === 24) this.attrs &= ~UNDERLINE;
      else if (v === 25) this.attrs &= ~BLINK;
      else if (v === 27) this.attrs &= ~REVERSE;
      else if (v === 28) this.attrs &= ~HIDDEN;
      else if (v === 29) this.attrs &= ~STRIKE;
      else if (v >= 30 && v <= 37) this.fg = v - 30;
      else if (v >= 40 && v <= 47) this.bg = v - 40;
      else if (v === 39) this.fg = DEFAULT;
      else if (v === 49) this.bg = DEFAULT;
      else if (v >= 90 && v <= 97) this.fg = v - 82;
      else if (v >= 100 && v <= 107) this.bg = v - 92;
      else if (v === 38 || v === 48) {
        let color = DEFAULT;
        if (p[i + 1] === 5) {
          color = Math.max(0, Math.min(255, p[i + 2] ?? 0));
          i += 2;
        } else if (p[i + 1] === 2) {
          // 38:2::r:g:b has a color space in between.
          const o = this.colon[i + 1] && this.colon[i + 5] ? 3 : 2;
          const part = (k: number): number =>
            Math.max(0, Math.min(255, p[i + o + k] ?? 0));
          color = RGB | (part(0) << 16) | (part(1) << 8) | part(2);
          i += o + 2;
        }
        if (v === 38) this.fg = color;
        else this.bg = color;
      }
    }
  }
}

/** The 256-color palette after its first 16. */
export function paletteColor(i: number): number {
  if (i >= 232) {
    const g = 8 + 10 * (i - 232);
    return (g << 16) | (g << 8) | g;
  }
  const c = i - 16;
  const level = (n: number): number => (n === 0 ? 0 : 55 + 40 * n);
  return (
    (level(Math.floor(c / 36)) << 16) |
    (level(Math.floor(c / 6) % 6) << 8) |
    level(c % 6)
  );
}
/** A color's RGB, given the theme's 16 colors and default. */
export function rgb(
  color: number,
  theme: readonly number[],
  otherwise: number,
): number {
  if (color === DEFAULT) return otherwise;
  if (color & RGB) return color & 0xffffff;
  return color < 16 ? theme[color] : paletteColor(color);
}

/** What a key sends, or null if it isn't the terminal's. */
export function keyBytes(
  k: {
    key: string;
    code: string;
    shiftKey: boolean;
    ctrlKey: boolean;
    altKey: boolean;
    metaKey: boolean;
  },
  cursorKeys: boolean,
): string | null {
  if (k.metaKey || (k.ctrlKey && k.altKey)) return null;
  const mod =
    1 + (k.shiftKey ? 1 : 0) + (k.altKey ? 2 : 0) + (k.ctrlKey ? 4 : 0);
  const letter: Record<string, string> = {
    ArrowUp: "A",
    ArrowDown: "B",
    ArrowRight: "C",
    ArrowLeft: "D",
    Home: "H",
    End: "F",
  };
  const l = letter[k.key];
  if (l !== undefined)
    return mod > 1
      ? `\x1b[1;${mod}${l}`
      : cursorKeys
        ? `\x1bO${l}`
        : `\x1b[${l}`;
  const tilde: Record<string, number> = {
    Insert: 2,
    Delete: 3,
    PageUp: 5,
    PageDown: 6,
    F5: 15,
    F6: 17,
    F7: 18,
    F8: 19,
    F9: 20,
    F10: 21,
    F11: 23,
    F12: 24,
  };
  const t = tilde[k.key];
  if (t !== undefined) return mod > 1 ? `\x1b[${t};${mod}~` : `\x1b[${t}~`;
  const pf: Record<string, string> = { F1: "P", F2: "Q", F3: "R", F4: "S" };
  if (pf[k.key] !== undefined) {
    if (k.altKey) return null; // Alt+F4 is the desktop's
    return mod > 1 ? `\x1b[1;${mod}${pf[k.key]}` : `\x1bO${pf[k.key]}`;
  }
  const esc = k.altKey ? "\x1b" : "";
  switch (k.key) {
    case "Enter":
      return `${esc}\r`;
    case "Backspace":
      return `${esc}${k.ctrlKey ? "\b" : "\x7f"}`;
    case "Tab":
      return k.altKey ? null : k.shiftKey ? "\x1b[Z" : "\t";
    case "Escape":
      return `${esc}\x1b`;
  }
  if (k.key.length === 0 || (k.key.length > 1 && k.key.charCodeAt(0) < 128))
    return null;
  if (k.ctrlKey) {
    const c = k.key.toUpperCase().charCodeAt(0);
    if (c >= 64 && c < 96) return esc + String.fromCharCode(c & 31);
    if (k.key === " " || k.key === "2") return `${esc}\0`;
    if (k.key === "/" || k.key === "7") return `${esc}\x1f`;
    if (k.key === "?" || k.key === "8") return `${esc}\x7f`;
    return null;
  }
  return esc + k.key;
}
