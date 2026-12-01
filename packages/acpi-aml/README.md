# acpi-aml

An ACPI Machine Language (AML) interpreter, in TypeScript, for kernels that
run JavaScript. It loads the DSDT and SSDTs, initialises the namespace as an
OS does (`_REG`, `_STA`, `_INI`), and evaluates names and methods: `\_S5`
for powering off, `_CRS` for a device's resources, `_PRT` for PCI's
interrupt routing, GPE and Notify handlers, and so on.

It depends on nothing: no packages, no Node.js, no DOM, no BigInt (64-bit
integers are two 32-bit halves). What it needs of the machine (a clock, a
log, and the memory, I/O ports and PCI configuration space that operation
regions reach) it gets from a `Host` that you write for your kernel.

Its semantics follow uACPI's (and so NT's): implicit conversions, stores to
named objects keeping their type, `\_OSI` answering as Windows does,
integers 32 bits wide when the DSDT is of revision 1.

## Use

```ts
import { Interpreter, initialize, evaluate, sleepType, decodeResources, BUFFER } from "acpi-aml";
import type { Buffer, Host } from "acpi-aml";

const host: Host = {
  now: () => performance.now(),
  log: (message) => console.log(`aml: ${message}`),
  mapMemory: (address, length, uncached) => myMap(address, length, uncached),
  readMemory: (address, width) => myPhysRead(address, width),
  writeMemory: (address, width, value) => myPhysWrite(address, width, value),
  readIo: (port, width) => myInPort(port, width), // x86 only: leave out elsewhere
  writeIo: (port, width, value) => myOutPort(port, width, value),
  readPciConfig: (pci, offset, width) => myPciRead(pci, offset, width),
  writePciConfig: (pci, offset, width, value) => myPciWrite(pci, offset, width, value),
  findTable: (signature, oemId, oemTableId) => myFindTable(signature, oemId, oemTableId),
};

const aml = new Interpreter(host);
aml.load(dsdt); // { signature, oemId, oemTableId, address, bytes }: the whole table
for (const ssdt of ssdts) aml.load(ssdt);
initialize(aml); // { initialized, errors }

const [slpTypA, slpTypB] = sleepType(aml, 5) ?? [0, 0];
const crs = evaluate(aml, "\\_SB.PCI0._CRS");
if (crs !== null && crs.type === BUFFER) console.log(decodeResources((crs as Buffer).data));
```

## The host

Only `now()` is required. A missing piece of hardware is an address space
without a handler: reading or writing a field in it fails (an `Error` the
method that did it fails with), and `_REG` isn't run for it. Where there are
no I/O ports (anything but x86), leave out `readIo` and `writeIo`.

| Member | For |
| --- | --- |
| `now()` | milliseconds, monotonic: `Sleep`, `Stall`, `Timer`, the 30 s timeout of `While` loops |
| `log(message)` | load errors, methods that fail in `initialize`, `Notify` without a handler, `Debug` |
| `sleep(ms)`, `stall(us)` | `Sleep` and `Stall`; without them `now()` is spun on |
| `mapMemory`, `readMemory`, `writeMemory` | `SystemMemory` and `DataTableRegion`; `mapMemory` is called once per region before it's used |
| `readIo`, `writeIo` | `SystemIO`, and `SystemCMOS` through ports 0x70/0x71 |
| `readPciConfig`, `writePciConfig` | `PCI_Config`; the function is worked out from `_ADR`, `_BBN` and `_SEG` |
| `regionHandlers` | any other address space by number (`EmbeddedControl` is `SPACE_EC`, 3), or your own handler for one of the above |
| `findTable` | `LoadTable` and `DataTableRegion` |

Accesses are 8, 16 or 32 bits wide, little-endian; wider fields are split.

## The API

- `new Interpreter(host)`: an empty namespace with `\_GPE`, `\_PR`, `\_SB`,
  `\_SI`, `\_TZ`, `\_GL`, `\_OS`, `\_REV` and `\_OSI`.
  - `load(table)`: runs a definition block's top level. Errors skip the
    rest of the scope they're in and are counted in `loadErrors`.
  - `find(path, scope?)`: a `Node` (`"\\_SB.PCI0"`, `"_STA"`, `"^FOO"`), or null.
  - `call(node, args)`: calls a method (or reads an object); throws on error.
  - `native(scope, name, argCount, fn)`: a method written in JavaScript.
  - `notify`: what's done with `Notify(node, value)`; `debugLog`: with stores to `Debug`.
  - `root`, `tables`, `wide`, `ops` and `busyMs` (opcodes run, and the time spent).
- `initialize(aml)`: `_REG`, `\_INI`, `\_SB._INI`, then each present device's `_INI`.
- `evaluate(aml, path, args?, scope?)`, `evaluateNode(aml, node, args?)`: a value
  (references resolved), or null if it isn't there or failed (logged).
- `deviceStatus(aml, node)`: `_STA`, 0xF without one.
- `sleepType(aml, state)`: `\_Sx`'s `[SLP_TYPa, SLP_TYPb]`, or null.
- `decodeResources(bytes)`: a resource template (`_CRS`, `_PRS`) as `Resource`s:
  memory and I/O ranges, bus numbers, IRQs and GSIs, DMA channels.
- `hardwareId(obj)`: a `_HID`/`_CID` as text (EISA IDs decoded: `"PNP0A03"`).
- `describe(obj)`: an object for logs.
- Objects (`Integer`, `Str`, `Buffer`, `Package`, `Ref`, `Method`, `Region`, ...)
  and their type numbers (`INTEGER`, `STRING`, ..., as `ObjectType` returns them).
  Integers are `U64`s: `u64(n)` makes one, `u64ToNumber(v)` reads one, and
  `integer(n)` is an `Integer` to pass as an argument.

One thread: mutexes and events only count, and nothing is reentrant.

## Not supported

`Load` from an operation region and `Unload`; address spaces other than
those above unless the host handles them.

## License

MIT
