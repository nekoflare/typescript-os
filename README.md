# JSOS

An operating system written in TypeScript/JavaScript and compiled ahead of time
to native code through LLVM IR.

## Layout

- `compiler/` — `jsosc`, the JS → LLVM IR compiler (Rust, parser: oxc)
- `runtime/src/` — the runtime the generated code links against (C for now)
- `tests/cases/` — end-to-end test programs (`*.js` + `*.expected`)
- `TODO.md` — everything missing, known bugs and open decisions

## Usage

    cd compiler
    cargo run -- input.js -o out.ll
    clang -O2 out.ll ../runtime/src/ops.c ../runtime/src/host.c -lm -o out
    cargo test          # compiles, links and runs every tests/cases/*.js

Hardware/host functions come from the special module `jsos:intrinsics`
(currently only `print`). `async`, `await` and `Promise` compile to a runtime trap.
