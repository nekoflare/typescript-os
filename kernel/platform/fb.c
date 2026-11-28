// Framebuffer: the linear framebuffer Limine sets up (limine.conf picks the
// mode), drawn through a back buffer in 0x00RRGGBB. The jsos_intrinsic_fb*
// functions are kernel internals for the kernel's own TypeScript
// (kernel/src/fb.ts wraps them); drawing goes to the back buffer, and
// fbPresent copies the rectangle touched since the last present to the screen.
// Text is font.c's, which draws through jsos_fb_blend. fbClip limits drawing
// to a rectangle (the whole screen by default).
#include <stddef.h>
#include <stdint.h>
#include "../../runtime/src/jsstring.h"
#include "../../runtime/src/platform.h"
#include "../../runtime/src/value.h"
#include "fb.h"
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
  jsos_fb_fill(to_coord(vx), to_coord(vy), to_coord(vw), to_coord(vh), jsos_to_uint32(vcolor) & 0xFFFFFF);
  return JS_UNDEFINED;
}

void jsos_fb_fill(int x, int y, int w, int h, uint32_t color) {
  if (!screen) return;
  int x0 = x < clip_x0 ? clip_x0 : x, y0 = y < clip_y0 ? clip_y0 : y;
  int x1 = w > 0 ? x + w : x, y1 = h > 0 ? y + h : y;
  if (x1 > clip_x1) x1 = clip_x1;
  if (y1 > clip_y1) y1 = clip_y1;
  if (x0 >= x1 || y0 >= y1) return;
  for (int row = y0; row < y1; row++) {
    uint32_t *p = back + (size_t)row * width;
    for (int col = x0; col < x1; col++) p[col] = color;
  }
  touch(x0, y0, x1, y1);
}

void jsos_fb_blend(int x, int y, const uint8_t *mask, int w, int h, uint32_t color) {
  if (!screen) return;
  int x0 = x < clip_x0 ? clip_x0 : x, y0 = y < clip_y0 ? clip_y0 : y;
  int x1 = x + w > clip_x1 ? clip_x1 : x + w, y1 = y + h > clip_y1 ? clip_y1 : y + h;
  if (x0 >= x1 || y0 >= y1) return;
  uint32_t fr = color >> 16 & 0xFF, fg = color >> 8 & 0xFF, fb = color & 0xFF;
  for (int row = y0; row < y1; row++) {
    uint32_t *p = back + (size_t)row * width;
    const uint8_t *m = mask + (size_t)(row - y) * w - x;
    for (int col = x0; col < x1; col++) {
      uint32_t a = m[col];
      if (a == 0) continue;
      if (a == 255) {
        p[col] = color;
        continue;
      }
      uint32_t c = p[col], na = 255 - a;
      uint32_t r = (fr * a + (c >> 16 & 0xFF) * na + 127) / 255;
      uint32_t g = (fg * a + (c >> 8 & 0xFF) * na + 127) / 255;
      uint32_t b = (fb * a + (c & 0xFF) * na + 127) / 255;
      p[col] = r << 16 | g << 8 | b;
    }
  }
  touch(x0, y0, x1, y1);
}

void jsos_fb_size(int *w, int *h) {
  *w = screen ? width : 0;
  *h = screen ? height : 0;
}

static inline uint32_t to_screen(uint32_t c) {
  return native ? c : ((c >> 16 & 0xFF) << r_shift) | ((c >> 8 & 0xFF) << g_shift) | ((c & 0xFF) << b_shift);
}

// Copies [x0, x1) x [y0, y1) of the back buffer to the screen.
static void present_rect(int x0, int y0, int x1, int y1) {
  if (x0 < 0) x0 = 0;
  if (y0 < 0) y0 = 0;
  if (x1 > width) x1 = width;
  if (y1 > height) y1 = height;
  if (x0 >= x1 || y0 >= y1) return;
  size_t n = (size_t)(x1 - x0);
  for (int row = y0; row < y1; row++) {
    const uint32_t *src = back + (size_t)row * width + x0;
    volatile uint32_t *dst = (volatile uint32_t *)(screen + row * pitch) + x0;
    if (native) {
      __builtin_memcpy((uint32_t *)dst, src, n * 4);
    } else {
      for (size_t i = 0; i < n; i++) dst[i] = to_screen(src[i]);
    }
  }
}

// ---------------------------------------------------------------- the mouse pointer

// Drawn straight onto the screen, over what was presented; the back buffer
// never has it, so moving it just presents its old rectangle again.
#define CURSOR_W 11
#define CURSOR_H 17
static const char cursor_shape[CURSOR_H][CURSOR_W + 1] = {
    "X..........", "XX.........", "XoX........", "XooX.......", "XoooX......", "XooooX.....",
    "XoooooX....", "XooooooX...", "XoooooooX..", "XooooooooX.", "XoooooXXXXX", "XooXooX....",
    "XoX.XooX...", "XX..XooX...", "X....XooX..", ".....XooX..", "......XX...",
};
static int cursor_x, cursor_y, cursor_shown;

static int cursor_overlaps(int x0, int y0, int x1, int y1) {
  return cursor_shown && cursor_x < x1 && cursor_x + CURSOR_W > x0 && cursor_y < y1 && cursor_y + CURSOR_H > y0;
}

static void draw_cursor(void) {
  if (!cursor_shown) return;
  for (int r = 0; r < CURSOR_H; r++) {
    int y = cursor_y + r;
    if (y < 0 || y >= height) continue;
    volatile uint32_t *row = (volatile uint32_t *)(screen + y * pitch);
    for (int c = 0; c < CURSOR_W; c++) {
      int x = cursor_x + c;
      char p = cursor_shape[r][c];
      if (x < 0 || x >= width || p == '.') continue;
      row[x] = to_screen(p == 'X' ? 0x000000 : 0xFFFFFF);
    }
  }
}

// fbCursor(x, y): the pointer's tip at (x, y); fbCursor() hides it.
jsval jsos_intrinsic_fbCursor(jsval vx, jsval vy) {
  if (!screen) return JS_UNDEFINED;
  int shown = vx != JS_UNDEFINED, x = shown ? to_coord(vx) : 0, y = shown ? to_coord(vy) : 0;
  if (shown == cursor_shown && x == cursor_x && y == cursor_y) return JS_UNDEFINED;
  if (cursor_shown) present_rect(cursor_x, cursor_y, cursor_x + CURSOR_W, cursor_y + CURSOR_H);
  cursor_shown = shown, cursor_x = x, cursor_y = y;
  draw_cursor();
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

// ---------------------------------------------------------------- gradients and translucency

static int clip_rect(int x, int y, int w, int h, int *x0, int *y0, int *x1, int *y1) {
  *x0 = x < clip_x0 ? clip_x0 : x, *y0 = y < clip_y0 ? clip_y0 : y;
  *x1 = w > 0 ? x + w : x, *y1 = h > 0 ? y + h : y;
  if (*x1 > clip_x1) *x1 = clip_x1;
  if (*y1 > clip_y1) *y1 = clip_y1;
  return *x0 < *x1 && *y0 < *y1;
}

static uint32_t mix(uint32_t a, uint32_t b, uint32_t t, uint32_t scale) {
  uint32_t r = ((a >> 16 & 0xFF) * (scale - t) + (b >> 16 & 0xFF) * t + scale / 2) / scale;
  uint32_t g = ((a >> 8 & 0xFF) * (scale - t) + (b >> 8 & 0xFF) * t + scale / 2) / scale;
  uint32_t bl = ((a & 0xFF) * (scale - t) + (b & 0xFF) * t + scale / 2) / scale;
  return r << 16 | g << 8 | bl;
}

// fbGradient(x, y, w, h, top, bottom): a rectangle shading from `top` to
// `bottom` color, row by row.
jsval jsos_intrinsic_fbGradient(jsval vx, jsval vy, jsval vw, jsval vh, jsval vtop, jsval vbottom) {
  if (!screen) return JS_UNDEFINED;
  int x = to_coord(vx), y = to_coord(vy), w = to_coord(vw), h = to_coord(vh), x0, y0, x1, y1;
  uint32_t top = jsos_to_uint32(vtop) & 0xFFFFFF, bottom = jsos_to_uint32(vbottom) & 0xFFFFFF;
  if (h <= 0 || !clip_rect(x, y, w, h, &x0, &y0, &x1, &y1)) return JS_UNDEFINED;
  uint32_t span = h > 1 ? (uint32_t)(h - 1) : 1;
  for (int row = y0; row < y1; row++) {
    uint32_t c = mix(top, bottom, (uint32_t)(row - y), span);
    uint32_t *p = back + (size_t)row * width;
    for (int col = x0; col < x1; col++) p[col] = c;
  }
  touch(x0, y0, x1, y1);
  return JS_UNDEFINED;
}

// fbShade(x, y, w, h, color, alpha): `color` blended over the rectangle at
// opacity alpha (0-255): shadows, dimming.
jsval jsos_intrinsic_fbShade(jsval vx, jsval vy, jsval vw, jsval vh, jsval vcolor, jsval valpha) {
  if (!screen) return JS_UNDEFINED;
  int x0, y0, x1, y1;
  uint32_t color = jsos_to_uint32(vcolor) & 0xFFFFFF, a = jsos_to_uint32(valpha);
  if (a > 255) a = 255;
  if (!a || !clip_rect(to_coord(vx), to_coord(vy), to_coord(vw), to_coord(vh), &x0, &y0, &x1, &y1)) return JS_UNDEFINED;
  for (int row = y0; row < y1; row++) {
    uint32_t *p = back + (size_t)row * width;
    for (int col = x0; col < x1; col++) p[col] = mix(p[col], color, a, 255);
  }
  touch(x0, y0, x1, y1);
  return JS_UNDEFINED;
}
