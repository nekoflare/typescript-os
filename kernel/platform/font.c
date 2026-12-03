// The fonts' files (fonts/, fonts.h's order) for src/font/, which reads
// them where they lie (metrics, shaping and rasterizing are TypeScript's):
// fontdata.c embeds them in the kernel proper, and its table replaces this
// weak one there. Without it (a test case's kernel) there are no fonts, and
// no text is drawn.
#include <stdint.h>
#include "../../runtime/src/object.h"

#define FACES 40

__attribute__((weak)) const unsigned char *const jsos_font_files[FACES][2];

// fontFile(id): font file `id` as a Uint8Array over its bytes in the kernel
// image (never write them), or undefined (an empty one when the build had
// no such file: Segoe UI's).
jsval jsos_intrinsic_fontFile(jsval vid) {
  double d = js_to_number(vid);
  if (!(d >= 0 && d < FACES)) return JS_UNDEFINED;
  int id = (int)d;
  const unsigned char *start = jsos_font_files[id][0], *end = jsos_font_files[id][1];
  if (!start) return JS_UNDEFINED;
  return jsos_typed_array_external(JSOS_TA_UINT8, (void *)start, (uint64_t)(end - start));
}
