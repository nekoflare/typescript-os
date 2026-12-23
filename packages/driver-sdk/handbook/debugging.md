# Debugging

## The log

The system's log goes to its first serial port, which `npx tsos-driver try` prints, and which `-serial` gives you if you start QEMU yourself. `log` writes a line of it, after the driver's name; `console.log` is the same.

| A line | Says |
| --- | --- |
| `drivers: loaded /boot/drivers/other/first.sys at 0x...` | a device matched, and the file is loaded |
| `first: /PCI0/00:02.0: started` | `start` gave an object: the device works |
| `first: /PCI0/00:02.0: not taken` | `start` gave null |
| `first: /PCI0/00:02.0: failed: WHY` | `start` threw |
| `first: /PCI0/00:02.0: send: WHY` | a function that the system called threw (`interrupt`, `status`, `stop`, `send`, ...). It's said the first time only |
| `first: /PCI0/00:02.0: problem: WHY` | the driver said so with `dev.problem`, or its interrupt was turned off |
| `first: it hangs, and is ended` | it ran for 10 seconds without waiting |
| `first: timer: WHY` | the function of a `timer` threw |
| `first: Uncaught WHY` | a promise was rejected, and nobody handles it: an async function that you called without `await` |
| `drivers: /boot/drivers/other/first.inf, line 3: WHY` | the `.inf` can't be used |
| `devices: first failed on /PCI0/00:02.0: WHY` | the device has no driver, because of that |

If there's no line of the driver at all, no device matches. `lsdev -v` in the Terminal (Ctrl+Alt+T) shows all there are with their resources, and the log lists PCI's near its beginning, with the IDs of those it has no name for. If another driver has the device, its match says more than yours.

`lsdev` and Devices show each device's status, or its problem in red. Devices also takes a driver away from its device (Remove, which calls `stop`) and gives it back (Refresh, which calls `start`), so both can be tried without starting the system again.

## A driver that throws

Errors are JavaScript's, with V8's messages. They have no `stack`, so make messages say where they are. Here's one that fails:

```ts broken/src/main.ts
import { defineDriver, sleep } from "tsos:driver";

defineDriver({
  name: "broken",
  title: "A driver that fails",
  manufacturer: "Nobody",
  class: "System",
  matches: [{ vendor: 0x1234, device: 0x11e8 }],
  async start(dev) {
    const regs = dev.bar(0);
    await sleep(1);
    regs.read32(0x200000);
    return {};
  },
});
```

```console image fails
$ cd broken
$ npx tsos-driver try --headless
...
broken: /PCI0/00:02.0: failed: RangeError: BAR 0: there's no 32-bit register at 0x200000 (1048576 bytes)
error: broken: failed: RangeError: BAR 0: there's no 32-bit register at 0x200000 (1048576 bytes) (/PCI0/00:02.0)
```

## A driver that hangs

Drivers run before the filesystem and before all apps, so a loop that never ends would stop those as well. The system ends such a driver after 10 seconds: in `start`, in an interrupt handler or anywhere else, it takes back what the driver had, and goes on without it until the next restart. Nobody can log on before that. The log says so, but not where the driver was:

```text
first: it hangs, and is ended
devices: first failed on /PCI0/00:02.0: first: it hung as it started, and was ended
```

Put a `log` before and after what you suspect, and an end to every loop that waits for hardware.

If a driver keeps a system from starting in some other way, `drivers=own` on the kernel's command line (in `limine.conf`, on the disk's first partition) starts it without any driver from outside: `/boot/drivers/other` isn't read. In QEMU, `-- -fw_cfg name=opt/jsos/drivers,string=own` does it.

## A crash

What's outside of memory can't be reached by TypeScript, but a device can be told to write anywhere. When the processor stops at something, the log has addresses:

```text
CPU exception 0xe (page fault) at rip 0xffffffffc0023c1a, ...
backtrace: 0xffffffffc0023c1a 0xffffffff80112233 ...
```

Those from `0xffffffffc0000000` up are in drivers. `npx tsos-driver symbolize LOG` prints a log with your driver's functions and lines after them, from `dist/NAME.sys.debug`, so keep that file for each version you give to others. The log has to have the line that says where the driver was loaded. `try` does it by itself.

## Seeing what the device sees

QEMU can say what a driver does to its device. `-- ` gives it more arguments: `npx tsos-driver try --headless -- -d trace:pci_cfg_write -D qemu.log` writes every write to configuration space to `qemu.log`, and `qemu-system-x86_64 -trace help` lists what else there is, by the device's name. For network frames there's [filter-dump](network.md#trying-it).

`-- -s` lets GDB attach (`target remote :1234`). It sees the system as machine code; `add-symbol-file dist/NAME.sys.debug -s .text ADDRESS`, with the address from the log, gives it the driver's lines.
