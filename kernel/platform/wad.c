// Doom's shareware IWAD (wads/doom1.wad, v1.9, id Software's: free to
// redistribute unmodified), in .rodata for the Doom app (src/doom).
#include <stdint.h>
#include "../../runtime/src/object.h"

__asm__(".section .rodata.doom_wad,\"a\"\n"
        ".balign 16\n"
        "doom_wad:\n"
        ".incbin \"wads/doom1.wad\"\n"
        "doom_wad_end:\n"
        ".previous\n");
extern const uint8_t doom_wad[] __asm__("doom_wad"), doom_wad_end[] __asm__("doom_wad_end");

// doomWad(): the IWAD as a Uint8Array over its bytes in the kernel image
// (never write them).
jsval jsos_intrinsic_doomWad(void) {
  return jsos_typed_array_external(JSOS_TA_UINT8, (void *)doom_wad, (uint64_t)(doom_wad_end - doom_wad));
}
