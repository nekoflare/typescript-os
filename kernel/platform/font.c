// Text on the framebuffer in TrueType fonts (fonts/): DejaVu Sans, Sans Mono
// and Serif, each regular, bold, italic and bold italic, with Noto Sans
// Arabic, Hebrew, Devanagari and Thai as fallbacks for what they lack, and
// two pixel fonts: Wine's MS Sans Serif and Fixedsys (LGPL), whose bitmap
// strikes tools/pixelfont.py turns into TrueType outlines made of pixels,
// and Segoe UI (regular, Semibold as its bold, and their italics), which is
// Microsoft's and not in the repository: the Makefile copies it from a
// Windows installation into fonts/windows/, or leaves empty files there, and
// then the family is DejaVu Sans.
// kb_text_shape (third_party/, zlib) splits text into runs by direction,
// script and font and shapes them with the fonts' OpenType rules (joining,
// ligatures, mark placement, reordering, kerning); stb_truetype
// (third_party/, public domain) rasterizes the glyphs. Glyphs are rasterized
// once per size and quarter-pixel horizontal offset, cached, and blended
// onto the back buffer through fb.c. Sizes are in pixels per em, like CSS
// font-size.
//
// A font number is family * 4 + bold + 2 * italic, families being 0 sans,
// 1 monospace, 2 serif, 3 pixel, 4 pixel-mono, 5 segoe. The pixel families draw at
// the size of a strike on whole pixels, so they stay crisp: pixel (MS Sans
// Serif) at 8 point, 11 pixels per em, for sizes 11-16, 10 point, 13, for
// 17-20, 12 point, 16, for 21-26; pixel-mono (Fixedsys, 8x15 cells, a
// console's font) at 12 for sizes 10-20. At other sizes they are DejaVu Sans
// and Sans Mono. The intrinsics (wrapped by kernel/src/fb.ts):
//   fbText(x, y, text, fg, bg, size, font)    draws a line of text, top at y
//   fbTextWidth(text, size, font)             how far fbText would advance
//   fbLineHeight(size, font)                  a line's height in pixels
//   fbTextDirection(text)                     1 if it reads right to left
//   fbTextLine(x, y, width, parts, size, font, rtl)  a line of styled pieces
#include <stddef.h>
#include <stdint.h>
#include "../../runtime/src/jsmath.h"
#include "../../runtime/src/jsstring.h"
#include "../../runtime/src/object.h"
#include "../../runtime/src/platform.h"
#include "../../runtime/src/value.h"
#include "fb.h"
#include "libc.h"

void *memcpy(void *restrict dst, const void *restrict src, size_t n);  // libc.c
void *memset(void *dst, int c, size_t n);

// ---- The font files, in .rodata ----

#define FONT_FILE(name, file)                \
  __asm__(".section .rodata\n"               \
          ".balign 16\n"                     \
          "font_" #name ":\n"                \
          ".incbin \"fonts/" file "\"\n"     \
          "font_" #name "_end:\n"            \
          ".previous\n");                    \
  extern const unsigned char font_##name[] __asm__("font_" #name), \
      font_##name##_end[] __asm__("font_" #name "_end");

FONT_FILE(sans, "DejaVuSans.ttf")
FONT_FILE(sans_b, "DejaVuSans-Bold.ttf")
FONT_FILE(sans_i, "DejaVuSans-Oblique.ttf")
FONT_FILE(sans_bi, "DejaVuSans-BoldOblique.ttf")
FONT_FILE(mono, "DejaVuSansMono.ttf")
FONT_FILE(mono_b, "DejaVuSansMono-Bold.ttf")
FONT_FILE(mono_i, "DejaVuSansMono-Oblique.ttf")
FONT_FILE(mono_bi, "DejaVuSansMono-BoldOblique.ttf")
FONT_FILE(serif, "DejaVuSerif.ttf")
FONT_FILE(serif_b, "DejaVuSerif-Bold.ttf")
FONT_FILE(serif_i, "DejaVuSerif-Italic.ttf")
FONT_FILE(serif_bi, "DejaVuSerif-BoldItalic.ttf")
FONT_FILE(arabic, "NotoSansArabic-Regular.ttf")
FONT_FILE(arabic_b, "NotoSansArabic-Bold.ttf")
FONT_FILE(hebrew, "NotoSansHebrew-Regular.ttf")
FONT_FILE(hebrew_b, "NotoSansHebrew-Bold.ttf")
FONT_FILE(devanagari, "NotoSansDevanagari-Regular.ttf")
FONT_FILE(devanagari_b, "NotoSansDevanagari-Bold.ttf")
FONT_FILE(thai, "NotoSansThai-Regular.ttf")
FONT_FILE(thai_b, "NotoSansThai-Bold.ttf")
FONT_FILE(px8, "SansSerif8-Regular.ttf")
FONT_FILE(px8_b, "SansSerif8-Bold.ttf")
FONT_FILE(px8_i, "SansSerif8-Italic.ttf")
FONT_FILE(px8_bi, "SansSerif8-BoldItalic.ttf")
FONT_FILE(px10, "SansSerif10-Regular.ttf")
FONT_FILE(px10_b, "SansSerif10-Bold.ttf")
FONT_FILE(px10_i, "SansSerif10-Italic.ttf")
FONT_FILE(px10_bi, "SansSerif10-BoldItalic.ttf")
FONT_FILE(px12, "SansSerif12-Regular.ttf")
FONT_FILE(px12_b, "SansSerif12-Bold.ttf")
FONT_FILE(px12_i, "SansSerif12-Italic.ttf")
FONT_FILE(px12_bi, "SansSerif12-BoldItalic.ttf")
FONT_FILE(pxm, "Fixedsys-Regular.ttf")
FONT_FILE(pxm_b, "Fixedsys-Bold.ttf")
FONT_FILE(pxm_i, "Fixedsys-Italic.ttf")
FONT_FILE(pxm_bi, "Fixedsys-BoldItalic.ttf")
FONT_FILE(segoe, "windows/segoeui.ttf")
FONT_FILE(segoe_b, "windows/seguisb.ttf")
FONT_FILE(segoe_i, "windows/segoeuii.ttf")
FONT_FILE(segoe_bi, "windows/seguisbi.ttf")

#define FONTS 24  // the styles font numbers name: 6 families x 4
#define PIXEL_FONT 12  // the pixel families' font numbers start here...
#define SEGOE_FONT 20  // ...and end where Segoe UI's start
// Fallback faces, regular then bold: Arabic, Hebrew, Devanagari, Thai.
#define FALLBACK_FIRST 12
#define FALLBACK_SCRIPTS 4
// The pixel families' faces, a strike's 4 styles at a time: MS Sans Serif's
// 3 strikes, then Fixedsys's.
#define PIXEL_FIRST 20
#define SEGOE_FIRST 36  // Segoe UI's 4 faces
#define FACES 40

static const unsigned char *const face_data[FACES][2] = {
#define F(n) {font_##n, font_##n##_end}
    F(sans),   F(sans_b),   F(sans_i),   F(sans_bi),  F(mono),       F(mono_b),       F(mono_i),
    F(mono_bi), F(serif),   F(serif_b),  F(serif_i),  F(serif_bi),   F(arabic),       F(arabic_b),
    F(hebrew), F(hebrew_b), F(devanagari), F(devanagari_b), F(thai), F(thai_b),
    F(px8),    F(px8_b),    F(px8_i),    F(px8_bi),   F(px10),       F(px10_b),       F(px10_i),
    F(px10_bi), F(px12),    F(px12_b),   F(px12_i),   F(px12_bi),   F(pxm),          F(pxm_b),
    F(pxm_i),  F(pxm_bi),   F(segoe),    F(segoe_b),  F(segoe_i),    F(segoe_bi),
#undef F
};

// ---- Memory ----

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

// A growable array of T, on the heap (libc.c).
static void *grow(void *p, size_t *cap, size_t want, size_t elem) {
  if (want <= *cap) return p;
  size_t n = *cap ? *cap : 64;
  while (n < want) n *= 2;
  void *q = malloc(n * elem);
  if (!q) jsos_trap("out of memory (text)");
  if (p) memcpy(q, p, *cap * elem);
  free(p);
  *cap = n;
  return q;
}

// ---- The libraries ----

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
#define STBTT_memcpy memcpy
#define STBTT_memset memset

#define KB_TEXT_SHAPE_IMPLEMENTATION
#define KB_TEXT_SHAPE_STATIC
#define KB_TEXT_SHAPE_NO_CRT
#define KBTS_MEMCPY memcpy
#define KBTS_MEMSET memset

#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wunused-function"
#pragma clang diagnostic ignored "-Wunused-parameter"
#pragma clang diagnostic ignored "-Wunused-variable"
#pragma clang diagnostic ignored "-Wsign-compare"
#pragma clang diagnostic ignored "-Wimplicit-fallthrough"
#include "third_party/stb_truetype.h"
#include "third_party/kb_text_shape.h"
#pragma clang diagnostic pop

static void kb_allocator(void *data, kbts_allocator_op *op) {
  (void)data;
  if (op->Kind == KBTS_ALLOCATOR_OP_KIND_ALLOCATE) op->Allocate.Pointer = malloc(op->Allocate.Size);
  else free(op->Free.Pointer);
}

// ---- Faces ----

typedef struct {
  int loaded;  // 1 once set up, -1 if the file is unusable
  stbtt_fontinfo info;
  kbts_font kb;
  float em;  // pixels per font unit at 1 pixel per em
  int ascent, descent, line_gap;  // font units
} face;

static face faces[FACES];

static face *get_face(int i) {
  face *f = &faces[i];
  if (!f->loaded) {
    const unsigned char *data = face_data[i][0];
    int size = (int)(face_data[i][1] - data);
    f->loaded = -1;
    if (size >= 12 && stbtt_InitFont(&f->info, data, stbtt_GetFontOffsetForIndex(data, 0))) {
      f->kb = kbts_FontFromMemory((void *)data, size, 0, kb_allocator, 0);
      if (kbts_FontIsValid(&f->kb)) {
        f->kb.UserData = f;
        f->em = stbtt_ScaleForMappingEmToPixels(&f->info, 1);
        stbtt_GetFontVMetrics(&f->info, &f->ascent, &f->descent, &f->line_gap);
        f->loaded = 1;
      }
    }
  }
  return f->loaded == 1 ? f : 0;
}

static int is_pixel(int fi) { return fi >= PIXEL_FIRST && fi < SEGOE_FIRST; }

// The pixel strikes, in face order: the sizes each draws, and its em.
static const struct { uint8_t lo, hi, em; } strikes[] = {{11, 16, 11}, {17, 20, 13}, {21, 26, 16}, {10, 20, 12}};
static const int family_strikes[] = {0, 3, 4};  // pixel, pixel-mono: strikes[from, to)

// The DejaVu font number that stands in for a pixel family's font: Sans
// for pixel, Sans Mono for pixel-mono.
static int dejavu_for(int font) { return (font >= PIXEL_FONT + 4 ? 4 : 0) + (font & 3); }

// The face that draws `font` at `size`, and in *drawn the size to draw it
// at: a pixel family's strike for the size, or DejaVu at other sizes.
static int face_for(int font, int size, int *drawn) {
  *drawn = size;
  if (font < PIXEL_FONT) return font;
  if (font >= SEGOE_FONT) return get_face(SEGOE_FIRST + (font & 3)) ? SEGOE_FIRST + (font & 3) : (font & 3);
  int fam = font / 4 - 3;
  for (int s = family_strikes[fam]; s < family_strikes[fam + 1]; s++) {
    if (size < strikes[s].lo || size > strikes[s].hi) continue;
    int fi = PIXEL_FIRST + 4 * s + (font & 3);
    if (!get_face(fi)) break;
    *drawn = strikes[s].em;
    return fi;
  }
  return dejavu_for(font);
}

// One shaping context per face text is set in, its font stack (highest
// priority on top): the Noto fallbacks of its weight, DejaVu Sans of its
// style if the face isn't, DejaVu Sans Mono under Fixedsys, and the face
// itself.
static kbts_shape_context *contexts[FACES];

static kbts_shape_context *get_context(int fi) {
  if (contexts[fi]) return contexts[fi];
  kbts_shape_context *c = kbts_CreateShapeContext(kb_allocator, 0);
  if (!c) jsos_trap("out of memory (text shaping)");
  int bold = fi & 1;
  for (int s = FALLBACK_SCRIPTS - 1; s >= 0; s--) {
    face *f = get_face(FALLBACK_FIRST + 2 * s + bold);
    if (f) kbts_ShapePushFont(c, &f->kb);
  }
  face *f = get_face(fi & 3);
  if (fi >= 4 && f) kbts_ShapePushFont(c, &f->kb);
  f = get_face(4 + (fi & 3));
  if (fi >= PIXEL_FIRST + 12 && fi < SEGOE_FIRST && f) kbts_ShapePushFont(c, &f->kb);
  f = get_face(fi);
  if (f) kbts_ShapePushFont(c, &f->kb);
  return contexts[fi] = c;
}

// ---- Glyph cache ----

typedef struct {
  uint32_t key;  // (face << 16 | glyph) + 1; 0 marks an empty slot
  uint16_t size, sub;
  int16_t x, y;  // the bitmap's offset from the pen position on the baseline
  uint16_t w, h;
  uint8_t *bitmap;
} cached;

#define SUBPIXELS 4  // horizontal glyph positions per pixel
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

// Windows draws text darker than its coverage (its gamma and contrast
// settings): Segoe UI's coverage goes through a 0.6 gamma, which matched a
// Windows 11 title bar's text best (stb_truetype doesn't hint, which is most
// of the difference left).
static void segoe_contrast(uint8_t *p, size_t n) {
  static uint8_t lut[256];
  static int ready;
  if (!ready) {
    for (int i = 0; i < 256; i++) lut[i] = (uint8_t)(jsos_pow(i / 255.0, 0.6) * 255 + 0.5);
    ready = 1;
  }
  for (size_t i = 0; i < n; i++) p[i] = lut[p[i]];
}

static const cached *glyph_bitmap(int fi, int glyph, int size, int sub) {
  uint32_t key = ((uint32_t)fi << 16 | (uint32_t)glyph) + 1;
  unsigned h = (key * 2654435761u ^ (unsigned)size * 40503u ^ (unsigned)sub) & (CACHE_SLOTS - 1);
  for (;; h = (h + 1) & (CACHE_SLOTS - 1)) {
    cached *c = &cache[h];
    if (c->key == 0) break;
    if (c->key == key && c->size == size && c->sub == sub) return c;
  }
  if (cache_count >= CACHE_SLOTS * 3 / 4) {
    cache_clear();
    return glyph_bitmap(fi, glyph, size, sub);
  }
  face *f = &faces[fi];
  float scale = f->em * size, shift = (float)sub / SUBPIXELS;
  int x0, y0, x1, y1;
  stbtt_GetGlyphBitmapBoxSubpixel(&f->info, glyph, scale, scale, shift, 0, &x0, &y0, &x1, &y1);
  int w = x1 - x0, ht = y1 - y0;
  uint8_t *bitmap = 0;
  if (w > 0 && ht > 0 && w < 65536 && ht < 65536) {
    bitmap = bitmap_alloc((size_t)w * ht);
    if (bitmap) {
      stbtt_MakeGlyphBitmapSubpixel(&f->info, bitmap, w, ht, w, scale, scale, shift, 0, glyph);
      scratch_used = 0;
      if (fi >= SEGOE_FIRST) segoe_contrast(bitmap, (size_t)w * ht);
    }
  }
  if (!bitmap) w = ht = 0;
  cached *c = &cache[h];
  *c = (cached){key, (uint16_t)size, (uint16_t)sub, (int16_t)x0, (int16_t)y0, (uint16_t)w, (uint16_t)ht, bitmap};
  cache_count++;
  return c;
}

// ---- Shaping ----

// A piece of a line in one style.
typedef struct {
  jsval text;  // a string
  uint32_t fg, bg;
  int has_bg;
  int face, size;  // from face_for: what it is set in, at what size
} part;

// A shaped glyph: `x` is its pen position from the start of the line, `dx`
// and `dy` (up) its offset from the pen.
typedef struct {
  uint16_t glyph, size;
  uint8_t face;
  uint32_t part;
  float x, dx, dy, advance;
} placed;

typedef struct {
  uint32_t start, count;
  int level;  // bidi embedding level: even left to right, odd right to left
} run_t;

static part *parts;
static size_t parts_cap;
static placed *glyphs;
static size_t glyphs_cap, glyph_count;
static run_t *runs, *ordered;
static size_t runs_cap, ordered_cap, run_count;

static int next_code_point(jsval s, uint32_t n, uint32_t *i) {
  uint32_t cp = jsos_string_at(s, (*i)++);
  if (cp >= 0xD800 && cp < 0xDC00 && *i < n) {
    uint32_t lo = jsos_string_at(s, *i);
    if (lo >= 0xDC00 && lo < 0xE000) cp = 0x10000 + ((cp - 0xD800) << 10) + (lo - 0xDC00), (*i)++;
  }
  return (int)cp;
}

// Whether the first strongly directional character in the parts reads
// right to left (the Unicode bidi algorithm's paragraph direction).
static kbts_break_state break_state;

static int first_strong_rtl(const part *ps, size_t n) {
  kbts_BreakBegin(&break_state, KBTS_DIRECTION_DONT_KNOW, KBTS_JAPANESE_LINE_BREAK_STYLE_NORMAL, 0);
  kbts_break b;
  int dir = 0;
  for (size_t p = 0; p < n && !dir; p++) {
    jsval s = ps[p].text;
    uint32_t len = jsos_string_length(s);
    for (uint32_t i = 0; i < len && !dir;) {
      kbts_BreakAddCodepoint(&break_state, next_code_point(s, len, &i), 1, 0);
      while (kbts_Break(&break_state, &b))
        if (!dir && (b.Flags & KBTS_BREAK_FLAG_PARAGRAPH_DIRECTION) && b.ParagraphDirection) dir = b.ParagraphDirection;
    }
  }
  if (!dir) {
    kbts_BreakEnd(&break_state);
    while (kbts_Break(&break_state, &b))
      if (!dir && (b.Flags & KBTS_BREAK_FLAG_PARAGRAPH_DIRECTION) && b.ParagraphDirection) dir = b.ParagraphDirection;
  }
  return dir == KBTS_DIRECTION_RTL;
}

// Shapes ps[0..n) into glyphs[], laid out in visual order. Pieces in a row
// with the same face and size are shaped together, so text joins across
// them. Returns the line's width.
static double shape(const part *ps, size_t n, int rtl) {
  glyph_count = run_count = 0;
  for (size_t p = 0; p < n;) {
    int fi = ps[p].face, size = ps[p].size;
    kbts_shape_context *c = get_context(fi);
    kbts_ShapeBegin(c, rtl ? KBTS_DIRECTION_RTL : KBTS_DIRECTION_LTR, KBTS_LANGUAGE_DONT_KNOW);
    for (; p < n && ps[p].face == fi && ps[p].size == size; p++) {
      jsval s = ps[p].text;
      uint32_t len = jsos_string_length(s);
      for (uint32_t i = 0; i < len;) kbts_ShapeCodepointWithUserId(c, next_code_point(s, len, &i), (int)p);
    }
    kbts_ShapeEnd(c);
    kbts_run run;
    while (kbts_ShapeRun(c, &run)) {
      face *f = run.Font ? run.Font->UserData : 0;
      if (!f) continue;
      float scale = f->em * size;
      uint32_t start = (uint32_t)glyph_count;
      kbts_glyph *g;
      while (kbts_GlyphIteratorNext(&run.Glyphs, &g)) {
        kbts_shape_codepoint sc;
        uint32_t owner = 0;
        if (kbts_ShapeGetShapeCodepoint(c, g->UserIdOrCodepointIndex, &sc)) owner = (uint32_t)sc.UserId;
        glyphs = grow(glyphs, &glyphs_cap, glyph_count + 1, sizeof *glyphs);
        glyphs[glyph_count++] = (placed){g->Id, (uint16_t)size, (uint8_t)(f - faces), owner, 0, scale * g->OffsetX,
                                         scale * g->OffsetY, scale * g->AdvanceX};
      }
      if (glyph_count == start) continue;
      int r = run.Direction == KBTS_DIRECTION_RTL;
      runs = grow(runs, &runs_cap, run_count + 1, sizeof *runs);
      runs[run_count++] = (run_t){start, (uint32_t)glyph_count - start, rtl ? (r ? 1 : 2) : (r ? 1 : 0)};
    }
    if (kbts_ShapeError(c)) jsos_trap("font: text shaping failed (out of memory?)");
  }
  // Runs come in logical order; reverse each stretch at level >= k, for k
  // from the highest level down to 1 (rule L2 of the bidi algorithm).
  ordered = grow(ordered, &ordered_cap, run_count, sizeof *ordered);
  int top = 0;
  for (size_t i = 0; i < run_count; i++) {
    ordered[i] = runs[i];
    if (runs[i].level > top) top = runs[i].level;
  }
  for (int k = top; k >= 1; k--) {
    for (size_t i = 0; i < run_count;) {
      if (ordered[i].level < k) {
        i++;
        continue;
      }
      size_t j = i;
      while (j < run_count && ordered[j].level >= k) j++;
      for (size_t a = i, b = j - 1; a < b; a++, b--) {
        run_t t = ordered[a];
        ordered[a] = ordered[b];
        ordered[b] = t;
      }
      i = j;
    }
  }
  double x = 0;
  for (size_t r = 0; r < run_count; r++)
    for (uint32_t i = 0; i < ordered[r].count; i++) {
      placed *g = &glyphs[ordered[r].start + i];
      g->x = (float)x;
      x += g->advance;
    }
  return x;
}

// The baseline and height of a line in `font` at `size`.
static int baseline_of(int font, int size) {
  face *f = get_face(face_for(font, size, &size));
  return (int)__builtin_ceil(f->em * size * (f->ascent + f->line_gap / 2.0f));
}

static int line_height(int font, int size) {
  face *f = get_face(face_for(font, size, &size));
  return (int)__builtin_ceil(f->em * size * (f->ascent - f->descent + f->line_gap));
}

// Draws the shaped line with its start at x and top at y, the line box being
// in `font` (backgrounds fill it, glyphs sit on its baseline).
static void draw(double x, int y, int font, int size) {
  int lh = line_height(font, size), baseline = y + baseline_of(font, size);
  for (size_t i = 0; i < glyph_count; i++) {
    const placed *g = &glyphs[i];
    const part *p = &parts[g->part];
    if (!p->has_bg || g->advance <= 0) continue;
    int x0 = (int)__builtin_floor(x + g->x), x1 = (int)__builtin_ceil(x + g->x + g->advance);
    jsos_fb_fill(x0, y, x1 - x0, lh, p->bg);
  }
  for (size_t i = 0; i < glyph_count; i++) {
    const placed *g = &glyphs[i];
    double gx = x + g->x + g->dx;
    if (is_pixel(g->face)) gx = __builtin_floor(gx + 0.5);  // on whole pixels, as drawn
    double px = __builtin_floor(gx);
    int sub = (int)((gx - px) * SUBPIXELS);
    const cached *c = glyph_bitmap(g->face, g->glyph, g->size, sub);
    if (c->bitmap) {
      int gy = baseline - (int)__builtin_floor(g->dy + 0.5f);
      jsos_fb_blend((int)px + c->x, gy + c->y, c->bitmap, c->w, c->h, parts[g->part].fg);
    }
  }
}

// ---- Arguments ----

#define DEFAULT_SIZE 16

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

// A font number that has a usable face; 0 (sans) otherwise. (The pixel and
// Segoe UI families' faces are checked by face_for, which falls back.)
static int to_font(jsval v) {
  if (v == JS_UNDEFINED) return 0;
  double d = js_to_number(v);
  int font = d >= 0 && d < FONTS ? (int)d : 0;
  return get_face(font >= PIXEL_FONT ? (font >= SEGOE_FONT ? font & 3 : dejavu_for(font)) : font) ? font : 0;
}

static part make_part(jsval text, uint32_t fg, jsval bg, int font, int size) {
  part p = {text, fg & 0xFFFFFF, jsos_to_uint32(bg) & 0xFFFFFF, bg != JS_UNDEFINED, 0, 0};
  p.face = face_for(font, size, &p.size);
  return p;
}

static int one_part(jsval text, jsval fg, jsval bg, int font, int size) {
  parts = grow(parts, &parts_cap, 1, sizeof *parts);
  parts[0] = make_part(jsos_to_string(text), jsos_to_uint32(fg), bg, font, size);
  return get_face(0) != 0;
}

// ---- Intrinsics ----

// fbText(x, y, text, fg, bg, size, font): ToString(text) on one line with
// the top of its line box at y (glyphs are clipped by fbClip, not by the
// line box), in visual order from x on. With bg, the line box behind the
// text is filled with it first. Returns the x where the pen ended up, which
// can be fractional: passing it on to the next fbText keeps the spacing.
jsval jsos_intrinsic_fbText(jsval vx, jsval vy, jsval vtext, jsval vfg, jsval vbg, jsval vsize, jsval vfont) {
  double x = to_double(vx);
  int y = (int)to_double(vy), size = to_size(vsize), font = to_font(vfont);
  if (!one_part(vtext, vfg, vbg, font, size)) return js_from_double(x);
  double w = shape(parts, 1, first_strong_rtl(parts, 1));
  draw(x, y, font, size);
  return js_from_double(x + w);
}

// fbTextWidth(text, size, font): how far fbText would move the pen.
jsval jsos_intrinsic_fbTextWidth(jsval vtext, jsval vsize, jsval vfont) {
  int size = to_size(vsize), font = to_font(vfont);
  if (!one_part(vtext, JS_UNDEFINED, JS_UNDEFINED, font, size)) return js_from_double(0);
  return js_from_double(shape(parts, 1, first_strong_rtl(parts, 1)));
}

// fbLineHeight(size, font): the height of a line of text, in whole pixels.
jsval jsos_intrinsic_fbLineHeight(jsval vsize, jsval vfont) {
  int size = to_size(vsize), font = to_font(vfont);
  if (!get_face(font & 3)) return js_from_double(size);
  return js_from_double(line_height(font, size));
}

// fbTextDirection(text): 1 if ToString(text) is a right-to-left paragraph
// (its first strongly directional character is), else 0.
jsval jsos_intrinsic_fbTextDirection(jsval vtext) {
  if (!one_part(vtext, JS_UNDEFINED, JS_UNDEFINED, 0, DEFAULT_SIZE)) return js_from_double(0);
  return js_from_double(first_strong_rtl(parts, 1));
}

// fbTextLine(x, y, width, parts, size, font, rtl): a line of a paragraph, top at y
// and `width` wide, from pieces in different styles. `parts` is a flat array
// [text, fg, bg, font, text, fg, bg, font, ...] (bg undefined for none) in
// logical order; they are shaped and put in visual order by the bidi
// algorithm with the paragraph direction `rtl` (undefined: from the line
// itself). A right-to-left line is aligned to the right edge. The line box
// is that of `font`.
jsval jsos_intrinsic_fbTextLine(jsval vx, jsval vy, jsval vwidth, jsval vparts, jsval vsize, jsval vfont,
                                jsval vrtl) {
  double x = to_double(vx), width = to_double(vwidth);
  int y = (int)to_double(vy), size = to_size(vsize), font = to_font(vfont);
  if (!get_face(0) || !js_is_object(vparts) || jsos_class(vparts) != JSOS_CLASS_ARRAY) return JS_UNDEFINED;
  size_t n = jsos_array_length_raw(vparts) / 4;
  parts = grow(parts, &parts_cap, n ? n : 1, sizeof *parts);
  size_t k = 0;
  for (size_t i = 0; i < n; i++) {
    jsval t = jsos_array_at_raw(vparts, 4 * i);
    if (!js_is_string(t)) continue;  // converting could run code
    jsval bg = jsos_array_at_raw(vparts, 4 * i + 2);
    parts[k++] = make_part(t, jsos_to_uint32(jsos_array_at_raw(vparts, 4 * i + 1)), bg,
                           to_font(jsos_array_at_raw(vparts, 4 * i + 3)), size);
  }
  if (!k) return JS_UNDEFINED;
  int rtl = vrtl == JS_UNDEFINED ? first_strong_rtl(parts, k) : jsos_truthy(vrtl);
  double w = shape(parts, k, rtl);
  if (rtl && w < width) x += width - w;
  draw(x, y, font, size);
  return JS_UNDEFINED;
}
