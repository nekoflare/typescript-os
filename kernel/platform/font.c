// Text on the framebuffer in a TrueType font: DejaVu Sans (fonts/, Bitstream
// Vera license), embedded in the kernel and rasterized by stb_truetype
// (third_party/, public domain). Glyphs are rasterized once per size and
// quarter-pixel horizontal offset, cached, and blended onto the back buffer
// through fb.c. Sizes are in pixels per em, like CSS font-size.
//
// The intrinsics (wrapped by kernel/src/fb.ts):
//   fbText(x, y, text, fg, bg, size)  draws a line of text, top at y
//   fbTextWidth(text, size)           how far fbText would advance
//   fbLineHeight(size)                the font's line height in pixels
#include <stddef.h>
#include <stdint.h>
#include "../../runtime/src/jsmath.h"
#include "../../runtime/src/jsstring.h"
#include "../../runtime/src/platform.h"
#include "../../runtime/src/value.h"
#include "fb.h"

// The font file, in .rodata.
__asm__(
    ".section .rodata\n"
    ".balign 16\n"
    ".globl jsos_font_ttf\n"
    "jsos_font_ttf:\n"
    ".incbin \"fonts/DejaVuSans.ttf\"\n"
    ".previous\n");
extern const unsigned char jsos_font_ttf[];

// stb_truetype's allocations are short-lived (a glyph's outline and edges
// while it is rasterized), so they come from a scratch arena that is
// emptied after each glyph.
static _Alignas(16) unsigned char scratch[256 * 1024];
static size_t scratch_used;

static void *scratch_alloc(size_t n) {
  n = (n + 15) & ~(size_t)15;
  if (n > sizeof scratch - scratch_used) jsos_trap("font: glyph too complex for the scratch arena");
  void *p = scratch + scratch_used;
  scratch_used += n;
  return p;
}

static size_t font_strlen(const char *s) {
  size_t n = 0;
  while (s[n]) n++;
  return n;
}

#define STBTT_STATIC
#define STB_TRUETYPE_IMPLEMENTATION
#define STBTT_ifloor(x) ((int)__builtin_floor(x))
#define STBTT_iceil(x) ((int)__builtin_ceil(x))
#define STBTT_sqrt(x) __builtin_sqrt(x)
#define STBTT_pow(x, y) jsos_pow(x, y)
#define STBTT_fmod(x, y) jsos_fmod(x, y)
#define STBTT_fabs(x) __builtin_fabs(x)
// Only the signed distance field code uses these, which the kernel doesn't.
#define STBTT_cos(x) ((void)(x), jsos_trap("font: cos"), 0.0)
#define STBTT_acos(x) ((void)(x), jsos_trap("font: acos"), 0.0)
#define STBTT_malloc(x, u) ((void)(u), scratch_alloc(x))
#define STBTT_free(x, u) ((void)(x), (void)(u))
#define STBTT_assert(x) ((x) ? (void)0 : jsos_trap("font: stb_truetype assertion failed"))
#define STBTT_strlen(x) font_strlen(x)
void *memcpy(void *restrict dst, const void *restrict src, size_t n);  // libc.c
void *memset(void *dst, int c, size_t n);
#define STBTT_memcpy memcpy
#define STBTT_memset memset
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wunused-function"
#pragma clang diagnostic ignored "-Wunused-parameter"
#pragma clang diagnostic ignored "-Wsign-compare"
#pragma clang diagnostic ignored "-Wimplicit-fallthrough"
#include "third_party/stb_truetype.h"
#pragma clang diagnostic pop

static stbtt_fontinfo font;
static int ready;  // 1 once font is set up, -1 if the file is unusable
static int ascent, descent, line_gap;  // font units

#define DEFAULT_SIZE 16
#define SUBPIXELS 4  // horizontal glyph positions per pixel

static int init(void) {
  if (!ready) {
    ready = stbtt_InitFont(&font, jsos_font_ttf, stbtt_GetFontOffsetForIndex(jsos_font_ttf, 0)) ? 1 : -1;
    if (ready == 1) stbtt_GetFontVMetrics(&font, &ascent, &descent, &line_gap);
  }
  return ready == 1;
}

// ---- Glyph cache ----

typedef struct {
  int glyph;  // 0 marks an empty slot (glyph 0, .notdef, is cached as -1)
  uint16_t size, sub;
  int16_t x, y;  // the bitmap's offset from the pen position on the baseline
  uint16_t w, h;
  uint8_t *bitmap;
} cached;

#define CACHE_SLOTS 4096  // a power of two
static cached cache[CACHE_SLOTS];
static unsigned cache_count;

// Bitmaps live in 256 KiB chunks from jsos_platform_alloc; emptying the
// cache keeps the chunks and starts filling them again.
#define CHUNK_BYTES (256 * 1024)
typedef struct chunk {
  struct chunk *next;
  size_t used;
} chunk;
static chunk *chunks, *current;

static uint8_t *bitmap_alloc(size_t n) {
  if (n > CHUNK_BYTES - sizeof(chunk)) return 0;
  while (!current || n > CHUNK_BYTES - current->used) {
    if (current && current->next) {
      current = current->next;
      current->used = sizeof(chunk);
      continue;
    }
    chunk *c = jsos_platform_alloc(CHUNK_BYTES, 4096);
    if (!c) jsos_trap("out of memory (glyph cache)");
    c->used = sizeof(chunk);
    if (current) current->next = c;
    else chunks = c;
    current = c;
  }
  uint8_t *p = (uint8_t *)current + current->used;
  current->used += n;
  return p;
}

static void cache_clear(void) {
  __builtin_memset(cache, 0, sizeof cache);
  cache_count = 0;
  current = chunks;
  if (current) current->used = sizeof(chunk);
}

static const cached *glyph_bitmap(int glyph, int size, int sub, float scale) {
  int key = glyph ? glyph : -1;
  unsigned h = ((unsigned)key * 2654435761u ^ (unsigned)size * 40503u ^ (unsigned)sub) & (CACHE_SLOTS - 1);
  for (;; h = (h + 1) & (CACHE_SLOTS - 1)) {
    cached *c = &cache[h];
    if (c->glyph == 0) break;
    if (c->glyph == key && c->size == size && c->sub == sub) return c;
  }
  if (cache_count >= CACHE_SLOTS * 3 / 4) {
    cache_clear();
    return glyph_bitmap(glyph, size, sub, scale);
  }
  float shift = (float)sub / SUBPIXELS;
  int x0, y0, x1, y1;
  stbtt_GetGlyphBitmapBoxSubpixel(&font, glyph, scale, scale, shift, 0, &x0, &y0, &x1, &y1);
  int w = x1 - x0, ht = y1 - y0;
  uint8_t *bitmap = 0;
  if (w > 0 && ht > 0 && w < 65536 && ht < 65536) {
    bitmap = bitmap_alloc((size_t)w * ht);
    if (bitmap) {
      stbtt_MakeGlyphBitmapSubpixel(&font, bitmap, w, ht, w, scale, scale, shift, 0, glyph);
      scratch_used = 0;
    }
  }
  if (!bitmap) w = ht = 0;
  cached *c = &cache[h];
  *c = (cached){key, (uint16_t)size, (uint16_t)sub, (int16_t)x0, (int16_t)y0, (uint16_t)w, (uint16_t)ht, bitmap};
  cache_count++;
  return c;
}

// ---- Text ----

static int to_size(jsval v) {
  if (v == JS_UNDEFINED) return DEFAULT_SIZE;
  double d = js_to_number(v);
  if (!(d >= 1)) return DEFAULT_SIZE;
  return d > 512 ? 512 : (int)d;
}

static double to_double(jsval v) {
  double d = js_to_number(v);
  if (d != d) return 0;
  return d < -1e9 ? -1e9 : d > 1e9 ? 1e9 : d;
}

static uint32_t next_code_point(jsval s, uint32_t n, uint32_t *i) {
  uint32_t cp = jsos_string_at(s, (*i)++);
  if (cp >= 0xD800 && cp < 0xDC00 && *i < n) {
    uint32_t lo = jsos_string_at(s, *i);
    if (lo >= 0xDC00 && lo < 0xE000) cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00), (*i)++;
  }
  return cp;
}

// Advances a pen over `s` from x, drawing each glyph with its baseline at
// `baseline` if `draw`. Returns where the pen ends up.
static double run(jsval s, double x, int baseline, int size, int draw, uint32_t color) {
  float scale = stbtt_ScaleForMappingEmToPixels(&font, (float)size);
  uint32_t n = jsos_string_length(s);
  int prev = -1;
  for (uint32_t i = 0; i < n;) {
    int glyph = stbtt_FindGlyphIndex(&font, (int)next_code_point(s, n, &i));
    if (prev >= 0) x += scale * stbtt_GetGlyphKernAdvance(&font, prev, glyph);
    if (draw) {
      double px = __builtin_floor(x);
      int sub = (int)((x - px) * SUBPIXELS);
      const cached *c = glyph_bitmap(glyph, size, sub, scale);
      if (c->bitmap) jsos_fb_blend((int)px + c->x, baseline + c->y, c->bitmap, c->w, c->h, color);
    }
    int advance, bearing;
    stbtt_GetGlyphHMetrics(&font, glyph, &advance, &bearing);
    x += scale * advance;
    prev = glyph;
  }
  return x;
}

static int line_height(int size) {
  float scale = stbtt_ScaleForMappingEmToPixels(&font, (float)size);
  return (int)__builtin_ceil(scale * (ascent - descent + line_gap));
}

// fbText(x, y, text, fg, bg, size): ToString(text) on one line with the top
// of its line box at y (glyphs are clipped by fbClip, not by the line box).
// With bg, the line box behind the text is filled with it first. Returns
// the x where the pen ended up, which can be fractional: passing it on to
// the next fbText keeps the spacing.
jsval jsos_intrinsic_fbText(jsval vx, jsval vy, jsval vtext, jsval vfg, jsval vbg, jsval vsize) {
  double x = to_double(vx);
  int y = (int)to_double(vy);
  jsval s = jsos_to_string(vtext);
  uint32_t fg = jsos_to_uint32(vfg) & 0xFFFFFF;
  int size = to_size(vsize);
  if (!init()) return js_from_double(x);
  float scale = stbtt_ScaleForMappingEmToPixels(&font, (float)size);
  int baseline = y + (int)__builtin_ceil(scale * (ascent + line_gap / 2.0f));
  if (vbg != JS_UNDEFINED) {
    double end = run(s, x, baseline, size, 0, 0);
    int x0 = (int)__builtin_floor(x), x1 = (int)__builtin_ceil(end);
    jsos_fb_fill(x0, y, x1 - x0, line_height(size), jsos_to_uint32(vbg) & 0xFFFFFF);
  }
  return js_from_double(run(s, x, baseline, size, 1, fg));
}

// fbTextWidth(text, size): how far fbText would move the pen.
jsval jsos_intrinsic_fbTextWidth(jsval vtext, jsval vsize) {
  jsval s = jsos_to_string(vtext);
  int size = to_size(vsize);
  if (!init()) return js_from_double(0);
  return js_from_double(run(s, 0, 0, size, 0, 0));
}

// fbLineHeight(size): the height of a line of text, in whole pixels.
jsval jsos_intrinsic_fbLineHeight(jsval vsize) {
  int size = to_size(vsize);
  if (!init()) return js_from_double(size);
  return js_from_double(line_height(size));
}
