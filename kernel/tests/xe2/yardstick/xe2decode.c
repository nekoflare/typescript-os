/*
 * What a batch for the Arc B580's render engine says, by Mesa's decoder
 * (genxml's Xe2): every command with its fields, and what it points to:
 * binding tables, surface and sampler states, blending, vertices, and
 * shaders, disassembled. Memory comes from a file; no device is opened.
 *
 *   xe2decode FILE [--engine render|compute|copy]
 *
 * FILE is pieces of memory, one after another: its address and its size in
 * bytes, 64 bits each, little endian, and that many bytes. The first is the
 * batch. What's at an address that no piece has is said to be not there.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "decoder/intel_decoder.h"
#include "dev/intel_device_info.h"

struct piece {
   uint64_t address, size;
   const uint8_t *data;
};
static struct piece pieces[65536];
static unsigned count;

static struct intel_batch_decode_bo
get_bo(void *data, bool ppgtt, uint64_t address)
{
   /* (Addresses are sign extended from 48 bits.) */
   address &= (1ull << 48) - 1;
   for (unsigned i = 0; i < count; i++) {
      const struct piece *p = &pieces[i];
      if (address >= p->address && address - p->address < p->size)
         return (struct intel_batch_decode_bo) {
            .addr = address,
            .size = p->size - (address - p->address),
            .map = p->data + (address - p->address),
         };
   }
   return (struct intel_batch_decode_bo) { .map = NULL };
}

int
main(int argc, char **argv)
{
   enum intel_engine_class engine = INTEL_ENGINE_CLASS_RENDER;
   if (argc == 4 && strcmp(argv[2], "--engine") == 0) {
      if (strcmp(argv[3], "compute") == 0)
         engine = INTEL_ENGINE_CLASS_COMPUTE;
      else if (strcmp(argv[3], "copy") == 0)
         engine = INTEL_ENGINE_CLASS_COPY;
      else if (strcmp(argv[3], "render") != 0)
         argc = 0;
   } else if (argc != 2)
      argc = 0;
   if (argc == 0) {
      fprintf(stderr, "xe2decode FILE [--engine render|compute|copy]\n");
      return 2;
   }
   FILE *f = fopen(argv[1], "rb");
   if (f == NULL) {
      fprintf(stderr, "xe2decode: can't open %s\n", argv[1]);
      return 1;
   }
   uint64_t head[2];
   while (fread(head, 8, 2, f) == 2) {
      /* (With room after it, as the decoder may look a bit too far.) */
      uint8_t *data = calloc(1, head[1] + 4096);
      if (count == 65536 || data == NULL ||
          fread(data, 1, head[1], f) != head[1]) {
         fprintf(stderr, "xe2decode: piece %u isn't whole\n", count);
         return 1;
      }
      pieces[count++] = (struct piece) {
         head[0] & ((1ull << 48) - 1), head[1], data
      };
   }
   fclose(f);
   if (count == 0) {
      fprintf(stderr, "xe2decode: there's nothing in it\n");
      return 1;
   }

   struct intel_device_info devinfo;
   if (!intel_get_device_info_from_pci_id(0xe20b, &devinfo))
      return 1;
   struct intel_batch_decode_ctx ctx;
   intel_batch_decode_ctx_init_gen(&ctx, &devinfo, stdout,
                                   INTEL_BATCH_DECODE_DEFAULT_FLAGS, NULL,
                                   get_bo, NULL, NULL);
   ctx.engine = engine;
   intel_print_batch(&ctx, (const uint32_t *)pieces[0].data, pieces[0].size,
                     pieces[0].address, false);
   intel_batch_decode_ctx_finish(&ctx);
   return 0;
}
