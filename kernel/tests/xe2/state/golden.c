/*
 * What Mesa's own functions make of the states and layouts that
 * src/gfx/xe2/state/ makes by itself: isl's surfaces, depth buffers and null
 * surfaces, the URB's division, and commands packed by what genxml's own
 * generator made. No device is opened: the chip is known by its PCI ID.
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

#include "common/intel_l3_config.h"
#include "compiler/shader_enums.h"
#include "dev/intel_device_info.h"
#include "isl/isl.h"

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
         /* format, width, height, samples, use (0 texture, 1 target, 2 depth), address */
         unsigned format, width, height, samples, use;
         uint64_t address;
         if (scanf("%u %u %u %u %u %" SCNx64, &format, &width, &height,
                   &samples, &use, &address) != 6)
            return 1;
         const bool depth = use == 2;
         const isl_surf_usage_flags_t usage =
            depth ? ISL_SURF_USAGE_DEPTH_BIT
                  : ISL_SURF_USAGE_TEXTURE_BIT | ISL_SURF_USAGE_RENDER_TARGET_BIT;
         struct isl_surf surf;
         const struct isl_surf_init_info info = {
            .dim = ISL_SURF_DIM_2D,
            .format = format,
            .width = width,
            .height = height,
            .depth = 1,
            .levels = 1,
            .array_len = 1,
            .samples = samples,
            .row_pitch_B = !depth && samples == 1
               ? align(width * isl_format_get_layout(format)->bpb / 8, 64) : 0,
            .usage = usage | ISL_SURF_USAGE_DISABLE_AUX_BIT,
            .tiling_flags = samples > 1 ? ISL_TILING_64_XE2_BIT
                            : depth ? ISL_TILING_4_BIT : ISL_TILING_LINEAR_BIT,
         };
         if (!isl_surf_init_s(&dev, &surf, &info)) {
            printf("no\n");
            continue;
         }
         printf("%u %" PRIu64 " ", surf.row_pitch_B, surf.size_B);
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
