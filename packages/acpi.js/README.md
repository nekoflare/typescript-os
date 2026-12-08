# acpi.js

An ACPI Machine Language (AML) interpreter, in TypeScript, for kernels that
run JavaScript. It loads the DSDT and SSDTs, initialises the namespace as an
OS does (`_REG`, `_STA`, `_INI`), and evaluates names and methods: `\_S5`
for powering off, `_CRS` for a device's resources, `_PRT` for PCI's
interrupt routing, GPE and Notify handlers, and so on.

It depends on nothing: no packages, no Node.js, no DOM, no BigInt (64-bit
integers are two 32-bit halves). What it needs of the machine (a clock, a
log, and the memory, I/O ports and PCI configuration space that operation
regions reach) it gets from a `Host` that you write for your kernel.

Its semantics follow uACPI's (and so NT's), and it passes uACPI's own test
cases (`test/uacpi/`) but six, which tell that a table failed to load by
its `Load` being False, where acpi.js loads the rest of it, as below:
stores to named objects keeping their type and size,
references followed to the end (a name holding one is an alias), fields
never replaced, arguments passed as NT passes them, `\_OSI` answering as
Windows does, `_REG` run as uACPI runs it, the I/O ports and PCI header
registers NT keeps from AML kept from it, integers 32 bits wide when the
DSDT is of revision 1. While a table loads, a statement that fails (a name
that's there already or missing, a method that fails, any other error) is
skipped, and the rest of the table loads, as under ACPICA (uACPI gives
up on the table). An `OperationRegion` whose address or length names
what a later table has is made all the same, and they're evaluated when
the namespace is initialized (or the region is first used), where ACPICA
evaluates every region's.

## Use

```ts
import {
  Interpreter,
  initialize,
  evaluate,
  sleepType,
  decodeResources,
  BUFFER,
} from "acpi.js";
import type { Host } from "acpi.js";

const host: Host = {
  now: () => performance.now(),
  log: (message) => console.log(`aml: ${message}`),
  mapMemory: (address, length, uncached) => myMap(address, length, uncached),
  readMemory: (address, width) => myPhysRead(address, width),
  writeMemory: (address, width, value) => myPhysWrite(address, width, value),
  readIo: (port, width) => myInPort(port, width), // x86 only: leave out elsewhere
  writeIo: (port, width, value) => myOutPort(port, width, value),
  readPciConfig: (pci, offset, width) => myPciRead(pci, offset, width),
  writePciConfig: (pci, offset, width, value) =>
    myPciWrite(pci, offset, width, value),
  findTable: (signature, oemId, oemTableId) =>
    myFindTable(signature, oemId, oemTableId),
};

const aml = new Interpreter(host);
aml.load(dsdt); // { signature, oemId, oemTableId, address, bytes }: the whole table
for (const ssdt of ssdts) aml.load(ssdt);
initialize(aml); // { initialized, errors }

const [slpTypA, slpTypB] = sleepType(aml, 5) ?? [0, 0];
const crs = evaluate(aml, "\\_SB.PCI0._CRS");
if (crs !== null && crs.type === BUFFER) console.log(decodeResources(crs.data));
```

`examples/tour.mjs` does all of that on a machine's tables (`node
examples/tour.mjs DUMP`, after `npm run build`, with `acpidump`'s output),
and disassembles its DSDT and compiles it back; `examples/tour.log` is
what it prints for a ThinkPad T14s Gen 3.

## The host

Only `now()` is required. A missing piece of hardware is an address space
without a handler: reading or writing a field in it fails (an `Error` the
method that did it fails with), and `_REG` isn't run for it. Where there are
no I/O ports (anything but x86), leave out `readIo` and `writeIo`.

| Member                                                | For                                                                                                                                                                                                                                        |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `now()`                                               | milliseconds, monotonic: `Sleep`, `Stall`, `Timer`, the 30 s timeout of `While` loops                                                                                                                                                      |
| `log(message)`                                        | load errors, methods that fail in `initialize`, `Notify` without a handler, `Debug`                                                                                                                                                        |
| `sleep(ms)`, `stall(us)`                              | `Sleep` and `Stall`; without them `now()` is spun on                                                                                                                                                                                       |
| `mapMemory`, `readMemory`, `writeMemory`              | `SystemMemory` and `DataTableRegion`; `mapMemory` is called once per region before it's used                                                                                                                                               |
| `readIo`, `writeIo`                                   | `SystemIO`, and `SystemCMOS` through ports 0x70/0x71                                                                                                                                                                                       |
| `readPciConfig`, `writePciConfig`                     | `PCI_Config`; the function is worked out from `_ADR`, `_BBN` and `_SEG`                                                                                                                                                                    |
| `regionHandlers`                                      | any other address space by number (`EmbeddedControl` is `SPACE_EC`, 3), or your own handler for one of the above                                                                                                                           |
| `findTable`                                           | `LoadTable` and `DataTableRegion`, for tables not loaded already                                                                                                                                                                           |
| `installTable(table)`                                 | a table `Load` loads: it, another in its place, or null to refuse it                                                                                                                                                                       |
| `acquireGlobalLock(timeoutMs)`, `releaseGlobalLock()` | the firmware's global lock (the FACS handshake), when AML first acquires `\_GL` (or uses a field that says `Lock`) and when it lets go; `Acquire`'s timeout (Infinity for ever, for fields and the EC), and false if it wasn't had by then |
| `fatal(type, code, arg)`                              | `Fatal`; without it, it's logged (AML carries on either way)                                                                                                                                                                               |

Accesses are 8, 16 or 32 bits wide, little-endian; wider fields are split.
As NT does, AML can't reach some I/O ports (the PICs, the ELCR, PCI's
`0xCF8`-`0xCFF`, and once it has asked `_OSI` about Windows XP or newer, the
DMA controllers, the PIT and the RTC): reads are 0, writes are dropped. Nor
can it write a PCI function's header but for the subsystem IDs and the
interrupt line and pin (of an endpoint's). A `PCI_Config` region's function
is found from the root bridge (`_SEG`, `_BBN`) down, through the secondary
buses of the bridges on the way (read at every access); where there's none,
reads are all ones. Handlers in `regionHandlers` replace all of that.

A handler in `regionHandlers` reads and writes a space a unit at a time
(`read`, `write`), unless it takes its fields whole, as uACPI's handlers
do:

- `readGpio(access)` and `writeGpio(access, value)`, for
  `GeneralPurposeIO`: a field is pins of its `Connection` (a `GpioIo`
  template, which `decodeConnections` reads): `pinOffset` and `pins` say
  which, and the value is a `U64`, the first pin its lowest bit.
- `transfer(t)`, for `SMBus`, `GenericSerialBus`, `IPMI`,
  `PlatformRtMechanism` (PRM) and `FFixedHW`: a field is a message. What
  AML stores to it is `t.buffer`, cut or filled with zeros to the space's
  size (PRM's 26 bytes: a status, an EFI status, a command and a PRM
  handler's GUID, as Linux's `prmt.c` reads them; IPMI's 66; FFixedHW's
  256; SMBus's and GenericSerialBus's 2 plus the access attribute's
  data). The handler leaves its reply there, and the `Store` gives it
  back (`Store (Store (BUFF, PRMF), BUFF)`). A read of an SMBus,
  GenericSerialBus or FFixedHW field sends zeros and gives the reply;
  IPMI's and PRM's can't be read. `t.command` is the region's offset
  plus the field's, `t.attribute` and `t.accessLength` the field's
  `AccessAs`, and `t.connection` its `Connection`.

A field's `attributes` keeps what its field list said: the access
attribute and length (`ATTRIB_*`), the last `Connection` and the field's
first pin of it.

## The API

- `new Interpreter(host)`: an empty namespace with `\_GPE`, `\_PR`, `\_SB`,
  `\_SI`, `\_TZ`, `\_GL`, `\_OS`, `\_REV` and `\_OSI`.
  - `load(table)`: runs a definition block's top level. Errors are counted
    in `loadErrors`, and skip only the statement they're in (in an `If`'s
    or a `While`'s body too), as ACPICA's do. If where that statement
    ends can't be found (its bytes are broken), the rest of the scope
    it's in is skipped, and `load` returns false; else it's true, and so
    is AML's `Load` of the table.
  - `installInterface(name)`, `uninstallInterface(name)`: what `\_OSI` says
    yes to. It knows the Windows versions (yes) and the features
    `"Module Device"`, `"Processor Device"`, `"3.0 Thermal Model"`,
    `"3.0 _SCP Extensions"` and `"Processor Aggregator Device"` (no, until
    installed).
  - `loopTimeoutMs`: how long a `While`, or one access to a field, may run
    before it fails (30 s).
  - `jit`: compile the methods that are run most to JavaScript (off unless
    it's set). A method called often enough (32 times in 4096 calls of
    methods) becomes a function of its own, made with `new Function`,
    which the engine then compiles: methods with loops, and the ones
    they call, run up to 40% faster. Its code is only the interpreter's
    helpers and numbers (offsets, indices): nothing a table holds is made
    code. It needs an engine that compiles code at run time and lets it
    (not under a Content Security Policy without `unsafe-eval`; if
    `new Function` fails, the interpreter goes on without it). A table
    that changes what a compiled method's names are (CopyObject of a
    method into a name, say) has the method interpreted from then on.
  - `find(path, scope?)`: a `Node` (`"\\_SB.PCI0"`, `"_STA"`, `"^FOO"`), or null.
  - `call(node, args)`: calls a method (or reads an object); throws on error.
  - `native(scope, name, argCount, fn)`: a method written in JavaScript.
  - `notify`: what's done with `Notify(node, value)`; `debugLog`: with stores to `Debug`.
  - `root`, `tables`, `wide`, `ops` and `busyMs` (opcodes run, and the time spent,
    kept only once `timing` is set: it reads the host's clock for each call).
- `initialize(aml)`: `_REG`, `\_INI`, `\_SB._INI`, then each present device's `_INI`.
  `_REG (space, 1)` is run for each region in a space the host handles (but
  memory, I/O and tables), and for each EC without an EmbeddedControl region
  of its own; regions made afterwards are connected as they're made, and a
  region that's replaced, or whose method returns, gets `_REG (space, 0)`.
- `installRegionHandler(aml, space, handler)`: a handler for a space found
  later (the EC's, once its device is), as if the host had had it: after
  `initialize`, the space's regions get `_REG (space, 1)` now.
- Events: `gpeMethods(aml, scope?)`, a scope's (`\_GPE`'s, or a GPE
  block device's) `_Lxx` and `_Exx` by GPE; `wakeDevices(aml)`, the
  devices whose `_PRW` names a GPE (to notify when it has no method);
  `setWake(aml, node, enable, sleepState, deviceState)`, its `_DSW` or
  else `_PSW`. On hardware-reduced machines, `gedInterrupts(aml, node)`
  (a Generic Event Device's interrupts) and `gpioEvents(aml, node)` (a
  GPIO controller's `_AEI` pins), each with the method its events run, as
  Linux finds it (`_Exx` or `_Lxx`, else `_EVT`), which `gedEvent` and
  `gpioEvent` run.
- `EmbeddedController`: the EC's space, by its protocol over its two I/O
  ports (the host's `readIo` and `writeIo`), as a handler to install.
  `EmbeddedController.fromDevice(aml, node)` takes its ports from a
  PNP0C09's `_CRS`, `fromEcdt(aml, parseEcdt(bytes))` from the ECDT (for
  before the namespace is there). `gpe()` is its `_GPE`; once it fires,
  `handleEvents()` asks the EC for each pending event and runs its `_Qxx`.
  `_GLK` takes the global lock around each transaction (through `\_GL`,
  which the AML that reaches it may hold already); a step the EC
  doesn't take in 500 ms throws, which fails the AML that asked.
- `PccHandler(aml, parsePcct(bytes))`: the PCC space's handler. A PCC
  region is a buffer that fields read and write (what follows its
  subspace's shared memory's signature, as uACPI has it); once a write to
  its command (a field starting 8 to 11 bytes in) is done, it's copied to
  the shared memory, the doorbell rung, the command polled for (its
  status's "command complete", or an extended subspace's register), and
  what came back copied into the buffer. `command(index, buffer)` sends
  one itself. One that takes 500 times its subspace's latency (10 ms at
  least), or that the platform says failed, throws. A host's own handler
  gets the same by having `send(region, buffer)`. `readRegister(host,
register)` and `writeRegister` reach a Generic Register (SystemMemory
  or SystemIO, up to 64 bits, as `{lo, hi}`).
- `evaluate(aml, path, args?, scope?)`, `evaluateNode(aml, node, args?)`: a value
  (references resolved), or null if it isn't there or failed (logged,
  with the methods below it the error left: `(in \B, called from \A)`).
  `errorMethods(e)` is that trail of an exception, innermost first.
- `deviceStatus(aml, node)`: `_STA`, 0xF without one; its bits are
  `STA_PRESENT`, `STA_ENABLED`, `STA_SHOWN` and `STA_FUNCTIONING`.
- `setInterruptModel(aml, model)`: `\_PIC (model)` (`INTERRUPT_MODEL_PIC`,
  `INTERRUPT_MODEL_APIC`, `INTERRUPT_MODEL_SAPIC`), which an OS calls once
  the namespace is initialized, as Linux and uACPI do: most PCs' `_PRT`s
  route to I/O APIC inputs only after `\_PIC (1)`, and to PIC link devices
  before. True if it ran, false if it failed, null if there's no `\_PIC`.
- `sleepType(aml, state)`: `\_Sx`'s `[SLP_TYPa, SLP_TYPb]`, or null.
- `prepareForSleep(aml, state)`: what's run before entering a sleep
  state, as uACPI runs it: `\_PTS`, then `\_SI._SST`; it gives the
  state's SLP_TYP values for the host to write, or null if the state
  isn't supported or `\_PTS` failed. `wakeFromSleep(aml, state)`:
  `\_SI._SST (2)`, `\_WAK`, `\_SI._SST (1)` once the system is back.
- `decodeResources(bytes)`: a resource template (`_CRS`) as `Resource`s:
  memory and I/O ranges, bus numbers, IRQs and GSIs, DMA channels. It
  throws on a malformed one.
- `decodeResourceChoices(bytes)`: a `_PRS`'s, with its alternatives
  (dependent functions) apart: what every choice has, and each
  alternative's resources and priorities.
- `decodeConnections(bytes)`: a `_CRS`'s connections to other devices,
  which `decodeResources` leaves out: GPIO interrupts and pins (with the
  GPIO controller, the pins, trigger and polarity, bias, debounce), and
  devices on I2C (address, speed), SPI (chip select, speed, mode) or a
  UART (baud rate, data and stop bits, parity, flow control, lines),
  cameras on CSI-2 (PHY, port), pin controllers' functions, settings and
  groups (PinFunction, PinConfig, PinGroup, PinGroupFunction,
  PinGroupConfig, with their types in Linux's pinconf words) and clocks
  (ClockInput: fixed or variable, and its rate in Hz), each with the
  controller's path as the template names it.
- `routingTable(aml, bridge)`: a PCI bridge's `_PRT`: each device's
  interrupt pins, wired to an interrupt link (and which of its
  interrupts) or to a GSI. `wakeInfo(aml, node)`: `_PRW` (the GPE, the
  deepest sleep state it wakes from, the power resources it needs).
- `batteryInfo(aml, node)`: a battery's `_BIX` (or `_BIF`): capacities,
  voltage, model, serial, type; `setBatteryTrip(aml, node, capacity)`: its `_BTP`; `batteryStatus(aml, node)`: its `_BST`
  (charging or discharging, rate, what's left, voltage). What a battery
  doesn't know is null.
- `new DevicePower(aml)`: devices' power states. `setState(node, d,
cold?)` runs `_PSx` and keeps the power resources `_PRx` lists on while
  any device needs them, in Linux's order (resources on before `_PS0`;
  `_PS1`-`_PS3` before those only the old state needed go off); D3 is
  D3hot unless `cold`.
  `current(node)` is the state the firmware says it's in, however it
  got there (4 for D3cold), as Linux reads it: from which of its power
  resources are on, then `_PSC`.
- `performance(aml, cpu)`: a processor's performance states (`_PSS`),
  the fastest it may use now (`_PPC`) and the slowest (`_PDL`) and its control and status
  registers (`_PCT`); `idleStates(aml, cpu)`: its C-states (`_CST`), each
  with the register that enters it, its latency and its power.
- `lowPowerIdle(aml, node)`: a processor's or a processor container's
  low power idle states (`_LPI`), as Linux reads them: each's minimum
  residency, wake latency, flags, the parent state it enables, how it's
  entered (a register, or a parent level's Integer), its counters and
  name.
- `throttling(aml, cpu)`: its throttling states (`_TSS`, `_TPC`, `_TDL`,
  `_PTC`). `performanceDependency`, `throttlingDependency` and
  `idleDependencies(aml, cpu)`: the domains its P-, T- and C-states
  change in (`_PSD`, `_TSD`, `_CSD`) and how they're coordinated.
- `cppc(aml, cpu)`: its `_CPC` (CPPC), each entry by name, an Integer's
  value or the register it's in.
- `madtEntries(aml, device)`: a hot-pluggable processor's or I/O APIC's
  MADT entries (`_MAT`), read as `parseMadt` reads the MADT's.
- `hotPlugParameters(aml, bridge)`: the configuration (`_HPP`: cache
  line size, latency timer, SERR and PERR) for what's hot-plugged below
  a PCI bridge, its own or its parents' up to the root bridge, as Linux
  finds it.
- ACPI 4.0 fans, as Linux reads them: `fanInfo(aml, fan)` (`_FIF`:
  fine grain control and its step), `fanPerformanceStates` (`_FPS`:
  each state's control, trip point, RPM, noise and mW, null where it
  says 0xFFFFFFFF), `fanStatus` (`_FST`: control and RPM) and
  `setFanLevel(aml, fan, control)` (`_FSL`).
- `edid(aml, output)`: a display output's EDID (`_DDC`), asked for as
  Linux asks: 512 bytes, then 384, 256 and 128.
- `readRom(aml, adapter, offset, length)`: a display adapter's ROM (its
  video BIOS) by `_ROM`, 4 KiB at a time, up to a piece that comes back
  short.
- `videoOutputs(aml, adapter)`: a display adapter's outputs (`_DOD`),
  each with its type and the output device it is;
  `setOutputSwitching(aml, adapter, mode, autoBrightness?)` its `_DOS`.
  `outputState(aml, output)` reads an output's `_DCS` (whether it's
  there, active, ready, working, attached) and `_DGS` (whether the
  firmware wants it active), and `setOutputState(aml, output, active,
commit?, defer?)` calls its `_DSS`.
- `brightnessLevels(aml, node)`: a display output's `_BCL` (the levels,
  and those for AC and battery); `brightness(aml, node)` its `_BQC`,
  `setBrightness(aml, node, level)` its `_BCM`.
- `usbPort(aml, node)`: a USB port's `_UPC` (connectable, connector
  type); `physicalLocation(aml, node)`: its `_PLD` (panel, position,
  shape, group, color, size, ...), as a Package's Buffer, a Buffer alone
  or a Package of bytes; `dependencies(aml, node)`: `_DEP`;
  `description(aml, node)`: `_STR`; `descriptions(aml, node)`: `_MLS`,
  its descriptions by language; `slotNumber(aml, node)`: `_SUN`.
- `removable(aml, node)` (`_RMV`, or an `_EJ0`); `eject(aml, node)` as
  Linux does it (`_LCK (0)`, `_EJ0 (1)`, then whether `_STA` says it's
  gone); `ejectDependents(aml, node)` (the devices whose `_EJD` names
  it); `ejectionList(aml, node)` (the devices its `_EDL` says are
  ejected with it); `ost(aml, node, source, status, info?)` (`_OST`, how a notify was
  handled); `dock(aml, node, docked)` (`_DCK`).
- `powerSourceOnline(aml, node)`: an AC adapter's `_PSR`;
  `lidOpen(aml, node)`: a lid's `_LID`.
- WMI (a PNP0C14 device's): `wmiBlocks(aml, device)` reads its `_WDG`
  (each block's GUID, object ID or notification value, instances and
  flags: `WMI_EXPENSIVE`, `WMI_METHOD`, `WMI_STRING`, `WMI_EVENT`), and
  `wmiQuery`, `wmiSet`, `wmiMethod`, `wmiEnableEvent` and `wmiEventData`
  call a block's `WQxx` (around `WCxx` for an expensive block), `WSxx`,
  `WMxx`, `WExx` and `_WED`, as Linux's wmi driver calls them.
- The Time and Alarm device (ACPI000E's): `tadCapabilities` (`_GCP`:
  `TAD_AC_WAKE`, `TAD_REAL_TIME`, ...), `tadTime` and `setTadTime`
  (`_GRT`, `_SRT`: a `TadTime`, its time zone in minutes from UTC), and
  for each timer (`TAD_TIMER_AC`, `TAD_TIMER_DC`) `tadTimerValue` and
  `setTadTimer` (`_TIV`, `_STV`: seconds, `TAD_DISABLED` for off),
  `tadTimerPolicy` and `setTadTimerPolicy` (`_TIP`, `_STP`),
  `tadWakeStatus` and `clearTadWakeStatus` (`_GWS`, `_CWS`).
- `resetDevice(aml, device)`: resets a device by its own `_RST`, or by
  the `_RST` of its `_PRR`'s power resource (`resetPowerResource`),
  which resets everything that shares it.
- `processorsToIdle(aml, aggregator)`: how many processors the processor
  aggregator (ACPI000C) asks to be idled (`_PUR`).
- `ideTiming(aml, channel)` and `setIdeTiming(aml, channel, timing,
identify)`: an IDE channel's `_GTM` (each drive's PIO and DMA cycle
  times, and flags) and `_STM` (with each drive's IDENTIFY data).
- `setDriveData(aml, drive, identify)`: gives its `_SDD` a drive's
  IDENTIFY data, before `_GTF`.
- `ataTaskFiles(aml, drive)`: the ATA commands its `_GTF` wants sent
  to a drive after a reset or resume (7 registers each).
- `proximity(aml, device)`: the proximity domain (NUMA node) it's in,
  its `_PXM` or its nearest ancestor's; `hardwareRevision` (`_HRV`)
  and `subsystemId` (`_SUB`).
- `dosName(aml, device)`: its `_DDN` (`COM1`, say); `disableDevice(aml,
device)` calls its `_DIS`.
- `ambientLight(aml, sensor)`: an ambient light sensor's light, in lux
  (`_ALI`), and how the platform wants the display's brightness to
  follow it (`_ALR`).
- `thermalRelationships(aml, node)` and `activeRelationships(aml,
node)`: Intel's DPTF tables (`_TRT`: which devices heat which zones;
  `_ART`: which fans cool them, how fast at each trip point).
- `notificationThreshold(aml, device)`: how many degrees a device's
  temperature moves before the platform is told it again (`_NTT`, which
  firmware gives as the change in tenths of a kelvin, or as 0 °C plus
  it); `indicateTemperature(aml, device, celsius)` tells it (`_DTI`).
- `powerConsumers(aml, source)`: what a power source powers (`_PCL`).
- `sleepStateLimits(aml, device, state)`: the D-states a device may be
  in while the system is in sleep state `state` (0-4): `shallowest`
  (`_SxD`) and, to wake it, `deepestWake` (`_SxW`); 4 is D3cold.
- `thermalZone(aml, node)`: a thermal zone's temperature and trip points
  (`_CRT`, `_CR3`, `_HOT`, `_PSV`, `_ACx`), in degrees Celsius, and what
  cooling it takes: the fans of each active level (`_ALx`), the devices
  passive cooling slows (`_PSL`) and its constants (`_TC1`, `_TC2`,
  `_TSP`), how often to poll it (`_TZP`) and its devices (`_TZD`).
  `setCoolingPolicy(aml, zone, COOLING_ACTIVE or COOLING_PASSIVE)` calls
  its `_SCP`.
- `deviceData(aml, node)`: a device's `_DSD`: its device properties by
  name (numbers, strings, bytes, the nodes references are to, arrays of
  them) and its data nodes (the hierarchical data extension's), read the
  same way; null without one.
- `dsm(aml, node, uuid, revision, func, arg?)`: calls a device's `_DSM`;
  `dsmSupported(aml, node, uuid, revision, funcs)` says whether it has
  those functions, by its function 0. `uuid(text)` is a UUID's bytes, as
  `ToUUID` makes them, and `uuidText(bytes, at?)` the other way.
- `processorCapabilities(aml, processor, capabilities)`: calls a
  processor's `_PDC` with the OS's capability DWords (Intel's firmware
  loads its processors' SSDTs from it).
- `osc(aml, node, uuid, revision, capabilities, query?)`: asks a device's
  `_OSC` for capabilities (a PCIe root bridge's native hotplug, AER, ...),
  and says what it granted and whether it failed, didn't know the UUID or
  revision, or granted less.
- `irqTemplate(irq)`: a resource template of one interrupt (an IRQ
  descriptor for an `isa` one, an Extended Interrupt for a `gsi` one), for
  `_SRS`: a PCI interrupt link is set to one its `_PRS` offers by passing
  it, as a `Buffer`, to the link's `_SRS`.
- `hardwareId(obj)`: a `_HID`/`_CID` as text (EISA IDs decoded: `"PNP0A03"`).
- The static tables, from their bytes (what's past a table's end reads
  as 0): `tableHeader` (and whether its checksum is right), `parseRsdp`,
  `rootTables` (an RSDT's or XSDT's addresses), `parseFadt` (as uACPI
  reads it: `X_` registers, else the 32-bit ports; the 32-bit FACS
  address; the revision its length says), `parseFacs`, `parseMadt`
  (x86's local APICs and x2APICs, I/O APICs, overrides and NMIs; Arm's
  GICC, GICD, MSI frames, GICR and ITS; LoongArch's core, legacy I/O,
  HyperTransport, extended I/O, MSI, bridge I/O and LPC interrupt
  controllers; RISC-V's RINTC, IMSIC, APLIC and PLIC; `parseMadtEntries` reads
  entries alone), `parseMcfg`, `parseHpet`,
  `parseEcdt`, `parseBgrt` (the boot logo), `parseSrat` and `parseSlit`
  (NUMA domains and their distances), `parseNhlt` (Intel's audio DSP's
  endpoints: their formats, the DSP's blobs for them, and microphone
  arrays, counted as Linux counts them), `parseVfct` (AMD's video BIOS
  images, and the PCI functions they're for), `parseCrat` (AMD's CPU
  and GPU topology for HSA: compute units, memory, caches, TLBs and
  links, as Linux's amdkfd reads it), `parsePhat` (firmware components'
  versions and devices' health), `parseCsrt` (vendors' resource groups:
  a DMA controller's shared information, as Linux's acpi-dma reads it,
  and their interrupt, timer and DMA descriptors), `parseWpbt` (the
  binary firmware leaves for Windows to run, and its arguments),
  `parseAspt` (AMD's security processor's registers), `parseSdev` (the
  devices that are secure, by namespace path or PCIe path), `parseMsct`
  (the most proximity domains, clock domains, processors, memory and
  address the system can grow to), `parsePrmt` (Platform Runtime
  Mechanism modules and the firmware handlers the OS calls),
  `parseFidt` (AMI's firmware ID: BIOS tag, core and project versions,
  build time), `parseRhct` (each RISC-V hart's ISA string, cache block
  sizes and MMU, and the timebase), `parseWdrt` and `parseWddt` (the
  watchdog's registers: Microsoft's table, and Intel's for the TCO timer),
  `parseRimt` (RISC-V's IOMMUs and which devices are behind them; `rimtMapId`
  maps a device's ID to its IOMMU's), `parseDtpr` (Intel TXT's DMA
  protection ranges' registers), `parseBdat` (where the BIOS data
  structure is), `parseRasf`, `parseWaet` (what an emulated machine's RTC
  and PM timer don't need), `parseIgdOpRegion` (Intel graphics'
  OpRegion: its versions, mailboxes and VBT) and `parseGsci` (a copy of
  it in a table), `parseMsdm` (the Windows product key the machine was sold with), `parseSlic` (OEM Activation 2.0's public key and Windows marker; both read as FWTS and old ACPICA read them, as Microsoft publishes neither), `parseRtma` (HP's named records, and the auxiliary MAC address one of them holds), `parseCdit` (AMD's distances between CRAT's domains, as a SLIT's), `parsePtdt` (firmware components' GUIDs, names and
  versions; read as real tables are laid out, as no layout is
  published), `parseAsf` (Alert Standard Format: the management
  controller's sensors and the alerts they raise, its remote reset and
  power controls, RMCP boot options and SMBus addresses), `parseSpcr` and `parseDbg2` (the
  firmware's console and debug ports), `parseLpit` (S0ix states), and
  `parseDmar` and `parseIvrs` (Intel's and AMD's IOMMUs: their units,
  what devices each covers, I/O APICs and HPETs included, and memory to
  map one to one), `parseGtdt` (Arm's generic timers: the processors'
  timer interrupts, memory-mapped timer frames and watchdogs),
  `parseIort` (Arm's I/O topology: ITS groups, named components, root
  complexes, SMMUs, PMCGs and RMRs, with their ID mappings, which
  `mapId(iort, node, id, kinds?)` follows to an SMMU's stream ID or an
  ITS's device ID), `parsePptt` (the processors' topology and caches),
  `parsePcct` (PCC subspaces, numbered as PCC regions number them) and
  `parseCedt` (CXL's host bridges and fixed memory windows, with their
  interleaving; other structures by their type only), `parseHmat`
  (memory proximity domains' initiators, latency in picoseconds and
  bandwidth in MB/s between domains, and memory side caches), `parseFpdt`
  (where the firmware's performance records are), `parseFbpt` (when the
  firmware's boot ended and the loader started and left boot services, in
  nanoseconds) and `parseS3pt` (the last S3 resume and suspend), with
  `performanceTableLength` (those two tables' length, from their first 8
  bytes), `parseWsmt` (what the firmware's SMM handlers promise) and
  `parseSbst` (a smart battery's warning, low and critical levels),
  `parseTpm2` (where a TPM 2.0 is, how it's started, and its event log's
  area), `parseWdat` (a watchdog timer and its actions' instructions,
  which `watchdogAction(host, wdat, action, count?)` runs as Linux's
  wdat_wdt does: `WATCHDOG` names the actions), `parseBert` (where the
  errors the firmware saw before this boot are) and `parseErrorStatus`
  (a Generic Error Status Block, as BERT's region and HEST's generic
  error sources have it: its errors' sections, with their UEFI CPER
  section types, severities, FRUs and timestamps), `parseHest` (the
  hardware's error sources: IA-32 machine checks and their banks, NMIs,
  PCIe AER's root ports, endpoints and bridges, and generic sources,
  with where their error status blocks are, how they notify, and version
  2's read acknowledgment), `parseDbgp` (the older debug port table),
  `parseErst` and `parseEinj` (APEI's error record store and error
  injection: their actions' instructions, read but not run),
  `parseSpmi` (a server's IPMI controller: its interface, registers and
  interrupt), `parseBoot` (the CMOS byte of the Simple Boot Flag),
  `parseTcpa` (a TPM 1.2's event log, and a server's TPM interface) and
  `parseUefi` (a UEFI table's GUID and data).
  Addresses are
  numbers, exact below 2^53; 64-bit registers' images and masks are
  their halves.
- `describe(obj)`: an object for logs.
- `disassemble(table, { aml? })`: a DSDT's or an SSDT's bytes as ASL
  (ASL 1.0's syntax), which compiles to the same AML where ASL can say
  it (not an integer encoded wider than it needs, say). A method call's
  arguments are its method's argument count: methods are known from the
  table, and from `aml`, an interpreter that has loaded the machine's
  tables, given one; a call of a name found nowhere (a method `CondRefOf`
  guards) takes the operands left alone after it, as iasl's guess does.
  What the table declares comes before what `aml` has, as the table was
  compiled against it. A Buffer that's a resource template is a
  `ResourceTemplate` of its macros (`IO`, `Interrupt`, `GpioInt`,
  `I2cSerialBusV2`, `PinFunction`, `PinGroupConfig`, `ClockInput`,
  `Csi2Bus`, ...), and a field's `Connection` its macro, where
  iasl compiles them to the same bytes. What can't be parsed is a comment
  of its bytes.
  Of the DSDTs and SSDTs of every seventh machine of the corpus (1297
  tables), compiled again by iasl (`-oa`), 873 give their bytes back and
  383 more the same ASL; 11 differ where iasl writes an External without
  its name, 2 are corrupt, and iasl won't compile 28: terms firmware has
  where ASL can't put them (a Package or a constant alone, padding), a
  name that's a keyword of iasl's.
- `disassembleMapped(table, { aml? })`: `disassemble`'s text, the same,
  and `spans`, which of the table's bytes each statement is, and
  `terms`, which each term is: an
  `AslSpan` (`{ start, end, first, last }`, bytes from the table's
  first and lines of the text from 0, each up to the second) for each
  statement, a block's (a `Device`'s, a `Method`'s, an `If`'s) from its
  first line to its closing brace and containing its statements', and
  the header's (bytes 0 to 36, the `DefinitionBlock` and its brace).
  What couldn't be parsed is the span of the comments it's written in.
  The outermost spans are the table's bytes after the header, each
  once; a line's statement is the smallest span that has it. A term
  (an operand, a constant, a name, a name declared, a field's unit, an
  operator with its operands) is an `AslTermSpan`, an `AslSpan` with
  the columns its text is at (from `column` of line `first` up to
  `endColumn` of line `last - 1`, from 0), and the terms in it have
  theirs: `0x2A` and `BOOT` in `Store (0x2A, BOOT)`.
- `compileMapped(source, options?)`: `compile`'s table, the same, and
  `spans` and `terms`, as `disassembleMapped` gives them, with the
  source's lines and columns: an `If`, each `ElseIf` and the `Else`
  each have one (an `ElseIf` is an `Else` of an `If`, and its span has
  what follows it), a `Case` is its `If` and a `Default` the last
  `Else`, and an `External` its entry in the `If (Zero)` of them (an
  External of a method that's never called has none, as it isn't
  there). What the compiler adds of its own (that `If (Zero)`'s own
  bytes, a `Switch`'s temporaries) and what's in an included file have
  no span, a term on a line the preprocessor changed (a macro's) has
  none, and a data table has none at all.
- `compile(source, { optimize?, optimizeNames?, force?, warn?, creatorId?, creatorRevision?, include?, defines? })`: ASL
  (1.0's and 2.0's: `Local0 = Arg0 + 1`, `x[i]`, `+=`, ...) to a
  definition block's bytes, as iasl compiles it. `optimize` (true unless
  set) is iasl's default: integers as `Zero`, `One` and `Ones` where
  they can be, constant expressions folded (conversions, strings,
  comparisons, `Mid` of strings and integers, `EISAID` and `Concatenate`
  too, with 32-bit integers below revision 2, as iasl's interpreter
  folds them; not buffers, and not ASL 2.0's `!=`, `<=` and `>=`, which
  it doesn't), empty reserved fields left
  out, and a DSDT's names shortened (`\_SB.PCI0.LPCB.VAL0` as `VAL0` or
  `^^VAL0` where that finds the same object; an SSDT's aren't, as it may
  not be loaded at the root); false is iasl's `-oa`, and `optimizeNames:
false` its `-on`. Externals go in
  an `If (Zero)` at the start, a method's only where it's called, with
  its first call's argument count; `Switch` is iasl's `While`,
  temporaries and all; resource templates have every macro
  `disassemble` writes, and their tags (`RES0._MIN`) are offsets where
  `Create*Field` takes them; `ToPLD`, `ToUUID`, `EISAID`, `Unicode`,
  `VarPackage`, which `disassemble` writes for a VarPackageOp (iasl
  takes only `Package`, and makes a VarPackageOp of it where the count
  isn't a constant below 256), is taken too; `Printf` and `Fprintf`
  are there (an empty `Printf` is a `Noop`, which iasl means it to be).
  The creator is `"ACJS"` unless `creatorId` says otherwise.
  An error is an `AslError`, with the `line` and `column` it was at, and
  `errors`: every error the compilation found, as iasl lists them (by
  line, and on a line in the order of iasl's passes; it's the first; no
  more than the 201 iasl stops at). As iasl does, it goes on past an
  error to the next, to the end of the source. Syntax is iasl's own
  grammar's: its bison tables, which `scripts/asl-grammar.mjs` makes
  from ACPICA's source (with m4 and bison), recover from each syntax
  error as iasl's parser does, and what was recovered is checked as iasl
  checks it, with iasl's "Compiler aborting due to parser-detected
  syntax error(s)" after the syntax errors. Some of iasl's checks are
  made, with its messages: a `Stall` of more than 255 (once folded), a
  `Field`'s or `BankField`'s unit that's past the end of its region or
  whose access is (where the region's length is a literal), an access
  wider than the region, an `EmbeddedControl`, `SystemCMOS` or
  `GeneralPurposeIo` field without `ByteAcc` or an `SMBus`, `IPMI` or
  `GenericSerialBus` one without `BufferAcc`, a region of a literal 0
  bytes, a backwards `Offset`, a name that doesn't exist (but in
  `CondRefOf`), a call (with parentheses) of what isn't a method, a
  reference outside a method, or in the method that declares it, to
  what's declared after it (but a `Package`'s element, and a named
  object's operands but a `Field`'s region), a method's call with as
  many arguments as it doesn't take (an External method's first call
  says how many), a name declared twice, a declaration in a scope that
  doesn't exist yet (an External's path makes its scopes), a `Scope` of
  an object that doesn't (a NameSeg alone is found toward the root, as
  AML finds it; it's made, as iasl makes it, with what's declared in
  it), a `Package` with more elements than its count (a `Buffer` with
  more bytes than a number gives it is as long as they are, as iasl has
  it), an operator whose result goes nowhere (no target, where a method,
  an `If` or a `Case` throws it away; as iasl, but for what's folded
  away), a call whose value is used of a method none of
  whose `Return`s has one, a `Case` whose value one before it has (as iasl
  compares them: literals only), a reference (an `External`'s too) to
  an object of another method's, which exists only while that one runs,
  a call of a method of itself after it has declared a named object, a
  `Scope` of what doesn't open one (a method, a mutex, a package, a
  field...), a call of a method with other than the arguments it's
  defined with (an `External` of it before or not), a `Processor`'s
  `_UID` that's a string, an address descriptor's values iasl refuses
  (`IO`, `Memory24`, `Memory32`, `Word*`, `DWord*`, `QWord*`,
  `Extended*`: a minimum above the maximum, a length past the window,
  a granularity or alignment that doesn't fit, a length that doesn't
  go with the fixed flags, all zeros without a name), a value twice in
  a descriptor's list (IRQs, DMA channels, interrupts, pins), an IRQ
  past 15 or a DMA channel past 7, an empty list of interrupts or pins,
  a resource source without its index, `StartDependentFn` and
  `EndDependentFn` that don't pair or that nest, a constant too wide
  for its place (iasl's "Constant out of range"), an operand whose type
  isn't one its operator takes (iasl's: a name's type is what declared
  it, a `Name`'s its value's operator's, rounded up as iasl rounds it; a
  local, an argument or a method's call is any; a package is stored
  only to a package, and only a package to one), and a local or argument read before the text has
  set it (`RefOf` sets it; `ObjectType` may read it unset), a constant
  expression iasl can't evaluate (a division by zero, a BCD that
  overflows), and a `Name` whose value isn't data or doesn't fold to a
  constant; and of reserved names, as ACPICA's table of them has them:
  a `Name` that has to be a method, a value or a literal `Return` of a
  type the name isn't, a package laid out otherwise than the name's is,
  a `_HID` or `_CID` that isn't an ID, a reserved name for a `Mutex`,
  `OperationRegion` and the like, and `_PTS`, `_WAK`, `_Sx_` or `_TTS`
  declared anywhere but the root. A `Device` without `_HID` or `_ADR`
  isn't refused (iasl 20251212 refuses it; ACPICA since only warns), and
  `_CPC`'s elements may be packages, as they may since, and neither is
  a call of a method that returns a value of a type its operator doesn't
  take (an error of iasl 20251212's, a warning since). `force` compiles
  what they refuse, as iasl's `-f`, with the warnings it gives. `warn`
  is given iasl's warnings and remarks (an `AslWarning`: its `level`,
  iasl's `id`, the `reason`, `line`, `column` and `file`), by line, once
  compiling is over, whether it failed or not: all iasl gives (but its
  internal errors', and its optimizations', which it shows only when
  asked): a method that returns a value on some paths and none on others
  (3115, by iasl's analysis of its paths), a call whose value is used of
  such a method (3122), a reserved method that may return none but must
  return one (3107), a local set but never used (3144), an argument
  never used (2146, not of reserved methods), a name in a method nothing
  refers to (2089), a named object made in a method (2173) and the
  method that should be Serialized for it (2120) or that a `Switch`
  makes so (2119), a `ToUUID` of a UUID iasl doesn't know (2184), a
  `Sleep` longer than a second (2159), a `Package` with a count larger
  than its elements (2063) or of none (2095), a `Buffer` of none (2008),
  a `Switch` of what iasl's table doesn't give as an integer, a string
  or a buffer (3124), a `Device` with both `_HID` and `_ADR` (3073), or
  without either, or with `_PRS`, `_SRS` or `_DIS` without what they
  need (3141, and 2141 for an `_SRS` without a `_DIS`), a `_PS0` without
  `_PS1`-`_PS3` beside it or the other way round (3141), a resource
  descriptor's tag that's the offset of a field larger or smaller than
  it (3128, 3129), an `External` of another type than the object's
  (3176) or another `External`'s (3178), a `Store` of an object to
  itself (3023), a string's escape of NUL or past ASCII, which is left
  out of it as iasl leaves it (3055), an unknown escape, which is the
  character (3046), a method's call of itself (2098), `Timer` in a table
  of 32-bit integers (2132), a `Create*Field` past the end of a `Name`'s
  `Buffer` (3165) or of no width (3083), a reserved name's package, or
  one of its subpackages, longer than it needs (2106), an empty
  `ResourceTemplate` (3150), a `Processor` (3168), a static
  `OperationRegion` in a method (3175), an `Acquire`'s or a `Wait`'s
  result unused (3130), a `_REG` without a region (3079), a statement
  after a `Return` (3134), an unknown reserved name (3133) or the
  compiler's (2011), a reserved method's argument count (3101, 3102) or
  value it shouldn't return (3104), a local outside a method (2067),
  after which iasl's method analysis, and its warnings, stop, an
  argument a method isn't declared with (2087), a call whose value is
  used of a method whose `Return`s give a type its operator doesn't take
  (3058, as ACPICA's source has it; its 20251212 binary makes it an
  error), an integer a table of 32-bit integers can't hold (3038), a
  `Scope` of data, which becomes a scope (2117), a name with a lower
  case letter (2182, 2183), `Unload` (3157), `DDBHandleObj` (3185), a
  `FixedIO` address past 0x3FF (3060), an empty `Printf` (3091) or one
  with arguments past its format's (3004), and a pin group's empty label
  (3091).
  Its preprocessor has iasl's directives (`#define`, with arguments
  too, `#undef`, `#if`, `#ifdef`, `#ifndef`, `#elif`, `#else`, `#endif`,
  `#include`, `#includebuffer`, `#line`, `#error`; `#warning` and
  `#pragma` are ignored) and ASL's `Include`, whose file isn't
  preprocessed, as iasl has it. `include(path, from)` reads what they
  name (a string, bytes, or null if there's none), and `defines` are
  defined first, as iasl's `-D`. Where iasl's preprocessor and C's
  differ, it's C's: a macro is expanded again in what it expands to,
  not in strings (iasl replaces a name in a string between spaces), and
  `#elif` is taken only if nothing before it was. An error in an included
  file has its name in `file`. Of every 33rd machine of the corpus from the 5th, the 9th, the
  17th and the 25th, 20 each (1161 tables), iasl -d's ASL compiles to
  iasl's bytes past the Externals, by default and with `-on` alike, for
  each of the 997 iasl compiles without errors.
  A source without a DefinitionBlock is a data table's, as iasl takes
  it: the fields its disassembler and its templates (`iasl -T`) write,
  `Name : Value` a line, values with iasl's integer expressions and
  labels, and its generic types (`UINT32 : 1`) where a table isn't one
  iasl knows. It's compiled as iasl compiles it (a port of its data
  table compiler: the same fields, bytes and errors; it goes on past an
  error, as iasl does, and reports the first by line), for the RSDP, the
  FACS, S3PT, CDAT and these: AEST, AGDI, APIC, APMT, ASF!, ASPT, BDAT,
  BERT, BGRT, BOOT, CCEL, CEDT, CPEP, CSRT, DBG2, DBGP, DMAR, DRTM,
  ECDT, EINJ, ERDT, ERST, FACP, FPDT, GTDT, HEST, HMAT, HPET, IORT,
  IOVT, IVRS, LPIT, MCFG, MCHI, MPAM, MPST, MRRM, MSCT, MSDM, NFIT,
  PCCT, PDTT, PHAT, PMTT, PPTT, PRMT, RAS2, RASF, RGRT, RHCT, RIMT,
  RSDT, SBST, SDEI, SDEV, SLIC, SLIT, SPCR, SPMI, SRAT, STAO, SVKL,
  SWFT, TCPA, TDEL, TPM2, UEFI, VIOT, WAET, WDAT, WDDT, WDRT, WPBT,
  WSMT, XENV and XSDT. Of the corpus's 7,033 distinct tables other than
  DSDTs and SSDTs (every kind of which is one of those, or one iasl
  compiles as generic fields), the 6,593 that iasl -d's source compiles
  to compile to iasl's bytes, and the 425 it refuses are refused with
  iasl's first error. What a data table's compilation allocates is
  limited to 256 MiB: past that it fails as iasl does where its
  allocator gives out ("Memory allocation failure").
- `walk(node, visit)`: visits a node and everything under it, parents
  first (`visit` returning false skips a node's children).
- `typeName(type)` and `spaceName(space)`: a type's name (`"Integer"`)
  and an address space's (`"SystemMemory"`), for messages.
- `copy(obj)`: a copy that shares nothing mutable with it (a Package's
  elements copied too); `namedRef(node)`: a reference to a name, as
  `RefOf` makes one.
- Objects (`Integer`, `Str`, `Buffer`, `Package`, `Ref`, `Method`, `Region`, ...)
  and their type numbers (`INTEGER`, `STRING`, ..., as `ObjectType` returns them).
  Constants come in families named by their prefix: address spaces
  (`SPACE_*`), fields' access and update rules (`ACCESS_*`, `UPDATE_*`,
  `FIELD_*`), references' kinds (`REF_*`), serial lines (`UART_*`) and
  the Time and Alarm device's capabilities (`TAD_*`).
  Integers are `U64`s: `u64(n)` makes one, `u64ToNumber(v)` reads one, and
  `integer(n)` is an `Integer` to pass as an argument.

One thread: mutexes and events only count, and nothing is reentrant.
Mutexes are held in SyncLevel order, as uACPI holds them: an `Acquire`
below the SyncLevel held is refused (it times out), a `Release` out of
order or of what isn't held is ignored (both logged), and a serialized
method below it fails. What an evaluation leaves held, `\_GL` included,
is let go of when it ends. `aml.acquireGlobalLock(ms?)` and
`releaseGlobalLock()` take the firmware's lock as `\_GL` does, for what
a host does under it outside AML. A `Wait` on an event nothing signalled times
out after its timeout (at once, for ever's).

What a table asks for is bounded, so a broken or hostile one fails as
AML does (an `AmlError`, which fails the method or skips the statement
that was loading) rather than taking the host's stack or memory: calls and
tables' loads nest at most 256 deep, a Buffer (a field's read as one
too), a String or a table that `Load` reads has at most 16 MiB, and a
Package as many elements; a While loop, and one access to a field (a
huge IndexField's millions of index and data accesses), give up after
`loopTimeoutMs` (30 seconds unless it's set), and `Sleep` and `Stall`
are clamped. A method that runs long without a loop
(a deep recursion) isn't stopped. What nests in a table or is built by
it (packages in packages, terms in terms) isn't bounded but by the
host's stack: past it, the host's "Maximum call stack size exceeded"
RangeError fails the method or skips the statement that was loading, as an
`AmlError` would.

## Not supported

`Unload` (refused, as NT and uACPI refuse it); address spaces other than
those above unless the host handles them.

## Tests

`npm test`: the package's own, and uACPI's test cases, compiled
(`test/uacpi/`, made by `node scripts/uacpi-cases.mjs`, which needs git,
python3, iasl and acpiexec) and run as uACPI's test runner runs them;
six expect what ACPICA's way of loading makes of them (a `Load` that's
True), and check what they're about otherwise (no reference cycle made,
for one).

`node scripts/real-tables.mjs` runs 662 real machines' tables
([linuxhw/ACPI](https://github.com/linuxhw/ACPI)'s acpidumps, which it
fetches into `test/real/`) on acpi.js and on uACPI, and says where they
differ: the namespace once it's loaded and initialised, and what each
device's `_STA`, `_HID`, `_CID`, `_UID`, `_ADR`, `_CRS`, `_PRS`, `_PRT`
and the like come to. It needs git and a C compiler. What the two do
differently by design is counted apart from the rest: acpi.js loads the
rest of a table after an error that uACPI gives the whole table up at,
binds a name in a package when the package is made (uACPI when it's
used), and converts operands that uACPI refuses.

## Benchmarks

`npm run bench`: workloads of one kind each (arithmetic, calls, strings,
buffers, packages, fields, names: `bench/asl/`), and what a kernel does at
boot with a laptop-sized DSDT (loading it, `_STA` and `_INI`, enumerating
its devices, decoding their `_CRS`, `_DSM`). Each case's median time, its
spread over the run's rounds, what a call allocates, and its garbage
collections. To see what a change does, save a run with `--json FILE`
before it and compare one after it with `--compare FILE`. `--filter`
picks cases by name, `--time` and `--rounds` set how long they're timed,
and `--jit` turns the jit on.
The tables are compiled from `bench/asl/` (and the large DSDT generated)
by `node scripts/bench-tables.mjs`, which needs iasl.

Each case's calls a second and AML opcodes a second are printed too.
`--uacpi` runs the same cases on [uACPI](https://github.com/uACPI/uACPI)
as well, built with `-O2` by `node scripts/bench-uacpi.mjs` (which needs
git and a C compiler), and prints the two side by side: calls and opcodes
a second, allocations, and how many times faster acpi.js is. Each counts
opcodes its own way (uACPI's count has names, constants and targets too),
so calls a second are what compare. That's acpi.js on node's JIT, not
compiled ahead of time as a kernel would have it.

### Results

On an AMD EPYC (Milan) with 4 CPUs, node v26.14.0 and GCC 15.2
(`npm run bench`, 2 s a case in 5 rounds, without the jit and with it,
`--jit`; uACPI's side is an earlier run's of `--uacpi` on the same
machine, which `--uacpi-from` took from it). The numbers are in
`bench/results.json` and `bench/results-jit.json` (which `--compare`
takes), uACPI's in the first:

| case                        | acpi.js calls/s | with jit | uACPI calls/s | acpi.js alloc/call |  with jit | uACPI alloc/call | acpi.js faster |  with jit |
| --------------------------- | --------------: | -------: | ------------: | -----------------: | --------: | ---------------: | -------------: | --------: |
| arith                       |           166.6 |    258.8 |          47.2 |           2.86 MiB |  2.18 MiB |         5.20 MiB |      **3.53×** | **5.48×** |
| calls                       |           1.2 k |    2.5 k |         294.2 |          153.5 KiB | 134.3 KiB |        736.0 KiB |      **3.97×** | **8.38×** |
| strings                     |           824.4 |    1.2 k |         363.3 |          644.2 KiB | 625.0 KiB |        755.3 KiB |      **2.27×** | **3.33×** |
| buffers                     |           1.2 k |    2.3 k |         582.6 |          283.2 KiB | 264.6 KiB |        299.8 KiB |      **2.03×** | **4.03×** |
| packages                    |          12.7 k |   15.8 k |         4.0 k |           42.1 KiB |  41.7 KiB |         72.9 KiB |      **3.21×** | **3.98×** |
| fields                      |           898.0 |    1.4 k |         245.4 |          123.1 KiB | 111.1 KiB |        232.7 KiB |      **3.66×** | **5.72×** |
| names                       |           983.5 |    2.0 k |         446.5 |          139.5 KiB | 120.1 KiB |        320.3 KiB |      **2.20×** | **4.58×** |
| platform: load              |           1.4 k |    1.3 k |         325.4 |          866.7 KiB | 867.5 KiB |         1.06 MiB |      **4.26×** | **3.93×** |
| platform: load + initialize |           665.3 |    664.0 |         145.6 |           1.18 MiB |  1.18 MiB |        10.99 MiB |      **4.57×** | **4.56×** |
| platform: enumerate         |           1.5 k |    1.4 k |         337.2 |          332.1 KiB | 332.1 KiB |         5.77 MiB |      **4.48×** | **4.13×** |
| platform: decode \_CRS      |          14.5 k |   15.0 k |         7.3 k |          204.2 KiB | 204.2 KiB |         70.6 KiB |      **1.98×** | **2.05×** |
| platform: \_DSM             |           4.0 k |    4.2 k |         1.5 k |          109.7 KiB | 109.7 KiB |         1.29 MiB |      **2.61×** | **2.69×** |

acpi.js is faster in all of them: 2 to 4.6 times as it is, and 2 to 8.4
with the jit, which makes what runs in loops (the workloads) 1.2 to 2.1
times as fast and leaves what a kernel does at boot as it is (it runs
little of any method often enough to be compiled). It allocates less in
all but decoding \_CRS, where what it gives is objects (an address of
2^31 or more a number on the heap besides), which cost more than uACPI's
C structs.

## License

MIT
