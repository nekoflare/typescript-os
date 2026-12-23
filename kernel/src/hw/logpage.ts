// How a log is laid out on a screen that's to be photographed (driverlogs.ts).

/** A line in pieces of `fits` characters; the pieces after the first are indented. */
export function fold(line: string, fits: number): string[] {
  const out = [line.slice(0, fits)];
  for (let at = fits; at < line.length; at += fits - 12)
    out.push(`${" ".repeat(12)}${line.slice(at, at + fits - 12)}`);
  return out;
}

export type Page = {
  /** The type's size, how many lines a column has, and how wide it is. */
  size: number;
  rows: number;
  wide: number;
  lines: string[];
};

/** The sizes there are, the largest first: a telephone's photograph of the whole screen can still be read at the last. */
const SIZES = [18, 16, 15, 14, 13, 12];

/**
 * `lines` in `width` by `height` pixels, in the largest type in which all of
 * them fit, in one column or two; else in the smallest, the first eighth of
 * the room for the first of them, the rest for the last, and between them a
 * line that says how many were left out. `high` is a type size's line height.
 */
export function page(
  lines: string[],
  width: number,
  height: number,
  high: (size: number) => number,
): Page {
  const lay = (size: number, columns: number): Page => {
    const wide = Math.floor(width / columns);
    // (A monospace character is 0.602 of its size wide: DejaVu Sans Mono's.)
    const fits = Math.max(24, Math.floor((wide - 16) / (size * 0.61)));
    const rows = Math.max(1, Math.floor((height - 8) / high(size)));
    return { size, rows, wide, lines: lines.flatMap((l) => fold(l, fits)) };
  };
  for (const size of SIZES)
    for (const columns of [1, 2]) {
      // (Half a screen has to have room for most lines as they are.)
      if (columns === 2 && width / 2 / (size * 0.61) < 90) continue;
      const p = lay(size, columns);
      if (p.lines.length <= p.rows * columns) return p;
    }
  const size = SIZES[SIZES.length - 1];
  const columns = width / 2 / (size * 0.61) < 90 ? 1 : 2;
  const p = lay(size, columns);
  const room = Math.max(3, p.rows * columns);
  const first = Math.max(1, Math.floor(room / 8));
  const last = room - first - 1;
  const out = p.lines.length - first - last;
  p.lines = [
    ...p.lines.slice(0, first),
    `          ... ${out} lines are left out here: the file has them ...`,
    ...p.lines.slice(p.lines.length - last),
  ];
  return p;
}
