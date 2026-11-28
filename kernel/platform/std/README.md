# The kernel's C++ standard library headers

The C++ in the kernel (Yoga and its glue: `platform/layout.cpp`,
`platform/cxx.cpp`) is compiled freestanding, against these headers and
clang's own C headers (`stddef.h`, `stdint.h`, `float.h`, `stdarg.h`, ...)
only: `-nostdinc++ -nostdlibinc` in kernel/Makefile. They are what Yoga uses
and no more, written for clang: type traits are its builtins.

Where they differ from the standard, the header says so (`vector<bool>` is a
plain vector of `bool`s; `array<T, 0>` and non-lock-free `atomic`s are
compile errors; failures that would throw trap instead, with
`jsos_trap`, since the kernel is built without exceptions).

What the headers need from the kernel is in `platform/cxx.cpp`: `operator
new`/`delete` on the kernel heap, `std::terminate`, `fmod`/`fmodf`, and the
stdio Yoga's default logger writes with.
