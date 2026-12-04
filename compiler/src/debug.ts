// Where the input's code came from: its own lines, or, when it has a
// source map (`INPUT.map`, as the kernel's build writes for its modules),
// those of the sources the map names (the TypeScript). Debug information
// (`-g`) is line tables by `#line` (cbuild.ts), and `--hot` names
// functions by file.

/** A file (index into the files), a line and a column, 1-based. */
export interface Loc {
  file: number;
  line: number;
  col: number;
}

/** One mapping of a source map: from a generated column on, the original position. */
interface Segment {
  col: number;
  file: number;
  line: number;
  colOrig: number;
}

/** What jsosc uses of a source map (version 3). */
export interface SourceMap {
  sources: string[];
  sourceRoot: string;
  mappings: string;
}

export function parseSourceMap(text: string): SourceMap {
  const v = JSON.parse(text);
  if (!Array.isArray(v.sources)) throw new Error("no sources");
  if (typeof v.mappings !== "string") throw new Error("no mappings");
  return {
    sources: v.sources.map((s: unknown) => (typeof s === "string" ? s : "")),
    sourceRoot: typeof v.sourceRoot === "string" ? v.sourceRoot : "",
    mappings: v.mappings,
  };
}

/** Maps the input's offsets (UTF-16 code units) to source positions. */
export class Locator {
  private readonly lineStarts: number[];
  /** Per generated line, its segments that have a source, by column. */
  private readonly lines: Segment[][];
  private readonly mapped: boolean;

  private constructor(source: string, lines: Segment[][], mapped: boolean) {
    this.lineStarts = [0];
    for (let i = source.indexOf("\n"); i !== -1; i = source.indexOf("\n", i + 1)) this.lineStarts.push(i + 1);
    this.lines = lines;
    this.mapped = mapped;
  }

  /** The input's own lines (file 0). */
  static plain(source: string): Locator {
    return new Locator(source, [], false);
  }

  /** Positions in the sources a source map names (`files` gives their index for each of its sources). */
  static mapped(source: string, map: SourceMap, files: number[]): Locator {
    return new Locator(source, decode(map.mappings, files), true);
  }

  locate(offset: number): Loc | null {
    const line = Math.max(0, partition(this.lineStarts, (s) => s <= offset) - 1);
    const col = offset - this.lineStarts[line];
    if (!this.mapped) return { file: 0, line: line + 1, col: col + 1 };
    // The last segment at or before the column; else the line's first,
    // else what the lines before it end with.
    const segs = this.lines[line] ?? [];
    const i = partition(segs, (s) => s.col <= col);
    let seg: Segment | undefined = i > 0 ? segs[i - 1] : segs[0];
    for (let l = Math.min(line, this.lines.length) - 1; !seg && l >= 0; l--) {
      const ls = this.lines[l];
      seg = ls[ls.length - 1];
    }
    if (!seg) return null;
    return { file: seg.file, line: seg.line + 1, col: seg.colOrig + 1 };
  }
}

/** How many of the first elements of `a` satisfy `p` (they're a prefix). */
function partition<T>(a: T[], p: (x: T) => boolean): number {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (p(a[mid])) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * The `mappings` string: base64 VLQ, `;` between generated lines, `,`
 * between segments, fields relative to the segment before (the column to
 * the line's previous one, the rest to the map's).
 */
function decode(mappings: string, files: number[]): Segment[][] {
  const lines: Segment[][] = [];
  let src = 0;
  let oline = 0;
  let ocol = 0;
  for (const line of mappings.split(";")) {
    const segs: Segment[] = [];
    let col = 0;
    for (const seg of line.split(",")) {
      if (!seg) continue;
      const f = vlq(seg);
      if (f.length === 0) continue;
      col += f[0];
      if (f.length >= 4) {
        src += f[1];
        oline += f[2];
        ocol += f[3];
        const file = files[src];
        if (file !== undefined && col >= 0 && oline >= 0 && ocol >= 0) segs.push({ col, file, line: oline, colOrig: ocol });
      }
    }
    segs.sort((a, b) => a.col - b.col);
    lines.push(segs);
  }
  return lines;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

export function vlq(s: string): number[] {
  const out: number[] = [];
  let value = 0;
  let shift = 0;
  for (const ch of s) {
    const d = B64.indexOf(ch);
    if (d < 0) return out;
    value += (d & 31) * 2 ** shift;
    if (d & 32) {
      shift += 5;
      continue;
    }
    out.push(value % 2 ? -Math.floor(value / 2) : Math.floor(value / 2));
    value = 0;
    shift = 0;
  }
  return out;
}
