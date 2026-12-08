# Changelog

## 0.3.2

### Added

- `disassembleMapped` and `compileMapped`: the text or the table, as
  `disassemble` and `compile` give it, and which of the table's bytes
  each statement is (`AslSpan`: bytes, and the lines of the text or of
  the source), blocks containing their statements', and each term
  (`AslTermSpan`: an operand, a constant, a name, with its columns).

## 0.3.1

### Fixed

- `compile` refused a Store to `_OS` or `_REV` ("Target is [Package]"),
  and took one of a Package, or to `_GL`, `_SB` or `_GPE`: the root's
  objects have ACPICA's types, as iasl has them.

## 0.3.0

### Breaking

- `Integer` is the 64-bit value itself (a `U64`, with `type`), not an
  object around one: `x.lo` and `x.hi` read it, and `x.v` still gives
  it. `new Integer(v)` and `integer(n)` still make one. Integers never
  change, and are shared.
- `Obj` is a union of the object classes, narrowed by `type`, not an
  interface; each class's `type` is its literal.
- `Ref` and `FieldUnit` are unions of their kinds (`NamedRef`,
  `ElementRef`, ...; `NormalFieldUnit`, `IndexFieldUnit`,
  `BankFieldUnit`), made by functions (`namedRef(node)`, ...), not
  classes, and a field that a kind doesn't have is `null` in its type.
- `Buffer.data` is a getter (and setter): a table's Buffers are copied
  when they're first wanted.
- `Method`'s `argCount`, `serialized` and `syncLevel` are getters;
  `Scoped` keeps a Processor's and a PowerResource's fields by name
  (`processor`, `powerResource`), not as an array; `Region.pci` is a
  `PciRoute`, and `pciPath` is gone.
- `Node.name` and `Node.temporary` are getters; `Node.children` is a
  `ReadonlyMap`.
- An interrupt resource (`decodeResources`) is the `Irq` itself, with
  `kind: "irq"`, not `{ kind: "irq", irq }`.
- What was the interpreter's own is no longer in its API: `ready`,
  `lookup`, `integer`, `toInteger`, `stringOf`, `needsReg`, `connect`,
  `runReg`, `osiXp`, `evalInt` and `isDevice`.
- `find()` throws for what can't be a path, and `call()` for an eighth
  argument.
- `busyMs` is kept only when `timing` is set.
- `Host.acquireGlobalLock(timeoutMs)` is given a timeout, and may
  return false for one that ran out.

### Behaviour

- A statement that fails while a table loads is skipped, and the rest of
  the table loads, as under ACPICA; it skipped the rest of its scope.
  `load()` is false only when where a statement ends can't be found,
  and AML's `Load` of a table with an error is True. An
  `OperationRegion` whose address or length names a later table's object
  is made, and they're evaluated by `initialize()` or on its first use.
- Mutexes are acquired in SyncLevel order (a serialized method below the
  SyncLevel of what's held fails), and what an evaluation holds is let
  go of when it ends.
- `Wait` on an Event nothing signalled times out after its timeout (at
  once, for ever's); `Sleep` waits two seconds at most and `Stall` 255
  microseconds, as under uACPI.
- An access to a field that runs longer than `loopTimeoutMs` fails, as
  a While loop does, and so does reading one as a Buffer past 16 MiB.
- Tables' loads nest at most 256 deep, as calls did, and a Buffer,
  String, Package or table that `Load` reads has at most 16 MiB (or as
  many elements).
- SystemIO accesses stop at port 0xFFFF; AnyAcc fields are accessed a
  byte at a time, as NT accesses them.
- `Match` converts each element to the match object's type.
- An EC whose `_GLK` is set takes the global lock through `\_GL`, and
  Acquire's timeout on the global lock is kept.
- `ConcatenateResTemplate` walks its templates to their end tags;
  `DataTableRegion` finds its table as `LoadTable` does; `hardwareId()`
  ends an ID at a NUL.
- A failed evaluation's log names the methods it failed in, and
  `errorMethods(e)` gives them.

### Fixed

- Extended Address Space descriptors were read at the wrong offset.
- Resource descriptors too short for their type are refused.
- `sleepType` crashed on a reference that wasn't to a name.
- `gedInterrupts`, `gpioEvents` and `EmbeddedController.fromDevice`
  threw on a malformed `_CRS` or `_AEI`; they give null (and log it).
- A revision 2 RSDP's extended checksum is over its 36 bytes, as
  ACPICA's, whatever its length says.

### Added

- Fields a handler takes whole, as uACPI's do: `readGpio` and
  `writeGpio` (GeneralPurposeIO's pins, by their `Connection`), and
  `transfer` (SMBus, GenericSerialBus, IPMI, PRM and FFixedHW messages,
  whose reply a `Store` gives back). A field's `attributes` (its
  `AccessAs` attribute and length, its `Connection`, its first pin);
  `ATTRIB_*`. A `RegionHandler`'s `read` and `write` are optional.
- Static tables: `parseRsdp`, `rootTables`, `tableHeader`, `parseFadt`,
  `parseFacs`, `parseMadt` (and `parseMadtEntries`; x86's, Arm's, LoongArch's and RISC-V's entries), `parseNhlt`, `parseVfct`, `parseCrat`, `parsePhat`, `parseCsrt`, `parseWpbt`, `parseAspt`, `parseSdev`, `parseMsct`, `parsePrmt`, `parseFidt`, `parseAsf`, `parseRhct`, `parseWdrt`, `parseWddt`, `parseRimt` (and `rimtMapId`), `parseDtpr`, `parseIgdOpRegion`, `parseMsdm`, `parseSlic`, `parseCdit`, `parseRtma`, `parseGsci`, `parsePtdt`, `parseBdat`, `parseRasf`, `parseWaet`, `parseMcfg`, `parseHpet`, `parseBgrt`,
  `parseSrat`, `parseSlit`, `parseSpcr`, `parseDbg2`, `parseDbgp`,
  `parseLpit`, `parseDmar`, `parseIvrs`, `parseGtdt`, `parsePptt`,
  `parsePcct`, `parseIort` (and `mapId`), `parseCedt`, `parseHmat`,
  `parseFpdt`, `parseFbpt`, `parseS3pt`, `parseWsmt`, `parseSbst`,
  `parseTpm2`, `parseTcpa`, `parseUefi`, `parseWdat` (and
  `watchdogAction`), `parseBert`, `parseErrorStatus`, `parseHest`,
  `parseErst`, `parseEinj`, `parseSpmi`, `parseBoot` and `parseEcdt`.
- Standard objects: `routingTable` (`_PRT`), `wakeInfo` (`_PRW`),
  `batteryInfo`, `batteryStatus` and `setBatteryTrip` (`_BTP`), `ambientLight` (`_ALI`, `_ALR`), `powerConsumers` (`_PCL`), `thermalRelationships` (`_TRT`) and
  `activeRelationships` (`_ART`), `notificationThreshold` (`_NTT`) and
  `indicateTemperature` (`_DTI`), `thermalZone` (with its cooling's
  objects) and `setCoolingPolicy`, `sleepStateLimits` (`_SxD`,
  `_SxW`), `performance` (with `_PDL`),
  `idleStates`, `lowPowerIdle` (`_LPI`), `cppc`, `throttling` (with `_TDL`) and their dependencies,
  `powerSourceOnline`, `lidOpen`, backlight (`brightnessLevels`,
  `brightness`, `setBrightness`), `readRom` (`_ROM`), `edid` (`_DDC`), `hotPlugParameters` (`_HPP`), `madtEntries` (`_MAT`), ACPI 4.0 fans (`fanInfo`, `fanPerformanceStates`, `fanStatus`, `setFanLevel`: `_FIF`, `_FPS`, `_FST`, `_FSL`), `videoOutputs` and
  `setOutputSwitching`, `outputState` and `setOutputState`, `usbPort`, `physicalLocation`, `dependencies`,
  `description`, `descriptions` (`_MLS`), `dosName` (`_DDN`), `proximity` (`_PXM`), `hardwareRevision` (`_HRV`), `subsystemId`
  (`_SUB`), `disableDevice` (`_DIS`), `ataTaskFiles` (`_GTF`), `setDriveData` (`_SDD`), `ideTiming` and `setIdeTiming` (`_GTM`, `_STM`), `processorsToIdle` (`_PUR`), `resetDevice` and `resetPowerResource` (`_RST`, `_PRR`),
  `slotNumber`, removal (`removable`, `eject`,
  `ejectDependents`, `ejectionList` (`_EDL`), `ost`, `dock`), `deviceData` (`_DSD`), `dsm` and
  `dsmSupported`, `osc`, `processorCapabilities` (`_PDC`), `uuid` and `uuidText`.
- `setInterruptModel` (`\_PIC`), and `INTERRUPT_MODEL_PIC`, `_APIC` and
  `_SAPIC`.
- WMI: `wmiBlocks` (`_WDG`), `wmiQuery`, `wmiSet`, `wmiMethod`,
  `wmiEnableEvent` and `wmiEventData`.
- The Time and Alarm device: `tadCapabilities`, `tadTime` and
  `setTadTime`, its timers' values, policies and wake status.
- Devices and events: `DevicePower` (D-states, the state a device is
  in, from its resources and `_PSC`, and shared power
  resources), `prepareForSleep` and `wakeFromSleep`, `gpeMethods`,
  `wakeDevices` and `setWake`, GED (`gedInterrupts`, `gedEvent`) and
  GPIO event pins (`gpioEvents`, `gpioEvent`), `EmbeddedController`,
  `installRegionHandler` for spaces whose handlers come late,
  PCC regions and `PccHandler`, `readRegister` and `writeRegister`,
  the global lock (`acquireGlobalLock`, `releaseGlobalLock`), and
  `STA_PRESENT` and the other `_STA` bits.
- Resources: `decodeConnections` (GPIO, serial bus, CSI-2, pin and
  ClockInput connections),
  `decodeResourceChoices` (a `_PRS`'s alternatives), `irqTemplate` (a
  link's `_SRS`), and `Connection` in a field list.
- `disassemble`: AML to ASL, resource templates as their macros (pin,
  ClockInput and CSI-2 descriptors included).
- `compile`: ASL (1.0's and 2.0's) to AML, as iasl compiles it, with
  resource templates, their tags, `Switch`, `ToPLD`, `Printf`, Externals
  a preprocessor (`#define`, `#if`, `#include`, `Include`), and iasl's
  optimizations (constant folding as its interpreter folds, a DSDT's
  names shortened), and its checks of names, constant expressions,
  reserved names (their objects, packages and IDs),
  argument counts and locals (`force` to compile anyway).
- `jit`: compiles the methods that are run most to JavaScript (off
  unless set).

### Performance

- The interpreter allocates far less (Integers are shared, calls reuse
  their frames, names are found without objects made for them, a
  table's string constants and Buffers are made when they're first
  wanted). On the README's benchmarks acpi.js is 2 to 4.6 times as fast
  as uACPI built with `-O2`, and 2 to 8.4 with `jit`.

## 0.2.0

Published 2026-12-01: the first release as acpi.js.
