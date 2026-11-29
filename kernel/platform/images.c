// The pictures the kernel carries (kernel/images/), in .rodata, for the
// shell to decode in TypeScript (src/image.ts) and show on the desktop.
// The order is src/image.ts's IMAGE_FILES.
#include <stdint.h>
#include "../../runtime/src/object.h"

#define IMAGE_FILES(X) X(czapek, "czapek.png") X(qwinci, "qwinci.jpg") X(catflare, "catflare.gif") X(mintsuki, "mintsuki.webp")

#define IMAGE_FILE(name, file)                \
  __asm__(".section .rodata\n"                \
          ".balign 16\n"                      \
          "image_" #name ":\n"                \
          ".incbin \"images/" file "\"\n"     \
          "image_" #name "_end:\n"            \
          ".previous\n");                     \
  extern const uint8_t image_##name[] __asm__("image_" #name), image_##name##_end[] __asm__("image_" #name "_end");
IMAGE_FILES(IMAGE_FILE)

#define IMAGE_ENTRY(name, file) {image_##name, image_##name##_end},
static const struct {
  const uint8_t *start, *end;
} image_files[] = {IMAGE_FILES(IMAGE_ENTRY)};
#define IMAGE_COUNT ((int64_t)(sizeof image_files / sizeof image_files[0]))

// imageFile(id): image file `id` (in IMAGE_FILES order) as a Uint8Array over
// its bytes in the kernel image (never write them), or undefined.
jsval jsos_intrinsic_imageFile(jsval vid) {
  double d = js_to_number(vid);
  if (!(d >= 0 && d < IMAGE_COUNT)) return JS_UNDEFINED;
  int id = (int)d;
  return jsos_typed_array_external(JSOS_TA_UINT8, (void *)image_files[id].start,
                                   (uint64_t)(image_files[id].end - image_files[id].start));
}
