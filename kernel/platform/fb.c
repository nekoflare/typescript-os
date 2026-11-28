// Framebuffer: the linear framebuffer Limine sets up (limine.conf picks the
// mode), drawn through a back buffer. The jsos_intrinsic_fb* functions are
// kernel internals for the kernel's own TypeScript (kernel/src/fb.ts wraps
// them); drawing goes to the back buffer, and fbPresent copies the rectangle
// touched since the last present to the screen. Text is font.c's, which draws
// through jsos_fb_fill and jsos_fb_blend. fbClip limits drawing to a
// rectangle (the whole target by default).
//
// Drawing can also go to a surface (fbSurface, fbTarget): an offscreen image
// that fbCompose blends onto the back buffer later, as react-fb does with
// windows. Pixels are 0xAARRGGBB with premultiplied alpha: colors given to
// the primitives are opaque, and blending one at coverage a over a pixel is
// p * (1 - a) + c * a in all four channels, which is source-over whatever
// the pixel's alpha. The back buffer is opaque.
#include <stddef.h>
#include <stdint.h>
#include "../../runtime/src/jsstring.h"
#include "../../runtime/src/object.h"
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

// Drawing is clipped to [x0, x1) x [y0, y1), always inside the target, in
// the target's coordinates.
static int clip_x0, clip_y0, clip_x1, clip_y1;

// What drawing goes to: the back buffer or a surface, tw x th pixels, its top
// left at (ox, oy) on the screen (the primitives take screen coordinates).
static uint32_t *tgt;
static int tw, th, ox, oy, on_screen;

static void target_screen(void) {
  tgt = back, tw = width, th = height, ox = oy = 0, on_screen = 1;
  clip_x0 = clip_y0 = 0, clip_x1 = tw, clip_y1 = th;
}

#define OPAQUE 0xFF000000u

static void touch(int x0, int y0, int x1, int y1) {
  if (!on_screen) return;
  if (dirty_x0 >= dirty_x1) {
    dirty_x0 = x0, dirty_y0 = y0, dirty_x1 = x1, dirty_y1 = y1;
    return;
  }
  if (x0 < dirty_x0) dirty_x0 = x0;
  if (y0 < dirty_y0) dirty_y0 = y0;
  if (x1 > dirty_x1) dirty_x1 = x1;
  if (y1 > dirty_y1) dirty_y1 = y1;
}

static void build_cursor(void);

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
  target_screen();
  build_cursor();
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
// target). fbClip() with no arguments clips to the whole target again.
jsval jsos_intrinsic_fbClip(jsval vx, jsval vy, jsval vw, jsval vh) {
  if (vx == JS_UNDEFINED) {
    clip_x0 = clip_y0 = 0, clip_x1 = tw, clip_y1 = th;
    return JS_UNDEFINED;
  }
  int x = to_coord(vx) - ox, y = to_coord(vy) - oy, w = to_coord(vw), h = to_coord(vh);
  int x1 = w > 0 ? x + w : x, y1 = h > 0 ? y + h : y;
  clip_x0 = x < 0 ? 0 : x, clip_y0 = y < 0 ? 0 : y;
  clip_x1 = x1 > tw ? tw : x1, clip_y1 = y1 > th ? th : y1;
  return JS_UNDEFINED;
}

// fbFill(x, y, w, h, color): a solid rectangle, clipped.
jsval jsos_intrinsic_fbFill(jsval vx, jsval vy, jsval vw, jsval vh, jsval vcolor) {
  jsos_fb_fill(to_coord(vx), to_coord(vy), to_coord(vw), to_coord(vh), jsos_to_uint32(vcolor) & 0xFFFFFF);
  return JS_UNDEFINED;
}

void jsos_fb_fill(int x, int y, int w, int h, uint32_t color) {
  if (!screen) return;
  x -= ox, y -= oy, color |= OPAQUE;
  int x0 = x < clip_x0 ? clip_x0 : x, y0 = y < clip_y0 ? clip_y0 : y;
  int x1 = w > 0 ? x + w : x, y1 = h > 0 ? y + h : y;
  if (x1 > clip_x1) x1 = clip_x1;
  if (y1 > clip_y1) y1 = clip_y1;
  if (x0 >= x1 || y0 >= y1) return;
  for (int row = y0; row < y1; row++) {
    uint32_t *p = tgt + (size_t)row * tw;
    for (int col = x0; col < x1; col++) p[col] = color;
  }
  touch(x0, y0, x1, y1);
}

// fbDither(x, y, w, h, a, b): a checkerboard of `a` and `b`, `a` where
// x + y is even in screen coordinates (so it lines up across surfaces).
jsval jsos_intrinsic_fbDither(jsval vx, jsval vy, jsval vw, jsval vh, jsval va, jsval vb) {
  if (!screen) return JS_UNDEFINED;
  int x = to_coord(vx) - ox, y = to_coord(vy) - oy, w = to_coord(vw), h = to_coord(vh);
  uint32_t c[2] = {(jsos_to_uint32(va) & 0xFFFFFF) | OPAQUE, (jsos_to_uint32(vb) & 0xFFFFFF) | OPAQUE};
  int x0 = x < clip_x0 ? clip_x0 : x, y0 = y < clip_y0 ? clip_y0 : y;
  int x1 = w > 0 ? x + w : x, y1 = h > 0 ? y + h : y;
  if (x1 > clip_x1) x1 = clip_x1;
  if (y1 > clip_y1) y1 = clip_y1;
  if (x0 >= x1 || y0 >= y1) return JS_UNDEFINED;
  for (int row = y0; row < y1; row++) {
    uint32_t *p = tgt + (size_t)row * tw;
    for (int col = x0; col < x1; col++) p[col] = c[(col + ox + row + oy) & 1];
  }
  touch(x0, y0, x1, y1);
  return JS_UNDEFINED;
}

void jsos_fb_blend(int x, int y, const uint8_t *mask, int w, int h, uint32_t color) {
  if (!screen) return;
  x -= ox, y -= oy, color |= OPAQUE;
  int x0 = x < clip_x0 ? clip_x0 : x, y0 = y < clip_y0 ? clip_y0 : y;
  int x1 = x + w > clip_x1 ? clip_x1 : x + w, y1 = y + h > clip_y1 ? clip_y1 : y + h;
  if (x0 >= x1 || y0 >= y1) return;
  uint32_t fr = color >> 16 & 0xFF, fg = color >> 8 & 0xFF, fb = color & 0xFF;
  for (int row = y0; row < y1; row++) {
    uint32_t *p = tgt + (size_t)row * tw;
    const uint8_t *m = mask + (size_t)(row - y) * w - x;
    for (int col = x0; col < x1; col++) {
      uint32_t a = m[col];
      if (a == 0) continue;
      if (a == 255) {
        p[col] = color;
        continue;
      }
      uint32_t c = p[col], na = 255 - a;
      uint32_t al = (255 * a + (c >> 24) * na + 127) / 255;
      uint32_t r = (fr * a + (c >> 16 & 0xFF) * na + 127) / 255;
      uint32_t g = (fg * a + (c >> 8 & 0xFF) * na + 127) / 255;
      uint32_t b = (fb * a + (c & 0xFF) * na + 127) / 255;
      p[col] = al << 24 | r << 16 | g << 8 | b;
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
// An arrow, antialiased: built once from a polygon (its signed distance
// gives each pixel's coverage), a white fill inside a black outline, and
// blended over the back buffer's pixel when drawn.
#define CURSOR_W 14
#define CURSOR_H 20
static uint8_t cursor_alpha[CURSOR_H][CURSOR_W], cursor_gray[CURSOR_H][CURSOR_W];
static int cursor_x, cursor_y, cursor_shown;

static inline float fsqrt(float x) {
  float r;
  __asm__("sqrtss %1, %0" : "=x"(r) : "x"(x));
  return r;
}
static inline float fclamp01(float v) { return v < 0 ? 0 : v > 1 ? 1 : v; }
// How much of a pixel lies inside a shape, from the signed distance from its
// center to the shape's edge (negative inside): a box filter across the edge.
static inline float coverage(float d) { return fclamp01(0.5f - d); }

// Signed distance from (px, py) to a polygon (negative inside); Inigo Quilez's.
static float polygon_distance(float px, float py, const float (*v)[2], int n) {
  float d = (px - v[0][0]) * (px - v[0][0]) + (py - v[0][1]) * (py - v[0][1]), s = 1;
  for (int i = 0, j = n - 1; i < n; j = i, i++) {
    float ex = v[j][0] - v[i][0], ey = v[j][1] - v[i][1], wx = px - v[i][0], wy = py - v[i][1];
    float t = fclamp01((wx * ex + wy * ey) / (ex * ex + ey * ey));
    float bx = wx - ex * t, by = wy - ey * t;
    if (bx * bx + by * by < d) d = bx * bx + by * by;
    int c1 = py >= v[i][1], c2 = py < v[j][1], c3 = ex * wy > ey * wx;
    if ((c1 && c2 && c3) || (!c1 && !c2 && !c3)) s = -s;
  }
  return s * fsqrt(d);
}

static void build_cursor(void) {
  static const float arrow[][2] = {
      {0.5f, 0.0f}, {0.5f, 16.2f}, {4.5f, 12.6f}, {7.3f, 18.6f}, {10.3f, 17.3f}, {7.6f, 11.6f}, {12.6f, 11.6f},
  };
  for (int r = 0; r < CURSOR_H; r++) {
    for (int c = 0; c < CURSOR_W; c++) {
      float d = polygon_distance(c + 0.5f, r + 0.5f, arrow, 7);
      float outer = coverage(d), inner = coverage(d + 1.1f);  // the outline is 1.1 px wide
      cursor_alpha[r][c] = (uint8_t)(outer * 255 + 0.5f);
      cursor_gray[r][c] = outer > 0 ? (uint8_t)(inner / outer * 255 + 0.5f) : 0;
    }
  }
}

static int cursor_overlaps(int x0, int y0, int x1, int y1) {
  return cursor_shown && cursor_x < x1 && cursor_x + CURSOR_W > x0 && cursor_y < y1 && cursor_y + CURSOR_H > y0;
}

static uint32_t mix(uint32_t a, uint32_t b, uint32_t t, uint32_t scale);

static void draw_cursor(void) {
  if (!cursor_shown) return;
  for (int r = 0; r < CURSOR_H; r++) {
    int y = cursor_y + r;
    if (y < 0 || y >= height) continue;
    volatile uint32_t *row = (volatile uint32_t *)(screen + y * pitch);
    const uint32_t *under = back + (size_t)y * width;
    for (int c = 0; c < CURSOR_W; c++) {
      int x = cursor_x + c;
      uint32_t a = cursor_alpha[r][c], g = cursor_gray[r][c];
      if (x < 0 || x >= width || !a) continue;
      row[x] = to_screen(mix(under[x], OPAQUE | g << 16 | g << 8 | g, a, 255));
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

// ---------------------------------------------------------------- checking repaints

// fbSnapshot() saves the back buffer and what is waiting to be presented;
// fbCompare(tolerance) compares the back buffer with the snapshot, puts the
// snapshot back and returns where they differ by more than `tolerance` in a
// color channel ({x, y, w, h, pixels}: the bounding box and how many
// pixels), or undefined. In between, the renderer repaints
// everything: a pixel that comes out different was left stale by an
// incremental repaint.
static uint32_t *snapshot;
static int snap_dirty[4];

JSOS_STATIC_STRING(s_x, "x");
JSOS_STATIC_STRING(s_y, "y");
JSOS_STATIC_STRING(s_w, "w");
JSOS_STATIC_STRING(s_h, "h");
JSOS_STATIC_STRING(s_pixels, "pixels");

jsval jsos_intrinsic_fbSnapshot(void) {
  if (!screen) return JS_UNDEFINED;
  size_t n = (size_t)width * height;
  if (!snapshot) {
    snapshot = jsos_platform_alloc((n * 4 + 4095) & ~(size_t)4095, 4096);
    if (!snapshot) jsos_trap("out of memory (framebuffer snapshot)");
  }
  __builtin_memcpy(snapshot, back, n * 4);
  snap_dirty[0] = dirty_x0, snap_dirty[1] = dirty_y0, snap_dirty[2] = dirty_x1, snap_dirty[3] = dirty_y1;
  return JS_UNDEFINED;
}

static inline int channel_diff(uint32_t a, uint32_t b, int shift) {
  int d = (int)(a >> shift & 0xFF) - (int)(b >> shift & 0xFF);
  return d < 0 ? -d : d;
}

jsval jsos_intrinsic_fbCompare(jsval vtolerance) {
  if (!screen || !snapshot) return JS_UNDEFINED;
  int tol = vtolerance == JS_UNDEFINED ? 0 : to_coord(vtolerance);
  int x0 = width, y0 = height, x1 = 0, y1 = 0;
  size_t count = 0;
  for (int row = 0; row < height; row++) {
    uint32_t *a = back + (size_t)row * width, *b = snapshot + (size_t)row * width;
    for (int col = 0; col < width; col++) {
      if (((a[col] ^ b[col]) & 0xFFFFFF) == 0) continue;
      if (channel_diff(a[col], b[col], 16) <= tol && channel_diff(a[col], b[col], 8) <= tol &&
          channel_diff(a[col], b[col], 0) <= tol)
        continue;
      count++;
      if (col < x0) x0 = col;
      if (col >= x1) x1 = col + 1;
      if (row < y0) y0 = row;
      if (row >= y1) y1 = row + 1;
    }
  }
  __builtin_memcpy(back, snapshot, (size_t)width * height * 4);
  dirty_x0 = snap_dirty[0], dirty_y0 = snap_dirty[1], dirty_x1 = snap_dirty[2], dirty_y1 = snap_dirty[3];
  if (!count) return JS_UNDEFINED;
  jsval o = jsos_object_new();
  jsos_define(o, JSOS_STR(s_x), js_from_double(x0), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_y), js_from_double(y0), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_w), js_from_double(x1 - x0), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_h), js_from_double(y1 - y0), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_pixels), js_from_double((double)count), JSOS_ATTR_DEFAULT);
  return o;
}

// ---------------------------------------------------------------- surfaces

static int clip_rect(int x, int y, int w, int h, int *x0, int *y0, int *x1, int *y1);

// Offscreen images (premultiplied 0xAARRGGBB), made transparent. Id 0 is none.
#define MAX_SURFACES 256
static struct {
  uint32_t *px;
  int w, h;
  size_t bytes;
} surfaces[MAX_SURFACES];

static int surface_id(jsval v) {
  int id = to_coord(v);
  if (id <= 0 || id >= MAX_SURFACES || !surfaces[id].px) jsos_trap("fb: bad surface");
  return id;
}

// fbSurface(w, h): a new transparent w x h surface; returns its id.
jsval jsos_intrinsic_fbSurface(jsval vw, jsval vh) {
  int w = to_coord(vw), h = to_coord(vh);
  if (w < 1) w = 1;
  if (h < 1) h = 1;
  if (w > 16384 || h > 16384) jsos_trap("fb: surface too big");
  for (int id = 1; id < MAX_SURFACES; id++) {
    if (surfaces[id].px) continue;
    size_t bytes = ((size_t)w * h * 4 + 4095) & ~(size_t)4095;
    uint32_t *px = jsos_platform_alloc(bytes, 4096);
    if (!px) jsos_trap("out of memory (surface)");
    surfaces[id].px = px, surfaces[id].w = w, surfaces[id].h = h, surfaces[id].bytes = bytes;
    return js_from_double(id);
  }
  jsos_trap("fb: too many surfaces");
}

// fbSurfaceFree(id). Drawing goes back to the screen if it went there.
jsval jsos_intrinsic_fbSurfaceFree(jsval vid) {
  int id = surface_id(vid);
  if (tgt == surfaces[id].px) target_screen();
  jsos_platform_free(surfaces[id].px, surfaces[id].bytes);
  surfaces[id].px = 0;
  return JS_UNDEFINED;
}

// fbTarget(id, x, y): later drawing goes to surface `id`, as if its top left
// were at (x, y) on the screen, clipped to it. fbTarget(): to the back buffer.
jsval jsos_intrinsic_fbTarget(jsval vid, jsval vx, jsval vy) {
  if (vid == JS_UNDEFINED) {
    target_screen();
    return JS_UNDEFINED;
  }
  int id = surface_id(vid);
  tgt = surfaces[id].px, tw = surfaces[id].w, th = surfaces[id].h;
  ox = to_coord(vx), oy = to_coord(vy), on_screen = 0;
  clip_x0 = clip_y0 = 0, clip_x1 = tw, clip_y1 = th;
  return JS_UNDEFINED;
}

// fbClear(x, y, w, h): makes the rectangle transparent (clipped).
jsval jsos_intrinsic_fbClear(jsval vx, jsval vy, jsval vw, jsval vh) {
  int x0, y0, x1, y1;
  if (!screen || !clip_rect(to_coord(vx) - ox, to_coord(vy) - oy, to_coord(vw), to_coord(vh), &x0, &y0, &x1, &y1))
    return JS_UNDEFINED;
  for (int row = y0; row < y1; row++) __builtin_memset(tgt + (size_t)row * tw + x0, 0, (size_t)(x1 - x0) * 4);
  touch(x0, y0, x1, y1);
  return JS_UNDEFINED;
}

// Channels of c (premultiplied) scaled by k/255.
static inline uint32_t scale4(uint32_t c, uint32_t k) {
  uint32_t rb = (c & 0x00FF00FF) * k + 0x00800080, ag = (c >> 8 & 0x00FF00FF) * k + 0x00800080;
  rb = ((rb + (rb >> 8 & 0x00FF00FF)) >> 8) & 0x00FF00FF;
  ag = ((ag + (ag >> 8 & 0x00FF00FF)) >> 8) & 0x00FF00FF;
  return ag << 8 | rb;
}

// fbCompose(id, x, y): surface `id` blended over the target (source-over)
// with its top left at (x, y) on the screen, clipped.
jsval jsos_intrinsic_fbCompose(jsval vid, jsval vx, jsval vy) {
  int id = surface_id(vid), x0, y0, x1, y1;
  int sx = to_coord(vx) - ox, sy = to_coord(vy) - oy, w = surfaces[id].w, h = surfaces[id].h;
  if (!screen || !clip_rect(sx, sy, w, h, &x0, &y0, &x1, &y1)) return JS_UNDEFINED;
  const uint32_t *src = surfaces[id].px;
  for (int row = y0; row < y1; row++) {
    uint32_t *d = tgt + (size_t)row * tw;
    const uint32_t *s = src + (size_t)(row - sy) * w - sx;
    for (int col = x0; col < x1; col++) {
      uint32_t c = s[col], a = c >> 24;
      if (a == 255) d[col] = c;
      else if (a) d[col] = c + scale4(d[col], 255 - a);
    }
  }
  touch(x0, y0, x1, y1);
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

// a * (1 - t/scale) + b * t/scale, in all four channels.
static uint32_t mix(uint32_t a, uint32_t b, uint32_t t, uint32_t scale) {
  uint32_t al = ((a >> 24) * (scale - t) + (b >> 24) * t + scale / 2) / scale;
  uint32_t r = ((a >> 16 & 0xFF) * (scale - t) + (b >> 16 & 0xFF) * t + scale / 2) / scale;
  uint32_t g = ((a >> 8 & 0xFF) * (scale - t) + (b >> 8 & 0xFF) * t + scale / 2) / scale;
  uint32_t bl = ((a & 0xFF) * (scale - t) + (b & 0xFF) * t + scale / 2) / scale;
  return al << 24 | r << 16 | g << 8 | bl;
}

// fbGradient(x, y, w, h, top, bottom, r): a rectangle shading from `top` to
// `bottom` color, row by row, with antialiased corners of radius r (if given).
static inline float rrect_distance(float px, float py, float hw, float hh, float r);
static inline uint32_t over(uint32_t bg, uint32_t c, uint32_t a);
jsval jsos_intrinsic_fbGradient(jsval vx, jsval vy, jsval vw, jsval vh, jsval vtop, jsval vbottom, jsval vr) {
  if (!screen) return JS_UNDEFINED;
  int x = to_coord(vx) - ox, y = to_coord(vy) - oy, w = to_coord(vw), h = to_coord(vh), x0, y0, x1, y1;
  int r = vr == JS_UNDEFINED ? 0 : to_coord(vr);
  uint32_t top = OPAQUE | jsos_to_uint32(vtop), bottom = OPAQUE | jsos_to_uint32(vbottom);
  if (w <= 0 || h <= 0 || !clip_rect(x, y, w, h, &x0, &y0, &x1, &y1)) return JS_UNDEFINED;
  if (r < 0) r = 0;
  if (r > w / 2) r = w / 2;
  if (r > h / 2) r = h / 2;
  float hw = w * 0.5f, hh = h * 0.5f, cx = x + hw, cy = y + hh;
  uint32_t span = h > 1 ? (uint32_t)(h - 1) : 1;
  for (int row = y0; row < y1; row++) {
    uint32_t c = mix(top, bottom, (uint32_t)(row - y), span);
    uint32_t *p = tgt + (size_t)row * tw;
    int corner_row = row < y + r || row >= y + h - r;
    for (int col = x0; col < x1; col++) {
      if (corner_row && (col < x + r || col >= x + w - r)) {
        float co = coverage(rrect_distance(col + 0.5f - cx, row + 0.5f - cy, hw, hh, (float)r));
        p[col] = over(p[col], c, (uint32_t)(co * 255 + 0.5f));
      } else {
        p[col] = c;
      }
    }
  }
  touch(x0, y0, x1, y1);
  return JS_UNDEFINED;
}

// fbShade(x, y, w, h, color, alpha): `color` blended over the rectangle at
// opacity alpha (0-255): shadows, dimming.
jsval jsos_intrinsic_fbShade(jsval vx, jsval vy, jsval vw, jsval vh, jsval vcolor, jsval valpha) {
  if (!screen) return JS_UNDEFINED;
  int x0, y0, x1, y1;
  uint32_t color = OPAQUE | jsos_to_uint32(vcolor), a = jsos_to_uint32(valpha);
  if (a > 255) a = 255;
  if (!a || !clip_rect(to_coord(vx) - ox, to_coord(vy) - oy, to_coord(vw), to_coord(vh), &x0, &y0, &x1, &y1)) return JS_UNDEFINED;
  for (int row = y0; row < y1; row++) {
    uint32_t *p = tgt + (size_t)row * tw;
    for (int col = x0; col < x1; col++) p[col] = mix(p[col], color, a, 255);
  }
  touch(x0, y0, x1, y1);
  return JS_UNDEFINED;
}

// ---------------------------------------------------------------- rounded shapes, antialiased

// Signed distance from (px, py), relative to a rounded rectangle's center, to
// its edge; hw, hh are half its size, r its corner radius.
static inline float rrect_distance(float px, float py, float hw, float hh, float r) {
  float qx = __builtin_fabsf(px) - (hw - r), qy = __builtin_fabsf(py) - (hh - r);
  float in = qx > qy ? qx : qy;
  if (qx <= 0 || qy <= 0) return in - r;  // beside a straight edge: no sqrt
  return fsqrt(qx * qx + qy * qy) - r;
}

// c over the pixel at weight a/255.
static inline uint32_t over(uint32_t bg, uint32_t c, uint32_t a) {
  return a == 0 ? bg : a >= 255 ? c : mix(bg, c, a, 255);
}

// fbRoundRect(x, y, w, h, r, fill, t, line): a rectangle with corners of
// radius r, filled with `fill` (none if undefined) inside a `line` outline t
// pixels thick (none if t is 0). The corners are antialiased: their pixels
// blend into what is under them by how much of each the shape covers.
jsval jsos_intrinsic_fbRoundRect(jsval vx, jsval vy, jsval vw, jsval vh, jsval vr, jsval vfill, jsval vt, jsval vline) {
  if (!screen) return JS_UNDEFINED;
  int x = to_coord(vx) - ox, y = to_coord(vy) - oy, w = to_coord(vw), h = to_coord(vh), r = to_coord(vr), t = to_coord(vt);
  int x0, y0, x1, y1;
  if (w <= 0 || h <= 0 || !clip_rect(x, y, w, h, &x0, &y0, &x1, &y1)) return JS_UNDEFINED;
  int has_fill = vfill != JS_UNDEFINED;
  uint32_t fill = has_fill ? OPAQUE | jsos_to_uint32(vfill) : 0, line = OPAQUE | jsos_to_uint32(vline);
  if (r < 0) r = 0;
  if (r > w / 2) r = w / 2;
  if (r > h / 2) r = h / 2;
  if (t < 0) t = 0;
  if (t > w / 2) t = (w + 1) / 2;
  if (t > h / 2) t = (h + 1) / 2;
  // Inside the outline: inset by t, its corners' radius shrunk to match.
  float hw = w * 0.5f, hh = h * 0.5f, cx = x + hw, cy = y + hh, fr = (float)r;
  float ihw = hw - t, ihh = hh - t, ir = r > t ? (float)(r - t) : 0;
  int inner_empty = ihw <= 0 || ihh <= 0;
  // Pixels outside the corner squares (k x k) are all line or all fill.
  int k = r > t ? r : t;
  for (int row = y0; row < y1; row++) {
    uint32_t *p = tgt + (size_t)row * tw;
    int ry = row - y, edge_row = ry < t || ry >= h - t, corner_row = ry < k || ry >= h - k;
    for (int col = x0; col < x1; col++) {
      int rx = col - x;
      if (corner_row && (rx < k || rx >= w - k)) {
        float px = col + 0.5f - cx, py = row + 0.5f - cy;
        float co = coverage(rrect_distance(px, py, hw, hh, fr));
        if (co <= 0) continue;
        float ci = t == 0 ? co : inner_empty ? 0 : coverage(rrect_distance(px, py, ihw, ihh, ir));
        // bg * (1 - co) + fill * ci + line * (co - ci): the fill goes over the
        // background first (scaled so the line on top leaves it ci), then the line.
        float l = co - ci;
        uint32_t c = p[col];
        if (has_fill && ci > 0) c = l < 1 ? over(c, fill, (uint32_t)(ci / (1 - l) * 255 + 0.5f)) : c;
        p[col] = over(c, line, (uint32_t)(l * 255 + 0.5f));
      } else if (edge_row || rx < t || rx >= w - t) {
        p[col] = line;
      } else if (has_fill) {
        p[col] = fill;
      }
    }
  }
  touch(x0, y0, x1, y1);
  return JS_UNDEFINED;
}

// fbShadow(x, y, w, h, r, depth, dy, alpha): the soft shadow of the
// rectangle (x, y, w, h) with corners of radius r, cast dy pixels down:
// `alpha` (0-255) of black, fading out over `depth` pixels around it
// (smoothly, like a blur). Pixels the rectangle itself covers, clear of its
// corners, are skipped: the opaque box drawn on top hides them anyway.
jsval jsos_intrinsic_fbShadow(jsval vx, jsval vy, jsval vw, jsval vh, jsval vr, jsval vdepth, jsval vdy, jsval valpha) {
  if (!screen) return JS_UNDEFINED;
  int x = to_coord(vx) - ox, y = to_coord(vy) - oy, w = to_coord(vw), h = to_coord(vh), r = to_coord(vr);
  int depth = to_coord(vdepth), dy = to_coord(vdy);
  uint32_t alpha = jsos_to_uint32(valpha);
  if (alpha > 255) alpha = 255;
  if (w <= 0 || h <= 0 || depth <= 0 || !alpha) return JS_UNDEFINED;
  if (r < 0) r = 0;
  if (r > w / 2) r = w / 2;
  if (r > h / 2) r = h / 2;
  if (dy < 0) dy = 0;
  int x0, y0, x1, y1;
  if (!clip_rect(x - depth, y + dy - depth, w + 2 * depth, h + 2 * depth, &x0, &y0, &x1, &y1)) return JS_UNDEFINED;
  float hw = w * 0.5f, hh = h * 0.5f, cx = x + hw, cy = y + dy + hh, fr = (float)r, span = depth * 1.5f;
  int skip_x0 = x + r, skip_x1 = x + w - r, skip_y0 = y + dy + r, skip_y1 = y + h - r;
  for (int row = y0; row < y1; row++) {
    uint32_t *p = tgt + (size_t)row * tw;
    int skip_row = row >= skip_y0 && row < skip_y1;
    for (int col = x0; col < x1; col++) {
      if (skip_row && col >= skip_x0 && col < skip_x1) {
        col = skip_x1 - 1;
        continue;
      }
      float d = rrect_distance(col + 0.5f - cx, row + 0.5f - cy, hw, hh, fr);
      // 1 from depth/2 inside the edge, 0 from depth outside, smoothstep between
      float s = fclamp01((depth - d) / span);
      uint32_t a = (uint32_t)(s * s * (3 - 2 * s) * alpha + 0.5f);
      if (a) p[col] = mix(p[col], OPAQUE, a, 255);
    }
  }
  touch(x0, y0, x1, y1);
  return JS_UNDEFINED;
}

// ---------------------------------------------------------------- panic

jsval jsos_intrinsic_fbText(jsval vx, jsval vy, jsval vtext, jsval vfg, jsval vbg, jsval vsize, jsval vfont);  // font.c

static jsval cstr(const char *s, size_t n) { return jsos_string_latin1((const uint8_t *)s, (uint32_t)n); }

void jsos_fb_panic(const char *title, const char *details) {
  if (!screen) return;
  target_screen();
  cursor_shown = 0;
  jsos_fb_fill(0, 0, width, height, 0x2a0e18);
  jsos_fb_fill(0, 0, width, 6, 0xf38ba8);
  int x = 48, y = 48;
  size_t n = 0;
  jsos_intrinsic_fbText(js_from_double(x), js_from_double(y), cstr("jsOS stopped", 12), js_from_double(0xf38ba8),
                        JS_UNDEFINED, js_from_double(32), js_from_double(1));
  y += 56;
  while (title[n]) n++;
  jsos_intrinsic_fbText(js_from_double(x), js_from_double(y), cstr(title, n), js_from_double(0xcdd6f4), JS_UNDEFINED,
                        js_from_double(18), js_from_double(0));
  y += 40;
  // The details, four words a line, in monospace.
  for (const char *p = details; *p;) {
    const char *end = p;
    for (int words = 0; *end && words < 4; words++) {
      while (*end && *end != ' ') end++;
      while (*end == ' ') end++;
    }
    jsos_intrinsic_fbText(js_from_double(x), js_from_double(y), cstr(p, (size_t)(end - p)), js_from_double(0xbac2de),
                          JS_UNDEFINED, js_from_double(16), js_from_double(4));
    y += 24;
    p = end;
  }
  y += 16;
  jsos_intrinsic_fbText(js_from_double(x), js_from_double(y), cstr("The machine is halted.", 22), js_from_double(0x9399b2),
                        JS_UNDEFINED, js_from_double(16), js_from_double(0));
  present_rect(0, 0, width, height);
}

// ---------------------------------------------------------------- icons

// Windows 95's icons (kernel/icons/*.ico, as Windows shipped them: 16 colors,
// 16x16 and 32x32), in .rodata. The order is src/fb.ts's ICONS.
#define ICON_FILES(X) \
  X(msdos) X(notepad) X(calculator) X(minesweeper) X(sysmon) X(chip) X(package) X(fonts) X(settings) X(help) \
  X(programs) X(shutdown)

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

// Decoded strikes, premultiplied 0xAARRGGBB: [icon][0] is 16x16, [1] 32x32.
static uint32_t icon_px[ICON_COUNT][2][32 * 32];
static uint8_t icon_state[ICON_COUNT][2];  // 0 not decoded yet, 1 decoded, 2 missing

static uint32_t rd16(const uint8_t *p) { return (uint32_t)p[0] | (uint32_t)p[1] << 8; }
static uint32_t rd32(const uint8_t *p) { return rd16(p) | rd16(p + 2) << 16; }

// Decodes the n x n image of an .ico (a BMP one: an XOR bitmap of 1, 4, 8,
// 24 or 32 bits a pixel, bottom-up, then a 1-bit AND mask, set where it's
// transparent) into out, preferring 16 colors, as Windows 95 would show it.
// 0 if the file has none.
static int icon_decode(const uint8_t *f, size_t size, int n, uint32_t *out) {
  if (size < 6 || rd16(f + 2) != 1) return 0;
  uint32_t count = rd16(f + 4), best = 0, best_off = 0, best_score = 0;
  for (uint32_t i = 0; i < count && 6 + 16 * (i + 1) <= size; i++) {
    const uint8_t *e = f + 6 + 16 * i;
    uint32_t off = rd32(e + 12);
    if (e[0] != n || e[1] != n || off + 40 > size || rd32(f + off) < 40) continue;  // wrong size, or a PNG
    uint32_t bpp = rd16(f + off + 14), score = bpp == 4 ? 100 : bpp <= 8 ? 50 + bpp : bpp;
    if (rd32(f + off + 16) != 0) continue;  // compressed
    if (score > best_score) best_score = score, best = bpp, best_off = off;
  }
  if (!best_score) return 0;
  const uint8_t *h = f + best_off;
  uint32_t bpp = best, colors = rd32(h + 32);
  if (bpp <= 8 && !colors) colors = 1u << bpp;
  if (bpp > 8) colors = 0;
  const uint8_t *pal = h + rd32(h), *xor = pal + colors * 4;
  size_t xstride = ((size_t)n * bpp + 31) / 32 * 4, astride = ((size_t)n + 31) / 32 * 4;
  const uint8_t *and = xor + xstride * n;
  if ((size_t)(and + astride * n - f) > size) return 0;
  int alpha = 0;  // a 32-bit image with an alpha channel ignores the mask
  if (bpp == 32)
    for (int i = 0; i < n * n && !alpha; i++) alpha = xor[(size_t)i * 4 + 3] != 0;
  for (int y = 0; y < n; y++) {
    const uint8_t *xr = xor + xstride * (n - 1 - y), *ar = and + astride * (n - 1 - y);
    for (int x = 0; x < n; x++) {
      uint32_t b, g, r, a = 255;
      if (bpp <= 8) {
        uint32_t idx = (xr[x * bpp / 8] >> (8 - bpp - x * bpp % 8)) & ((1u << bpp) - 1);
        const uint8_t *c = pal + 4 * (idx < colors ? idx : 0);
        b = c[0], g = c[1], r = c[2];
      } else {
        const uint8_t *c = xr + x * (bpp / 8);
        b = c[0], g = c[1], r = c[2];
        if (alpha) a = c[3];
      }
      if (!alpha && (ar[x / 8] >> (7 - x % 8) & 1)) a = 0;
      out[y * n + x] = a << 24 | (r * a / 255) << 16 | (g * a / 255) << 8 | b * a / 255;
    }
  }
  return 1;
}

static const uint32_t *icon_strike(int id, int big) {
  if (icon_state[id][big] == 0) {
    size_t size = (size_t)(icon_files[id].end - icon_files[id].start);
    icon_state[id][big] = icon_decode(icon_files[id].start, size, big ? 32 : 16, icon_px[id][big]) ? 1 : 2;
  }
  return icon_state[id][big] == 1 ? icon_px[id][big] : 0;
}

// fbIcon(id, x, y, size, select): icon `id` centered in the size x size
// square at (x, y): its 32x32 image at 32 pixels and up, else its 16x16 one,
// each scaled up by a whole factor to fit. With `select` (a color), it's
// dithered with that color, as Windows marks a selected icon.
jsval jsos_intrinsic_fbIcon(jsval vid, jsval vx, jsval vy, jsval vsize, jsval vselect) {
  int id = to_coord(vid), size = to_coord(vsize);
  if (!screen || id < 0 || id >= ICON_COUNT || size <= 0) return JS_UNDEFINED;
  int big = size >= 32, n = big ? 32 : 16, k = size / n > 0 ? size / n : 1, side = n * k;
  const uint32_t *px = icon_strike(id, big);
  if (!px) px = icon_strike(id, !big);  // only the other strike: drawn at its size
  if (!px) return JS_UNDEFINED;
  if (icon_state[id][big] != 1) n = big ? 16 : 32, k = 1, side = n;
  int sx = to_coord(vx) - ox + (size - side) / 2, sy = to_coord(vy) - oy + (size - side) / 2, x0, y0, x1, y1;
  if (!clip_rect(sx, sy, side, side, &x0, &y0, &x1, &y1)) return JS_UNDEFINED;
  int sel = vselect != JS_UNDEFINED;
  uint32_t selc = OPAQUE | jsos_to_uint32(vselect);
  for (int row = y0; row < y1; row++) {
    uint32_t *d = tgt + (size_t)row * tw;
    const uint32_t *s = px + (size_t)((row - sy) / k) * n;
    for (int col = x0; col < x1; col++) {
      uint32_t c = s[(col - sx) / k], a = c >> 24;
      if (!a) continue;
      if (sel && ((row + col + ox + oy) & 1)) c = selc, a = 255;
      d[col] = a == 255 ? c : c + scale4(d[col], 255 - a);
    }
  }
  touch(x0, y0, x1, y1);
  return JS_UNDEFINED;
}
