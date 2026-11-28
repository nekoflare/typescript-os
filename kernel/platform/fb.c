// Framebuffer: the linear framebuffer Limine sets up (limine.conf picks the
// mode), drawn through a back buffer in 0x00RRGGBB. The jsos_intrinsic_fb*
// functions are kernel internals for the kernel's own TypeScript
// (kernel/src/fb.ts wraps them); drawing goes to the back buffer, and
// fbPresent copies the rectangle touched since the last present to the screen.
// fbClip limits drawing to a rectangle (the whole screen by default).
#include <stddef.h>
#include <stdint.h>
#include "../../runtime/src/jsstring.h"
#include "../../runtime/src/platform.h"
#include "../../runtime/src/value.h"
#include "fb.h"
#include "font.h"
#include "limine.h"

__attribute__((used, section(".limine_requests"))) static volatile struct limine_framebuffer_request
    framebuffer_request = {.id = LIMINE_FRAMEBUFFER_REQUEST_ID};

static uint8_t *screen;  // 0 if there is no usable framebuffer
static uint32_t *back;
static int width, height;
static size_t pitch;  // bytes per screen row
static uint8_t r_shift, g_shift, b_shift;
static int native;  // the screen is 0x00RRGGBB too: rows are copied as they are

// The touched rectangle, [x0, x1) x [y0, y1); empty when x0 >= x1.
static int dirty_x0, dirty_y0, dirty_x1, dirty_y1;

// Drawing is clipped to [x0, x1) x [y0, y1), always inside the screen.
static int clip_x0, clip_y0, clip_x1, clip_y1;

static void touch(int x0, int y0, int x1, int y1) {
  if (dirty_x0 >= dirty_x1) {
    dirty_x0 = x0, dirty_y0 = y0, dirty_x1 = x1, dirty_y1 = y1;
    return;
  }
  if (x0 < dirty_x0) dirty_x0 = x0;
  if (y0 < dirty_y0) dirty_y0 = y0;
  if (x1 > dirty_x1) dirty_x1 = x1;
  if (y1 > dirty_y1) dirty_y1 = y1;
}

void jsos_fb_init(void) {
  struct limine_framebuffer_response *r = framebuffer_request.response;
  if (!r || !r->framebuffer_count) return;
  struct limine_framebuffer *f = r->framebuffers[0];
  // 32-bit RGB with 8-bit channels only; anything else is left alone.
  if (f->bpp != 32 || f->memory_model != LIMINE_FRAMEBUFFER_RGB || f->red_mask_size != 8 ||
      f->green_mask_size != 8 || f->blue_mask_size != 8)
    return;
  size_t bytes = ((size_t)f->width * f->height * 4 + 4095) & ~(size_t)4095;
  back = jsos_platform_alloc(bytes, 4096);
  if (!back) jsos_trap("out of memory (framebuffer back buffer)");
  screen = f->address;
  width = (int)f->width;
  height = (int)f->height;
  pitch = f->pitch;
  r_shift = f->red_mask_shift, g_shift = f->green_mask_shift, b_shift = f->blue_mask_shift;
  native = r_shift == 16 && g_shift == 8 && b_shift == 0;
  clip_x1 = width, clip_y1 = height;
}

// ToNumber, truncated and clamped to what pixel coordinates need.
static int to_coord(jsval v) {
  double d = js_to_number(v);
  if (!(d > -1e9)) return d != d ? 0 : -1000000000;
  if (d > 1e9) return 1000000000;
  return (int)d;
}

jsval jsos_intrinsic_fbWidth(void) { return js_from_double(screen ? width : 0); }
jsval jsos_intrinsic_fbHeight(void) { return js_from_double(screen ? height : 0); }

// fbClip(x, y, w, h): later drawing only touches this rectangle (within the
// screen). fbClip() with no arguments clips to the whole screen again.
jsval jsos_intrinsic_fbClip(jsval vx, jsval vy, jsval vw, jsval vh) {
  if (vx == JS_UNDEFINED) {
    clip_x0 = clip_y0 = 0, clip_x1 = width, clip_y1 = height;
    return JS_UNDEFINED;
  }
  int x = to_coord(vx), y = to_coord(vy), w = to_coord(vw), h = to_coord(vh);
  int x1 = w > 0 ? x + w : x, y1 = h > 0 ? y + h : y;
  clip_x0 = x < 0 ? 0 : x, clip_y0 = y < 0 ? 0 : y;
  clip_x1 = x1 > width ? width : x1, clip_y1 = y1 > height ? height : y1;
  return JS_UNDEFINED;
}

// fbFill(x, y, w, h, color): a solid rectangle, clipped.
jsval jsos_intrinsic_fbFill(jsval vx, jsval vy, jsval vw, jsval vh, jsval vcolor) {
  int x = to_coord(vx), y = to_coord(vy), w = to_coord(vw), h = to_coord(vh);
  uint32_t color = jsos_to_uint32(vcolor) & 0xFFFFFF;
  if (!screen) return JS_UNDEFINED;
  int x0 = x < clip_x0 ? clip_x0 : x, y0 = y < clip_y0 ? clip_y0 : y;
  int x1 = w > 0 ? x + w : x, y1 = h > 0 ? y + h : y;
  if (x1 > clip_x1) x1 = clip_x1;
  if (y1 > clip_y1) y1 = clip_y1;
  if (x0 >= x1 || y0 >= y1) return JS_UNDEFINED;
  for (int row = y0; row < y1; row++) {
    uint32_t *p = back + (size_t)row * width;
    for (int col = x0; col < x1; col++) p[col] = color;
  }
  touch(x0, y0, x1, y1);
  return JS_UNDEFINED;
}

static const uint8_t *glyph(uint32_t cp) {
  unsigned lo = 0, hi = jsos_font_count;
  while (lo < hi) {
    unsigned mid = (lo + hi) / 2;
    if (jsos_font_codepoints[mid] < cp) lo = mid + 1;
    else hi = mid;
  }
  if (lo < jsos_font_count && jsos_font_codepoints[lo] == cp) return jsos_font_glyphs[lo];
  return cp == '?' ? 0 : glyph('?');
}

static void draw_glyph(int x, int y, const uint8_t *g, uint32_t fg, uint32_t bg, int opaque) {
  for (int row = 0; row < JSOS_FONT_HEIGHT; row++) {
    int py = y + row;
    if (py < clip_y0 || py >= clip_y1) continue;
    uint32_t *p = back + (size_t)py * width;
    for (int col = 0; col < JSOS_FONT_WIDTH; col++) {
      int px = x + col;
      if (px < clip_x0 || px >= clip_x1) continue;
      if (g[row] & (0x80 >> col)) p[px] = fg;
      else if (opaque) p[px] = bg;
    }
  }
}

// fbText(x, y, text, fg, bg): ToString(text) in the 8x16 font with its top
// left corner at (x, y), one cell per code point (a missing glyph shows as
// `?`). Without bg (undefined), the background shows through. Returns the x
// just past the text.
jsval jsos_intrinsic_fbText(jsval vx, jsval vy, jsval vtext, jsval vfg, jsval vbg) {
  int x = to_coord(vx), y = to_coord(vy);
  jsval s = jsos_to_string(vtext);
  uint32_t fg = jsos_to_uint32(vfg) & 0xFFFFFF;
  int opaque = vbg != JS_UNDEFINED;
  uint32_t bg = opaque ? jsos_to_uint32(vbg) & 0xFFFFFF : 0;
  uint32_t n = jsos_string_length(s);
  int start = x;
  for (uint32_t i = 0; i < n; i++) {
    uint32_t cp = jsos_string_at(s, i);
    if (cp >= 0xD800 && cp < 0xDC00 && i + 1 < n) {
      uint32_t lo = jsos_string_at(s, i + 1);
      if (lo >= 0xDC00 && lo < 0xE000) cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00), i++;
    }
    if (screen && x < clip_x1 && x + JSOS_FONT_WIDTH > clip_x0) draw_glyph(x, y, glyph(cp), fg, bg, opaque);
    x += JSOS_FONT_WIDTH;
  }
  if (screen) {
    int x0 = start < clip_x0 ? clip_x0 : start, y0 = y < clip_y0 ? clip_y0 : y;
    int x1 = x > clip_x1 ? clip_x1 : x, y1 = y + JSOS_FONT_HEIGHT > clip_y1 ? clip_y1 : y + JSOS_FONT_HEIGHT;
    if (x0 < x1 && y0 < y1) touch(x0, y0, x1, y1);
  }
  return js_from_double(x);
}

// fbPresent(): shows what was drawn since the last present.
jsval jsos_intrinsic_fbPresent(void) {
  if (!screen || dirty_x0 >= dirty_x1) return JS_UNDEFINED;
  size_t n = (size_t)(dirty_x1 - dirty_x0);
  for (int row = dirty_y0; row < dirty_y1; row++) {
    const uint32_t *src = back + (size_t)row * width + dirty_x0;
    volatile uint32_t *dst = (volatile uint32_t *)(screen + row * pitch) + dirty_x0;
    if (native) {
      __builtin_memcpy((uint32_t *)dst, src, n * 4);
    } else {
      for (size_t i = 0; i < n; i++) {
        uint32_t c = src[i];
        dst[i] = ((c >> 16 & 0xFF) << r_shift) | ((c >> 8 & 0xFF) << g_shift) | ((c & 0xFF) << b_shift);
      }
    }
  }
  dirty_x0 = dirty_x1 = 0;
  return JS_UNDEFINED;
}
