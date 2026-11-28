// Framebuffer: the linear framebuffer Limine sets up (limine.conf picks the
// mode), drawn through a back buffer. The jsos_intrinsic_fb* functions are
// kernel internals for the kernel's own TypeScript (kernel/src/fb.ts wraps
// them); drawing goes to the back buffer, and fbPresent copies the rectangle
// touched since the last present to the screen. Text is font.c's, which draws
// through jsos_fb_fill and jsos_fb_blend.
//
// The drawing state belongs to fb.ts, which tells this file about it: what
// drawing goes to (fbTarget: the back buffer, which fbBackBuffer shows to JS
// as a Uint32Array over the same memory, or a surface, an offscreen image fb.ts
// keeps in a Uint32Array) and the clip rectangle (fbClip). fb.ts draws the
// simple primitives itself and reports what it drew on the screen (fbTouch).
// Pixels are 0xAARRGGBB with premultiplied alpha: colors given to the
// primitives are opaque, and blending one at coverage a over a pixel is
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

// The touched rectangle, [x0, x1) x [y0, y1); empty when x0 >= x1. In an
// array so fb.ts can save and restore it (fbDirty).
static int32_t dirty[4];
#define dirty_x0 dirty[0]
#define dirty_y0 dirty[1]
#define dirty_x1 dirty[2]
#define dirty_y1 dirty[3]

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

// fbBackBuffer(): the back buffer as a Uint32Array (width * height pixels,
// row after row), or undefined without a framebuffer.
jsval jsos_intrinsic_fbBackBuffer(void) {
  return screen ? jsos_typed_array_external(JSOS_TA_UINT32, back, (uint64_t)width * height) : JS_UNDEFINED;
}

// fbClip(x0, y0, x1, y1): drawing only touches [x0, x1) x [y0, y1) of the
// target, in its coordinates; fb.ts keeps it inside the target.
jsval jsos_intrinsic_fbClip(jsval vx0, jsval vy0, jsval vx1, jsval vy1) {
  clip_x0 = to_coord(vx0), clip_y0 = to_coord(vy0), clip_x1 = to_coord(vx1), clip_y1 = to_coord(vy1);
  return JS_UNDEFINED;
}

// fbDirty(): the touched rectangle, [x0, y0, x1, y1], as an Int32Array over
// this file's own: fb.ts reads and writes it in place.
jsval jsos_intrinsic_fbDirty(void) { return jsos_typed_array_external(JSOS_TA_INT32, dirty, 4); }

// fbTouch(x0, y0, x1, y1): fb.ts drew in [x0, x1) x [y0, y1) of the back
// buffer, so the next fbPresent copies it.
jsval jsos_intrinsic_fbTouch(jsval vx0, jsval vy0, jsval vx1, jsval vy1) {
  int was = on_screen;
  on_screen = 1;
  touch(to_coord(vx0), to_coord(vy0), to_coord(vx1), to_coord(vy1));
  on_screen = was;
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
// The default is an arrow, antialiased: built once from a polygon (its signed
// distance gives each pixel's coverage), a white fill inside a black outline.
// fbCursorImage replaces it with an image of up to CURSOR_MAX pixels a side:
// premultiplied pixels blend over the screen, and pixels with no alpha but
// some color are XORed onto it (Windows' inverting pixels, as in a crosshair).
#define CURSOR_W 14
#define CURSOR_H 20
#define CURSOR_MAX 32
static uint32_t arrow[CURSOR_H * CURSOR_W];
static uint32_t cursor_px[CURSOR_MAX * CURSOR_MAX];
static int cursor_w, cursor_h, hot_x, hot_y;
// Where the pointer's hot spot is, and the image's top left (x - hot_x, ...).
static int pointer_x, pointer_y, cursor_x, cursor_y, cursor_shown;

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

static void use_arrow(void) {
  for (int i = 0; i < CURSOR_W * CURSOR_H; i++) cursor_px[i] = arrow[i];
  cursor_w = CURSOR_W, cursor_h = CURSOR_H, hot_x = hot_y = 0;
}

static void build_cursor(void) {
  static const float shape[][2] = {
      {0.5f, 0.0f}, {0.5f, 16.2f}, {4.5f, 12.6f}, {7.3f, 18.6f}, {10.3f, 17.3f}, {7.6f, 11.6f}, {12.6f, 11.6f},
  };
  for (int r = 0; r < CURSOR_H; r++) {
    for (int c = 0; c < CURSOR_W; c++) {
      float d = polygon_distance(c + 0.5f, r + 0.5f, shape, 7);
      float outer = coverage(d), inner = coverage(d + 1.1f);  // the outline is 1.1 px wide
      uint32_t a = (uint32_t)(outer * 255 + 0.5f), g = (uint32_t)(inner * 255 + 0.5f);  // g premultiplied
      arrow[r * CURSOR_W + c] = a << 24 | g << 16 | g << 8 | g;
    }
  }
  use_arrow();
}

static int cursor_overlaps(int x0, int y0, int x1, int y1) {
  return cursor_shown && cursor_x < x1 && cursor_x + cursor_w > x0 && cursor_y < y1 && cursor_y + cursor_h > y0;
}

static inline uint32_t scale4(uint32_t c, uint32_t k);
static uint32_t *surface_pixels(jsval px, int w, int h);

static void draw_cursor(void) {
  if (!cursor_shown) return;
  for (int r = 0; r < cursor_h; r++) {
    int y = cursor_y + r;
    if (y < 0 || y >= height) continue;
    volatile uint32_t *row = (volatile uint32_t *)(screen + y * pitch);
    const uint32_t *under = back + (size_t)y * width;
    for (int c = 0; c < cursor_w; c++) {
      int x = cursor_x + c;
      uint32_t p = cursor_px[r * cursor_w + c], a = p >> 24;
      if (x < 0 || x >= width || !p) continue;
      if (!a) row[x] = to_screen(OPAQUE | ((under[x] ^ p) & 0xFFFFFF));
      else row[x] = to_screen(a == 255 ? p : p + scale4(under[x], 255 - a));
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

// ---------------------------------------------------------------- surfaces

static int clip_rect(int x, int y, int w, int h, int *x0, int *y0, int *x1, int *y1);

// The pixels of a surface fb.ts keeps (a Uint32Array of at least w * h).
static uint32_t *surface_pixels(jsval px, int w, int h) {
  if (!jsos_is_typed_array(px) || w < 1 || h < 1 || jsos_ta_length(px) < (uint64_t)w * h) jsos_trap("fb: bad surface");
  return jsos_ta_data(px);
}

// fbTarget(pixels, w, h, x, y): later drawing goes to a w x h surface, as if
// its top left were at (x, y) on the screen, clipped to it. fbTarget(): to
// the back buffer.
jsval jsos_intrinsic_fbTarget(jsval vpx, jsval vw, jsval vh, jsval vx, jsval vy) {
  if (vpx == JS_UNDEFINED) {
    target_screen();
    return JS_UNDEFINED;
  }
  tw = to_coord(vw), th = to_coord(vh);
  tgt = surface_pixels(vpx, tw, th);
  ox = to_coord(vx), oy = to_coord(vy), on_screen = 0;
  clip_x0 = clip_y0 = 0, clip_x1 = tw, clip_y1 = th;
  return JS_UNDEFINED;
}

// Channels of c (premultiplied) scaled by k/255.
static inline uint32_t scale4(uint32_t c, uint32_t k) {
  uint32_t rb = (c & 0x00FF00FF) * k + 0x00800080, ag = (c >> 8 & 0x00FF00FF) * k + 0x00800080;
  rb = ((rb + (rb >> 8 & 0x00FF00FF)) >> 8) & 0x00FF00FF;
  ag = ((ag + (ag >> 8 & 0x00FF00FF)) >> 8) & 0x00FF00FF;
  return ag << 8 | rb;
}

// fbCompose(pixels, w, h, x, y): a w x h surface blended over the target
// (source-over) with its top left at (x, y) on the screen, clipped.
jsval jsos_intrinsic_fbCompose(jsval vpx, jsval vw, jsval vh, jsval vx, jsval vy) {
  int w = to_coord(vw), h = to_coord(vh), x0, y0, x1, y1;
  const uint32_t *src = surface_pixels(vpx, w, h);
  int sx = to_coord(vx) - ox, sy = to_coord(vy) - oy;
  if (!screen || !clip_rect(sx, sy, w, h, &x0, &y0, &x1, &y1)) return JS_UNDEFINED;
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
// 16x16 and 32x32), in .rodata, for fb.ts to decode and draw. The order is
// src/fb.ts's ICONS.
#define ICON_FILES(X) \
  X(msdos) X(notepad) X(calculator) X(minesweeper) X(sysmon) X(chip) X(package) X(fonts) X(settings) X(help) \
  X(programs) X(shutdown) X(paint)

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
