# tsos-driver

Drivers for TypeScriptOS, in TypeScript. A driver is compiled to machine code, once: two files, `NAME.sys` and `NAME.inf`, which work with every kernel that has the driver interface they were made for, or a later one. This is the first version, with interface 1: drivers of PCI and USB devices, among them network cards, sound outputs and USB's serial ports, for x86-64. The [handbook](handbook/README.md) starts with [a first driver](handbook/first-driver.md).

**Interface 1 isn't final yet.** Until this says it is, a later kernel may refuse a driver made now, and it has to be built again.

## What it needs

node 22 or later, and Clang and LLD (tested with 23.1.4 only). To try a driver: QEMU, a computer with KVM, mtools, and a disk image of TypeScriptOS, `tsos-x86_64.hdd`: unpack (`unzstd`) `tsos-x86_64.hdd.zst` of the repository's [release `latest`](https://github.com/nekoflare/typescript-os/releases/tag/latest), or have `make` in the repository make one. `llvm-symbolizer` names lines in crashes.

The package isn't on npm yet. In the repository, `npm install` and `npm pack` in `packages/driver-sdk` make `tsos-driver-0.1.0.tgz`, which has all of it: nothing else of the repository is needed.

## Use

```sh
npm install ./tsos-driver-0.1.0.tgz   # in the folder that your drivers will be in
npx tsos-driver new mydriver
cd mydriver
npm install
npm run build
npm run try -- --image ~/tsos-x86_64.hdd
```

`src/main.ts` is a driver that works, for a device QEMU has: `new --template` says which.

| Template | The device                   | The driver has                     |
| -------- | ---------------------------- | ---------------------------------- |
| `edu`    | QEMU's educational device    | registers, interrupts, DMA         |
| `net`    | Intel 82574L, a network card | rings of descriptors, `addNetwork` |
| `sound`  | Intel 82801AA, AC'97         | a list of buffers, `addSound`      |
| `usb`    | FTDI FT232, a serial adapter | USB requests, `addSerial`          |

The commands work on the current folder, or on `-C DIR`:

| Command     | Does                                                                                                                                                                                                                                                                                                                                                |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `build`     | Checks the types, compiles, and checks the two files with the kernel's own code. They're `dist/NAME.sys` and `dist/NAME.inf`; `dist/NAME.sys.debug` is for `symbolize`, and stays with you                                                                                                                                                          |
| `try`       | Builds, and starts a copy of the image in QEMU with the driver. What's after `--` is QEMU's: `npm run try -- -- -m 8G`. With `--headless` there's no window: it ends with 0 once the driver has started (`--stay S`: S seconds later, if nothing went wrong until then), and with 1 if it fails, or hasn't started after 60 seconds (`--timeout S`) |
| `install`   | Builds, and puts the driver into the image itself                                                                                                                                                                                                                                                                                                   |
| `check`     | Says whether a kernel would take the files in `dist/`, or those of any `.inf`                                                                                                                                                                                                                                                                       |
| `symbolize` | Prints a system's log with the driver's functions and lines after the addresses in it                                                                                                                                                                                                                                                               |

`TSOS_IMAGE` says which image without `--image`. `TSOS_CLANG`, `TSOS_LLD`, `TSOS_SYMBOLIZER` and `TSOS_QEMU` name other programs than `clang`, `ld.lld`, `llvm-symbolizer` and `qemu-system-x86_64`.

On a computer with TypeScriptOS, Devices installs the two files from any folder (Add, then Have Disk); copied into `/boot/drivers/other` by hand, they're there from the next start on. A driver can do all that the kernel can: use only those you trust.

## The driver's folder

`package.json` says what isn't in the source:

```json
"tsos": {
  "interface": 1,
  "provider": "Jane Doe",
  "qemu": ["-device", "edu"]
}
```

`interface` is the oldest driver interface it's to work with, `provider` whose driver it is, and `qemu` the device `try` puts into the machine. The driver's version is the package's.

A driver has ECMAScript's built-ins, what `tsos:driver` exports (`api/1.d.ts`), and `console`, timers and `queueMicrotask`. npm packages that need nothing else work in it: they become part of the `.sys`. There's no `import()` of a name that's only known when the driver runs, no worker, and no `await` at the top level, which may touch no hardware either: `build` runs it, on your computer, to learn what the driver matches.

## Working on it

`npm test` builds the templates as somebody would who installed the package, and needs mtools, but no virtual machine. `node handbook/check.mjs` builds the handbook's drivers, and with `--image` tries them. `build.mjs` makes `dist/` of `src/`, the compiler (`../../compiler/`) and the kernel's code that reads drivers (`../../kernel/src/loader/`). `abi.txt` is what a driver's machine code has of the kernel.
