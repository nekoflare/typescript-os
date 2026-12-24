# The yardstick

Mesa's code for the shaders the desktop draws with, on the Arc B580, to
measure ours (`src/gfx/xe2/`) by, and the tools that read and check either.
All of it runs on the build machine, without the card: nothing here opens
`/dev/dri`, but for `executor`, which is only built (below). None of it is in
the system.

```sh
tests/xe2/yardstick/build.sh                 # from kernel/; once, a few minutes with J=2
node tests/xe2/yardstick/yardstick.mjs       # all 27 pipelines, about a minute
```

`build.sh` copies the ports' Mesa sources (26.3.1) to
`~/.cache/jsos-staged/xe2-mesa` (`$XE2_MESA`) and builds the compilers and
Intel's tools for the host. Nothing is downloaded. Below, `$B` is
`$XE2_MESA/build/src/intel`.

## Our shaders by Mesa's compilers

`yardstick.mjs` has the compositor, the HAL and the triangles' rays make their
pipelines on a device that only notes them (`corpus.ts`), so there's no copy
of a shader or a state here. There are 27 entry points and, as it happens, 27
pipelines: the triangles' eight are there for 1 and for 4 samples, whose
shaders differ. Each entry point is written as GLSL (`glsl.ts`, from the tree
that `wgsl-check.ts` makes), which `glslangValidator` makes SPIR-V of, and
`xe2c` compiles that by both of Mesa's compilers, jay (its default for Xe2)
and brw.

For each pipeline (`compositor-frosted`, `hal-shade-lit`,
`triangles4-direct`...) there is, in `$XE2_MESA/out`:

| File                                        | What                                                                                |
| ------------------------------------------- | ----------------------------------------------------------------------------------- |
| `NAME.wgsl`, `.pipeline.json`               | the module, and its state: formats, blending, samples, depth, vertices, bind groups |
| `NAME.vert`, `.frag`, and those with `.spv` | GLSL and SPIR-V                                                                     |
| `NAME.jay.json`, `.brw.json`                | what the state needs of the code (below)                                            |
| `NAME.jay.vs.code`, `.fs.code`              | machine code, and the same of brw                                                   |
| `NAME.jay.vs.asm`, `.fs.asm`                | that as text                                                                        |
| `NAME.jay.fs.constants`                     | the shader's constant arrays, if it reads any from memory                           |
| `table.txt`                                 | instructions, bytes, messages, loops, cycles (Mesa's guess), scratch                |

Options: `--out DIR`; `--pull` (uniforms are loaded, not pushed);
`--nocompact` (all instructions have 16 bytes, as our encoder's); `--any`
(SIMD32 as well); `--glsl` (stop at SPIR-V, without Mesa); and parts of names.
**To compare with ours**, whose uniforms are loaded and whose instructions
aren't compacted:

```sh
node tests/xe2/yardstick/yardstick.mjs --pull --nocompact --out ~/.cache/jsos-staged/xe2-mesa/out-pull
```

`xe2c` by itself, for any pair of SPIR-V shaders whose entry is `main`:

```sh
INTEL_SIMD_DEBUG=fs16 $B/yardstick/xe2c --vs A.spv --fs B.spv --out PREFIX [--samples N] [--targets N] [--pull] [--apart]
```

`--apart`: neither counts on what the other does, so that each goes with others
as well. (Linked, a varying that's always 1 isn't passed on, and the fragment
shader has it as a constant.) `state/mesa.mjs` needs that, as a device's shaders
are compiled one by one.

`INTEL_DEBUG=no-jay` has brw do it, `INTEL_DEBUG=vs,fs` prints how it's
compiled, step by step, and `JAY_DEBUG=sync` has jay wait after every
instruction (`noopt`, `nosched`, `strict`: its README).

### What's in the JSON

- `binding_table`: what's at which index. Color targets first (0 on), then
  what the entry uses, by group and binding, then `constants` (group 1000).
  One with `"used": false` has a place but isn't read: a uniform buffer that's
  wholly pushed.
- `samplers`: the same for the sampler table.
- `push_sizes[0]`: how many bytes of the uniform buffer, from its beginning,
  are pushed as constants. What's indexed as it runs is still loaded.
- `dispatch_grf_start_reg` (vertex) and `dispatch_grf_start_reg_16`
  (fragment): where pushed constants begin; after them come the URB's data.
- `vue_slots`, `urb_entry_size` (in 64 bytes), `urb_read_length`: the vertex's
  outputs. `sbe`: from which slot on they're read for the fragment shader.
- `uses_vertexid`, `uses_firstvertex`, ...: what the vertex fetcher adds.
  Mesa's vertex number is its own plus the first vertex.
- `total_scratch`: bytes for each thread. The rest are `prog_data`'s fields
  (`compiler/brw/brw_compiler.h` says what each is); how they become packets is
  in Mesa's `vulkan/genX_shader.c` and `gallium/drivers/iris/iris_state.c`.

### What isn't as it would be in a browser

- Clip space is WebGPU's, y up: the viewport has to turn it over.
- `discard` is a demotion to a helper, as WGSL has it. A sample mask counts
  with one sample, too.
- Reads beyond a buffer's end aren't guarded against in the code.
- That the GLSL says the same as the WGSL is measured: `eu/mesa.test.mjs` runs
  the code of `out-pull`, by both compilers, on a simulated EU, and compares it
  with what the WGSL's text comes to.

## Reading and checking code

```sh
$B/compiler/gen/gentool disasm -p bmg [-v] [--hex] [--translated-sends] X.code
$B/compiler/gen/gentool asm -p bmg X.asm -o X.code
$B/compiler/gen/gentool check-roundtrip CASES.txt       # lines of: bmg | bytes | text
$B/compiler/gen/gentool region -p bmg ...               # which bytes a region is
```

`disasm` is the validator as well: what breaks the EU's rules has a line with
`ERROR:` after it, and the exit status isn't 0. Four things to know:

- `sync` gets `Destination horizontal stride must not be 0` for Mesa's own
  code. That's the validator's strictness, not a fault (`yardstick.mjs` leaves
  the line out). An encoder that sets the stride to 1 doesn't get it.
- Text made without `-v` leaves regions out: assembled again it's as good, but
  not the same bytes. With `-v` and without compaction it's the same but for
  bits that don't count (the second source of `math` with one, `sync`'s
  destination).
- `asm` doesn't take `sr0.2` (the mask of what's dispatched), which
  `disasm` prints.
- `intel_compiler_gen_tests`, next to it, are its own tests; its cases are in
  Mesa's `src/intel/compiler/gen/tests/*.txt` (few of them for `bmg`; the
  code here is a better test of an encoder).

Intel's own disassembler, `iga64` (from `intel-graphics-compiler`), is a
second opinion that isn't Mesa's. It reads all the code here. (Its assembler
refuses Mesa's last messages, which wait for something but have no token.)

```sh
iga64 -d -p=2 X.code          # -Xprint-bits: with the bits it's of
iga64 -a -p=2 -Xauto-deps X.asm -o X.code
```

The second finds out by itself what has to be waited for, without looking
over branches: `waits/intel.test.mjs` holds that against ours.

`ocloc` compiles OpenCL C for the card, without it, for how Intel's compiler
does a thing; the code's text is a hidden file, `.text.KERNEL.asm`:

```sh
ocloc compile -file K.cl -device bmg -out_dir O
ocloc disasm -file O/K_bmg.bin -device bmg -dump D
```

## Reading and checking batches

```sh
$B/yardstick/xe2decode FILE [--engine render|compute|copy]
```

FILE is pieces of memory, one after another: address and size in bytes (64
bits each, little endian), then the bytes; the first is the batch. Every
command is printed with its fields, and what it points to: states, binding
tables, vertices, shaders disassembled. It reads; it doesn't judge: a packet
that's missing, or a value that makes no sense, isn't reported.

(`$B/tools/aubinator` reads AUB files, `aubinator_error_decode` what Linux
writes down when the GPU hangs, xe's `devcoredump` too.)

Batches of Mesa's drivers to compare ours with can't be had this way:
`intel_stub_gpu` pretends i915's interface only, not xe's, and running a
Vulkan driver under it isn't something to do on this machine.

## On the card, later

**Not before the user has said when.** The card draws their desktop, and a
shader that hangs can end the session. `card/` is the way there: whole batches
of ours, step by step, each tried on a simulated card before
([its README](card/README.md)).

Our compiler's shaders count their loops' turns and end after so many
(`turns` in `src/gfx/xe2/compile.ts`, which `createDevice()` takes, too): for
the first runs some thousands are enough, for small pictures. It mustn't be
`null` there. Mesa's code for our shaders doesn't count, unless the GLSL it's
made from does (`turns` of `yardstick/glsl.ts` and of `state/mesa.mjs`'
`compile()`): on a card it has to. Before a shader divides integers by a
variable, `math.inv` has to be measured for whole divisors up to 2^24 (`card/`'s
step 11 does for 16384 of them).

`$B/executor/executor` is built and has never been run. It opens the first
Intel GPU as an ordinary user, by xe's interface, even for `-d list`, and runs
compute shaders in gentool's text from a Lua script:

```sh
$B/executor/executor SCRIPT.lua
```

Mesa's `src/intel/executor/examples/` has some for Xe2 (`gfx20.*.lua`:
sampler, shared memory, block messages), and `executor.1` is its manual. What
it can't do is draw: it has no fragment or vertex shaders, no render targets
and no URB. So instructions, regions, `math`, scoreboards, the sampler and
memory messages can be tried with it; a shader of ours needs what it's given
put into registers first, and a store instead of its last message. Payloads,
interpolation and render target writes are for whole batches (`card/`).
