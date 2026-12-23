# Notices

This compiler and the state that goes with it follow Mesa's drivers for the
same hardware (`src/intel/`), as of Mesa 26.3.1: how instructions, messages,
payloads and state are laid out, tables of values and workarounds are taken
from them, and some functions are ports of theirs to TypeScript. Those files
are under the MIT license:

```text
Copyright © 2006-2026 Intel Corporation

Permission is hereby granted, free of charge, to any person obtaining a
copy of this software and associated documentation files (the "Software"),
to deal in the Software without restriction, including without limitation
the rights to use, copy, modify, merge, publish, distribute, sublicense,
and/or sell copies of the Software, and to permit persons to whom the
Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice (including the next
paragraph) shall be included in all copies or substantial portions of the
Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT.  IN NO EVENT SHALL
THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
DEALINGS IN THE SOFTWARE.
```

What's taken from which file is below, by part. A file whose copyright line
isn't the one above is named with its own. Paths are of `src/intel/`.

## machine.ts

- `compiler/gen/gen_enums.h`, `gen_types.h`: the instruction's fields, types,
  message units.

## encode/

- `compiler/gen/gen_opcodes.py`, `xe.json`: `layout.ts`, where what is in an
  instruction.
- `compiler/gen/gen_encoding.cpp`: `words.ts`.
- `compiler/gen/gen_compact.cpp`: `compact.ts`, with its tables for Xe2.
- `compiler/gen/gen_control_flow.cpp`: `flow.ts`.
- `compiler/gen/gen_validate.cpp`: `refuses.ts`.
- `compiler/gen/gen_print.cpp`, `gen_names.c`: `text.ts`, `messages.ts`.

## messages/

- `compiler/gen/gen_helpers.h` (`lsc_msg_desc`), `gen_encoding.cpp` (extended
  descriptors), `compiler/brw/brw_eu.h` (`brw_sampler_desc`,
  `brw_fb_write_desc`): `send.ts`.
- `compiler/brw/brw_sampler.c`: the sampler's parameters and their order.
- `compiler/brw/brw_thread_payload.cpp`, `compiler/jay/jay_from_nir.c`: what a
  thread begins with, pixels' places, and render target writes.
- `compiler/brw/brw_lower_fill_spill.cpp`: how scratch memory is reached.
- `blorp/blorp_clear.c` (`get_mcs_ambiguate_pixel`): which slice has which
  sample.

## waits/

- `compiler/jay/jay_lower_scoreboard.c`: the rules.
- `compiler/brw/brw_lower_scoreboard.cpp`: those where it's more careful, and
  which pipe runs what.
- `compiler/jay/jay_assign_accumulators.c`: what's in acc0 and acc1.

## workarounds.ts

- `compiler/brw/brw_workaround.cpp`
  (`brw_workaround_emit_dummy_mov_mulmac`): which instructions can't follow
  each other.
- `compiler/brw/brw_to_binary.cpp` (`BRW_OPCODE_WHILE`),
  `compiler/jay/jay_to_binary.c`: the `nop` before a `while`.

## optimize/divide.ts

- `src/compiler/nir/nir_lower_idiv.c` (Copyright © 2015 Red Hat; itself after
  LLVM's AMDGPU backend) and `nir_opt_idiv_const.c` (Copyright © 2018
  Intel Corporation), under the same license: how divisions are made of
  products.

## state/, device.ts

- `genxml/xe2.xml` and those it imports, `gen125.xml` to `gen40.xml`:
  `packets.ts`, which `tools/genxml.mjs` makes of them (and does as
  `genxml/gen_pack_header.py` does).
- `gallium/drivers/iris/iris_state.c` (not of `src/intel/`; Copyright © 2017
  Intel Corporation, the same license): what a batch begins with, what's
  written back and forgotten when, and what a pipeline's commands say.
- `gallium/drivers/iris/iris_pipe_control.c` (the same): what's written back
  is only there once a write after it is.
- `vulkan/genX_shader.c`, `genX_gfx_state.c`, `genX_cmd_buffer.c`: system
  values, triangles' rasterization, times, and flushes.
- `isl/isl_surface_state.c`, `isl_emit_depth_stencil.c`, `isl_gfx20.c`,
  `isl.c`: `surfaces.ts`.
- `common/intel_urb_config.c`, `dev/intel_hwconfig.c`,
  `dev/intel_device_info.c`: `limits.ts`.
- `common/intel_guardband.h`, `common/intel_sample_positions.c`: the viewport,
  and where samples are.

## The simulated EU (kernel/tests/xe2/eu/)

- `compiler/jay/jay_lower_scoreboard.c`, `compiler/brw/brw_lower_scoreboard.cpp`:
  `waits.ts`.
- `compiler/brw/brw_thread_payload.cpp`, `compiler/jay/jay_from_nir.c`:
  `start.ts`, and what a target's message has in it.
- `compiler/brw/brw_eu.h`, `brw_sampler.c`, `compiler/gen/gen_enums.h`,
  `gen_encoding.cpp`: `units.ts`, the bits of descriptors.
- `compiler/brw/brw_workaround.cpp`, `brw_to_binary.cpp`: `index.ts`, the
  same faults as `workarounds.ts`.
