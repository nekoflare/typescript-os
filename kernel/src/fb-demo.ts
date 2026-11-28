// Draws a splash screen on the framebuffer: panels, text in the kernel font
// (box drawing included) and a palette strip.
import { print } from "jsos:intrinsics";
import { GLYPH_HEIGHT, GLYPH_WIDTH, fill, frame, present, screen, text } from "./fb";

const BG = 0x1e1e2e;
const PANEL = 0x313244;
const BORDER = 0x89b4fa;
const FG = 0xcdd6f4;
const DIM = 0x7f849c;
const PALETTE = [0xf38ba8, 0xfab387, 0xf9e2af, 0xa6e3a1, 0x94e2d5, 0x89b4fa, 0xcba6f7, 0xf5c2e7];

function panel(x: number, y: number, w: number, title: string, lines: string[]): number {
  const h = (lines.length + 2) * GLYPH_HEIGHT + 8;
  fill(x, y, w, h, PANEL);
  frame(x, y, w, h, 2, BORDER);
  text(x + 12, y + 8, title, BORDER);
  lines.forEach((l, i) => text(x + 12, y + 8 + (i + 1.5) * GLYPH_HEIGHT, l, FG));
  return y + h;
}

export function fbDemo(): void {
  print("--- framebuffer ---");
  const s = screen();
  if (!s) {
    print("no framebuffer");
    return;
  }
  print(`framebuffer: ${s.width}x${s.height}, ${s.width / GLYPH_WIDTH}x${s.height / GLYPH_HEIGHT} cells`);
  fill(0, 0, s.width, s.height, BG);
  const title = "JSOS";
  text((s.width - title.length * GLYPH_WIDTH) / 2, 40, title, FG);
  const sub = "a kernel in TypeScript, compiled ahead of time";
  text((s.width - sub.length * GLYPH_WIDTH) / 2, 40 + GLYPH_HEIGHT, sub, DIM);

  let y = panel(40, 100, 520, "about", [
    `screen   ${s.width} x ${s.height}`,
    "font     Spleen 8x16",
    "drawing  C, through jsos:intrinsics",
  ]);
  y = panel(40, y + 20, 520, "box drawing", ["┌──────┬──────┐", "│ ünï  │ çødé │", "└──────┴──────┘ ░▒▓█"]);

  const sw = Math.floor((s.width - 80) / PALETTE.length);
  PALETTE.forEach((c, i) => fill(40 + i * sw, s.height - 80, sw, 40, c));
  const end = text(40, s.height - 30, "opaque text ", 0x11111b, PALETTE[3]);
  text(end, s.height - 30, "and transparent text", FG);
  present();
  print("drawn");
}
