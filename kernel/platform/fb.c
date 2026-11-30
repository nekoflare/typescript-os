// Framebuffer: the linear framebuffer the bootloader set up (jsos_boot.fb;
// with Limine, limine.conf picks the mode; on a Qualcomm phone, its splash
// screen: aarch64/qcom_fb.c), or the one a TypeScript display
// driver set up and attached (fbAttach: QEMU's ramfb, src/hw/ramfb.ts) or
// set a mode on (fbSetMode: the Bochs display, src/hw/bochs.ts),
// drawn through a back buffer. The jsos_intrinsic_fb* functions are
// kernel internals for the kernel's own TypeScript (kernel/src/fb.ts wraps
// them). All drawing is fb.ts's, into the back buffer (fbBackBuffer shows it
// to JS as a Uint32Array over the same memory) or its own surfaces; it
// records what it drew on the back buffer in the dirty rectangle (fbDirty),
// and fbPresent copies that to the screen. What is left here is the display
// itself: presenting, the mouse pointer and the panic screen (whose text
// font.c draws through jsos_fb_blend, when JS can't).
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
#include "../../runtime/src/jsstring.h"
#include "../../runtime/src/object.h"
#include "../../runtime/src/platform.h"
#include "../../runtime/src/value.h"
#include "fb.h"
#include "arch.h"
#include "bootinfo.h"
#include "hw.h"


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
static int bytes_pp;  // bytes a screen pixel: 4, 3 or 2
static uint8_t r_shift, g_shift, b_shift, r_size, g_size, b_size;
static int native;  // the screen is 0x00RRGGBB too: rows are copied as they are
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

#define OPAQUE 0xFF000000u

static void build_cursor(void);
// The pointer's (further down).
static int cursor_built;
static int pointer_x, pointer_y, cursor_x, cursor_y, hot_x, hot_y;
static int cursor_shown;

// A screen format: `bpp` bits a pixel (32, 24 or 16; little-endian), each
// channel `size` bits (at most 8) at `shift`.
struct format {
  int bpp;
  uint8_t r_size, r_shift, g_size, g_shift, b_size, b_shift;
};
static const struct format XRGB8888 = {32, 8, 16, 8, 8, 8, 0};

static int usable(const struct format *f) {
  if (f->bpp != 32 && f->bpp != 24 && f->bpp != 16) return 0;
  const uint8_t sz[3] = {f->r_size, f->g_size, f->b_size}, sh[3] = {f->r_shift, f->g_shift, f->b_shift};
  for (int i = 0; i < 3; i++)
    if (!sz[i] || sz[i] > 8 || sh[i] + sz[i] > f->bpp) return 0;
  return 1;
}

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
  __builtin_memset(back, 0, (size_t)width * height * 4);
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
  bytes_pp = f->bpp / 8;
  r_shift = f->r_shift, g_shift = f->g_shift, b_shift = f->b_shift;
  r_size = f->r_size, g_size = f->g_size, b_size = f->b_size;
  native = bytes_pp == 4 && r_shift == 16 && g_shift == 8 && b_shift == 0 && r_size == 8 && g_size == 8 && b_size == 8;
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
  // RGB of 16, 24 or 32 bits, up to 8 a channel; anything else is left alone.
  if (!usable(&fmt) || f->pitch < f->width * (uint32_t)(fmt.bpp / 8)) return;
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
// (bpp 32), RGB888 (24) or RGB565 (16). The back buffer is cleared, and
// sized to it; fb.ts's refreshScreen picks it up. False if unusable.
jsval jsos_intrinsic_fbSetMode(jsval vphys, jsval vw, jsval vh, jsval vpitch, jsval vbpp) {
  uint64_t phys = jsos_to_phys(vphys);
  uint32_t w = jsos_to_uint32(vw), h = jsos_to_uint32(vh), p = jsos_to_uint32(vpitch), bpp = jsos_to_uint32(vbpp);
  static const struct format RGB888 = {24, 8, 16, 8, 8, 8, 0}, RGB565 = {16, 5, 11, 6, 5, 5, 0};
  const struct format *f = bpp == 32 ? &XRGB8888 : bpp == 24 ? &RGB888 : bpp == 16 ? &RGB565 : 0;
  if (!f || !w || !h || w > 16384 || h > 16384 || p < w * (bpp / 8)) return JS_FALSE;
  for (uint64_t a = phys & ~0xfffull; a < phys + (uint64_t)p * h; a += 4096) jsos_arch_map_page(a, JSOS_PAGE_WRITE_COMBINING);
  attach(phys, w, h, p, f);
  return JS_TRUE;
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

// For the panic screen, when JS can't draw: straight onto the back buffer,
// clipped to it.
static void panic_fill(int x, int y, int w, int h, uint32_t color) {
  int x0 = x < 0 ? 0 : x, y0 = y < 0 ? 0 : y, x1 = x + w > width ? width : x + w, y1 = y + h > height ? height : y + h;
  for (int row = y0; row < y1; row++)
    for (int col = x0; col < x1; col++) back[(size_t)row * width + col] = color | OPAQUE;
}

void jsos_fb_blend(int x, int y, const uint8_t *mask, int w, int h, uint32_t color) {
  if (!screen) return;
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

// Pixel c in the screen's format at p: bytes_pp bytes, little-endian.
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

// Copies [x0, x1) x [y0, y1) of the back buffer to the screen, enlarged
// when scaled: a logical row is converted (and widened) once into row_buf,
// then copied to each screen row it covers.
static void present_rect(int x0, int y0, int x1, int y1) {
  if (x0 < 0) x0 = 0;
  if (y0 < 0) y0 = 0;
  if (x1 > width) x1 = width;
  if (y1 > height) y1 = height;
  if (x0 >= x1 || y0 >= y1) return;
  if (scale_pct != 100) {
    int sx0 = col_at[x0], sx1 = col_at[x1];
    size_t bytes = (size_t)(sx1 - sx0) * bytes_pp;
    for (int row = y0; row < y1; row++) {
      const uint32_t *src = back + (size_t)row * width;
      uint8_t *out = row_buf;
      for (int x = x0; x < x1; x++) {
        uint32_t c = src[x];
        int n = col_at[x + 1] - col_at[x];
        if (bytes_pp == 4) {
          uint32_t sc = to_screen(c);
          for (int i = 0; i < n; i++, out += 4) *(uint32_t *)out = sc;
        } else {
          for (int i = 0; i < n; i++, out += bytes_pp) put_pixel(out, c);
        }
      }
      for (int sy = row_at[row]; sy < row_at[row + 1]; sy++)
        __builtin_memcpy(screen + sy * pitch + (size_t)sx0 * bytes_pp, row_buf, bytes);
    }
    return;
  }
  size_t n = (size_t)(x1 - x0);
  for (int row = y0; row < y1; row++) {
    const uint32_t *src = back + (size_t)row * width + x0;
    uint8_t *dst = screen + row * pitch + (size_t)x0 * bytes_pp;
    if (native) {
      __builtin_memcpy(dst, src, n * 4);
    } else {
      for (size_t i = 0; i < n; i++) put_pixel(row_buf + i * bytes_pp, src[i]);
      __builtin_memcpy(dst, row_buf, n * bytes_pp);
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
  return cursor_shown && cursor_x < x1 && cursor_x + cursor_w > x0 && cursor_y < y1 && cursor_y + cursor_h > y0;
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
  if (!cursor_shown) return;
  for (int r = 0; r < cursor_h; r++) {
    int y = cursor_y + r;
    if (y < 0 || y >= height) continue;
    volatile uint8_t *row = screen + y * pitch;
    const uint32_t *under = back + (size_t)y * width;
    for (int c = 0; c < cursor_w; c++) {
      int x = cursor_x + c;
      uint32_t p = cursor_px[r * cursor_w + c], a = p >> 24;
      if (x < 0 || x >= width || !p) continue;
      uint32_t out = !a ? OPAQUE | ((under[x] ^ p) & 0xFFFFFF) : a == 255 ? p : p + scale4(under[x], 255 - a);
      if (scale_pct == 100) {
        put_pixel(row + (size_t)x * bytes_pp, out);
        continue;
      }
      // Its block of screen pixels.
      for (int sy = row_at[y]; sy < row_at[y + 1]; sy++)
        for (int sx = col_at[x]; sx < col_at[x + 1]; sx++) put_pixel(screen + sy * pitch + (size_t)sx * bytes_pp, out);
    }
  }
}

static void place_cursor(int shown, int x, int y, int force) {
  int cx = x - hot_x, cy = y - hot_y;
  if (!force && shown == cursor_shown && cx == cursor_x && cy == cursor_y) return;
  if (cursor_shown) present_rect(cursor_x, cursor_y, cursor_x + cursor_w, cursor_y + cursor_h);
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
  if (shown) present_rect(cursor_x, cursor_y, cursor_x + cursor_w, cursor_y + cursor_h);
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

// fbPresent(): shows what was drawn since the last present.
jsval jsos_intrinsic_fbPresent(void) {
  if (!screen || dirty_x0 >= dirty_x1) return JS_UNDEFINED;
  present_rect(dirty_x0, dirty_y0, dirty_x1, dirty_y1);
  if (cursor_overlaps(dirty_x0, dirty_y0, dirty_x1, dirty_y1)) draw_cursor();
  dirty_x0 = dirty_x1 = 0;
  return JS_UNDEFINED;
}

// ---------------------------------------------------------------- panic

void jsos_font_panic_text(int x, int y, const char *s, uint32_t n, uint32_t color, int size, int font);  // font.c

void jsos_fb_panic(const char *title, const char *details) {
  if (!screen) return;
  cursor_shown = 0;
  // The panic screen is laid out for the screen's own pixels.
  if (scale_pct != 100) {
    scale_pct = 100;
    layout();
  }
  panic_fill(0, 0, width, height, 0x2a0e18);
  panic_fill(0, 0, width, 6, 0xf38ba8);
  int x = 48, y = 48;
  uint32_t n = 0;
  jsos_font_panic_text(x, y, "TypeScriptOS stopped", 20, 0xf38ba8, 32, 1);
  y += 56;
  while (title[n]) n++;
  jsos_font_panic_text(x, y, title, n, 0xcdd6f4, 18, 0);
  y += 40;
  // The details, four words a line, in monospace.
  for (const char *p = details; *p;) {
    const char *end = p;
    for (int words = 0; *end && words < 4; words++) {
      while (*end && *end != ' ') end++;
      while (*end == ' ') end++;
    }
    jsos_font_panic_text(x, y, p, (uint32_t)(end - p), 0xbac2de, 16, 4);
    y += 24;
    p = end;
  }
  y += 16;
  jsos_font_panic_text(x, y, "The machine is halted.", 22, 0x9399b2, 16, 0);
  present_rect(0, 0, width, height);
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
  X(script_file) X(picture_file) X(video_file) X(sound_file) X(program_file) X(disk) X(home) X(shortcut)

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
