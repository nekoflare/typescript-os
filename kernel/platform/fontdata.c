// The font files (fonts.h), in .rodata, a section each, and the table of
// them font.c's fontFile gives src/font. Linked into the kernel proper
// only (kernel/GNUmakefile's OBJ): test cases' kernels have no fonts.
#include "fonts.h"

#define FONT_FILE(name, file)                          \
  __asm__(".section .rodata.font_" #name ",\"a\"\n"    \
          ".balign 16\n"                               \
          "font_" #name ":\n"                          \
          ".incbin \"fonts/" file "\"\n"               \
          "font_" #name "_end:\n"                      \
          ".previous\n");                              \
  extern const unsigned char font_##name[] __asm__("font_" #name), font_##name##_end[] __asm__("font_" #name "_end");
FONT_FILES(FONT_FILE)

#define FONT_ENTRY(name, file) {font_##name, font_##name##_end},
const unsigned char *const jsos_font_files[][2] = {FONT_FILES(FONT_ENTRY)};
_Static_assert(sizeof jsos_font_files / sizeof jsos_font_files[0] == 40, "font.c's FACES");
