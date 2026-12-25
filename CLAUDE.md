# JSOS

## Design

@DESIGN.md

`DESIGN.md` (imported above; read it if it isn't there) is what's decided about how the system is made. Nothing may deviate from it: no code, no document, no item in `TODO.md`. If a task seems to need that, stop and ask. Decisions are changed and added only when that's asked for or agreed to, and go there, in the same commit as what follows from them; not in `TODO.md`.

## Workflow

- Commit when you finish a task, without being asked. One commit per task, so history stays easy to bisect. Run the tests that what changed can affect first, and make sure they pass: `node tests/run.ts` (at the top level) when the compiler (`jsc/`) or the runtime (`kernel/runtime/`) changed, which are submodules, repositories of their own (it builds and runs every case, on the host and as a kernel, and the kernel's tests; test262 is `tests/test262.py`); for the kernel alone (`kernel/src`, its platform C, the GNUmakefiles), `make test` (at the top level) is enough. Don't run tests that can't be affected.
- Commit directly to `master`; no feature branches.
- A commit message is a title, a blank line, and a body. The title is one short line (72 characters at most; a prefix like `Kernel:` or `Ports:` where it helps) that says what changed, and nothing more. No run-on titles: never the whole description, or several sentences, on the title line. The body says the rest (how, why, what was tried) in paragraphs wrapped at 72 columns.
- Keep `TODO.md` up to date with anything missing, known bugs and open decisions. It's only that list: no decisions or directives, no descriptions of what there is, no finished items (take an item out when it's done).
