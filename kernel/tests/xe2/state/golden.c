/*
 * What Mesa's own functions make of the states and layouts that
 * src/gfx/xe2/state/ makes by itself: isl's surfaces, depth buffers and null
 * surfaces, where texels are in tiles, blorp's copies by the blitter, the
 * URB's division, and commands packed by what genxml's own generator made. No
 * device is opened: the chip is known by its PCI ID.
 *
 *   golden < CASES
 *
 * golden.mjs builds it and says what cases are; one line in, one line out: hex
 * words, after what isl laid out.
 */
#include <inttypes.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define GFX_VERx10 200
#include "blorp/blorp_genX_exec_brw.h"
#include "common/intel_l3_config.h"
#include "compiler/shader_enums.h"
#include "dev/intel_device_info.h"
#include "isl/isl.h"

/* What blorp asks its driver for: where its commands go, and addresses. */
static uint32_t emitted[64];
static unsigned n_emitted;
static void *
blorp_emit_dwords(struct blorp_batch *batch, unsigned n)
{
   n_emitted += n;
   return emitted + n_emitted - n;
}
static uint64_t
blorp_emit_reloc(struct blorp_batch *batch, void *location,
                 struct blorp_address address, uint32_t delta)
{
   return address.offset + delta;
}

/* By a number of ours: any (isl chooses), linear, tiles of 4 KiB, of 64. */
static const isl_tiling_flags_t tilings[] = {
   ISL_TILING_ANY_MASK, ISL_TILING_LINEAR_BIT, ISL_TILING_4_BIT,
   ISL_TILING_64_XE2_BIT,
};

/* A texture that's also drawn to, or a depth buffer. Linear ones' rows are a
 * multiple of 64 bytes. False: there's none like that.
 */
static bool
surface(const struct isl_device *dev, struct isl_surf *surf, unsigned format,
        unsigned width, unsigned height, unsigned samples, unsigned tiling,
        bool depth)
{
   const struct isl_surf_init_info info = {
      .dim = ISL_SURF_DIM_2D,
      .format = format,
      .width = width,
      .height = height,
      .depth = 1,
      .levels = 1,
      .array_len = 1,
      .samples = samples,
      .row_pitch_B = tiling == 1
         ? align(width * isl_format_get_layout(format)->bpb / 8, 64) : 0,
      .usage = ISL_SURF_USAGE_DISABLE_AUX_BIT |
               (depth ? ISL_SURF_USAGE_DEPTH_BIT
                      : ISL_SURF_USAGE_TEXTURE_BIT |
                        ISL_SURF_USAGE_RENDER_TARGET_BIT),
      .tiling_flags = tilings[tiling],
   };
   return isl_surf_init_s(dev, surf, &info);
}

/* Where the byte is that's x bytes and y rows from a tiled picture's first. */
static uint64_t
place(const struct isl_surf *surf, const struct isl_tile_info *tile,
      uint32_t x, uint32_t y)
{
   const uint32_t w = tile->phys_extent_B.w, h = tile->phys_extent_B.h;
   const uint32_t within[] = { x % w, y % h, 0, 0 };
   uint64_t at = (uint64_t) (y / h) * h * surf->row_pitch_B +
                 (uint64_t) (x / w) * w * h;
   for (unsigned i = 0; i < tile->swiz_count; i++)
      at += (uint64_t) ((within[ISL_ADDR_SWIZ_COMPONENT(tile->swiz[i])] >>
                         ISL_ADDR_SWIZ_INDEX(tile->swiz[i])) & 1) << i;
   return at;
}

static void
words(const uint32_t *w, unsigned n)
{
   for (unsigned i = 0; i < n; i++)
      printf("%s%x", i == 0 ? "" : " ", w[i]);
   printf("\n");
}

int
main(void)
{
   struct intel_device_info devinfo;
   if (!intel_get_device_info_from_pci_id(0xe20b, &devinfo))
      return 1;
   struct isl_device dev;
   memset(&dev, 0, sizeof(dev));
   isl_device_init(&dev, &devinfo);
   dev.dummy_aux_address = 0x7000;
   char what[32];
   while (scanf("%31s", what) == 1) {
      uint32_t w[64] = { 0 };
      if (strcmp(what, "surface") == 0) {
         /* format, width, height, samples, tiling, use (0 texture, 1 target, 2 depth), address */
         unsigned format, width, height, samples, tiling, use;
         uint64_t address;
         if (scanf("%u %u %u %u %u %u %" SCNx64, &format, &width, &height,
                   &samples, &tiling, &use, &address) != 7)
            return 1;
         const bool depth = use == 2;
         struct isl_surf surf;
         if (!surface(&dev, &surf, format, width, height, samples, tiling,
                      depth)) {
            printf("no\n");
            continue;
         }
         printf("%u %" PRIu64 " %u ", surf.row_pitch_B, surf.size_B,
                surf.alignment_B);
         const struct isl_view view = {
            .format = format,
            .base_level = 0,
            .levels = 1,
            .base_array_layer = 0,
            .array_len = 1,
            .swizzle = ISL_SWIZZLE_IDENTITY,
            .usage = depth ? ISL_SURF_USAGE_DEPTH_BIT
                     : use == 1 ? ISL_SURF_USAGE_RENDER_TARGET_BIT
                                : ISL_SURF_USAGE_TEXTURE_BIT,
         };
         if (depth) {
            const struct isl_depth_stencil_hiz_emit_info ds = {
               .depth_surf = &surf,
               .depth_address = address,
               .mocs = isl_mocs(&dev, ISL_SURF_USAGE_DEPTH_BIT, false),
               .hiz_usage = ISL_AUX_USAGE_NONE,
               .view = &view,
            };
            isl_emit_depth_stencil_hiz_s(&dev, w, &ds);
            words(w, dev.ds.size / 4);
         } else {
            const struct isl_surf_fill_state_info fill = {
               .surf = &surf,
               .view = &view,
               .address = address,
               .mocs = isl_mocs(&dev, view.usage, false),
            };
            isl_surf_fill_state_s(&dev, w, &fill);
            words(w, dev.ss.size / 4);
         }
      } else if (strcmp(what, "picture") == 0) {
         /* format, width, height: a sum of the bytes of one in the tiles isl
          * chooses, whose texels' bytes are numbered, row by row. */
         unsigned format, width, height;
         struct isl_surf surf;
         struct isl_tile_info tile;
         if (scanf("%u %u %u", &format, &width, &height) != 3 ||
             !surface(&dev, &surf, format, width, height, 1, 0, false))
            return 1;
         isl_surf_get_tile_info(&surf, &tile);
         const uint32_t row = width * isl_format_get_layout(format)->bpb / 8;
         uint8_t *linear = malloc((size_t) row * height);
         uint8_t *tiled = calloc(1, surf.size_B);
         for (uint32_t y = 0; y < height; y++)
            for (uint32_t x = 0; x < row; x++) {
               const uint32_t i = y * row + x;
               tiled[place(&surf, &tile, x, y)] = linear[i] = i * 167 + (i >> 8);
            }
         /* Of those of 4 KiB, Mesa's drivers have the CPU copy into them. */
         if (surf.tiling == ISL_TILING_4) {
            uint8_t *too = calloc(1, surf.size_B);
            isl_memcpy_linear_to_tiled(0, row, 0, height, (char *) too,
                                       (const char *) linear, surf.row_pitch_B,
                                       row, false, surf.tiling, ISL_MEMCPY);
            if (memcmp(too, tiled, surf.size_B) != 0)
               return 1;
            free(too);
         }
         uint32_t sum = 0;
         for (uint64_t i = 0; i < surf.size_B; i++)
            sum = (sum ^ tiled[i]) * 0x01000193;
         printf("%x\n", sum);
         free(linear);
         free(tiled);
      } else if (strcmp(what, "copy") == 0) {
         /* format, width, height; then for what's written and what's read:
          * width, height, tiling, where from (x, y), address, video memory */
         struct blorp_params params;
         memset(&params, 0, sizeof(params));
         unsigned format, width, height, x[2], y[2];
         if (scanf("%u %u %u", &format, &width, &height) != 3)
            return 1;
         struct blorp_surface_info *sides[] = { &params.dst, &params.src };
         for (unsigned i = 0; i < 2; i++) {
            unsigned w, h, tiling, local;
            uint64_t address;
            if (scanf("%u %u %u %u %u %" SCNx64 " %u", &w, &h, &tiling, &x[i],
                      &y[i], &address, &local) != 7 ||
                !surface(&dev, &sides[i]->surf, format, w, h, 1, tiling, false))
               return 1;
            sides[i]->enabled = true;
            sides[i]->view.levels = 1;
            sides[i]->view.format = format;
            sides[i]->addr.offset = address;
            sides[i]->addr.local_hint = local;
            sides[i]->addr.mocs =
               isl_mocs(&dev, i == 0 ? ISL_SURF_USAGE_BLITTER_DST_BIT
                                     : ISL_SURF_USAGE_BLITTER_SRC_BIT, false);
         }
         params.op = BLORP_OP_BLIT;
         params.num_layers = 1;
         params.x0 = x[0];
         params.y0 = y[0];
         params.x1 = x[0] + width;
         params.y1 = y[0] + height;
         params.wm_inputs.blit.coord_transform[0].offset = (float) x[0] - x[1];
         params.wm_inputs.blit.coord_transform[1].offset = (float) y[0] - y[1];
         struct blorp_context blorp = { .isl_dev = &dev };
         struct blorp_batch batch = {
            .blorp = &blorp,
            .flags = BLORP_BATCH_USE_BLITTER,
         };
         memset(emitted, 0, sizeof(emitted));
         n_emitted = 0;
         blorp_xy_block_copy_blt(&batch, &params);
         words(emitted, n_emitted);
      } else if (strcmp(what, "nodepth") == 0) {
         const struct isl_view view = { 0 };
         const struct isl_depth_stencil_hiz_emit_info ds = {
            .mocs = isl_mocs(&dev, ISL_SURF_USAGE_DEPTH_BIT, false),
            .hiz_usage = ISL_AUX_USAGE_NONE,
            .view = &view,
         };
         isl_emit_depth_stencil_hiz_s(&dev, w, &ds);
         words(w, dev.ds.size / 4);
      } else if (strcmp(what, "buffer") == 0) {
         /* address, bytes, stride, scratch */
         uint64_t address, size;
         unsigned stride, scratch;
         if (scanf("%" SCNx64 " %" SCNu64 " %u %u", &address, &size, &stride,
                   &scratch) != 4)
            return 1;
         const struct isl_buffer_fill_state_info fill = {
            .address = address,
            .size_B = size,
            .mocs = isl_mocs(&dev, 0, false),
            .format = ISL_FORMAT_RAW,
            .swizzle = ISL_SWIZZLE_IDENTITY,
            .stride_B = stride,
            .is_scratch = scratch,
         };
         isl_buffer_fill_state_s(&dev, w, &fill);
         words(w, dev.ss.size / 4);
      } else if (strcmp(what, "null") == 0) {
         unsigned width, height;
         if (scanf("%u %u", &width, &height) != 2)
            return 1;
         const struct isl_null_fill_state_info fill = {
            .size = isl_extent3d(width, height, 1),
         };
         isl_null_fill_state_s(&dev, w, &fill);
         words(w, dev.ss.size / 4);
      } else if (strcmp(what, "urb") == 0) {
         /* Vertices' size, and the table's numbers: KiB of URB, most vertices. */
         struct intel_urb_config urb = { .size = { 1, 1, 1, 1 } };
         unsigned size, most;
         if (scanf("%u %u %u", &urb.size[0], &size, &most) != 3)
            return 1;
         devinfo.urb.size = size;
         devinfo.urb.max_entries[MESA_SHADER_VERTEX] = most;
         devinfo.num_slices = 5;
         bool constrained;
         intel_get_urb_config(&devinfo, intel_get_default_l3_config(&devinfo),
                              false, false, &urb, &constrained);
         for (unsigned i = 0; i < 4; i++)
            printf("%u %u ", urb.start[i], urb.entries[i]);
         printf("%u\n", urb.deref_block_size);
      } else
         return 1;
      fflush(stdout);
   }
   return 0;
}
