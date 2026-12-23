# The first driver

## What you need

- node 22 or later, Clang and LLD to build a driver (others than `clang` and `ld.lld` by `TSOS_CLANG` and `TSOS_LLD`),
- QEMU and mtools to try it, on a computer with KVM,
- a disk image of TypeScriptOS, `tsos-x86_64.hdd`: the newest is `tsos-x86_64.hdd.zst` of [its repository's release `latest`](https://github.com/nekoflare/typescript-os/releases/tag/latest), which `unzstd` unpacks. (An image from before there was an SDK takes no driver made with it.) `make` in the repository makes one too, with much more to install first,
- the SDK. It isn't on npm yet: `npm install` and `npm pack` in the repository's `packages/driver-sdk` make `tsos-driver-0.1.0.tgz`. Install that in the folder your drivers are going to be in, with `npm install ./tsos-driver-0.1.0.tgz`.

## A folder for it

```console
$ npx tsos-driver new first
first/src/main.ts is the driver. Next:

  cd first
  npm install
  npm run build
  npm run try -- --image tsos-x86_64.hdd
$ cd first
$ npm install
```

(npm may say that it blocked esbuild's install script: esbuild works without it.)

There's a driver in `src/main.ts` already, which does a little of everything. (`--template net`, `sound` and `usb` give others.) To begin with, put this in its place:

```ts first/src/main.ts
import { defineDriver, log } from "tsos:driver";

const ID = 0x00;
const INVERT = 0x04;

defineDriver({
  name: "first",
  title: "QEMU's educational device",
  manufacturer: "QEMU",
  class: "System",
  matches: [{ vendor: 0x1234, device: 0x11e8 }],
  start(dev) {
    const regs = dev.bar(0);
    const id = regs.read32(ID);
    if ((id & 0xff) !== 0xed) return null;

    regs.write32(INVERT, 0x0000ffff);
    log(`${dev.path} says ${regs.read32(INVERT).toString(16)}`);

    return { status: () => `version ${id >>> 24}` };
  },
});
```

The device is one that QEMU has for learning: `package.json` has `"qemu": ["-device", "edu"]`, which puts it into the machine.

- `matches` says which devices the driver is for, here one by its PCI IDs. When the system finds one, it loads the driver and calls `start` with it.
- `dev.bar(0)` is the device's registers, the memory its first base address register points to. What's at 0 says which device it is, and what's written at 4 comes back with every bit the other way round.
- `start` gives null for a device that isn't the driver's after all, and otherwise an object: `status` is what Devices says of the device.
- `name` is the files' name, too.

## Build it

```console
$ npm run build
first.sys: 11 KB, driver interface 1
```

That checks the types, compiles the driver, and checks the result as a kernel would. `dist/` has `first.sys`, `first.inf` and `first.sys.debug`, which is for finding lines in a crash and stays with you. What's wrong is said with its line. With `regs.read32("ID")` in the driver:

```console fails with read32(ID) => read32("ID")
$ npm run build
src/main.ts:14:28: error: TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.
```

## Try it

`try` builds the driver, puts it into a copy of the image, and starts that in QEMU. The system's log is in the terminal, its desktop in a window. Say once where the image is, with `TSOS_IMAGE` or `--image`:

```sh
export TSOS_IMAGE=~/typescript-os/tsos-x86_64.hdd
npm run try
```

In the system, `lsdev` in the Terminal (Ctrl+Alt+T) shows each device with its driver and its status, and Devices, in the Start menu, does with a window. With `--headless` there's no window, and it ends when the driver has started or failed, with exit code 0 or 1, so a script can use it:

```console image
$ npx tsos-driver try --headless
first.sys: 11 KB, driver interface 1
...
drivers: loaded /boot/drivers/other/first.sys at 0xffffffffc0023000, 4096 bytes of code
first: /PCI0/00:02.0 says ffff0000
first: /PCI0/00:02.0: started
first: started, on /PCI0/00:02.0
```

## Put it on a computer

The driver is `first.sys` and `first.inf`, on a USB stick for example. In TypeScriptOS, open the stick on the desktop, then Devices, and press Add: Have Disk there takes the folder with the two files, and the driver starts at once. (A newer version of one that's running starts with the next restart.) That puts them into `/boot/drivers/other`. They can be copied there by hand too, as root; the system then reads them when it starts the next time. To take the driver away, delete them.

A system without the userland can't write to `/boot`. Then, or if a system doesn't start, it's done from another one: the folder is `drivers/other` on the disk's first partition, a FAT one.

`npx tsos-driver install --image FILE` puts them into an image, for good.

A driver can do all that the kernel can: a wrong one can stop the whole system.

Next: [a driver that uses all a PCI device has](devices.md).
