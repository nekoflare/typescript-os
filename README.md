# TypeScriptOS

An operating system written in TypeScript, kernel and drivers included. The desktop is React 19 from npm, drawing Windows 95.

It runs in a browser tab: **https://tsos.catfla.re**. Pick `user` and press OK; there's no password.

![A Windows 95 style desktop with DOOM, Minesweeper, and fastfetch in Bash saying the CPU is x86-64.js](.github/pictures/doom-and-bash-classic.png)

The Bash in that picture is GNU Bash, the same x86-64 binary that goes on the disk image. Browsers don't run x86-64 binaries, so the tab also contains an x86-64 CPU, written in TypeScript, which compiles whatever runs often to JavaScript. It tells programs it's `GenuineIntel`, because glibc underestimates processors from makers it doesn't know.

GCC works in there too. The first hello world is slow, because GCC is still being downloaded while it compiles. After that it's a few seconds.

On a computer of its own there's no browser underneath, and no Node. A compiler of its own, [`jsc`](https://github.com/nekoflare/jsc), turns the TypeScript into C ahead of time, and the result is a kernel that boots from a disk image. It compiles JavaScript as it's specified, so npm packages that don't need Node can go into the kernel unmodified. One of them plays chess.

Some C is written by hand: the runtime, garbage collector included, and what TypeScript can't do, like page tables. That's about 32,000 lines, next to some 310,000 of TypeScript in the kernel. Drivers are started with `new Worker()`. None of the TypeScript runs inside an interrupt: C notes which one it was, and the driver hears of it from its event loop.

If React falls over, you get the Windows 9x blue screen, and Enter gives you a fresh desktop. It's an error boundary.

There's an Internet Explorer. With everything compiled in advance, the system has no JavaScript interpreter, so on an operating system made of JavaScript the web browser shows you the `<noscript>`. Only in the browser version do pages' scripts run, on the engine of the browser outside.

That version gets online by dial-up. The modem trains for about twelve seconds. At the other end is a simulated rack of switches and routers, where a crossover cable in place of a straight one means no link, and a phone line plugged into nothing means `NO CARRIER`. It takes an account, and those are given out by hand.

If 1995 is too gray, there's an icon called "Switch to W7".

![The same desktop as Windows 7: a chess game, and Bash, where GCC has compiled a hello world in 3.4 seconds](.github/pictures/gcc-and-chess-aero.png)

The disk image can have Wine on it as well. So far it has been tried with Notepad, winecfg, message boxes and console programs. The system has also booted on [a phone](art/oneplus_nord_n10_screensaver.jpg), a OnePlus Nord N10, where the camera is a hole in the screen saver.

## What's broken

Internet Explorer doesn't check HTTPS certificates, and doesn't mention it, so don't type in a password you care about. An error while it's drawing its window takes the entire desktop down.

DOOM has no sound and can't save. There's also a ray traced DOOM, which doesn't start in Firefox. Emoji, Chinese, Japanese and Korean come out as boxes. On real hardware the whole system uses one CPU core. Windows 95 file sharing is implemented, but hasn't been tried with Windows 95.

[TODO.md](TODO.md) has the rest, about four hundred items of it.

## Building it

On x86-64 Linux with KVM, you need git, curl, make, a recent node, Clang and LLVM with LLD, QEMU, `sgdisk`, mtools, `uuidgen` and e2fsprogs 1.47.1 or later. The first build also makes the bootloader, which takes a few minutes and [a few more tools](ports/README.md#building).

```sh
git clone --recurse-submodules https://github.com/nekoflare/typescript-os
cd typescript-os
(cd jsc && npm install)
(cd kernel && npm install)
make run
```

You get the desktop in QEMU, without Bash, GCC or Wine: those are a separate and longer build. If you'd rather not build anything, there's a [disk image of the newest master](https://github.com/nekoflare/typescript-os/releases/tag/latest), also without them.

[HACKING.md](HACKING.md) has that longer build, how to run the browser version on your own machine, and everything else technical. A driver for a device of yours takes none of it: the [driver SDK](packages/driver-sdk/README.md) needs node, Clang and that disk image.

## License

The code is [MIT](LICENSE), except for what came from elsewhere. Most of the icons and the sounds are Microsoft's, the DOOM levels are id Software's shareware ones, and none of that becomes MIT by being in this repository.
