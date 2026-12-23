// The pictures the kernel carries (kernel/images/), in .rodata, for the
// shell to decode in TypeScript (src/image.ts): the ones shown on the
// desktop, then apps' artwork (images/ie/ and images/ie8/: Internet
// Explorer 5.5's own bitmaps, and 8's; images/gpu/: GPUs' badges, for GPUInfo; images/mines/ and
// images/paint/: Windows 7's Minesweeper and Paint; where each is from is in src/image.ts). The order is src/image.ts's IMAGE_FILES, then ART_FILES.
#include <stdint.h>
#include "../runtime/src/object.h"

#define IMAGE_FILES(X)                                                                                 \
  X(czapek, "czapek.png") X(qwinci, "qwinci.jpg") X(catflare, "catflare.gif") X(mintsuki, "mintsuki.webp") \
  X(ie_toolbar_cold, "ie/toolbar-cold.png") X(ie_toolbar_hot, "ie/toolbar-hot.png")                      \
  X(ie_go_cold, "ie/go-cold.png") X(ie_go_hot, "ie/go-hot.png") X(ie_brand, "ie/brand.png")               \
  X(ie_page, "ie/page.png") X(ie_zone_internet, "ie/zone-internet.png") X(ie_about_logo, "ie/about-logo.png") \
  X(ie_flag, "ie/flag.png") X(ie_pagerror, "ie/pagerror.png") X(ie_refresh, "ie/refresh.png")            \
  X(ie_search, "ie/search.png") X(ie_back, "ie/back.png") X(ie_picture, "ie/picture.png") X(ie_broken, "ie/broken.png") \
  X(gpu_intel_iris_xe, "gpu/intel-iris-xe.svg") X(gpu_intel_arc, "gpu/intel-arc.png") X(gpu_intel_arc_2, "gpu/intel-arc-2.png") \
  X(mines_board, "mines/board.png") X(mines_mine, "mines/mine.png") X(mines_clock, "mines/clock.png")    \
  X(mines_trip, "mines/trip.png") X(mines_frame, "mines/frame.png")                    \
  X(paint_small, "paint/small.png") X(paint_large, "paint/large.png") X(paint_button, "paint/button.png")      \
  X(ie8_travel_plate, "ie8/travel-plate.png") X(ie8_travel_enabled, "ie8/travel-enabled.png")            \
  X(ie8_travel_hot, "ie8/travel-hot.png") X(ie8_travel_pressed, "ie8/travel-pressed.png")                \
  X(ie8_travel_disabled, "ie8/travel-disabled.png") X(ie8_address_rest, "ie8/address-rest.png")          \
  X(ie8_address_hot, "ie8/address-hot.png") X(ie8_address_pressed, "ie8/address-pressed.png")            \
  X(ie8_search, "ie8/search.png") X(ie8_busy, "ie8/busy.png") X(ie8_favorites, "ie8/favorites.png") \
  X(ie8_noconnect, "ie8/noconnect.png") X(ie8_info, "ie8/info.png") X(ie8_bullet, "ie8/bullet.png")      \
  X(ie8_more, "ie8/more.png") X(ie8_less, "ie8/less.png") X(ie8_logo, "ie8/logo.png")                    \
  X(ie8_gradient, "ie8/gradient.jpg")

#define IMAGE_FILE(name, file)                \
  __asm__(".section .rodata.image_" #name ",\"a\"\n" \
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
