# JSOS

An operating system written in TypeScript/JavaScript and compiled ahead of time
to native code through LLVM IR.

## Layout

- `compiler/` — `jsosc`, the JS → LLVM IR compiler (Rust, parser: oxc)
- `runtime/src/` — the runtime the generated code links against (C for now; `gc.c` is the heap, `jsstring.c` the strings, `object.c` objects, arrays and properties, `function.c` calls and closures, `builtins.c` the built-in objects, `map.c` Map, `number.c`/`numparse.c` number-to-string and back)
- `kernel/` — the kernel: `src/*.ts` (TypeScript, the kernel proper; npm packages it imports are bundled in by esbuild), `platform/` (Limine entry, serial, heap memory in C), `linker.ld`, `Makefile`
- `runtime/tests/` — C unit tests for the runtime (each defines `jsos_main`)
- `tests/cases/` — end-to-end test programs (`*.js` + `*.expected`; a line `// expect-trap MESSAGE` means the program must trap with that message)
- `tests/errors/` — programs jsosc must reject (first line: `// error LINE:COL: MESSAGE`)
- `TODO.md` — everything missing, known bugs and open decisions

## Usage

    cd compiler
    cargo run -- input.js -o out.ll
    clang -O2 -march=x86-64-v3 out.ll ../runtime/src/ops.c ../runtime/src/jsstring.c ../runtime/src/object.c ../runtime/src/function.c ../runtime/src/builtins.c ../runtime/src/map.c ../runtime/src/number.c ../runtime/src/numparse.c ../runtime/src/jsmath.c ../runtime/src/gc.c ../runtime/src/host.c -o out
    cargo test          # runs tests/cases/*.js, tests/errors/*.js, runtime/tests/*.c and boots the kernel

The kernel (needs clang, ld.lld, xorriso, Limine and QEMU with KVM on an x86-64-v3 host):

    cd kernel
    npm install         # tsc, esbuild and the npm packages the kernel uses
    make run            # build build/jsos.iso and boot it, serial on stdio
    make test           # boot headless and compare the serial output with test.expected

Hardware/host functions come from the special module `jsos:intrinsics`
(currently `print`, which writes ToString of its argument and a newline, and `gc`, which forces a collection). `async`, `await` and `Promise` compile to a runtime trap.

## License

MIT (see `LICENSE`). Vendored third-party code keeps its own license header
(`runtime/src/jsmath.c`: Arm's pow from musl, MIT).
