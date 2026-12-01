// The system's sounds (kernel/sounds/: Windows 98's), in .rodata, for
// src/aud/sounds.ts to read as WAV files and play. The order is
// src/aud/sounds.ts's SOUND_FILES.
#include <stdint.h>
#include "../../runtime/src/object.h"

#define SOUND_FILES(X) X(ding) X(chord) X(chimes) X(notify) X(tada) X(recycle) X(startup)

#define SOUND_FILE(name)                     \
  __asm__(".section .rodata.sound_" #name ",\"a\"\n" \
          ".balign 16\n"                     \
          "sound_" #name ":\n"               \
          ".incbin \"sounds/" #name ".wav\"\n" \
          "sound_" #name "_end:\n"           \
          ".previous\n");                    \
  extern const uint8_t sound_##name[] __asm__("sound_" #name), sound_##name##_end[] __asm__("sound_" #name "_end");
SOUND_FILES(SOUND_FILE)

#define SOUND_ENTRY(name) {sound_##name, sound_##name##_end},
static const struct {
  const uint8_t *start, *end;
} sound_files[] = {SOUND_FILES(SOUND_ENTRY)};
#define SOUND_COUNT ((int64_t)(sizeof sound_files / sizeof sound_files[0]))

// soundFile(id): sound file `id` (in SOUND_FILES order) as a Uint8Array over
// its bytes in the kernel image (never write them), or undefined.
jsval jsos_intrinsic_soundFile(jsval vid) {
  double d = js_to_number(vid);
  if (!(d >= 0 && d < SOUND_COUNT)) return JS_UNDEFINED;
  int id = (int)d;
  return jsos_typed_array_external(JSOS_TA_UINT8, (void *)sound_files[id].start,
                                   (uint64_t)(sound_files[id].end - sound_files[id].start));
}
