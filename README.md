# JSOS

An operating system written in TypeScript/JavaScript and compiled ahead of time
to native code through LLVM IR.

## Layout

- `compiler/` — `jsosc`, the JS → LLVM IR compiler (Rust, parser: oxc)
- `runtime/src/` — the runtime the generated code links against (C for now; `gc.c` is the heap, `jsstring.c` the strings, `number.c`/`numparse.c` number-to-string and back)
- `runtime/tests/` — C unit tests for the runtime (each defines `jsos_main`)
- `tests/cases/` — end-to-end test programs (`*.js` + `*.expected`; a line `// expect-trap MESSAGE` means the program must trap with that message)
- `tests/errors/` — programs jsosc must reject (first line: `// error LINE:COL: MESSAGE`)
- `TODO.md` — everything missing, known bugs and open decisions

## Usage

    cd compiler
    cargo run -- input.js -o out.ll
    clang -O2 -march=x86-64-v3 out.ll ../runtime/src/ops.c ../runtime/src/jsstring.c ../runtime/src/number.c ../runtime/src/numparse.c ../runtime/src/jsmath.c ../runtime/src/gc.c ../runtime/src/host.c -o out
    cargo test          # runs tests/cases/*.js, tests/errors/*.js and runtime/tests/*.c

Hardware/host functions come from the special module `jsos:intrinsics`
(currently `print`, which writes ToString of its argument and a newline, and `gc`, which forces a collection). `async`, `await` and `Promise` compile to a runtime trap.
