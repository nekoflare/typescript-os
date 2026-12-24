# Notices

This driver follows Linux's drivers for the same card, `xe`
(`drivers/gpu/drm/xe/`) and the display side of `i915`
(`drivers/gpu/drm/i915/display/`), as of Linux v7.3: registers and their bits,
the order of what's done, tables of values and workarounds are taken from
them, and some functions are ports of theirs to TypeScript. Those files are
under the MIT license:

```text
Copyright © 2006-2026 Intel Corporation
Copyright (c) 2006 Dave Airlie <airlied@linux.ie>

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

What's taken from which file is below, by the part of the driver it's in; a
file whose copyright line isn't one of those above is named with its own.
Paths are Linux's; `xe/` is `drivers/gpu/drm/xe/`, `display/` is
`drivers/gpu/drm/i915/display/`.

## Registers (`regs/`)

Names, offsets and fields, each with its file and line (`from`):
`xe/regs/xe_gt_regs.h`, `xe_guc_regs.h`, `xe_irq_regs.h`, `xe_regs.h`,
`xe_hw_error_regs.h`, `xe_pcode_regs.h`, `xe_engine_regs.h`,
`xe/xe_pcode_api.h`, `xe/xe_pat.c`; `display/intel_display_regs.h`,
`skl_universal_plane_regs.h`, `intel_cursor_regs.h`, `intel_cx0_phy_regs.h`,
`skl_watermark_regs.h`, `intel_gmbus_regs.h`, `intel_vrr_regs.h`. Which bits
are set, and why: `xe/xe_wa.c`, `xe/xe_tuning.c`, `xe/xe_hw_engine.c`.

## The card and its GT (`look.ts`, `pcode.ts`, `gt.ts`, `irq.ts`, `registers.ts`)

What's read to know the card, and what it should be: `xe/xe_pci.c`,
`xe_device.c`, `xe_step.c`, `xe_survivability_mode.c`, `xe_hw_error.c`,
`xe_vram.c`, `xe_ttm_stolen_mgr.c`, `xe_hwmon.c`, `xe_guc_pc.c`. The power
controller's mailbox: `xe/xe_pcode.c`. Forcewake: `xe/xe_force_wake.c`. Fuses
and clocks: `xe/xe_gt_topology.c`, `xe_gt_clock.c`. Steering, its tables
included: `xe/xe_gt_mcr.c`. Workarounds and tuning of the GT: `xe/xe_wa.c`,
`xe_tuning.c`. Its reset: `xe/xe_gt.c`. Interrupts: `xe/xe_irq.c`. Reading 64
bits: `xe/xe_mmio.c`.

## Memory (`vram.ts`, `ggtt.ts`, `space.ts`, `cache.ts`)

What an entry of the GGTT and of page tables is, and in which order they're
written: `xe/regs/xe_gtt_defs.h`, `xe/xe_ggtt.c`, `xe/xe_pt.c`, `xe/xe_vm.c`.
The tables of PAT and MOCS: `xe/xe_pat.c`, `xe/xe_mocs.c`. Where compression's
state is: `xe/xe_vram.c`. The L2 between the CPU and video memory, and what
empties it: `xe/xe_gt.c`, `xe/xe_device.c`. The GGTT's TLB:
`xe/xe_guc_tlb_inval.c`.

## The display (`display/`)

What's read of the firmware's mode, and the order in which a pipe goes off and
on: `display/intel_display.c`, `intel_ddi.c`, `intel_vblank.c`,
`intel_cdclk.c` (`state.ts`, `mode.ts`). The PHY's message bus, its PLL's
words, their tables and how others are worked out: `display/intel_cx0_phy.c`,
`intel_cx0_phy_regs.h`; its levels: `display/intel_ddi_buf_trans.c`
(`phy.ts`, `pll.ts`). HDMI's infoframe: `display/intel_hdmi.c` (`mode.ts`).
The timings of modes that have a name or a code: `drivers/gpu/drm/drm_edid.c`,
"Copyright (c) 2006 Luc Verhaegen (quirks list), Copyright (c) 2007-2008 Intel
Corporation, Jesse Barnes, Copyright 2010 Red Hat, Inc." (`timings.ts`).
The monitor's bus: `display/intel_gmbus.c` (`gmbus.ts`), and whether one is
there: `display/intel_hotplug_irq.c` (`display.ts`). Planes and the pointer:
`display/skl_universal_plane.c`, `intel_cursor.c` (`plane.ts`, `cursor.ts`).
A pipe's interrupts: `display/intel_display_irq.c` (`blanks.ts`,
`underruns.ts`).
The display's buffer and watermarks: `display/skl_watermark.c`
(`watermarks.ts`). Power: `display/intel_display_power.c`,
`intel_display_power_well.c`, `intel_pmdemand.c` (`wells.ts`, `mode.ts`).

## GuC (`guc/`)

After `xe/xe_uc_fw.c` and `xe/abi/uc_fw_abi.h` (`file.ts`), `xe/xe_guc.c`,
`xe/xe_uc_fw.c`, `xe/xe_wopcm.c` and `xe/abi/guc_errors_abi.h` (`load.ts`),
`xe/xe_guc_ads.c`, `xe/xe_guc_fwif.h` and `xe/abi/guc_capture_abi.h`
(`ads.ts`), `xe/xe_guc_log.h` (`memory.ts`), `xe/xe_guc.c`, `xe/xe_guc_ct.c`
and `xe/abi/guc_communication_ctb_abi.h`, `guc_messages_abi.h`,
`guc_actions_abi.h` and `guc_klvs_abi.h` (`channel.ts`, `guc.ts`),
`xe/xe_guc_submit.c` (`submit.ts`), `xe/xe_guc_tlb_inval.c`,
`xe/xe_guc_hwconfig.c` (`guc.ts`), `xe/xe_guc_pc.c` and
`xe/abi/guc_actions_slpc_abi.h` (`slpc.ts`): the layouts, the numbers and the
order of what's done.

## Engines (`engines.ts`, `context.ts`, `ring.ts`, `queue.ts`, `golden.ts`, `copy.ts`, `selftest.ts`, `native.ts`)

What each engine is set to before anything runs on it: `xe/xe_hw_engine.c`,
`xe_wa.c`, `xe_tuning.c`, `xe_reg_whitelist.c`, `xe_gt_ccs_mode.c`,
`xe_gt_clock.c` (`engines.ts`). A context's image, its registers and where
they are: `xe/xe_lrc.c`, `xe/regs/xe_lrc_layout.h` (`context.ts`). What a job
is in a ring: `xe/xe_ring_ops.c` (`ring.ts`), and its commands:
`xe/instructions/`. How long one may take: `xe/xe_guc_submit.c`
(`queue.ts`). The first contexts, with the table of state commands and the
workarounds of a context: `xe/xe_gt.c`, `xe_lrc.c`, `xe_wa.c`, `xe_tuning.c`
(`golden.ts`). Copies and fills: `xe/xe_migrate.c`, `xe_bb.c` (`copy.ts`).
What programs may bind: `xe/xe_vm.c` (`native.ts`).
`kernel/tests/arc/linux-words.json` is what those functions make, compiled
from Linux's files, for the tests to compare.

## GuC's firmware

`bmg_guc_70.bin` isn't part of this repository, and not under its license. It's
Intel's, in binary form only: it may be passed on unmodified, with its license
(linux-firmware's `LICENSE.xe`), and not be disassembled. Who builds an image
with it puts both there.
