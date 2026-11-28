// Framebuffer (fb.c).
#ifndef JSOS_FB_H
#define JSOS_FB_H

// Sets up the framebuffer Limine provided, if it is one fb.c can drive.
// After heap_init: the back buffer comes from jsos_platform_alloc.
void jsos_fb_init(void);

#endif
