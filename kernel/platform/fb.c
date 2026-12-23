// Framebuffer: the linear framebuffer the bootloader set up (jsos_boot.fb;
// with Limine, limine.conf picks the mode; on a Qualcomm phone, its splash
// screen: aarch64/qcom_fb.c), or the one a TypeScript display
// driver set up and attached (fbAttach: QEMU's ramfb, src/hw/display/ramfb.ts) or
// set a mode on (fbSetMode: the Bochs display, drivers/bochs-display/bochs.ts),
// drawn through a back buffer. The jsos_intrinsic_fb* functions are
// kernel internals for the kernel's own TypeScript (kernel/src/fb.ts wraps
// them). All drawing is fb.ts's, into the back buffer (fbBackBuffer shows it
// to JS as a Uint32Array over the same memory) or its own surfaces; it
// records what it drew on the back buffer in the dirty rectangle (fbDirty),
// and fbPresent copies that to the screen. What is left here is the display
// itself: presenting, the mouse pointer and the panic screen (whose text is
// glyphs rendered at build time, drawn when JS can't). What it wrote to the
// screen it records too (fbFlushed), for a display that doesn't see writes
// to its framebuffer and has to be told (virtio-gpu); and a display that
// draws the pointer itself (fbHardwareCursor) has it drawn there, not here.
// Pixels are 0xAARRGGBB with premultiplied alpha: colors given to the
// primitives are opaque, and blending one at coverage a over a pixel is
// p * (1 - a) + c * a in all four channels, which is source-over whatever
// the pixel's alpha. The back buffer is opaque.
// UI scaling (fbScale): the back buffer is the logical screen, the screen's
// size divided by the scale (300% on a 1080x2400 phone: 360x800), and
// presenting enlarges it, each logical pixel a block of screen pixels
// (nearest pixel: 3x3 at 300%, 2 or 3 a side alternately at 250%). Everything
// above this file, the pointer's position included, is in logical pixels.
#include <stddef.h>
#include <stdint.h>
#include <memory.h>
#include "../runtime/src/jsstring.h"
#include "../runtime/src/object.h"
#include "../runtime/src/platform.h"
#include "../runtime/src/value.h"
#include "fb.h"
#include "arch.h"
#include "bootinfo.h"
#include "cpu.h"
#include "hw.h"
#include "machine.h"
#ifdef __x86_64__
#include "x86_64/io.h"
#endif


static uint8_t *screen;  // 0 if there is no usable framebuffer
static uint64_t screen_phys;
static uint32_t *back;
static size_t back_bytes, row_bytes_cap;  // what back and row_buf were allocated with
static int width, height;  // the back buffer's: the logical screen
static int screen_w, screen_h;  // the screen's own pixels
static int scale_pct = 100;  // screen pixels a logical one, in percent
// Logical column x covers screen columns [col_at[x], col_at[x + 1]), row y
// screen rows [row_at[y], row_at[y + 1]).
static int col_at[16385], row_at[16385];
static size_t pitch;  // bytes per screen row
static int bytes_pp;  // bytes a screen pixel: 4, 3 or 2 (1 for an indexed screen, in row_buf)
static uint8_t r_shift, g_shift, b_shift, r_size, g_size, b_size;
static int native;  // the screen is 0x00RRGGBB too: rows are copied as they are
// An indexed screen: 8 (a byte a pixel, an index into pal8) or 4 (16
// colors, pal4, in the VGA's planes: 8 pixels in 4 bytes, one bit of each
// pixel's index a plane, the leftmost pixel in bit 7), else 0. The
// palettes are fixed (the display driver loads them into its DAC:
// fbPalette); a color is drawn as its palette entry when it is one, else
// dithered (a 4x4 Bayer matrix) to the nearest entries, through a table of
// the nearest entry to each 15-bit color.
static int indexed;
// Otherwise a row is converted here first, then copied to the screen in one
// memcpy: wide stores, which a write-combining mapping wants.
static uint8_t *row_buf;

// What waits to be presented, [x0, x1) x [y0, y1); empty when x0 >= x1. In
// an array that fb.ts grows as it draws on the back buffer (fbDirty).
static int32_t dirty[4];
#define dirty_x0 dirty[0]
#define dirty_y0 dirty[1]
#define dirty_x1 dirty[2]
#define dirty_y1 dirty[3]

// What was written to the screen since fb.ts last took it, in screen
// pixels, [x0, x1) x [y0, y1); empty when x0 >= x1 (fbFlushed).
static int32_t flushed[4];

static void wrote(int x0, int y0, int x1, int y1) {
  if (x0 >= x1 || y0 >= y1) return;
  if (flushed[0] >= flushed[2]) {
    flushed[0] = x0, flushed[1] = y0, flushed[2] = x1, flushed[3] = y1;
    return;
  }
  if (x0 < flushed[0]) flushed[0] = x0;
  if (y0 < flushed[1]) flushed[1] = y0;
  if (x1 > flushed[2]) flushed[2] = x1;
  if (y1 > flushed[3]) flushed[3] = y1;
}

#define OPAQUE 0xFF000000u

static void build_cursor(void);
// The pointer's (further down).
static int cursor_built;
static int pointer_x, pointer_y, cursor_x, cursor_y, hot_x, hot_y;
static int cursor_shown;
static int hw_cursor;  // the display draws the pointer (fbHardwareCursor): not drawn here

// A screen format: `bpp` bits a pixel (32, 24, 16 or 15; little-endian),
// each channel `size` bits (at most 8) at `shift`; or 8 or 4, indexed.
struct format {
  int bpp;
  uint8_t r_size, r_shift, g_size, g_shift, b_size, b_shift;
};
static const struct format XRGB8888 = {32, 8, 16, 8, 8, 8, 0};

static int usable(const struct format *f) {
  if (f->bpp != 32 && f->bpp != 24 && f->bpp != 16 && f->bpp != 15) return 0;
  const uint8_t sz[3] = {f->r_size, f->g_size, f->b_size}, sh[3] = {f->r_shift, f->g_shift, f->b_shift};
  for (int i = 0; i < 3; i++)
    if (!sz[i] || sz[i] > 8 || sh[i] + sz[i] > f->bpp) return 0;
  return 1;
}

// ---------------------------------------------------------------- palettes

// Windows' 16 colors, in its VGA driver's order.
static uint32_t pal4[16] = {0x000000, 0x800000, 0x008000, 0x808000, 0x000080, 0x800080, 0x008080, 0xC0C0C0,
                            0x808080, 0xFF0000, 0x00FF00, 0xFFFF00, 0x0000FF, 0xFF00FF, 0x00FFFF, 0xFFFFFF};
// Windows' 256-color palette as its halftone one: the 20 static colors (10
// at each end), a 6x6x6 cube between them, and 20 grays.
static uint32_t pal8[256];
static uint8_t lut4[32768], lut8[32768];
static int palettes_built;
static const uint32_t *pal;  // the screen's: pal4 or pal8
static const uint8_t *lut;   // its nearest entry to each 15-bit color
static int dither_amp;       // how far dithering moves a channel: about the palette's step

#define BUCKET(r, g, b) ((uint32_t)(r) >> 3 << 10 | (uint32_t)(g) >> 3 << 5 | (uint32_t)(b) >> 3)

static void build_lut(uint8_t *t, const uint32_t *p, int n) {
  for (uint32_t i = 0; i < 32768; i++) {
    int r = (int)(i >> 10) << 3 | (int)(i >> 12), g = (int)(i >> 5 & 31) << 3 | (int)(i >> 7 & 7), b = (int)(i & 31) << 3 | (int)(i >> 2 & 7);
    int best = 0, best_d = 0x7fffffff;
    for (int k = 0; k < n; k++) {
      int dr = r - (int)(p[k] >> 16 & 255), dg = g - (int)(p[k] >> 8 & 255), db = b - (int)(p[k] & 255);
      int d = 3 * dr * dr + 4 * dg * dg + 2 * db * db;
      if (d < best_d) best_d = d, best = k;
    }
    t[i] = (uint8_t)best;
  }
  // A palette color is itself, whatever else shares its bucket.
  for (int k = n - 1; k >= 0; k--) t[BUCKET(p[k] >> 16 & 255, p[k] >> 8 & 255, p[k] & 255)] = (uint8_t)k;
}

static void build_palettes(void) {
  if (palettes_built) return;
  static const uint32_t first[10] = {0x000000, 0x800000, 0x008000, 0x808000, 0x000080, 0x800080, 0x008080, 0xC0C0C0, 0xC0DCC0, 0xA6CAF0};
  static const uint32_t last[10] = {0xFFFBF0, 0xA0A0A4, 0x808080, 0xFF0000, 0x00FF00, 0xFFFF00, 0x0000FF, 0xFF00FF, 0x00FFFF, 0xFFFFFF};
  int n = 0;
  for (int i = 0; i < 10; i++) pal8[n++] = first[i];
  for (uint32_t r = 0; r < 6; r++)
    for (uint32_t g = 0; g < 6; g++)
      for (uint32_t b = 0; b < 6; b++) pal8[n++] = r * 51 << 16 | g * 51 << 8 | b * 51;
  for (uint32_t i = 1; i <= 20; i++) {
    uint32_t v = (i * 255 + 10) / 21;
    pal8[n++] = v << 16 | v << 8 | v;
  }
  for (int i = 0; i < 10; i++) pal8[n++] = last[i];
  build_lut(lut4, pal4, 16);
  build_lut(lut8, pal8, 256);
  palettes_built = 1;
}

static void use_palette(int bpp) {
  build_palettes();
  pal = bpp == 4 ? pal4 : pal8;
  lut = bpp == 4 ? lut4 : lut8;
  dither_amp = bpp == 4 ? 128 : 51;
}

// The index of color c at logical pixel (x, y) on an indexed screen.
static inline uint32_t to_index(uint32_t c, int x, int y) {
  static const int8_t bayer[4][4] = {{0, 8, 2, 10}, {12, 4, 14, 6}, {3, 11, 1, 9}, {15, 7, 13, 5}};
  int r = (int)(c >> 16 & 255), g = (int)(c >> 8 & 255), b = (int)(c & 255);
  uint32_t i = lut[BUCKET(r, g, b)];
  if (pal[i] == (c & 0xFFFFFF)) return i;
  int d = (bayer[y & 3][x & 3] * 2 - 15) * dither_amp / 32;
  r += d, g += d, b += d;
  r = r < 0 ? 0 : r > 255 ? 255 : r;
  g = g < 0 ? 0 : g > 255 ? 255 : g;
  b = b < 0 ? 0 : b > 255 ? 255 : b;
  return lut[BUCKET(r, g, b)];
}

// fbPalette(bpp): the palette an indexed screen of `bpp` bits (8 or 4) is
// drawn in, as a Uint32Array of 0xRRGGBB (256 or 16 of them; the display
// driver loads it into its DAC); undefined for other depths.
jsval jsos_intrinsic_fbPalette(jsval vbpp) {
  uint32_t bpp = jsos_to_uint32(vbpp);
  if (bpp != 4 && bpp != 8) return JS_UNDEFINED;
  build_palettes();
  return jsos_typed_array_external(JSOS_TA_UINT32, bpp == 4 ? pal4 : pal8, bpp == 4 ? 16 : 256);
}

// ----------------------------------------------------------------

// The screen from here on: `phys` (in the direct map), in format `f`. The
// back buffer and the row buffer are kept when big enough (a mode change),
// else replaced.
// The logical screen for the screen's size and scale_pct: its size, the
// tables, an empty back buffer, nothing to present, the pointer kept on it.
static void layout(void) {
  width = (int)((int64_t)screen_w * 100 / scale_pct);
  height = (int)((int64_t)screen_h * 100 / scale_pct);
  if (width < 1) width = 1;
  if (height < 1) height = 1;
  for (int x = 0; x <= width; x++) col_at[x] = (int)((int64_t)x * screen_w / width);
  for (int y = 0; y <= height; y++) row_at[y] = (int)((int64_t)y * screen_h / height);
  memset(back, 0, (size_t)width * height * 4);
  dirty_x0 = dirty_x1 = 0;
  if (pointer_x >= width) pointer_x = width - 1;
  if (pointer_y >= height) pointer_y = height - 1;
  cursor_x = pointer_x - hot_x, cursor_y = pointer_y - hot_y;
}

static void attach(uint64_t phys, uint32_t w, uint32_t h, size_t row_bytes, const struct format *f) {
  size_t bytes = ((size_t)w * h * 4 + 4095) & ~(size_t)4095;
  if (bytes > back_bytes) {
    if (back) jsos_platform_free(back, back_bytes);
    back = jsos_platform_alloc(bytes, 4096);
    if (!back) jsos_trap("out of memory (framebuffer back buffer)");
    back_bytes = bytes;
  }
  screen = (uint8_t *)(phys + jsos_boot.hhdm);
  screen_phys = phys;
  screen_w = (int)w;
  screen_h = (int)h;
  pitch = row_bytes;
  indexed = f->bpp <= 8 ? f->bpp : 0;
  bytes_pp = indexed ? 1 : (f->bpp + 7) / 8;
  if (indexed) use_palette(indexed);
  r_shift = f->r_shift, g_shift = f->g_shift, b_shift = f->b_shift;
  r_size = f->r_size, g_size = f->g_size, b_size = f->b_size;
  native = !indexed && bytes_pp == 4 && r_shift == 16 && g_shift == 8 && b_shift == 0 && r_size == 8 && g_size == 8 && b_size == 8;
  size_t rb = ((size_t)w * 4 + 4095) & ~(size_t)4095;
  if (rb > row_bytes_cap) {
    if (row_buf) jsos_platform_free(row_buf, row_bytes_cap);
    row_buf = jsos_platform_alloc(rb, 4096);
    if (!row_buf) jsos_trap("out of memory (framebuffer row)");
    row_bytes_cap = rb;
  }
  if (!cursor_built) build_cursor();
  layout();
}

void jsos_fb_init(void) {
  const typeof(jsos_boot.fb) *f = &jsos_boot.fb;
  if (!f->phys || !f->memory_rgb) return;
  struct format fmt = {(int)f->bpp, f->red_size, f->red_shift, f->green_size, f->green_shift, f->blue_size, f->blue_shift};
  // RGB of 15, 16, 24 or 32 bits, up to 8 a channel; anything else is left alone.
  if (!usable(&fmt) || f->pitch < f->width * (uint32_t)((fmt.bpp + 7) / 8)) return;
  attach(f->phys, (uint32_t)f->width, (uint32_t)f->height, f->pitch, &fmt);
}

// fbAttach(phys, width, height, pitch): a display driver's framebuffer,
// XRGB8888 (0x00RRGGBB) rows `pitch` bytes apart at physical `phys` (RAM,
// or a device's memory: mapped write-combining unless mapped already), as
// the screen: true, or false if there is one already (the bootloader's) or
// it's unusable. fb.ts's refreshScreen picks it up.
jsval jsos_intrinsic_fbAttach(jsval vphys, jsval vw, jsval vh, jsval vpitch) {
  uint64_t phys = jsos_to_phys(vphys);
  uint32_t w = jsos_to_uint32(vw), h = jsos_to_uint32(vh), p = jsos_to_uint32(vpitch);
  if (screen || !w || !h || w > 16384 || h > 16384 || p < w * 4) return JS_FALSE;
  for (uint64_t a = phys & ~0xfffull; a < phys + (uint64_t)p * h; a += 4096) jsos_arch_map_page(a, JSOS_PAGE_WRITE_COMBINING);
  attach(phys, w, h, p, &XRGB8888);
  return JS_TRUE;
}

// fbSetMode(phys, width, height, pitch, bpp): the screen is now this one
// (a display driver changed its mode, or took over the bootloader's
// framebuffer to): rows `pitch` bytes apart at physical `phys`, XRGB8888
// (bpp 32), RGB888 (24), RGB565 (16), XRGB1555 (15), or indexed: a byte a
// pixel (8) or VGA planes (4; the width a multiple of 8), in fbPalette's
// colors. The back buffer is cleared, and sized to it; fb.ts's
// refreshScreen picks it up. False if unusable.
jsval jsos_intrinsic_fbSetMode(jsval vphys, jsval vw, jsval vh, jsval vpitch, jsval vbpp) {
  uint64_t phys = jsos_to_phys(vphys);
  uint32_t w = jsos_to_uint32(vw), h = jsos_to_uint32(vh), p = jsos_to_uint32(vpitch), bpp = jsos_to_uint32(vbpp);
  static const struct format RGB888 = {24, 8, 16, 8, 8, 8, 0}, RGB565 = {16, 5, 11, 6, 5, 5, 0}, RGB555 = {15, 5, 10, 5, 5, 5, 0},
                             I8 = {8, 0, 0, 0, 0, 0, 0}, I4 = {4, 0, 0, 0, 0, 0, 0};
  const struct format *f = bpp == 32 ? &XRGB8888 : bpp == 24 ? &RGB888 : bpp == 16 ? &RGB565 : bpp == 15 ? &RGB555 : bpp == 8 ? &I8 : bpp == 4 ? &I4 : 0;
  if (!f || !w || !h || w > 16384 || h > 16384 || (uint64_t)p * 8 < (uint64_t)w * (bpp == 15 ? 16 : bpp)) return JS_FALSE;
  if (bpp == 4 && w % 8) return JS_FALSE;
  for (uint64_t a = phys & ~0xfffull; a < phys + (uint64_t)p * h; a += 4096) jsos_arch_map_page(a, JSOS_PAGE_WRITE_COMBINING);
  attach(phys, w, h, p, f);
  return JS_TRUE;
}

// fbEdid(): the monitor's EDID as the firmware read it when it booted
// (jsos_boot.fb.edid), as a Uint8Array over it (never write it), or
// undefined if it gave none.
jsval jsos_intrinsic_fbEdid(void) {
  if (!jsos_boot.fb.edid_size) return JS_UNDEFINED;
  return jsos_typed_array_external(JSOS_TA_UINT8, jsos_boot.fb.edid, jsos_boot.fb.edid_size);
}

// fbAddress(): the screen's physical address (0 without one), for a display
// driver to tell whether the bootloader's framebuffer is its device's.
jsval jsos_intrinsic_fbAddress(void) { return js_from_double(screen ? (double)screen_phys : 0); }

// ToNumber, truncated and clamped to what pixel coordinates need.
static int to_coord(jsval v) {
  double d = js_to_number(v);
  if (!(d > -1e9)) return d != d ? 0 : -1000000000;
  if (d > 1e9) return 1000000000;
  return (int)d;
}

jsval jsos_intrinsic_fbWidth(void) { return js_from_double(screen ? width : 0); }
jsval jsos_intrinsic_fbHeight(void) { return js_from_double(screen ? height : 0); }
jsval jsos_intrinsic_fbScreenWidth(void) { return js_from_double(screen ? screen_w : 0); }
jsval jsos_intrinsic_fbScreenHeight(void) { return js_from_double(screen ? screen_h : 0); }

// fbScale(percent): screen pixels a logical one from now on, in percent
// (100 to 400), when it differs: the back buffer is the new logical
// screen's size and empty, and fb.ts's refreshScreen picks it up (and the
// desktop repaints it whole). fbScale(): the scale now. Returns the scale.
jsval jsos_intrinsic_fbScale(jsval vp) {
  if (vp != JS_UNDEFINED) {
    int p = to_coord(vp);
    if (p < 100) p = 100;
    if (p > 400) p = 400;
    if (p != scale_pct) {
      scale_pct = p;
      if (screen) {
        cursor_shown = 0;
        layout();
      }
    }
  }
  return js_from_double(scale_pct);
}

// fbBackBuffer(): the back buffer as a Uint32Array (width * height pixels,
// row after row), or undefined without a framebuffer.
jsval jsos_intrinsic_fbBackBuffer(void) {
  return screen ? jsos_typed_array_external(JSOS_TA_UINT32, back, (uint64_t)width * height) : JS_UNDEFINED;
}

// fbDirty(): what waits to be presented, [x0, y0, x1, y1], as an Int32Array
// over this file's own: fb.ts reads and writes it in place.
jsval jsos_intrinsic_fbDirty(void) { return jsos_typed_array_external(JSOS_TA_INT32, dirty, 4); }

// fbFlushed(): what was written to the screen since it was last emptied,
// [x0, y0, x1, y1] in screen pixels, as an Int32Array over this file's own:
// fb.ts reads it and empties it (x0 >= x1).
jsval jsos_intrinsic_fbFlushed(void) { return jsos_typed_array_external(JSOS_TA_INT32, flushed, 4); }

// For the panic screen, when JS can't draw: straight onto the back buffer,
// clipped to it.
static void panic_fill(int x, int y, int w, int h, uint32_t color) {
  int x0 = x < 0 ? 0 : x, y0 = y < 0 ? 0 : y, x1 = x + w > width ? width : x + w, y1 = y + h > height ? height : y + h;
  for (int row = y0; row < y1; row++)
    for (int col = x0; col < x1; col++) back[(size_t)row * width + col] = color | OPAQUE;
}

// Blends `color` over the w x h coverage mask (255 = opaque) with its top
// left at (x, y).
static void panic_blend(int x, int y, const uint8_t *mask, int w, int h, uint32_t color) {
  color |= OPAQUE;
  int x0 = x < 0 ? 0 : x, y0 = y < 0 ? 0 : y;
  int x1 = x + w > width ? width : x + w, y1 = y + h > height ? height : y + h;
  uint32_t fr = color >> 16 & 0xFF, fg = color >> 8 & 0xFF, fb = color & 0xFF;
  for (int row = y0; row < y1; row++) {
    uint32_t *p = back + (size_t)row * width;
    const uint8_t *m = mask + (size_t)(row - y) * w - x;
    for (int col = x0; col < x1; col++) {
      uint32_t a = m[col], c = p[col], na = 255 - a;
      uint32_t r = (fr * a + (c >> 16 & 0xFF) * na + 127) / 255;
      uint32_t g = (fg * a + (c >> 8 & 0xFF) * na + 127) / 255;
      uint32_t b = (fb * a + (c & 0xFF) * na + 127) / 255;
      p[col] = OPAQUE | r << 16 | g << 8 | b;
    }
  }
}

static inline uint32_t to_screen(uint32_t c) {
  if (native) return c;
  return ((c >> 16 & 0xFF) >> (8 - r_size)) << r_shift | ((c >> 8 & 0xFF) >> (8 - g_size)) << g_shift |
         ((c & 0xFF) >> (8 - b_size)) << b_shift;
}

// Pixel c in the screen's format at p: bytes_pp bytes, little-endian (not
// for an indexed screen).
static inline void put_pixel(volatile uint8_t *p, uint32_t c) {
  uint32_t s = to_screen(c);
  if (bytes_pp == 4) {
    *(volatile uint32_t *)p = s;
  } else if (bytes_pp == 2) {
    *(volatile uint16_t *)p = (uint16_t)s;
  } else {
    p[0] = (uint8_t)s, p[1] = (uint8_t)(s >> 8), p[2] = (uint8_t)(s >> 16);
  }
}

// Screen pixel (sx, sy), in logical pixel (x, y), to color c, whatever the
// format (the pointer's pixels).
static void put_screen_pixel(int sx, int sy, int x, int y, uint32_t c) {
  volatile uint8_t *line = screen + (size_t)sy * pitch;
  if (indexed == 8) {
    line[sx] = (uint8_t)to_index(c, x, y);
  } else if (indexed == 4) {
    volatile uint32_t *planes = (volatile uint32_t *)(line + (size_t)(sx >> 3) * 4);
    uint32_t i = to_index(c, x, y), bit = 0x80u >> (sx & 7), all = bit * 0x01010101u, v = *planes & ~all;
    for (int k = 0; k < 4; k++)
      if (i >> k & 1) v |= bit << (8 * k);
    *planes = v;
  } else {
    put_pixel(line + (size_t)sx * bytes_pp, c);
  }
}

// The logical column that screen column s is in.
static int column_of(int s) {
  int x = (int)((int64_t)s * width / screen_w);
  while (x > 0 && col_at[x] > s) x--;
  while (x < width - 1 && col_at[x + 1] <= s) x++;
  return x;
}

// [x0, x1) clipped to the screen and, on a planar screen, widened to cover
// whole groups of 8 screen pixels (4 bytes, a byte a plane, are written
// together).
static void widen(int *x0, int *x1) {
  if (*x0 < 0) *x0 = 0;
  if (*x1 > width) *x1 = width;
  if (indexed != 4 || *x0 >= *x1) return;
  *x0 = column_of(col_at[*x0] & ~7);
  int s1 = (col_at[*x1] + 7) & ~7;
  *x1 = s1 >= screen_w ? width : column_of(s1 - 1) + 1;
}

// Logical row y, columns [x0, x1), as screen pixels in row_buf (bytes_pp
// bytes each; an index a byte on an indexed screen), each logical pixel
// widened to its screen columns when scaled.
static void convert_row(int y, int x0, int x1) {
  const uint32_t *src = back + (size_t)y * width;
  uint8_t *out = row_buf;
  int scaled = scale_pct != 100;
  for (int x = x0; x < x1; x++) {
    uint32_t c = src[x];
    int n = scaled ? col_at[x + 1] - col_at[x] : 1;
    if (indexed) {
      uint8_t i = (uint8_t)to_index(c, x, y);
      for (int k = 0; k < n; k++) *out++ = i;
    } else if (bytes_pp == 4) {
      uint32_t sc = to_screen(c);
      for (int k = 0; k < n; k++, out += 4) *(uint32_t *)out = sc;
    } else {
      for (int k = 0; k < n; k++, out += bytes_pp) put_pixel(out, c);
    }
  }
}

// row_buf's indices, for screen columns [sx0, sx1), into screen row sy's
// planes: the whole groups of 8 in it (widen makes them the ones wanted).
static void put_planar(int sy, int sx0, int sx1) {
  uint8_t *line = screen + (size_t)sy * pitch;
  for (int g = (sx0 + 7) & ~7; g + 8 <= sx1; g += 8) {
    const uint8_t *ix = row_buf + (g - sx0);
    uint32_t v = 0;
    for (int k = 0; k < 8; k++) {
      uint32_t i = ix[k], bit = 0x80u >> k;
      v |= (i & 1 ? bit : 0) | (i & 2 ? bit << 8 : 0) | (i & 4 ? bit << 16 : 0) | (i & 8 ? bit << 24 : 0);
    }
    *(uint32_t *)(line + g / 2) = v;
  }
}

// Copies [x0, x1) x [y0, y1) of the back buffer to the screen, enlarged
// when scaled: a logical row is converted (and widened) once into row_buf,
// then copied to each screen row it covers, in one memcpy (wide stores,
// which a write-combining mapping wants) or packed into planes.
static void present_rect(int x0, int y0, int x1, int y1) {
  widen(&x0, &x1);
  if (y0 < 0) y0 = 0;
  if (y1 > height) y1 = height;
  if (x0 >= x1 || y0 >= y1) return;
  int sx0 = col_at[x0], sx1 = col_at[x1];
  size_t bytes = (size_t)(sx1 - sx0) * bytes_pp;
  wrote(sx0, row_at[y0], sx1, row_at[y1]);
  for (int row = y0; row < y1; row++) {
    if (native && scale_pct == 100) {
      memcpy(screen + (size_t)row * pitch + (size_t)x0 * 4, back + (size_t)row * width + x0, bytes);
      continue;
    }
    convert_row(row, x0, x1);
    for (int sy = row_at[row]; sy < row_at[row + 1]; sy++) {
      if (indexed == 4)
        put_planar(sy, sx0, sx1);
      else
        memcpy(screen + (size_t)sy * pitch + (size_t)sx0 * bytes_pp, row_buf, bytes);
    }
  }
}

// ---------------------------------------------------------------- the mouse pointer

// Drawn straight onto the screen, over what was presented; the back buffer
// never has it, so moving it just presents its old rectangle again.
// The default is Windows 9x's arrow (OCR_NORMAL), pixel for pixel (checked
// against jspaint's images/cursors/default.png, taken from Windows 98): a white
// fill inside a one-pixel black outline, no antialiasing, hot spot at the tip.
// fbCursorImage replaces it with an image of up to CURSOR_MAX pixels a side:
// premultiplied pixels blend over the screen, and pixels with no alpha but
// some color are XORed onto it (Windows' inverting pixels, as in a crosshair).
#define CURSOR_W 11
#define CURSOR_H 19
#define CURSOR_MAX 32
static uint32_t arrow[CURSOR_H * CURSOR_W];
static uint32_t cursor_px[CURSOR_MAX * CURSOR_MAX];
static int cursor_w, cursor_h;

static void use_arrow(void) {
  for (int i = 0; i < CURSOR_W * CURSOR_H; i++) cursor_px[i] = arrow[i];
  cursor_w = CURSOR_W, cursor_h = CURSOR_H, hot_x = hot_y = 0;
}

// X black, o white, anything else transparent.
static void build_cursor(void) {
  static const char *const rows[CURSOR_H] = {
      "X          ",
      "XX         ",
      "XoX        ",
      "XooX       ",
      "XoooX      ",
      "XooooX     ",
      "XoooooX    ",
      "XooooooX   ",
      "XoooooooX  ",
      "XooooooooX ",
      "XoooooXXXXX",
      "XooXooX    ",
      "XoX XooX   ",
      "XX  XooX   ",
      "X    XooX  ",
      "     XooX  ",
      "      XooX ",
      "      XooX ",
      "       XX  ",
  };
  for (int r = 0; r < CURSOR_H; r++)
    for (int c = 0; c < CURSOR_W; c++) {
      char ch = rows[r][c];
      arrow[r * CURSOR_W + c] = ch == 'X' ? 0xFF000000u : ch == 'o' ? 0xFFFFFFFFu : 0;
    }
  use_arrow();
  cursor_built = 1;
}

static int cursor_overlaps(int x0, int y0, int x1, int y1) {
  return cursor_shown && !hw_cursor && cursor_x < x1 && cursor_x + cursor_w > x0 && cursor_y < y1 && cursor_y + cursor_h > y0;
}

// Channels of c (premultiplied) scaled by k/255.
static inline uint32_t scale4(uint32_t c, uint32_t k) {
  uint32_t rb = (c & 0x00FF00FF) * k + 0x00800080, ag = (c >> 8 & 0x00FF00FF) * k + 0x00800080;
  rb = ((rb + (rb >> 8 & 0x00FF00FF)) >> 8) & 0x00FF00FF;
  ag = ((ag + (ag >> 8 & 0x00FF00FF)) >> 8) & 0x00FF00FF;
  return ag << 8 | rb;
}
// The pixels of an image fb.ts passes (a Uint32Array of at least w * h).
static uint32_t *surface_pixels(jsval px, int w, int h) {
  if (!jsos_is_typed_array(px) || w < 1 || h < 1 || jsos_ta_length(px) < (uint64_t)w * h) jsos_trap("fb: bad surface");
  return jsos_ta_data(px);
}

static void draw_cursor(void) {
  if (!cursor_shown || hw_cursor) return;
  wrote(col_at[cursor_x < 0 ? 0 : cursor_x > width ? width : cursor_x], row_at[cursor_y < 0 ? 0 : cursor_y > height ? height : cursor_y],
        col_at[cursor_x + cursor_w > width ? width : cursor_x + cursor_w < 0 ? 0 : cursor_x + cursor_w],
        row_at[cursor_y + cursor_h > height ? height : cursor_y + cursor_h < 0 ? 0 : cursor_y + cursor_h]);
  for (int r = 0; r < cursor_h; r++) {
    int y = cursor_y + r;
    if (y < 0 || y >= height) continue;
    const uint32_t *under = back + (size_t)y * width;
    for (int c = 0; c < cursor_w; c++) {
      int x = cursor_x + c;
      uint32_t p = cursor_px[r * cursor_w + c], a = p >> 24;
      if (x < 0 || x >= width || !p) continue;
      uint32_t out = !a ? OPAQUE | ((under[x] ^ p) & 0xFFFFFF) : a == 255 ? p : p + scale4(under[x], 255 - a);
      // Its block of screen pixels.
      for (int sy = row_at[y]; sy < row_at[y + 1]; sy++)
        for (int sx = col_at[x]; sx < col_at[x + 1]; sx++) put_screen_pixel(sx, sy, x, y, out);
    }
  }
}

static void place_cursor(int shown, int x, int y, int force) {
  int cx = x - hot_x, cy = y - hot_y;
  if (!force && shown == cursor_shown && cx == cursor_x && cy == cursor_y) return;
  if (cursor_shown && !hw_cursor) present_rect(cursor_x, cursor_y, cursor_x + cursor_w, cursor_y + cursor_h);
  cursor_shown = shown, pointer_x = x, pointer_y = y, cursor_x = cx, cursor_y = cy;
  draw_cursor();
}

// fbCursor(x, y): the pointer's hot spot at (x, y); fbCursor() hides it.
jsval jsos_intrinsic_fbCursor(jsval vx, jsval vy) {
  if (!screen) return JS_UNDEFINED;
  int shown = vx != JS_UNDEFINED;
  place_cursor(shown, shown ? to_coord(vx) : pointer_x, shown ? to_coord(vy) : pointer_y, 0);
  return JS_UNDEFINED;
}

// fbCursorImage(pixels, w, h, hx, hy): the pointer is this w x h image (copied)
// with its hot spot at (hx, hy); fbCursorImage(): the arrow again.
jsval jsos_intrinsic_fbCursorImage(jsval vpx, jsval vw, jsval vh, jsval vhx, jsval vhy) {
  if (!screen) return JS_UNDEFINED;
  int shown = cursor_shown;
  if (shown && !hw_cursor) present_rect(cursor_x, cursor_y, cursor_x + cursor_w, cursor_y + cursor_h);
  cursor_shown = 0;
  if (vpx == JS_UNDEFINED) {
    use_arrow();
  } else {
    int w = to_coord(vw), h = to_coord(vh);
    if (w > CURSOR_MAX || h > CURSOR_MAX) jsos_trap("fb: cursor image too big");
    const uint32_t *src = surface_pixels(vpx, w, h);
    for (int i = 0; i < w * h; i++) cursor_px[i] = src[i];
    cursor_w = w, cursor_h = h, hot_x = to_coord(vhx), hot_y = to_coord(vhy);
  }
  place_cursor(shown, pointer_x, pointer_y, 1);
  return JS_UNDEFINED;
}

// fbHardwareCursor(on): whether the display draws the pointer itself (one
// that has a cursor plane: virtio-gpu, told by fb.ts) and it isn't drawn
// here; the pointer's position and image are still kept. Taken off the
// screen, or put back on it.
jsval jsos_intrinsic_fbHardwareCursor(jsval von) {
  int on = jsos_truthy(von);
  if (!screen || on == hw_cursor) {
    hw_cursor = on;
    return JS_UNDEFINED;
  }
  if (on && cursor_shown) {
    hw_cursor = 1;
    present_rect(cursor_x, cursor_y, cursor_x + cursor_w, cursor_y + cursor_h);
  } else {
    hw_cursor = on;
    draw_cursor();
  }
  return JS_UNDEFINED;
}

// fbPresent(): shows what was drawn since the last present.
jsval jsos_intrinsic_fbPresent(void) {
  if (!screen || dirty_x0 >= dirty_x1) return JS_UNDEFINED;
  // What is presented (a planar screen's is wider) may cover the pointer.
  int x0 = dirty_x0, x1 = dirty_x1;
  widen(&x0, &x1);
  present_rect(x0, dirty_y0, x1, dirty_y1);
  if (cursor_overlaps(x0, dirty_y0, x1, dirty_y1)) draw_cursor();
  dirty_x0 = dirty_x1 = 0;
  return JS_UNDEFINED;
}

// ---------------------------------------------------------------- panic

// A display that has to be told what was drawn (virtio-gpu) isn't told of
// the panic screen by its driver, which can't run now: the driver keeps
// chains of commands ready in descriptors of its virtqueues that it keeps
// aside (the framebuffer on the display again where something else is, the
// whole of it copied to the host and shown, the pointer hidden),
// and says where (fbPanicKick); here they're put in their queues'
// available rings and the device notified, as the driver would.
#define PANIC_KICKS 4
static struct {
  uint64_t avail, notify;
  uint32_t size, head, value;
  int how;  // 0: a 16-bit write to memory at notify, 1: 32-bit, 2: a 16-bit I/O port write
} kicks[PANIC_KICKS];
static int kick_count;


// fbPanicKick(avail, size, head, notify, how, value): when it panics, chain
// `head` is put in the available ring at physical `avail` of a split
// virtqueue of `size` entries, and the device notified: `value` written to
// `notify` (how: 0 a 16-bit write to memory, 1 32-bit, 2 a 16-bit I/O
// port); at most PANIC_KICKS, in order. fbPanicKick(): none any more.
jsval jsos_intrinsic_fbPanicKick(jsval vavail, jsval vsize, jsval vhead, jsval vnotify, jsval vhow, jsval vvalue) {
  if (vavail == JS_UNDEFINED) {
    kick_count = 0;
    return JS_TRUE;
  }
  uint32_t size = jsos_to_uint32(vsize), head = jsos_to_uint32(vhead);
  int how = (int)jsos_to_uint32(vhow);
  if (kick_count == PANIC_KICKS || !size || (size & (size - 1)) || head >= size || how > 2) return JS_FALSE;
  kicks[kick_count].avail = jsos_to_phys(vavail);
  kicks[kick_count].size = size;
  kicks[kick_count].head = head;
  kicks[kick_count].notify = jsos_to_phys(vnotify);
  kicks[kick_count].how = how;
  kicks[kick_count].value = jsos_to_uint32(vvalue);
  kick_count++;
  return JS_TRUE;
}

static void panic_kicks(void) {
  for (int i = 0; i < kick_count; i++) {
    // flags, idx, ring[size]
    volatile uint16_t *avail = (volatile uint16_t *)(kicks[i].avail + jsos_boot.hhdm);
    uint16_t idx = avail[1];
    avail[2 + idx % kicks[i].size] = (uint16_t)kicks[i].head;
    jsos_memory_barrier();
    avail[1] = (uint16_t)(idx + 1);
    jsos_memory_barrier();
    uint64_t at = kicks[i].notify + jsos_boot.hhdm;
    if (kicks[i].how == 0) *(volatile uint16_t *)at = (uint16_t)kicks[i].value;
    else if (kicks[i].how == 1) *(volatile uint32_t *)at = kicks[i].value;
#ifdef __x86_64__
    else outw((uint16_t)kicks[i].notify, (uint16_t)kicks[i].value);
#endif
  }
}

// A display whose driver shows memory of its own (drivers/arc), maybe
// through a cache of the device's, says which registers to write for the
// panic screen to be seen: [0, address, value] writes 32 bits,
// [1, address, mask] waits until those bits are 0, 10 ms at most.
#define PANIC_WRITES 32
static struct {
  uint64_t at;
  uint32_t value;
  int wait;
} panic_list[PANIC_WRITES];
static int panic_list_count;

// fbPanicScreen(writes): those (a Float64Array of threes), in place of what
// was given before, or none; false, and none, if they can't be taken.
jsval jsos_intrinsic_fbPanicScreen(jsval vwrites) {
  panic_list_count = 0;
  if (vwrites == JS_UNDEFINED) return JS_TRUE;
  if (!jsos_is_typed_array(vwrites)) return JS_FALSE;
  uint64_t n = jsos_ta_length(vwrites);
  if (n % 3 || n / 3 > PANIC_WRITES) return JS_FALSE;
  int count = (int)(n / 3);
  for (int i = 0; i < count; i++) {
    double v[3];
    for (int k = 0; k < 3; k++) v[k] = jsos_ta_get(vwrites, (uint64_t)(i * 3 + k));
    if ((v[0] != 0 && v[0] != 1) || !(v[1] > 0 && v[1] < 4503599627370496.0) || v[1] != (double)(uint64_t)v[1] || ((uint64_t)v[1] & 3) ||
        !(v[2] >= 0 && v[2] <= 4294967295.0))
      return JS_FALSE;
    panic_list[i].wait = v[0] == 1;
    panic_list[i].at = (uint64_t)v[1];
    panic_list[i].value = (uint32_t)v[2];
  }
  panic_list_count = count;
  return JS_TRUE;
}

static void panic_writes(void) {
  jsos_memory_barrier();  // (what was drawn is on its way, too)
  for (int i = 0; i < panic_list_count; i++) {
    volatile uint32_t *at = (volatile uint32_t *)(panic_list[i].at + jsos_boot.hhdm);
    if (!panic_list[i].wait) {
      *at = panic_list[i].value;
      continue;
    }
    uint64_t end = jsos_ticks() + jsos_ticks_hz() / 100;
    while ((*at & panic_list[i].value) && jsos_ticks() < end) jsos_cpu_relax();
  }
}

// The glyphs (obj-ARCH/panicfont.c); weak: a test case's kernel has none, and
// its panic screen no text.
__attribute__((weak)) extern const jsos_panic_font jsos_panic_fonts[JSOS_PANIC_FONTS];

// A line of Latin-1 text in font number `font` at `size` with its top at y,
// a glyph after another on whole pixels.
static void panic_text(int x, int y, const char *s, uint32_t n, uint32_t color, int size, int font) {
  if (!(const void *)jsos_panic_fonts) return;
  const jsos_panic_font *f = 0;
  for (int i = 0; i < JSOS_PANIC_FONTS; i++)
    if (jsos_panic_fonts[i].font == font && jsos_panic_fonts[i].size == size) f = &jsos_panic_fonts[i];
  if (!f) return;
  int baseline = y + f->baseline;
  int64_t pen = (int64_t)x * 64;
  for (uint32_t i = 0; i < n; i++) {
    const jsos_panic_glyph *g = &f->glyphs[(uint8_t)s[i]];
    int px = (int)((pen + 32) >> 6);
    if (g->w && g->h) panic_blend(px + g->x, baseline + g->y, f->bitmaps + g->at, g->w, g->h, color);
    pen += g->advance;
  }
}

// The panic screen's background and heading; where what's below it goes.
static int panic_heading(int x, const char *heading, uint32_t n, uint32_t background, uint32_t color) {
  cursor_shown = 0;
  // The panic screen is laid out for the screen's own pixels.
  if (scale_pct != 100) {
    scale_pct = 100;
    layout();
  }
  panic_fill(0, 0, width, height, background);
  panic_fill(0, 0, width, 6, color);
  panic_text(x, 48, heading, n, color, 32, 1);
  return 48 + 56;
}

static uint32_t js_char(const void *s, uint32_t i) { return jsos_string_at(*(const jsval *)s, i); }
static uint32_t c_char(const void *s, uint32_t i) { return (uint8_t)((const char *)s)[i]; }

// Text of `end` characters (char_at(s, i)) from (x, y) down. A line that's
// too long goes on in the next one, at a space. Where what's below it goes.
static int panic_lines(int x, int y, uint32_t (*char_at)(const void *, uint32_t), const void *s, uint32_t end) {
  char line[256];
  uint32_t n, room = width > 2 * x + 160 ? (uint32_t)(width - 2 * x) / 9 : 16;
  if (room > sizeof line) room = sizeof line;
  for (uint32_t at = 0; at < end && y < height;) {
    uint32_t space = 0;
    for (n = 0; n < room && at + n < end && char_at(s, at + n) != '\n'; n++) {
      uint32_t c = char_at(s, at + n);
      if (c == ' ') space = n;
      line[n] = (char)(c < 256 ? c : '?');
    }
    if (n == room && space && at + n < end && char_at(s, at + n) != '\n') n = space;
    panic_text(x, y, line, n, 0xcdd6f4, 18, 0);
    y += 26;
    at += n;
    if (at < end && (char_at(s, at) == '\n' || char_at(s, at) == ' ')) at++;
  }
  return y;
}

// fbMessage(heading, text): such a screen with other words, and not in red,
// before there's anything else to draw with, or in place of what there is.
jsval jsos_intrinsic_fbMessage(jsval vheading, jsval vtext) {
  char line[256];
  uint32_t n = 0;
  if (!screen || !js_is_string(vheading) || !js_is_string(vtext)) return JS_UNDEFINED;
  for (; n < sizeof line && n < jsos_string_length(vheading); n++) line[n] = (char)jsos_string_at(vheading, n);
  int x = 48, y = panic_heading(x, line, n, 0x1e1e2e, 0x89b4fa);
  panic_lines(x, y, js_char, &vtext, jsos_string_length(vtext));
  present_rect(0, 0, width, height);
  panic_kicks();
  panic_writes();
  return JS_UNDEFINED;
}

static int panicked;  // the panic screen is up: what comes after it isn't the cause

static int panic_begin(int x) { return panic_heading(x, "TypeScriptOS stopped", 20, 0x2a0e18, 0xf38ba8); }

static void panic_end(int x, int y) {
  y += 16;
  panic_text(x, y, "The machine is halted.", 22, 0x9399b2, 16, 0);
  present_rect(0, 0, width, height);
  panic_kicks();
  panic_writes();
}

void jsos_fb_panic(const char *title, const char *details) {
  if (!screen || panicked) return;
  panicked = 1;
  int x = 48, y = panic_begin(x);
  uint32_t n = 0;
  while (title[n]) n++;
  panic_text(x, y, title, n, 0xcdd6f4, 18, 0);
  y += 40;
  // The details, four words a line, in monospace.
  for (const char *p = details; *p;) {
    const char *end = p;
    for (int words = 0; *end && words < 4; words++) {
      while (*end && *end != ' ') end++;
      while (*end == ' ') end++;
    }
    panic_text(x, y, p, (uint32_t)(end - p), 0xbac2de, 16, 4);
    y += 24;
    p = end;
  }
  panic_end(x, y);
}

void jsos_fb_trap(const char *msg) {
  if (!screen || panicked) return;
  panicked = 1;
  uint32_t n = 0;
  while (msg[n]) n++;
  int x = 48;
  panic_end(x, panic_lines(x, panic_begin(x), c_char, msg, n));
}

// ---------------------------------------------------------------- icons

// Windows 95's icons (kernel/icons/*.ico, as Windows shipped them: 16 colors,
// 16x16 and 32x32), in .rodata, for fb.ts to decode and draw. The order is
// src/fb.ts's ICONS.
#define ICON_FILES(X) \
  X(msdos) X(notepad) X(calculator) X(minesweeper) X(sysmon) X(chip) X(package) X(fonts) X(settings) X(help) \
  X(programs) X(shutdown) X(paint) X(pipes) X(doom) X(ie) \
  X(dev_computer) X(dev_cdrom) X(dev_disk) X(dev_display) X(dev_monitor) X(dev_floppy) \
  X(dev_hdc) X(dev_keyboard) X(dev_modem) X(dev_mouse) X(dev_network) X(dev_ports) \
  X(dev_printer) X(dev_scsi) X(dev_sound) X(dev_system) X(dev_usb) X(dev_hid) \
  X(dev_processor) X(dev_infrared) X(dev_pcmcia) X(dev_other) \
  X(speaker) X(speaker_muted) X(mixer) \
  X(keys) X(users) X(user) X(admin) X(no) X(folder) X(folder_open) X(file) X(text_file) \
  X(script_file) X(setup_file) X(system_file) X(picture_file) X(video_file) X(sound_file) X(program_file) \
  X(disk) X(home) X(shortcut) \
  X(recycle_empty) X(recycle_full) \
  X(dialup) X(dialup_conn) X(dialup_new) X(dialup_idle) X(dialup_tx) X(dialup_rx) X(dialup_both) \
  X(graphics_card) X(joystick) \
  X(windows_flag) X(aero_calculator) X(aero_card) X(aero_cdrom) X(aero_chess) X(aero_chip) \
  X(aero_computer) X(aero_connection) X(aero_connection_new) X(aero_console) \
  X(aero_control_panel) X(aero_cross) X(aero_desktop) X(aero_devices) X(aero_disk) \
  X(aero_display) X(aero_downloads) X(aero_error) X(aero_explorer) X(aero_file) X(aero_flag) \
  X(aero_floppy) X(aero_folder) X(aero_folder_open) X(aero_fonts) X(aero_games) X(aero_go) \
  X(aero_help) X(aero_ie) X(aero_ie_globe) X(aero_ie_home) X(aero_ie_page) X(aero_info) \
  X(aero_infrared) X(aero_key) X(aero_keyboard) X(aero_library_documents) X(aero_library_music) \
  X(aero_library_pictures) X(aero_library_videos) X(aero_media) X(aero_minesweeper) X(aero_mirc) \
  X(aero_modem) X(aero_monitor) X(aero_mouse) X(aero_music_cd) X(aero_network) \
  X(aero_network_connections) X(aero_no) X(aero_notepad) X(aero_package) X(aero_paint) \
  X(aero_performance) X(aero_personalization) X(aero_picture_file) X(aero_pictures) X(aero_plug) \
  X(aero_power) X(aero_powershell) X(aero_preview_pane) X(aero_printer) X(aero_program) \
  X(aero_recycle_empty) X(aero_recycle_full) X(aero_refresh) X(aero_screensaver) \
  X(aero_script_file) X(aero_search) X(aero_setup_file) X(aero_shield) X(aero_shortcut) \
  X(aero_sound_file) X(aero_sound_off) X(aero_sound_on) X(aero_speaker) X(aero_speakers) \
  X(aero_star) X(aero_start_orb) X(aero_start_orb_hot) X(aero_start_orb_pressed) \
  X(aero_system_disk) X(aero_system_file) X(aero_system_sounds) X(aero_text_file) \
  X(aero_tray_flag) X(aero_tray_flag_alert) X(aero_tray_network) X(aero_tray_network_limited) \
  X(aero_tray_network_none) X(aero_tray_speaker_0) X(aero_tray_speaker_1) X(aero_tray_speaker_2) \
  X(aero_tray_speaker_3) X(aero_tray_speaker_muted) X(aero_tray_speaker_none) X(aero_usb) \
  X(aero_user) X(aero_user_folder) X(aero_users) X(aero_video_file) X(aero_view_details) \
  X(aero_view_icons) X(aero_view_list) X(aero_warning) X(aero_wmp_library) X(aero_wmp_music) \
  X(aero_wmp_pictures) X(aero_wmp_playlist) X(aero_wmp_videos)

#define ICON_FILE(name)                       \
  __asm__(".section .rodata\n"                \
          ".balign 16\n"                      \
          "icon_" #name ":\n"                 \
          ".incbin \"icons/" #name ".ico\"\n" \
          "icon_" #name "_end:\n"             \
          ".previous\n");                     \
  extern const uint8_t icon_##name[] __asm__("icon_" #name), icon_##name##_end[] __asm__("icon_" #name "_end");
ICON_FILES(ICON_FILE)

#define ICON_ENTRY(name) {icon_##name, icon_##name##_end},
static const struct {
  const uint8_t *start, *end;
} icon_files[] = {ICON_FILES(ICON_ENTRY)};
#define ICON_COUNT ((int)(sizeof icon_files / sizeof icon_files[0]))

// fbIconFile(id): icon file `id` (in ICON_FILES order) as a Uint8Array over
// its bytes, which are the kernel image's .rodata (never write them), or undefined.
jsval jsos_intrinsic_fbIconFile(jsval vid) {
  int id = to_coord(vid);
  if (id < 0 || id >= ICON_COUNT) return JS_UNDEFINED;
  return jsos_typed_array_external(JSOS_TA_UINT8, (void *)icon_files[id].start,
                                   (uint64_t)(icon_files[id].end - icon_files[id].start));
}
