// Pictures of files and people, drawn here: 32 pixels square, and 16, in the few colors
// the desktop's other icons have.
import type { Surface } from "../fb";

const BLACK = 0x000000;
const WHITE = 0xffffff;
const GRAY = 0x808080;
const FACE = 0xc0c0c0;
const NAVY = 0x000080;
const BLUE = 0x0000ff;
const TEAL = 0x008080;
const GREEN = 0x008000;
const YELLOW = 0xffff00;
const OLIVE = 0x808000;
const RED = 0xff0000;
/** Folders'. */
const PAPER = 0xffe680;

class Canvas {
  readonly pixels: Uint32Array;
  constructor(readonly size: number) {
    this.pixels = new Uint32Array(size * size);
  }
  dot(x: number, y: number, c: number): void {
    if (x >= 0 && y >= 0 && x < this.size && y < this.size) this.pixels[y * this.size + x] = (0xff000000 | c) >>> 0;
  }
  rect(x: number, y: number, w: number, h: number, c: number): void {
    for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) this.dot(i, j, c);
  }
  frame(x: number, y: number, w: number, h: number, c: number): void {
    this.rect(x, y, w, 1, c);
    this.rect(x, y + h - 1, w, 1, c);
    this.rect(x, y, 1, h, c);
    this.rect(x + w - 1, y, 1, h, c);
  }
  disc(cx: number, cy: number, r: number, c: number, edge: number): void {
    for (let y = Math.floor(cy - r) - 1; y <= cy + r + 1; y++)
      for (let x = Math.floor(cx - r) - 1; x <= cx + r + 1; x++) {
        const d = Math.hypot(x - cx, y - cy);
        if (d <= r) this.dot(x, y, d > r - 1 ? edge : c);
      }
  }
  /** Over another picture, as big. */
  over(s: Surface): void {
    for (let i = 0; i < this.pixels.length; i++) if (this.pixels[i] === 0) this.pixels[i] = s.pixels[i];
  }
  get surface(): Surface {
    return { pixels: this.pixels, width: this.size, height: this.size };
  }
}

/** A picture in both sizes: `small` is what AppIcon shows at 16 pixels. */
export type Art = Surface & { small: Surface };

function art(large: (c: Canvas) => void, small: (c: Canvas) => void): Art {
  const l = new Canvas(32);
  large(l);
  const s = new Canvas(16);
  small(s);
  return { ...l.surface, small: s.surface };
}

// ------------------------------------------------------------ folders

function folder(open: boolean): Art {
  return art(
    (c) => {
      c.rect(3, 6, 11, 4, FACE);
      c.rect(4, 7, 9, 3, PAPER);
      c.frame(3, 6, 11, 4, GRAY);
      c.rect(2, 9, 27, 17, PAPER);
      c.rect(2, 9, 27, 1, WHITE);
      c.rect(2, 9, 1, 17, WHITE);
      c.frame(1, 8, 29, 19, GRAY);
      c.rect(3, 27, 28, 1, BLACK);
      c.rect(30, 10, 1, 18, BLACK);
      if (open)
        for (let i = 0; i < 13; i++) {
          c.rect(3 + Math.floor((12 - i) * 0.5), 14 + i, 25, 1, PAPER);
          c.dot(2 + Math.floor((12 - i) * 0.5), 14 + i, GRAY);
          c.dot(28 + Math.floor((12 - i) * 0.5) > 31 ? 31 : 28 + Math.floor((12 - i) * 0.5), 14 + i, BLACK);
        }
    },
    (c) => {
      c.rect(2, 3, 5, 2, PAPER);
      c.rect(2, 2, 5, 1, GRAY);
      c.dot(1, 3, GRAY);
      c.dot(7, 3, GRAY);
      c.rect(2, 4, 12, 9, PAPER);
      c.frame(1, 4, 13, 10, GRAY);
      c.rect(2, 5, 11, 1, WHITE);
      c.rect(2, 14, 13, 1, BLACK);
      c.rect(14, 5, 1, 10, BLACK);
      if (open) c.rect(4, 8, 8, 1, GRAY);
    },
  );
}
export const FOLDER = folder(false);
export const FOLDER_OPEN = folder(true);

// ------------------------------------------------------------ files

function page(c: Canvas): void {
  const big = c.size === 32;
  const [x, y, w, h, f] = big ? [6, 2, 20, 28, 6] : [2, 1, 11, 14, 4];
  c.rect(x, y, w, h, WHITE);
  c.frame(x, y, w, h, GRAY);
  c.rect(x + 1, y + h, w, 1, BLACK);
  c.rect(x + w, y + f, 1, h - f + 1, BLACK);
  for (let i = 0; i < f; i++)
    for (let j = 0; j < f; j++) {
      const px = x + w - f + i;
      if (j < i) c.pixels[(y + j) * c.size + px] = 0;
      else c.dot(px, y + j, i === j || j === f - 1 || i === 0 ? BLACK : FACE);
    }
}
const lines = (c: Canvas, color: number): void => {
  if (c.size === 32) for (let y = 11; y < 27; y += 3) c.rect(9, y, y === 26 ? 8 : 14, 1, color);
  else for (let y = 6; y < 13; y += 2) c.rect(4, y, 7, 1, color);
};

export const FILE = art(page, page);
const textArt = (color: number): Art =>
  art(
    (c) => (page(c), lines(c, color)),
    (c) => (page(c), lines(c, color)),
  );
export const TEXT_FILE = textArt(NAVY);
export const SCRIPT_FILE = textArt(GREEN);
export const PICTURE_FILE = art(
  (c) => {
    page(c);
    c.rect(9, 12, 14, 13, 0x00ffff);
    c.disc(19, 15, 2.2, YELLOW, YELLOW);
    for (let i = 0; i < 14; i++) c.rect(9 + i, 25 - Math.round(4 + 3 * Math.sin(i / 2.4)), 1, Math.round(4 + 3 * Math.sin(i / 2.4)), GREEN);
    c.frame(8, 11, 16, 15, BLACK);
  },
  (c) => {
    page(c);
    c.rect(4, 6, 7, 6, 0x00ffff);
    c.dot(9, 7, YELLOW);
    c.rect(4, 10, 7, 2, GREEN);
    c.rect(5, 9, 2, 1, GREEN);
    c.frame(3, 5, 9, 8, BLACK);
  },
);
export const VIDEO_FILE = art(
  (c) => {
    page(c);
    c.rect(8, 11, 16, 15, BLACK);
    for (let y = 12; y < 26; y += 3) {
      c.rect(9, y, 2, 2, WHITE);
      c.rect(21, y, 2, 2, WHITE);
    }
    c.rect(12, 12, 8, 6, 0x00ffff);
    c.rect(12, 19, 8, 6, TEAL);
  },
  (c) => {
    page(c);
    c.rect(3, 5, 9, 8, BLACK);
    for (let y = 6; y < 13; y += 2) {
      c.dot(4, y, WHITE);
      c.dot(10, y, WHITE);
    }
    c.rect(6, 6, 3, 3, 0x00ffff);
    c.rect(6, 10, 3, 2, TEAL);
  },
);
export const SOUND_FILE = art(
  (c) => {
    page(c);
    c.rect(18, 11, 2, 12, BLACK);
    c.rect(18, 11, 5, 2, BLACK);
    c.disc(16, 23, 3, BLACK, BLACK);
  },
  (c) => {
    page(c);
    c.rect(8, 5, 1, 6, BLACK);
    c.rect(8, 5, 3, 1, BLACK);
    c.rect(6, 10, 3, 2, BLACK);
  },
);
export const PROGRAM_FILE = art(
  (c) => {
    c.rect(3, 5, 26, 22, FACE);
    c.frame(3, 5, 26, 22, BLACK);
    c.rect(4, 6, 24, 1, WHITE);
    c.rect(4, 6, 1, 20, WHITE);
    c.rect(5, 7, 22, 4, NAVY);
    c.rect(23, 8, 3, 2, FACE);
    c.rect(6, 13, 20, 12, WHITE);
    c.frame(6, 13, 20, 12, GRAY);
    c.rect(4, 27, 26, 1, GRAY);
    c.rect(29, 6, 1, 22, GRAY);
  },
  (c) => {
    c.rect(1, 2, 13, 12, FACE);
    c.frame(1, 2, 13, 12, BLACK);
    c.rect(2, 3, 11, 2, NAVY);
    c.rect(3, 6, 9, 6, WHITE);
    c.frame(3, 6, 9, 6, GRAY);
    c.rect(2, 14, 13, 1, GRAY);
    c.rect(14, 3, 1, 12, GRAY);
  },
);
/** Something that isn't a file: a device, a pipe, a socket. */
export const DEVICE_FILE = art(
  (c) => {
    c.rect(7, 7, 18, 18, 0x404040);
    c.frame(7, 7, 18, 18, BLACK);
    c.rect(11, 11, 10, 10, GRAY);
    for (let i = 9; i < 24; i += 4) {
      c.rect(i, 3, 2, 4, FACE);
      c.rect(i, 25, 2, 4, FACE);
      c.rect(3, i, 4, 2, FACE);
      c.rect(25, i, 4, 2, FACE);
    }
  },
  (c) => {
    c.rect(4, 4, 8, 8, 0x404040);
    c.frame(4, 4, 8, 8, BLACK);
    c.rect(6, 6, 4, 4, GRAY);
    for (let i = 5; i < 12; i += 2) {
      c.rect(i, 2, 1, 2, GRAY);
      c.rect(i, 12, 1, 2, GRAY);
      c.rect(2, i, 2, 1, GRAY);
      c.rect(12, i, 2, 1, GRAY);
    }
  },
);

/** The same, with the arrow of a link in its corner. */
export function linked(a: Art): Art {
  let l = links.get(a);
  if (l !== undefined) return l;
  l = art(
    (c) => {
      c.rect(1, 20, 11, 11, WHITE);
      c.frame(1, 20, 11, 11, BLACK);
      for (let i = 0; i < 5; i++) c.rect(3 + i, 27 - i, 2, 1, BLACK);
      c.rect(5, 22, 5, 1, BLACK);
      c.rect(9, 22, 1, 5, BLACK);
      c.over(a);
    },
    (c) => {
      c.rect(0, 9, 7, 7, WHITE);
      c.frame(0, 9, 7, 7, BLACK);
      for (let i = 0; i < 3; i++) c.dot(2 + i, 13 - i, BLACK);
      c.rect(3, 11, 2, 1, BLACK);
      c.over(a.small);
    },
  );
  links.set(a, l);
  return l;
}
const links = new Map<Art, Art>();

// ------------------------------------------------------------ places

export const DISK = art(
  (c) => {
    c.rect(2, 11, 28, 12, FACE);
    c.rect(2, 11, 28, 1, WHITE);
    c.rect(2, 11, 1, 12, WHITE);
    c.frame(1, 10, 30, 14, GRAY);
    c.rect(2, 24, 30, 1, BLACK);
    c.rect(31, 11, 1, 14, BLACK);
    c.rect(5, 15, 14, 2, GRAY);
    c.rect(5, 17, 14, 1, WHITE);
    c.rect(25, 19, 3, 2, 0x00ff00);
  },
  (c) => {
    c.rect(1, 6, 13, 5, FACE);
    c.frame(0, 5, 15, 7, GRAY);
    c.rect(1, 6, 13, 1, WHITE);
    c.rect(1, 12, 15, 1, BLACK);
    c.rect(15, 6, 1, 7, BLACK);
    c.rect(2, 8, 6, 1, GRAY);
    c.rect(11, 9, 2, 1, 0x00ff00);
  },
);
export const HOME = art(
  (c) => {
    for (let i = 0; i < 13; i++) c.rect(16 - i - 1, 4 + i, 2 * i + 2, 1, i > 10 ? 0x800000 : RED);
    c.rect(7, 16, 18, 12, WHITE);
    c.frame(7, 16, 18, 12, BLACK);
    c.rect(14, 20, 5, 8, OLIVE);
    c.rect(9, 19, 3, 4, 0x00ffff);
    c.rect(21, 19, 3, 4, 0x00ffff);
    c.rect(23, 6, 3, 7, 0x800000);
  },
  (c) => {
    for (let i = 0; i < 7; i++) c.rect(7 - i, 1 + i, 2 * i + 2, 1, RED);
    c.rect(3, 8, 10, 6, WHITE);
    c.frame(3, 8, 10, 6, BLACK);
    c.rect(7, 10, 2, 4, OLIVE);
  },
);

// ------------------------------------------------------------ people

const SKIN = 0xf0c090;
function person(c: Canvas, x: number, y: number, hair: number, coat: number): void {
  const k = c.size / 32;
  const r = (v: number): number => Math.round(v * k);
  // Shoulders, then the head.
  for (let j = 0; j < r(11); j++) {
    const half = Math.round(r(10) * Math.sqrt(Math.max(0, 1 - ((r(11) - j) / r(11) - 0.15) ** 2)));
    c.rect(x - half, y + r(17) + j, 2 * half, 1, coat);
    c.dot(x - half - 1, y + r(17) + j, BLACK);
    c.dot(x + half, y + r(17) + j, BLACK);
  }
  c.rect(x - r(10), y + r(28), r(20), 1, BLACK);
  c.disc(x - 0.5, y + r(9) + 0.5, r(6.6), SKIN, BLACK);
  for (let j = 0; j < r(5); j++) {
    const half = Math.round(Math.sqrt(Math.max(0, r(6.6) ** 2 - (r(6.6) - j - 0.5) ** 2)));
    c.rect(x - half, y + r(9) - r(6) + j, 2 * half, 1, hair);
  }
}
const people = (a: (c: Canvas) => void): Art => art(a, a);
export const USER = people((c) => person(c, c.size / 2, 0, 0x604020, BLUE));
export const ADMIN = people((c) => person(c, c.size / 2, 0, 0x303030, 0x800000));
export const DISABLED_USER = people((c) => {
  person(c, c.size / 2, 0, GRAY, FACE);
  const s = c.size;
  for (let i = 0; i < s / 2; i++) {
    c.dot(s / 2 + i, s / 2 + i, RED);
    c.dot(s - 1 - i, s / 2 + i, RED);
    c.dot(s / 2 + i + 1, s / 2 + i, RED);
    c.dot(s - i, s / 2 + i, RED);
  }
});
export const USERS = people((c) => {
  const q = c.size / 32;
  person(c, Math.round(21 * q), Math.round(1 * q), 0x604020, GREEN);
  person(c, Math.round(11 * q), Math.round(3 * q), 0x303030, BLUE);
});
export const KEYS = art(
  (c) => {
    c.disc(9, 11, 6.5, YELLOW, BLACK);
    c.disc(9, 11, 2.5, WHITE, BLACK);
    c.rect(15, 10, 14, 3, YELLOW);
    c.rect(15, 9, 14, 1, BLACK);
    c.rect(15, 13, 14, 1, BLACK);
    c.rect(29, 9, 1, 5, BLACK);
    for (const x of [21, 25]) {
      c.rect(x, 13, 2, 4, YELLOW);
      c.rect(x - 1, 14, 1, 4, BLACK);
      c.rect(x + 2, 14, 1, 4, BLACK);
      c.rect(x - 1, 17, 4, 1, BLACK);
    }
    c.disc(13, 23, 5, OLIVE, BLACK);
    c.disc(13, 23, 2, WHITE, BLACK);
    c.rect(18, 22, 10, 2, OLIVE);
    c.rect(18, 24, 10, 1, BLACK);
  },
  (c) => {
    c.disc(4.5, 6.5, 3.6, YELLOW, BLACK);
    c.dot(4, 6, BLACK);
    c.rect(8, 6, 7, 1, YELLOW);
    c.rect(8, 7, 7, 1, BLACK);
    c.rect(11, 7, 1, 3, YELLOW);
    c.rect(13, 7, 1, 3, YELLOW);
  },
);
