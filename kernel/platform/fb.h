// Framebuffer (fb.c).
#ifndef JSOS_FB_H
#define JSOS_FB_H

#include <stdint.h>

// Sets up the framebuffer Limine provided, if it is one fb.c can drive.
// After heap_init: the back buffer comes from jsos_platform_alloc.
void jsos_fb_init(void);

// For the panic screen's text (font.c): blends `color` (0x00RRGGBB) over the
// w x h coverage mask (one byte per pixel, rows packed, 255 = opaque) with
// its top left corner at (x, y) of the back buffer. Nothing without a
// framebuffer.
void jsos_fb_blend(int x, int y, const uint8_t *mask, int w, int h, uint32_t color);

// Shows a fatal error over everything: a title and details (wrapped at
// spaces), in the background color of a bad day.
void jsos_fb_panic(const char *title, const char *details);

#endif
