/*
 * Mesa's compilers for the Arc B580, without the card: a pair of shaders in
 * SPIR-V in, machine code and what the state needs of it (prog_data) out. No
 * device is opened: the chip is known by its PCI ID. A vertex shader and a
 * fragment shader are compiled together, as Vulkan and OpenGL drivers do, or
 * so that each goes with others, too (--apart).
 *
 *   xe2c --vs A.spv --fs B.spv --out PREFIX [--samples N] [--targets N] [--pull]
 *     [--apart]
 *
 * PREFIX.vs.bin, PREFIX.fs.bin and PREFIX.json are written. With
 * INTEL_DEBUG=no-jay in the environment it's brw that compiles, else jay;
 * INTEL_SIMD_DEBUG=fs16 has only SIMD16 made of fragment shaders.
 *
 * What's done between SPIR-V and the compiler follows Mesa's
 * vulkan/runtime/vk_nir.c, intel/vulkan/anv_shader_compile.c and
 * gallium/drivers/iris/iris_program.c (Copyright 2017 Intel Corporation, MIT),
 * but for where things are bound, which is as simple as can be: a binding
 * table for each stage, first the render targets, then what's used of
 * buffers and textures, by group and binding, and last the shader's own
 * constant arrays (PREFIX.STAGE.constants), if it has any it doesn't know the
 * index into beforehand; samplers by theirs. Of the uniform buffer what's read at offsets known beforehand is pushed, from its
 * beginning on, unless --pull is given.
 */
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "compiler/nir/nir.h"
#include "compiler/nir/nir_builder.h"
#include "compiler/spirv/nir_spirv.h"
#include "compiler/spirv/spirv_info.h"
#include "dev/intel_debug.h"
#include "dev/intel_device_info.h"
#include "intel/compiler/brw/brw_compiler.h"
#include "intel/compiler/brw/brw_nir.h"
#include "intel/compiler/intel_nir.h"
#include "intel/compiler/jay/jay.h"
#include "util/ralloc.h"

#define B580 0xe20b
#define PUSH_MOST 2048
/* The group that's said to be the constant arrays': no shader has one like it. */
#define CONSTANTS 1000

struct slot {
   unsigned set, binding;
   const char *kind;
};
struct stage {
   nir_shader *nir;
   unsigned targets;
   struct slot surfaces[32], samplers[16];
   unsigned num_surfaces, num_samplers;
   unsigned pushed;
   /* By index in the binding table. */
   bool used[64];
   const unsigned *code;
   struct genisa_stats stats[3];
};

static void
fail(const char *format, ...)
{
   va_list args;
   va_start(args, format);
   fprintf(stderr, "xe2c: ");
   vfprintf(stderr, format, args);
   fprintf(stderr, "\n");
   va_end(args);
   exit(1);
}

static void
log_nothing(void *data, unsigned *id, const char *format, ...)
{
}

static void *
read_file(void *mem, const char *path, size_t *size)
{
   FILE *f = fopen(path, "rb");
   if (f == NULL)
      fail("can't open %s", path);
   fseek(f, 0, SEEK_END);
   *size = ftell(f);
   fseek(f, 0, SEEK_SET);
   void *data = ralloc_size(mem, *size);
   if (fread(data, 1, *size, f) != *size)
      fail("can't read %s", path);
   fclose(f);
   return data;
}

static nir_shader *
read_spirv(void *mem, const struct brw_compiler *compiler, const char *path,
           mesa_shader_stage stage)
{
   static const struct spirv_capabilities caps = {
      .Shader = true,
      .Matrix = true,
      .SampledBuffer = true,
      .ImageQuery = true,
      .DemoteToHelperInvocation = true,
   };
   const struct spirv_to_nir_options options = {
      .environment = NIR_SPIRV_VULKAN,
      .capabilities = &caps,
      .ubo_addr_format = nir_address_format_32bit_index_offset,
      .ssbo_addr_format = nir_address_format_32bit_index_offset,
      .phys_ssbo_addr_format = nir_address_format_64bit_global,
      .push_const_addr_format = nir_address_format_logical,
      .shared_addr_format = nir_address_format_32bit_offset,
      .min_ubo_alignment = 64,
      .min_ssbo_alignment = 4,
   };
   size_t size;
   const uint32_t *words = read_file(mem, path, &size);
   nir_shader *nir = spirv_to_nir(words, size / 4, NULL, stage, "main",
                                  &options, &compiler->nir_options[stage]);
   if (nir == NULL)
      fail("%s: not understood", path);
   ralloc_steal(mem, nir);

   /* vk_spirv_to_nir() */
   NIR_PASS(_, nir, nir_lower_variable_initializers, nir_var_function_temp);
   NIR_PASS(_, nir, nir_lower_returns);
   NIR_PASS(_, nir, nir_inline_functions);
   NIR_PASS(_, nir, nir_opt_copy_prop);
   NIR_PASS(_, nir, nir_opt_constant_folding);
   NIR_PASS(_, nir, nir_opt_deref);
   nir_remove_non_entrypoints(nir);
   NIR_PASS(_, nir, nir_lower_variable_initializers, ~0);
   NIR_PASS(_, nir, nir_split_var_copies);
   NIR_PASS(_, nir, nir_split_per_member_structs);
   NIR_PASS(_, nir, nir_remove_dead_variables,
            nir_var_shader_in | nir_var_shader_out | nir_var_system_value, NULL);
   NIR_PASS(_, nir, nir_propagate_invariant, false);

   /* anv_shader_preprocess_nir() */
   NIR_PASS(_, nir, nir_lower_io_vars_to_temporaries,
            nir_shader_get_entrypoint(nir), nir_var_shader_out);
   const nir_opt_access_options access = { .is_vulkan = true };
   NIR_PASS(_, nir, nir_opt_access, &access);
   const struct brw_nir_compiler_opts opts = {
      .lower_tex_use_txs_lod0_intel = true,
   };
   brw_preprocess_nir(compiler, nir, &opts);
   nir_shader_gather_info(nir, nir_shader_get_entrypoint(nir));
   return nir;
}

/* ------------------------------------------------------------- bindings */

static int
compare(const void *a, const void *b)
{
   const struct slot *x = a, *y = b;
   return x->set != y->set ? (int)x->set - (int)y->set
                           : (int)x->binding - (int)y->binding;
}

static void
use(struct slot *list, unsigned *n, unsigned most, unsigned set,
    unsigned binding, const char *kind)
{
   for (unsigned i = 0; i < *n; i++)
      if (list[i].set == set && list[i].binding == binding)
         return;
   if (*n == most)
      fail("too many bindings");
   list[(*n)++] = (struct slot) { set, binding, kind };
}

static unsigned
find(const struct slot *list, unsigned n, unsigned set, unsigned binding)
{
   for (unsigned i = 0; i < n; i++)
      if (list[i].set == set && list[i].binding == binding)
         return i;
   fail("binding %u.%u isn't there", set, binding);
   return 0;
}

static nir_variable *
variable_of(nir_tex_instr *tex, nir_tex_src_type type)
{
   int i = nir_tex_instr_src_index(tex, type);
   return i < 0 ? NULL : nir_src_as_deref(tex->src[i].src)->var;
}

static bool
gather_binding(nir_builder *b, nir_instr *instr, void *data)
{
   struct stage *s = data;
   if (instr->type == nir_instr_type_tex) {
      nir_tex_instr *tex = nir_instr_as_tex(instr);
      nir_variable *t = variable_of(tex, nir_tex_src_texture_deref);
      nir_variable *p = variable_of(tex, nir_tex_src_sampler_deref);
      use(s->surfaces, &s->num_surfaces, ARRAY_SIZE(s->surfaces),
          t->data.descriptor_set, t->data.binding, "texture");
      if (p != NULL && nir_tex_instr_need_sampler(tex))
         use(s->samplers, &s->num_samplers, ARRAY_SIZE(s->samplers),
             p->data.descriptor_set, p->data.binding, "sampler");
   } else if (instr->type == nir_instr_type_intrinsic) {
      nir_intrinsic_instr *in = nir_instr_as_intrinsic(instr);
      if (in->intrinsic == nir_intrinsic_vulkan_resource_index) {
         const nir_descriptor_type type = nir_intrinsic_desc_type(in);
         use(s->surfaces, &s->num_surfaces, ARRAY_SIZE(s->surfaces),
             nir_intrinsic_desc_set(in), nir_intrinsic_binding(in),
             type == nir_descriptor_type_uniform_buffer ? "uniform" : "storage");
      } else if (in->intrinsic == nir_intrinsic_load_constant)
         use(s->surfaces, &s->num_surfaces, ARRAY_SIZE(s->surfaces), CONSTANTS,
             0, "constants");
   }
   return false;
}

static bool
apply_binding(nir_builder *b, nir_instr *instr, void *data)
{
   struct stage *s = data;
   b->cursor = nir_before_instr(instr);
   if (instr->type == nir_instr_type_tex) {
      nir_tex_instr *tex = nir_instr_as_tex(instr);
      nir_variable *t = variable_of(tex, nir_tex_src_texture_deref);
      nir_variable *p = variable_of(tex, nir_tex_src_sampler_deref);
      if (t == NULL)
         return false;
      tex->texture_index =
         s->targets + find(s->surfaces, s->num_surfaces,
                           t->data.descriptor_set, t->data.binding);
      if (p != NULL && nir_tex_instr_need_sampler(tex))
         tex->sampler_index = find(s->samplers, s->num_samplers,
                                   p->data.descriptor_set, p->data.binding);
      nir_tex_instr_remove_src(
         tex, nir_tex_instr_src_index(tex, nir_tex_src_texture_deref));
      if (p != NULL)
         nir_tex_instr_remove_src(
            tex, nir_tex_instr_src_index(tex, nir_tex_src_sampler_deref));
      return true;
   }
   if (instr->type != nir_instr_type_intrinsic)
      return false;
   nir_intrinsic_instr *in = nir_instr_as_intrinsic(instr);
   if (in->intrinsic == nir_intrinsic_load_constant) {
      const unsigned i =
         s->targets + find(s->surfaces, s->num_surfaces, CONSTANTS, 0);
      nir_def *offset =
         nir_iadd_imm(b, in->src[0].ssa, nir_intrinsic_base(in));
      nir_def *value = nir_load_ubo(
         b, in->def.num_components, in->def.bit_size, nir_imm_int(b, i), offset,
         .align_mul = in->def.bit_size / 8, .range_base = 0, .range = ~0);
      nir_def_replace(&in->def, value);
      return true;
   }
   if (in->intrinsic != nir_intrinsic_load_vulkan_descriptor)
      return false;
   nir_intrinsic_instr *from = nir_src_as_intrinsic(in->src[0]);
   if (from == NULL || from->intrinsic != nir_intrinsic_vulkan_resource_index)
      fail("a buffer that isn't bound by itself");
   const unsigned i =
      s->targets + find(s->surfaces, s->num_surfaces,
                        nir_intrinsic_desc_set(from), nir_intrinsic_binding(from));
   nir_def_replace(&in->def, nir_imm_ivec2(b, i, 0));
   return true;
}

/* Whether it's of the uniform buffer, at an offset that's known: how far it goes. */
static unsigned
end_of(nir_intrinsic_instr *in, const struct stage *s)
{
   if (in->intrinsic != nir_intrinsic_load_ubo ||
       !nir_src_is_const(in->src[0]) || !nir_src_is_const(in->src[1]))
      return 0;
   const struct slot *slot =
      &s->surfaces[nir_src_as_uint(in->src[0]) - s->targets];
   if (slot->set != 0 || slot->binding != 0)
      return 0;
   const unsigned end =
      nir_src_as_uint(in->src[1]) +
      (nir_def_last_component_read(&in->def) + 1) * in->def.bit_size / 8;
   return end <= PUSH_MOST ? end : 0;
}

static bool
measure_push(nir_builder *b, nir_intrinsic_instr *in, void *data)
{
   struct stage *s = data;
   s->pushed = MAX2(s->pushed, end_of(in, s));
   return false;
}

static bool
apply_push(nir_builder *b, nir_intrinsic_instr *in, void *data)
{
   if (end_of(in, data) == 0)
      return false;
   b->cursor = nir_before_instr(&in->instr);
   nir_def *value = nir_load_push_data_intel(
      b, nir_def_last_component_read(&in->def) + 1, in->def.bit_size,
      nir_imm_int(b, 0), .base = nir_src_as_uint(in->src[1]),
      .range = nir_intrinsic_range(in));
   nir_def_replace(&in->def, value);
   return true;
}

static bool
note_used(nir_builder *b, nir_instr *instr, void *data)
{
   bool *used = data;
   if (instr->type == nir_instr_type_tex)
      used[nir_instr_as_tex(instr)->texture_index] = true;
   if (instr->type == nir_instr_type_intrinsic) {
      nir_intrinsic_instr *in = nir_instr_as_intrinsic(instr);
      if (in->intrinsic == nir_intrinsic_load_ubo ||
          in->intrinsic == nir_intrinsic_load_ssbo) {
         if (!nir_src_is_const(in->src[0]))
            fail("a buffer that's only known as it runs");
         used[nir_src_as_uint(in->src[0])] = true;
      }
   }
   return false;
}

static void
cleanup(nir_shader *nir)
{
   bool progress;
   do {
      progress = false;
      NIR_PASS(progress, nir, nir_opt_algebraic);
      NIR_PASS(progress, nir, nir_opt_copy_prop);
      NIR_PASS(progress, nir, nir_opt_constant_folding);
      NIR_PASS(progress, nir, nir_opt_dce);
   } while (progress);
}

/* anv_shader_lower_nir(), as far as there's anything of ours in it. */
static void
lower(const struct intel_device_info *devinfo, struct stage *s, bool pull)
{
   nir_shader *nir = s->nir;
   if (nir->info.stage == MESA_SHADER_FRAGMENT)
      NIR_PASS(_, nir, nir_lower_wpos_center);
   nir_shader_instructions_pass(nir, gather_binding, nir_metadata_all, s);
   qsort(s->surfaces, s->num_surfaces, sizeof(struct slot), compare);
   qsort(s->samplers, s->num_samplers, sizeof(struct slot), compare);
   NIR_PASS(_, nir, nir_shader_instructions_pass, apply_binding,
            nir_metadata_control_flow, s);
   NIR_PASS(_, nir, nir_lower_explicit_io, nir_var_mem_ubo | nir_var_mem_ssbo,
            nir_address_format_32bit_index_offset);
   cleanup(nir);
   NIR_PASS(_, nir, nir_lower_vars_to_ssa);
   NIR_PASS(_, nir, nir_remove_dead_variables, nir_var_function_temp, NULL);
   cleanup(nir);
   if (!pull) {
      nir_shader_intrinsics_pass(nir, measure_push, nir_metadata_all, s);
      s->pushed = align(s->pushed, devinfo->grf_size);
      NIR_PASS(_, nir, nir_shader_intrinsics_pass, apply_push,
               nir_metadata_control_flow, s);
      cleanup(nir);
   }
   nir_shader_gather_info(nir, nir_shader_get_entrypoint(nir));
   nir_shader_instructions_pass(nir, note_used, nir_metadata_all, s->used);
}

static void
compile(const struct brw_compiler *compiler, void *mem, struct stage *s,
        union brw_any_prog_key *key, union brw_any_prog_data *data,
        const struct intel_vue_map *vue_map)
{
   const struct intel_device_info *devinfo = compiler->devinfo;
   data->base.push_sizes[0] = s->pushed;
   if (intel_use_jay(devinfo, s->nir)) {
      const struct jay_compile_params params = {
         .mem_ctx = mem,
         .nir = s->nir,
         .key = key,
         .prog_data = data,
      };
      struct jay_shader_bin *bin = jay_compile(devinfo, &params);
      s->code = bin->kernel;
      memcpy(s->stats, bin->stats, sizeof(s->stats));
   } else {
      struct brw_compile_params params = {
         .mem_ctx = mem,
         .nir = s->nir,
         .key = &key->base,
         .prog_data = &data->base,
         .stats = s->stats,
      };
      if (s->nir->info.stage == MESA_SHADER_FRAGMENT) {
         params.fs.vue_map = vue_map;
         params.fs.max_polygons = 1;
      }
      s->code = brw_compile(compiler, &params);
      if (s->code == NULL)
         fail("brw: %s", params.error_str);
   }
}

/* ------------------------------------------------------------------ out */

static void
write_file(const char *prefix, const char *stage, const char *kind,
           const void *data, size_t size)
{
   char path[4096];
   snprintf(path, sizeof(path), "%s.%s.%s", prefix, stage, kind);
   FILE *f = fopen(path, "wb");
   if (f == NULL || fwrite(data, 1, size, f) != size)
      fail("can't write %s", path);
   fclose(f);
}
static void
write_code(const char *prefix, const char *stage, const struct stage *s,
           const struct brw_stage_prog_data *data)
{
   write_file(prefix, stage, "bin", s->code, data->program_size);
   for (unsigned i = 0; i < s->num_surfaces; i++)
      if (s->surfaces[i].set == CONSTANTS)
         write_file(prefix, stage, "constants", s->nir->constant_data,
                    s->nir->constant_data_size);
}

static void
write_slots(FILE *f, const char *name, const struct slot *list, unsigned n,
            unsigned first, const bool *used)
{
   fprintf(f, "    \"%s\": [", name);
   for (unsigned i = 0; i < n; i++)
      fprintf(f, "%s\n      { \"index\": %u, \"group\": %u, \"binding\": %u, \"kind\": \"%s\", \"used\": %s }",
              i == 0 ? "" : ",", first + i, list[i].set, list[i].binding,
              list[i].kind, used == NULL || used[first + i] ? "true" : "false");
   fprintf(f, "%s],\n", n == 0 ? "" : "\n    ");
}

#define NUMBER(p, name) fprintf(f, "    \"%s\": %llu,\n", #name, (unsigned long long)(p)->name)

static void
write_stage(FILE *f, const struct stage *s, const struct brw_stage_prog_data *d)
{
   fprintf(f, "    \"compiler\": \"%s\",\n", d->is_jay ? "jay" : "brw");
   fprintf(f, "    \"render_targets\": %u,\n", s->targets);
   write_slots(f, "binding_table", s->surfaces, s->num_surfaces, s->targets, s->used);
   write_slots(f, "samplers", s->samplers, s->num_samplers, 0, NULL);
   fprintf(f, "    \"push_sizes\": [%u, %u, %u, %u],\n", d->push_sizes[0],
           d->push_sizes[1], d->push_sizes[2], d->push_sizes[3]);
   NUMBER(d, program_size);
   NUMBER(d, const_data_size);
   NUMBER(d, const_data_offset);
   NUMBER(d, num_relocs);
   NUMBER(d, total_scratch);
   NUMBER(d, dispatch_grf_start_reg);
   NUMBER(d, grf_used);
   NUMBER(d, has_ubo_pull);
   fprintf(f, "    \"stats\": [");
   bool first = true;
   for (unsigned i = 0; i < ARRAY_SIZE(s->stats); i++) {
      const struct genisa_stats *t = &s->stats[i];
      if (t->instrs == 0)
         continue;
      fprintf(f, "%s\n      { \"simd\": %u, \"instructions\": %u, \"bytes\": %u, \"sends\": %u, \"loops\": %u, \"cycles\": %u, \"spills\": %u, \"fills\": %u }",
              first ? "" : ",", t->dispatch_width, t->instrs, t->code_size,
              t->sends, t->loops, t->cycles, t->spills, t->fills);
      first = false;
   }
   fprintf(f, "\n    ],\n");
}

int
main(int argc, char **argv)
{
   const char *vs_path = NULL, *fs_path = NULL, *out = NULL;
   unsigned samples = 1, targets = 1;
   bool pull = false, apart = false;
   for (int i = 1; i < argc; i++) {
      const char *a = argv[i];
      if (strcmp(a, "--pull") == 0)
         pull = true;
      else if (strcmp(a, "--apart") == 0)
         apart = true;
      else if (i + 1 == argc)
         fail("%s?", a);
      else if (strcmp(a, "--vs") == 0)
         vs_path = argv[++i];
      else if (strcmp(a, "--fs") == 0)
         fs_path = argv[++i];
      else if (strcmp(a, "--out") == 0)
         out = argv[++i];
      else if (strcmp(a, "--samples") == 0)
         samples = atoi(argv[++i]);
      else if (strcmp(a, "--targets") == 0)
         targets = atoi(argv[++i]);
      else
         fail("%s?", a);
   }
   if (vs_path == NULL || fs_path == NULL || out == NULL)
      fail("--vs, --fs and --out are needed");

   process_intel_debug_variable();
   void *mem = ralloc_context(NULL);
   struct intel_device_info devinfo;
   if (!intel_get_device_info_from_pci_id(B580, &devinfo))
      fail("the B580 isn't known");
   glsl_type_singleton_init_or_ref();
   struct brw_compiler *compiler = brw_compiler_create(mem, &devinfo);
   compiler->shader_debug_log = log_nothing;
   compiler->shader_perf_log = log_nothing;

   struct stage vs = {
      .nir = read_spirv(mem, compiler, vs_path, MESA_SHADER_VERTEX),
   };
   struct stage fs = {
      .nir = read_spirv(mem, compiler, fs_path, MESA_SHADER_FRAGMENT),
      .targets = targets,
   };
   /* (Linked, each counts on what the other does: a constant isn't passed on.) */
   if (!apart)
      brw_nir_link_shaders(compiler, vs.nir, fs.nir);
   lower(&devinfo, &vs, pull);
   lower(&devinfo, &fs, pull);

   union brw_any_prog_key vs_key, fs_key;
   union brw_any_prog_data vs_data, fs_data;
   memset(&vs_key, 0, sizeof(vs_key));
   memset(&fs_key, 0, sizeof(fs_key));
   memset(&vs_data, 0, sizeof(vs_data));
   memset(&fs_data, 0, sizeof(fs_data));
   vs_key.base.vue_layout = INTEL_VUE_LAYOUT_FIXED;
   vs_key.vs.max_payload_percent = 90;
   fs_key.base.vue_layout = INTEL_VUE_LAYOUT_FIXED;
   fs_key.fs.nr_color_regions = targets;
   fs_key.fs.multisample_fbo = samples > 1 ? INTEL_ALWAYS : INTEL_NEVER;

   compile(compiler, mem, &vs, &vs_key, &vs_data, NULL);
   const struct brw_vue_prog_data *vue = &vs_data.vs.base;
   compile(compiler, mem, &fs, &fs_key, &fs_data, &vue->vue_map);

   write_code(out, "vs", &vs, &vs_data.base);
   write_code(out, "fs", &fs, &fs_data.base);
   char path[4096];
   snprintf(path, sizeof(path), "%s.json", out);
   FILE *f = fopen(path, "w");
   if (f == NULL)
      fail("can't write %s", path);
   fprintf(f, "{\n  \"device\": \"%s\",\n  \"verx10\": %u,\n  \"samples\": %u,\n",
           devinfo.name, devinfo.verx10, samples);
   fprintf(f, "  \"null_push_constant_workaround\": %s,\n",
           devinfo.needs_null_push_constant_tbimr_workaround ? "true" : "false");

   fprintf(f, "  \"vs\": {\n");
   write_stage(f, &vs, &vs_data.base);
   const struct brw_vs_prog_data *v = &vs_data.vs;
   NUMBER(v, inputs_read);
   NUMBER(v, uses_vertexid);
   NUMBER(v, uses_instanceid);
   NUMBER(v, uses_firstvertex);
   NUMBER(v, uses_baseinstance);
   NUMBER(v, uses_drawid);
   NUMBER(vue, include_vue_handles);
   NUMBER(vue, urb_read_length);
   NUMBER(vue, urb_entry_size);
   NUMBER(vue, dispatch_mode);
   fprintf(f, "    \"vue_slots\": [");
   for (int i = 0; i < vue->vue_map.num_slots; i++)
      fprintf(f, "%s\"%s\"", i == 0 ? "" : ", ",
              vue->vue_map.slot_to_varying[i] < 0
                 ? "none"
                 : gl_varying_slot_name_for_stage(
                      (gl_varying_slot)vue->vue_map.slot_to_varying[i],
                      MESA_SHADER_VERTEX));
   fprintf(f, "]\n  },\n");

   fprintf(f, "  \"fs\": {\n");
   write_stage(f, &fs, &fs_data.base);
   const struct brw_fs_prog_data *p = &fs_data.fs;
   uint32_t sbe_first, sbe_slots, sbe_varyings, sbe_primitive, sbe_flat;
   brw_compute_sbe_per_vertex_urb_read(&vue->vue_map, false, false, p, &sbe_first,
                                       &sbe_slots, &sbe_varyings, &sbe_primitive,
                                       &sbe_flat);
   NUMBER(p, num_varying_inputs);
   NUMBER(p, dispatch_16);
   NUMBER(p, dispatch_32);
   NUMBER(p, dispatch_multi);
   NUMBER(p, max_polygons);
   NUMBER(p, dispatch_grf_start_reg_16);
   NUMBER(p, dispatch_grf_start_reg_32);
   NUMBER(p, prog_offset_16);
   NUMBER(p, prog_offset_32);
   NUMBER(p, computed_depth_mode);
   NUMBER(p, early_fragment_tests);
   NUMBER(p, uses_pos_offset);
   NUMBER(p, uses_omask);
   NUMBER(p, uses_kill);
   NUMBER(p, uses_src_xy);
   NUMBER(p, uses_src_depth);
   NUMBER(p, uses_src_w);
   NUMBER(p, uses_depth_w_coefficients);
   NUMBER(p, uses_pc_bary_coefficients);
   NUMBER(p, uses_npc_bary_coefficients);
   NUMBER(p, uses_sample_offsets);
   NUMBER(p, uses_sample_mask);
   NUMBER(p, uses_vmask);
   NUMBER(p, has_side_effects);
   NUMBER(p, pulls_bary);
   NUMBER(p, uses_nonperspective_interp_modes);
   NUMBER(p, vertex_attributes_bypass);
   NUMBER(p, persample_dispatch);
   NUMBER(p, barycentric_interp_modes);
   NUMBER(p, flat_inputs);
   NUMBER(p, inputs);
   fprintf(f, "    \"sbe\": { \"first_slot\": %u, \"slots\": %u, \"varyings\": %u, \"flat_inputs\": %u }\n  }\n}\n",
           sbe_first, sbe_slots, sbe_varyings, sbe_flat);
   fclose(f);
   glsl_type_singleton_decref();
   ralloc_free(mem);
   return 0;
}
