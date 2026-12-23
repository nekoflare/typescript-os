// Framebuffer (fb.c).
#ifndef JSOS_FB_H
#define JSOS_FB_H

#include <stdint.h>

// Sets up the framebuffer Limine provided, if it is one fb.c can drive.
// After heap_init: the back buffer comes from jsos_platform_alloc.
void jsos_fb_init(void);

// Shows a fatal error over everything: a title and details (wrapped at
// spaces), in the background color of a bad day.
void jsos_fb_panic(const char *title, const char *details);

// The same for a trap's message, of any length and with line breaks, unless
// jsos_fb_panic has shown what led to it.
void jsos_fb_trap(const char *msg);

// The panic screen's text, rendered at build time (tools/panicfont.mjs,
// in the kernel proper only): each Latin-1 character's coverage (w x h
// bytes from bitmaps + at, its top left x, y from the pen on the baseline)
// and advance in 64ths of a pixel, in font number `font` at `size`, whose
// baseline is `baseline` below a line's top.
typedef struct {
  int8_t x, y;
  uint8_t w, h;
  uint16_t advance;
  uint32_t at;
} jsos_panic_glyph;

typedef struct {
  uint8_t font, size, baseline;
  const jsos_panic_glyph *glyphs;
  const uint8_t *bitmaps;
} jsos_panic_font;

#define JSOS_PANIC_FONTS 4

#endif
