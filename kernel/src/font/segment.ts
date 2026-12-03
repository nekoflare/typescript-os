// Segmentation: where the direction, the script and grapheme clusters
// change in a paragraph, and which way the paragraph reads. A code point at
// a time, with what's undecided buffered: neutrals take the direction of the
// text around them, characters common to scripts the script around them,
// and closing brackets the script of the text they close.
import {
  Bidi,
  bidiOf,
  flagsOf,
  graphemeOf,
  mirrorOf,
  record,
  Script,
  scriptOf,
  setCount,
  setFirst,
  setScript,
  UFlag,
} from "./ucd";

export const enum Dir {
  NONE = 0,
  LTR = 1,
  RTL = 2,
}

/** What a break is a break of. */
export const enum BreakFlag {
  DIRECTION = 1,
  SCRIPT = 2,
  GRAPHEME = 4,
  PARAGRAPH_DIRECTION = 128,
}

const STARTED = 1;
const SAW_R_AFTER_L = 8;
const SAW_AL_AFTER_LR = 0x10;

const FLUSH_SCRIPT = 1;
const FLUSH_DIRECTION_2 = 2;
const FLUSH_DIRECTION_1 = 4;
const FLUSH_PARAGRAPH = 8;

const MAX_SCRIPTS = 23;
const MAX_BRACKETS = 64;
const MAX_BREAKS = 16;

// Grapheme cluster break states (UAX #29 as a table): after the 13 states,
// 14 breaks after the code point, 15 before and after it, and 16 + s before
// it, going to state s.
const GRAPHEME: number[][] = [
  [16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 16, 0],
  [17, 17, 17, 17, 17, 17, 17, 17, 17, 17, 17, 17, 17],
  [15, 14, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15],
  [15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15, 15],
  [0, 16, 0, 0, 0, 0, 0, 0, 9, 9, 0, 0, 0],
  [0, 16, 0, 0, 0, 6, 6, 7, 10, 10, 0, 0, 0],
  [0, 16, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [18, 18, 2, 18, 18, 18, 18, 16, 18, 18, 18, 18, 2],
  [19, 19, 3, 3, 19, 19, 19, 16, 19, 19, 19, 19, 3],
  [19, 19, 3, 19, 19, 19, 19, 16, 19, 19, 19, 19, 3],
  [20, 20, 4, 20, 20, 20, 20, 16, 20, 20, 20, 20, 4],
  [20, 20, 20, 4, 4, 20, 20, 16, 20, 20, 20, 20, 4],
  [28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 28, 12],
  [21, 21, 21, 21, 21, 21, 21, 5, 21, 21, 21, 21, 5],
  [0, 16, 0, 0, 0, 6, 6, 7, 9, 9, 0, 0, 0],
  [5, 21, 5, 5, 5, 7, 7, 7, 5, 5, 5, 5, 5],
  [24, 24, 24, 24, 24, 24, 24, 16, 24, 24, 0, 24, 8],
  [27, 27, 27, 27, 27, 27, 27, 27, 27, 27, 27, 0, 11],
];
const graphemeTable = new Uint8Array(18 * 13);
for (let c = 0; c < 18; c++)
  for (let s = 0; s < 13; s++) graphemeTable[c * 13 + s] = GRAPHEME[c][s];

/** Code points that end a paragraph (line break classes BK, CR, LF and NL). */
export const isHardBreak = (cp: number): boolean =>
  cp === 0x0a ||
  cp === 0x0b ||
  cp === 0x0c ||
  cp === 0x0d ||
  cp === 0x85 ||
  cp === 0x2028 ||
  cp === 0x2029;

/** The segmentation state of a paragraph, and the breaks found and not yet taken. */
export class Breaker {
  userDirection = 0;
  paragraphDirection = 0;
  current = 0;
  paragraphStart = 0;
  flags = 0;
  flagState = 0;
  offset2 = -100;
  offset3 = -100;
  lastDirection = 0;
  bidi1 = 0;
  bidi2 = 0;
  bidi1Offset = -100;
  scriptOffset = 0;
  scriptCount = 0;
  scripts = new Uint8Array(MAX_SCRIPTS);
  graphemeState = 0;
  bracketCount = 0;
  bracketCp = new Uint32Array(MAX_BRACKETS);
  /** Breaks, by position from the highest down: the next to take is the last. */
  count = 0;
  position = new Int32Array(MAX_BREAKS);
  breakFlags = new Uint8Array(MAX_BREAKS);
  direction = new Uint8Array(MAX_BREAKS);
  breakParagraphDirection = new Uint8Array(MAX_BREAKS);
  script = new Uint8Array(MAX_BREAKS);
  /** The break taken by next(). */
  outPosition = 0;
  outFlags = 0;
  outDirection = 0;
  outParagraphDirection = 0;
  outScript = 0;

  /** A paragraph of direction `direction` (Dir.NONE: from its text). */
  begin(direction: number): void {
    this.userDirection = direction;
    this.paragraphDirection = direction;
    this.current = 0;
    this.paragraphStart = 0;
    this.flagState = 0;
    this.offset2 = -100;
    this.offset3 = -100;
    // A direction break at the start, whatever it is.
    this.lastDirection = 3;
    this.bidi1 = 0;
    this.bidi2 = 0;
    this.bidi1Offset = -100;
    this.scriptOffset = 0;
    this.scriptCount = 0;
    this.graphemeState = 0;
    this.bracketCount = 0;
    this.count = 0;
    this.startParagraph();
    if (direction) this.add(0, BreakFlag.PARAGRAPH_DIRECTION, 0, direction, 0);
  }

  private startParagraph(): void {
    const d = this.userDirection;
    this.paragraphDirection = d;
    this.bidi1 = d === Dir.LTR ? Bidi.L : d === Dir.RTL ? Bidi.R : Bidi.NI;
    this.flags = d === Dir.RTL ? SAW_R_AFTER_L : 0;
  }

  /** The next break found, into out*; false if there's none (yet). */
  next(): boolean {
    if (!this.count) return false;
    const i = --this.count;
    this.outPosition = this.position[i];
    this.outFlags = this.breakFlags[i];
    this.outDirection = this.direction[i];
    this.outParagraphDirection = this.breakParagraphDirection[i];
    this.outScript = this.script[i];
    return true;
  }

  /** A break `offset` code points from the current one. */
  private add(
    offset: number,
    flags: number,
    direction: number,
    paragraphDirection: number,
    script: number,
  ): void {
    let position = this.current + offset;
    if (!flags || position > this.current || position < 0) return;
    let f = flags;
    let d = direction;
    let pd = paragraphDirection;
    let s = script;
    const n = this.count;
    for (let i = 0; i < n; i++) {
      const p = this.position[i];
      if (p === position) {
        this.breakFlags[i] |= f;
        if (f & BreakFlag.DIRECTION) this.direction[i] = d;
        if (f & BreakFlag.PARAGRAPH_DIRECTION)
          this.breakParagraphDirection[i] = pd;
        if (f & BreakFlag.SCRIPT) this.script[i] = s;
        return;
      }
      if (p < position) {
        // Keep them in order, the highest first: this one goes here, the
        // one that was here further on.
        const ef = this.breakFlags[i];
        const ed = this.direction[i];
        const epd = this.breakParagraphDirection[i];
        const es = this.script[i];
        this.position[i] = position;
        this.breakFlags[i] = f;
        this.direction[i] = d;
        this.breakParagraphDirection[i] = pd;
        this.script[i] = s;
        position = p;
        f = ef;
        d = ed;
        pd = epd;
        s = es;
      } else if (
        f & BreakFlag.PARAGRAPH_DIRECTION &&
        this.breakFlags[i] & BreakFlag.DIRECTION &&
        !this.direction[i]
      ) {
        // Neutrals before it take the paragraph's direction.
        this.direction[i] = pd;
      }
    }
    if (n === MAX_BREAKS) return;
    this.position[n] = position;
    this.breakFlags[n] = f;
    this.direction[n] = d;
    this.breakParagraphDirection[n] = pd;
    this.script[n] = s;
    this.count = n + 1;
  }

  private flushDirection(bidi: number, offset: number): number {
    let flags = 0;
    let direction = Dir.NONE;
    switch (bidi) {
      case Bidi.L:
        flags = BreakFlag.DIRECTION | BreakFlag.PARAGRAPH_DIRECTION;
        direction = Dir.LTR;
        break;
      case Bidi.R:
        flags = BreakFlag.DIRECTION | BreakFlag.PARAGRAPH_DIRECTION;
        direction = Dir.RTL;
        break;
      case Bidi.AN:
      case Bidi.EN:
        // Digits read left to right but don't decide the paragraph.
        flags = BreakFlag.DIRECTION;
        direction = Dir.LTR;
        break;
      case Bidi.NI:
        // Neutrals nothing resolved: the paragraph's direction, later.
        flags = BreakFlag.DIRECTION;
        break;
    }
    if (flags & BreakFlag.DIRECTION && direction !== this.lastDirection) {
      this.lastDirection = direction;
      this.add(offset, BreakFlag.DIRECTION, direction, 0, 0);
    }
    if (flags & BreakFlag.PARAGRAPH_DIRECTION && !this.paragraphDirection) {
      const o = ((this.paragraphStart - this.current) << 16) >> 16;
      this.add(o, BreakFlag.PARAGRAPH_DIRECTION, 0, direction, 0);
      this.paragraphDirection = direction;
    }
    return 0;
  }

  /** Adds code point `cp` (3 with `end`: the end of the text). */
  codepoint(cp: number, increment: number, end: boolean): void {
    const r = record(cp);
    let bidi = bidiOf(r);
    const uflags = flagsOf(r);
    const gcb = graphemeOf(r);
    let sc = scriptOf(r);
    let scriptCount = 1;
    let scriptAt = 0;
    if (sc >= 256) {
      scriptCount = setCount(sc - 256);
      scriptAt = setFirst(sc - 256);
    }
    let flagState = (this.flagState << 8) >>> 0;
    const endOfText = cp === 3 && end;
    const startOfText = !(this.flags & STARTED);
    const offset2 = this.offset2;
    const offset3 = this.offset3;
    let flags = this.flags;
    let lastDirection = this.lastDirection;
    const scripts = this.scripts;
    let scriptOffset = this.scriptOffset;
    let count = this.scriptCount;
    const countBefore = count;
    const breakScript = scripts[0];
    let flush = 0;
    const bidi1Offset = this.bidi1Offset;
    const bidi2 = this.bidi2;
    let bidi1 = this.bidi1;

    // Brackets: an opening one is remembered; a closing one that closes it
    // is neutral, and of the script of the text so far.
    const mirrored = uflags & UFlag.MIRRORED;
    if (mirrored === UFlag.OPEN_BRACKET) {
      if (this.bracketCount < MAX_BRACKETS)
        this.bracketCp[this.bracketCount++] = cp;
    } else if (mirrored === UFlag.CLOSE_BRACKET && this.bracketCount) {
      const match = mirrorOf(cp);
      for (let i = this.bracketCount - 1; i >= 0; i--) {
        if (this.bracketCp[i] !== match) continue;
        bidi = Bidi.NI;
        scriptCount = 1;
        sc = count ? scripts[0] : 0;
        this.bracketCount = i;
        break;
      }
    }

    // The end of a paragraph starts another.
    const hard = !endOfText && isHardBreak(cp);
    if (hard) {
      flush |=
        FLUSH_SCRIPT | FLUSH_DIRECTION_2 | FLUSH_DIRECTION_1 | FLUSH_PARAGRAPH;
      count = 0;
    }

    // Scripts.
    if (endOfText) flush |= FLUSH_SCRIPT;
    if (scriptCount < 2) {
      if (
        sc !== Script.NONE &&
        sc !== Script.COMMON &&
        sc !== Script.INHERITED
      ) {
        let match = false;
        for (let i = 0; i < count; i++) if (scripts[i] === sc) match = true;
        if (!match) flush |= FLUSH_SCRIPT;
        count = 1;
        scripts[0] = sc;
      }
    } else {
      // What's left of the scripts so far that this one is of too.
      let kept = 0;
      let i = 0;
      let j = 0;
      while (i < count && j < scriptCount) {
        const a = setScript(scriptAt + j);
        const b = scripts[i];
        if (a < b) j++;
        else if (b < a) i++;
        else {
          scripts[kept++] = b;
          i++;
          j++;
        }
      }
      if (!kept) {
        flush |= FLUSH_SCRIPT;
        for (let k = 0; k < scriptCount; k++)
          scripts[k] = setScript(scriptAt + k);
        count = scriptCount;
      } else count = kept;
    }

    // Directions.
    if (endOfText) bidi = Bidi.NI;
    let skip = false;
    if (bidi !== Bidi.BN) {
      switch (bidi) {
        case Bidi.NSM:
          bidi = bidi1;
          break;
        case Bidi.L:
          flags &= ~(SAW_R_AFTER_L | SAW_AL_AFTER_LR);
          break;
        case Bidi.R:
          flags |= SAW_R_AFTER_L;
          flags &= ~SAW_AL_AFTER_LR;
          break;
        case Bidi.AL:
          flags |= SAW_AL_AFTER_LR | SAW_R_AFTER_L;
          bidi = Bidi.R;
          break;
        case Bidi.EN:
          if (flags & SAW_AL_AFTER_LR) {
            bidi = Bidi.AN;
            if (bidi2 === Bidi.AN && bidi1 === Bidi.CS) bidi1 = Bidi.AN;
            break;
          }
          if (bidi2 === Bidi.EN && (bidi1 === Bidi.ES || bidi1 === Bidi.CS))
            bidi1 = Bidi.EN;
          if (this.paragraphDirection && !(flags & SAW_R_AFTER_L))
            bidi = Bidi.L;
          break;
        case Bidi.AN:
          if (bidi2 === Bidi.AN && bidi1 === Bidi.CS) bidi1 = Bidi.AN;
          break;
        case Bidi.ET:
          if (bidi1 === Bidi.EN) bidi = Bidi.EN;
          break;
      }
      if (bidi1 === Bidi.ET || bidi1 === Bidi.ES || bidi1 === Bidi.CS)
        bidi1 = Bidi.NI;
      if (bidi1 === Bidi.NI) {
        const neutral =
          bidi === Bidi.NI ||
          bidi === Bidi.ET ||
          bidi === Bidi.ES ||
          bidi === Bidi.CS;
        const rish2 =
          bidi2 === Bidi.R || bidi2 === Bidi.AN || bidi2 === Bidi.EN;
        const rish = bidi === Bidi.R || bidi === Bidi.AN || bidi === Bidi.EN;
        if (!hard && neutral) {
          // Neutrals in a row are one.
          skip = true;
        } else if ((bidi2 === Bidi.R || bidi === Bidi.R) && rish2 && rish) {
          bidi1 = Bidi.R;
        } else if (bidi2 === Bidi.L && bidi === Bidi.L) {
          bidi1 = Bidi.L;
        } else if (this.paragraphDirection === Dir.LTR) bidi1 = Bidi.L;
        else if (this.paragraphDirection === Dir.RTL) bidi1 = Bidi.R;
      }
      if (!skip) flush |= FLUSH_DIRECTION_2 | FLUSH_DIRECTION_1;
    } else skip = true;
    if (skip) this.bidi1Offset -= increment;

    // Grapheme clusters.
    if (endOfText && !startOfText) {
      flagState |= BreakFlag.GRAPHEME << 8;
      this.graphemeState = 0;
    } else {
      let s = graphemeTable[gcb * 13 + this.graphemeState];
      if (s === 15) {
        flagState |= (BreakFlag.GRAPHEME << 8) | BreakFlag.GRAPHEME;
        s = 0;
      } else if (s === 14) {
        flagState |= BreakFlag.GRAPHEME;
        s = 0;
      } else if (s >= 16) {
        flagState |= BreakFlag.GRAPHEME << 8;
        s -= 16;
      }
      this.graphemeState = s;
    }

    // Script breaks, where the script went on to.
    if (flush & FLUSH_SCRIPT) {
      if (countBefore) {
        this.add(scriptOffset, BreakFlag.SCRIPT, 0, 0, breakScript);
        scriptOffset = 0;
      }
      if (hard) scriptOffset = increment;
    }
    if (flush & FLUSH_DIRECTION_1) {
      this.lastDirection = lastDirection;
      this.flushDirection(bidi1, bidi1Offset);
      lastDirection = this.lastDirection;
    }
    if (flush & FLUSH_PARAGRAPH) {
      bidi1 = 0;
      lastDirection = 0;
      this.paragraphStart = this.current + 1;
      this.startParagraph();
    }
    scriptOffset -= increment;

    this.add(offset3, (flagState >>> 24) & 0xff, 0, 0, 0);
    if (endOfText) {
      this.add(offset2, (flagState >>> 16) & 0xff, 0, 0, 0);
      this.add(0, (flagState >>> 8) & 0xff, 0, 0, 0);
      this.add(increment, flagState & 0xff, 0, 0, 0);
    }
    this.flagState = flagState;
    this.flags = flags | STARTED;
    this.offset2 = -increment;
    this.offset3 = offset2 - increment;
    this.current += increment;
    if (flush & FLUSH_DIRECTION_2) {
      this.bidi2 = bidi1;
      this.bidi1 = bidi;
      this.bidi1Offset = -increment;
    }
    this.lastDirection = lastDirection;
    this.scriptOffset = scriptOffset;
    this.scriptCount = count;
  }

  /** The end of the text. */
  end(): void {
    this.codepoint(3, 0, true);
  }
}

const breaker = new Breaker();

/**
 * Whether the strings, as one paragraph, read right to left: whether its
 * first strongly directional character does.
 */
export function firstStrongRtl(texts: string[]): boolean {
  const b = breaker;
  b.begin(Dir.NONE);
  let dir = 0;
  for (let p = 0; p < texts.length && !dir; p++) {
    const s = texts[p];
    const n = s.length;
    for (let i = 0; i < n && !dir;) {
      let cp = s.charCodeAt(i++);
      if (cp >= 0xd800 && cp < 0xdc00 && i < n) {
        const lo = s.charCodeAt(i);
        if (lo >= 0xdc00 && lo < 0xe000) {
          cp = 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00);
          i++;
        }
      }
      b.codepoint(cp, 1, false);
      while (b.next())
        if (
          !dir &&
          b.outFlags & BreakFlag.PARAGRAPH_DIRECTION &&
          b.outParagraphDirection
        )
          dir = b.outParagraphDirection;
    }
  }
  if (!dir) {
    b.end();
    while (b.next())
      if (
        !dir &&
        b.outFlags & BreakFlag.PARAGRAPH_DIRECTION &&
        b.outParagraphDirection
      )
        dir = b.outParagraphDirection;
  }
  return dir === Dir.RTL;
}
