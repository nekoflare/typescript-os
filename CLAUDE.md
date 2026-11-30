# JSOS

## Design

@DESIGN.md

`DESIGN.md` (imported above; read it if it isn't there) is what's decided about how the system is made. Nothing may deviate from it: no code, no document, no item in `TODO.md`. If a task seems to need that, stop and ask. Decisions are changed and added only when that's asked for or agreed to, and go there, in the same commit as what follows from them; not in `TODO.md`.

## Workflow

- Commit when you finish a task, without being asked. One commit per task, so history stays easy to bisect. Run `cargo test` (in `compiler/`) first and make sure it passes.
- Commit directly to `master`; no feature branches.
- Keep `TODO.md` up to date with anything missing, known bugs and open decisions. It's only that list: no decisions or directives, no descriptions of what there is, no finished items (take an item out when it's done).
