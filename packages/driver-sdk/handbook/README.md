# Drivers for TypeScriptOS

A driver for TypeScriptOS is a program in TypeScript. `tsos-driver`, the driver SDK, compiles it to machine code and makes two files of it, `NAME.sys` and `NAME.inf`, which go into `/boot/drivers/other`. They work with every kernel that has the driver interface they were built for, or a later one, so a driver is built once.

- [The first driver](first-driver.md), in ten minutes
- For each kind of device:
  - [A PCI device](devices.md): registers, memory it reaches, interrupts
  - [A network card](network.md)
  - [A sound output](sound.md)
  - [A USB device](usb.md)
  - [A serial port](serial.md)
- [TypeScript and npm packages](typescript.md) in a driver
- [Debugging](debugging.md)
- [Versions, and what's promised](versions.md)
- [The .inf file](inf.md)
- [Reference](reference.md) of all there is in `tsos:driver`

What a driver from outside can't be written for yet: disks, displays, input devices, host controllers, and devices that only ACPI or a device tree describes. Such drivers are part of TypeScriptOS's own sources. Drivers are for x86-64 only.

Every command and every piece of code here was run: `node check.mjs` takes them out of these pages, builds the drivers and compares what's printed, and with `--image tsos-x86_64.hdd` tries them in QEMU too. `node reference.mjs` makes the reference of the interface's types.
