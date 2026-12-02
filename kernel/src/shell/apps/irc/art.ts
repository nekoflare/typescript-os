// mIRC's pictures, drawn here: its icon, the toolbar's buttons and the
// small icons of its windows (status, channel, query, channels list).
import { bitmap } from "@/fb";
import type { Surface } from "@/fb";

const COLORS: Record<string, number> = {
  k: 0x000000,
  w: 0xffffff,
  g: 0x808080,
  s: 0xc0c0c0,
  y: 0xffff00,
  o: 0x808000,
  r: 0xff0000,
  R: 0x800000,
  b: 0x0000ff,
  n: 0x000080,
  G: 0x008000,
  l: 0x00ff00,
  c: 0x00ffff,
  t: 0x008080,
  m: 0xff00ff,
  B: 0x804000,
};
const art = (rows: string[]): Surface => bitmap(rows, COLORS);
const recolor = (rows: string[], from: string, to: string): string[] =>
  rows.map((r) => r.split(from).join(to));

// ---- the toolbar

const BOLT = [
  "................",
  "........kkkkk...",
  ".......kyyyyk...",
  "......kyyyyk....",
  ".....kyyyyk.....",
  "....kyyyyk......",
  "...kyyyykkkkk...",
  "..kyyyyyyyyk....",
  "..kkkkkyyyk.....",
  "......kyyk......",
  ".....kyyk.......",
  "....kyyk........",
  "....kyk.........",
  "...kyk..........",
  "...kk...........",
  "...k............",
];

const HAMMER = [
  "................",
  "...kkkkkkk......",
  "..kssswwwsk.....",
  ".kssggggsssk....",
  ".kkkkkkgsssk....",
  "......kgssk.....",
  "......kBkkk.....",
  ".......kBk......",
  "........kBk.....",
  ".........kBk....",
  "..........kBk...",
  "...........kBk..",
  "............kBk.",
  ".............kk.",
  "................",
  "................",
];

const LIST = [
  "..kkkkkkkkkkk...",
  "..kwwwwwwwwwk...",
  "..kwk.k.wwwwk...",
  "..kkkkkkwgggk...",
  "..kwk.k.wwwwk...",
  "..kkkkkkwgggk...",
  "..kwk.k.wwwwk...",
  "..kwwwwwwwwwk...",
  "..kwggggggwwk...",
  "..kwwwwwwwwwk...",
  "..kwggggggwwk...",
  "..kwwwwwwwwwk...",
  "..kwggggwwwwk...",
  "..kwwwwwwwwwk...",
  "..kkkkkkkkkkk...",
  "................",
];

const FOLDER = [
  "................",
  "................",
  "..kkkkk.........",
  ".kyyyyyk........",
  "kyyyyyyykkkkkkk.",
  "kywwwwwwwwwwwwok",
  "kywyyyyyyyyyyyok",
  "kywyyykyykyyyyok",
  "kywyykkkkkkyyyok",
  "kywyyykyykyyyyok",
  "kywyykkkkkkyyyok",
  "kywyyykyykyyyyok",
  "kywyyyyyyyyyyyok",
  "kyoooooooooooook",
  ".kkkkkkkkkkkkkkk",
  "................",
];

/** A page with a letter on it (5 rows of 5). */
function page(letter: string[], color: string): Surface {
  const rows = [
    "...kkkkkkkk.....",
    "...kwwwwwwkk....",
    "...kwwwwwwkwk...",
    "...kwwwwwwkkkk..",
    "...kwwwwwwwwwk..",
    "...kwwwwwwwwwk..",
    "...kwwwwwwwwwk..",
    "...kwwwwwwwwwk..",
    "...kwwwwwwwwwk..",
    "...kwwwwwwwwwk..",
    "...kwwwwwwwwwk..",
    "...kwwwwwwwwwk..",
    "...kwwwwwwwwwk..",
    "...kwwwwwwwwwk..",
    "...kkkkkkkkkkk..",
    "................",
  ].map((r) => r.split(""));
  letter.forEach((row, y) => {
    for (let x = 0; x < row.length; x++)
      if (row[x] === "#") rows[6 + y][6 + x] = color;
  });
  return art(rows.map((r) => r.join("")));
}
const A = [".###.", "#...#", "#####", "#...#", "#...#"];
const P = ["####.", "#...#", "####.", "#....", "#...."];
const R = ["####.", "#...#", "####.", "#..#.", "#...#"];

const BOOK = [
  "................",
  "...kkkkkkkkkk...",
  "..knnnnnnnnnnk..",
  "..knbbbbbbbbnk..",
  "..knbwwwwwwbnk..",
  "..knbwkkkkwbnk..",
  "..knbwwwwwwbnk..",
  "..knbbbbbbbbnk..",
  "..knbbbbbbbbnk..",
  "..knbbbbbbbbnk..",
  "..knbbbbbbbbnk..",
  "..knbbbbbbbbnk..",
  "..knnnnnnnnnnk..",
  "..kwwwwwwwwwwk..",
  "...kkkkkkkkkk...",
  "................",
];

const BELL = [
  "................",
  ".......kk.......",
  "......kyyk......",
  ".....kyyyok.....",
  "....kyywyyok....",
  "....kywyyyok....",
  "....kywyyyok....",
  "....kywyyyok....",
  "...kyywyyyyok...",
  "...kywyyyyyok...",
  "..kyyyyyyyyyok..",
  "..kkkkkkkkkkkk..",
  ".......kk.......",
  "................",
  "................",
  "................",
];

const GLOBE = [
  "................",
  ".....kkkkkk.....",
  "....kbbGGbbk....",
  "...kbGGGGbbbk...",
  "..kbbGGGbbbbbk..",
  "..kbbbGGbbGGbk..",
  "..kbbbbbbGGGGk..",
  "..kbbbbbbGGGbk..",
  "..kbGGbbbbGbbk..",
  "..kbGGGGbbbbbk..",
  "...kbGGGbbbbk...",
  "....kbbGbbbk....",
  ".....kkkkkk.....",
  "................",
  "................",
  "................",
];

const SEND = [
  "......kk........",
  ".....krrk.......",
  "....krrrrk......",
  "...krrrrrrk.....",
  "...kkkrrkkk.....",
  "..kkkkrrkkkkk...",
  "..kwwkrrkwwwkk..",
  "..kwwkrrkwwwkwk.",
  "..kwwkkkkwwwkkkk",
  "..kwwwwwwwwwwwwk",
  "..kwggggggggwwwk",
  "..kwwwwwwwwwwwwk",
  "..kwggggggggwwwk",
  "..kwwwwwwwwwwwwk",
  "..kkkkkkkkkkkkkk",
  "................",
];

const CHAT = [
  "................",
  ".kkkkkkkkk......",
  "kwwwwwwwwwk.....",
  "kwkkwkkkwwk.....",
  "kwwwwwwwwwk.....",
  "kwkkkwkkwwk.....",
  ".kkwkkkkkkkkkk..",
  "...kkyyyyyyyyyk.",
  "....kykkykkkyyk.",
  "....kyyyyyyyyyk.",
  "....kykkkykkyyk.",
  ".....kkkkkkkyk..",
  "...........kk...",
  "................",
  "................",
  "................",
];

const GET = [
  "................",
  ".........kk.....",
  "........kllk....",
  "..kkkkk.kllk....",
  ".kyyyyykkllkk...",
  "kyyyyykllllllk..",
  "kywwwwwkllllkwk.",
  "kywyyyyykllkyyok",
  "kywyyyyyykkyyyok",
  "kywyyyyyyyyyyyok",
  "kywyyyyyyyyyyyok",
  "kywyyyyyyyyyyyok",
  "kyoooooooooooook",
  ".kkkkkkkkkkkkkkk",
  "................",
  "................",
];

const TILE = [
  "................",
  "kkkkkkk.kkkkkkk.",
  "knnnnnk.knnnnnk.",
  "kwwwwwk.kwwwwwk.",
  "kwwwwwk.kwwwwwk.",
  "kwwwwwk.kwwwwwk.",
  "kwwwwwk.kwwwwwk.",
  "kkkkkkk.kkkkkkk.",
  "................",
  "kkkkkkk.kkkkkkk.",
  "knnnnnk.knnnnnk.",
  "kwwwwwk.kwwwwwk.",
  "kwwwwwk.kwwwwwk.",
  "kwwwwwk.kwwwwwk.",
  "kkkkkkk.kkkkkkk.",
  "................",
];

const CASCADE = [
  "kkkkkkkkk.......",
  "knnnnnnnk.......",
  "kwkkkkkkkkk.....",
  "kwknnnnnnnk.....",
  "kwkwkkkkkkkkk...",
  "kwkwknnnnnnnk...",
  "kkkwkwwwwwwwk...",
  "..kwkwwwwwwwk...",
  "..kkkwwwwwwwk...",
  "....kwwwwwwwk...",
  "....kwwwwwwwk...",
  "....kkkkkkkkk...",
  "................",
  "................",
  "................",
  "................",
];

const HELP = [
  "................",
  ".....kkkkkk.....",
  "....kyyyyyyk....",
  "...kyykkkkyyk...",
  "...kyykyykkyk...",
  "...kyyyyykkyk...",
  "....kyyykkyk....",
  ".....kyykkyk....",
  ".....kyykkk.....",
  ".....kyyyk......",
  ".....kykkk......",
  ".....kykkyk.....",
  ".....kyyyyk.....",
  "......kkkk......",
  "................",
  "................",
];

export const TOOLBAR = {
  connect: art(BOLT),
  disconnect: art(recolor(recolor(BOLT, "y", "s"), "k", "g")),
  options: art(HAMMER),
  list: art(LIST),
  folder: art(FOLDER),
  aliases: page(A, "n"),
  popups: page(P, "R"),
  remote: page(R, "G"),
  addresses: art(BOOK),
  notify: art(BELL),
  urls: art(GLOBE),
  send: art(SEND),
  chat: art(CHAT),
  get: art(GET),
  tile: art(TILE),
  cascade: art(CASCADE),
  help: art(HELP),
};
export type ToolName = keyof typeof TOOLBAR;

// ---- the windows' small icons

const STATUS = [
  "................",
  ".kkkkkkkkkkkkk..",
  ".kssssssssssssk.",
  ".ksnnnnnnnnnnsk.",
  ".ksnccnnnnnnnsk.",
  ".ksnnnnnnnnnnsk.",
  ".ksnccccnnnnnsk.",
  ".ksnnnnnnnnnnsk.",
  ".ksnnnnnnnnnnsk.",
  ".kssssssssssssk.",
  ".kkkkkkkkkkkkkk.",
  "......kssk......",
  "....kkkkkkkk....",
  "...kssssssssk...",
  "...kkkkkkkkkk...",
  "................",
];
const CHANNEL = [
  "................",
  "..kkkkkkkkkkkk..",
  ".kwwwwwwwwwwwwk.",
  ".kwwwkwwwkwwwwk.",
  ".kwwkkkkkkkkwwk.",
  ".kwwwkwwwkwwwwk.",
  ".kwwwkwwwkwwwwk.",
  ".kwwkkkkkkkkwwk.",
  ".kwwwkwwwkwwwwk.",
  ".kwwwwwwwwwwwwk.",
  "..kkkkwwkkkkkk..",
  ".....kwk........",
  "....kwk.........",
  "...kk...........",
  "................",
  "................",
];
const QUERY = [
  "................",
  "..kkkkkkkkkkkk..",
  ".kyyyyyyyyyyyyk.",
  ".kyykkyyyykkyyk.",
  ".kyykkyyyykkyyk.",
  ".kyyyyyyyyyyyyk.",
  ".kykyyyyyyyykyk.",
  ".kyykkkkkkkkyyk.",
  ".kyyyyyyyyyyyyk.",
  "..kkkkkkyykkkk..",
  "........kyk.....",
  ".........kyk....",
  "..........kk....",
  "................",
  "................",
  "................",
];

export const WIN_ICONS = {
  status: art(STATUS),
  channel: art(CHANNEL),
  query: art(QUERY),
  list: art(LIST),
};

// ---- mIRC's own icon: two speech balloons

function balloons(n: number): Surface {
  const px = new Uint32Array(n * n);
  const put = (x: number, y: number, c: number) => {
    if (x >= 0 && y >= 0 && x < n && y < n)
      px[y * n + x] = (0xff000000 | c) >>> 0;
  };
  const k = n / 32;
  const balloon = (
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    fill: number,
    tailX: number,
    tailDir: number,
  ) => {
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++) {
        const dx = (x + 0.5 - cx * k) / (rx * k);
        const dy = (y + 0.5 - cy * k) / (ry * k);
        const d = dx * dx + dy * dy;
        if (d <= 1) put(x, y, d > 1 - 2.2 / (rx * k) ? 0x000000 : fill);
      }
    // The tail: a triangle under it.
    const top = Math.round((cy + ry - 1.5) * k);
    for (let i = 0; i < Math.round(6 * k); i++) {
      const x0 = Math.round(tailX * k) + tailDir * i;
      put(x0, top + i, 0x000000);
      for (let j = 1; j < Math.max(1, Math.round(4 * k) - i); j++)
        put(x0 - tailDir * j, top + i - 0, i === 0 ? fill : fill);
      put(x0 - tailDir * Math.max(1, Math.round(4 * k) - i), top + i, 0x000000);
    }
  };
  balloon(13, 11, 12, 9, 0xffff00, 8, -1);
  balloon(20, 19, 11, 8, 0xffffff, 24, 1);
  // Dots in the front one: something being said.
  for (const cx of [15, 20, 25])
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++) {
        const dx = x + 0.5 - cx * k;
        const dy = y + 0.5 - 19 * k;
        if (dx * dx + dy * dy <= 2.4 * k * k + 0.3) put(x, y, 0x000080);
      }
  return { pixels: px, width: n, height: n };
}

export const MIRC_ICON: Surface & { small: Surface } = {
  ...balloons(32),
  small: balloons(16),
};
