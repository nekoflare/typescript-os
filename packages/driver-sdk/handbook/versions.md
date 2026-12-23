# Versions, and what's promised

**Interface 1 isn't final yet.** Until it is, a driver may have to be built again for a newer kernel. From then on, what follows holds.

## The promise

A driver that's built once, for driver interface N, works with every later kernel that runs on x86-64, without being built again. The interface is `tsos:driver`, with the types of `api/N.d.ts`, and what's under it, which compiled code calls (`abi.txt`; you never see it).

The interface has one number, which only grows: 1, 2, 3. Interface 2 has all that 1 has, with the same meaning, and more. Nothing is ever taken out, or comes to mean something else.

What's a promise:

- every name in the [reference](reference.md), its type, and what's said there;
- that an option with an unknown name is refused, with a TypeError. So a later interface can give the name a meaning, and no older driver changes its behaviour by that;
- that nothing else is there: a global or a built-in that isn't in the reference is `undefined`, on every kernel;
- the format of the two files, and `/boot/drivers/other`;
- what `tsos-driver try` goes by, so that it can say of any kernel how a driver did: that these drivers are in `/drivers/other` of an image's first partition, a FAT one at 1 MiB, and these lines of the log, whose `WHY` may be anything:

```text
drivers: loaded /boot/drivers/other/NAME.sys ...
NAME: DEVICE: started
NAME: DEVICE: not taken
NAME: DEVICE: failed: WHY
NAME: DEVICE: problem: WHY
NAME: DEVICE: FUNCTION: WHY
NAME: timer: WHY
NAME: Uncaught WHY
NAME: it hangs, and is ended
devices: NAME failed on DEVICE: WHY
drivers: /boot/drivers/other/NAME...: WHY
```

What isn't:

- messages of errors, and the log's other lines. Don't compare them;
- how long things take, how many vectors or how much memory there is, addresses, the order of devices and their names (`eth0`);
- that a device has the driver: another driver may match it better;
- how built-ins behave that the driver, or a package in it, has replaced or deleted. (Adding to them is fine.)

## Which number to take

`"tsos": { "interface": 1 }` in `package.json` says which interface the driver is written against. The SDK checks the driver against that one's types, and the kernel gives it that one, however new both are. So take the lowest that has what you need: the driver then runs on the most kernels. An SDK has all interfaces there have been, and a newer SDK builds for older kernels.

A kernel that's too old refuses the driver, and says so in the log and in Devices: `mydriver.sys needs driver interface 2; this kernel has 1`.

`kernelInterface` is the number the kernel has, which may be more than the driver's own. It's for the log; what the driver can call doesn't depend on it.

```ts
log(`made for interface 1, on a kernel that has ${kernelInterface}`);
```

## A driver's own versions

`version` in `package.json` is the driver's, and ends up in the `.inf` as `DriverVer`. A new version replaces the old one's two files, both of them: the `.inf` has the `.sys` file's hash. The same source, built twice with the same SDK and the same Clang, gives the same bytes.

Give your driver a name nobody else will have, with yours in it for example: `jane-rtl8139`. All drivers from outside are in one folder, `/boot/drivers/other`, where a file replaces the one that has its name. The system's own drivers aren't there: they're beside it, in `/boot/drivers`, and a later kernel may well bring one that's called `rtl8139`, too. Then there are both. Of two that match a device equally well, yours has it; what only the system's matches stays the system's.
