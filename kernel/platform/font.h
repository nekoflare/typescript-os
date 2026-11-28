// The kernel's bitmap font (font.c, generated from Spleen 8x16 by
// tools/bdf2c.py): fixed 8x16 cells, one byte per row, bit 7 leftmost.
#ifndef JSOS_FONT_H
#define JSOS_FONT_H

#include <stdint.h>

#define JSOS_FONT_WIDTH 8
#define JSOS_FONT_HEIGHT 16

extern const unsigned jsos_font_count;
extern const uint16_t jsos_font_codepoints[];  // sorted
extern const uint8_t jsos_font_glyphs[][JSOS_FONT_HEIGHT];

#endif
