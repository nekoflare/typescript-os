<!-- Made by reference.mjs of ../api/1.d.ts: change that. -->

# Reference: driver interface 1

All there is of `tsos:driver`. A `?` after a name: it may be left out; a number in brackets is what it is then. Options with other names than these are refused.

### kernelInterface

```typescript
const kernelInterface: number;
```

The number of the interface this kernel has: the driver's own, or later.

## The driver

### defineDriver

```typescript
function defineDriver(d: Driver): void;
```

Once, at the top level, which may touch no hardware.

### Driver

| | Type | |
| --- | --- | --- |
| `name` | `string` | [a-z0-9-], at most 32: the files' name too. |
| `title` | `string` |  |
| `manufacturer` | `string` |  |
| `class` | `"Net" \| "Media" \| "System"` |  |
| `matches` | `readonly PciMatch[]` ([PciMatch](#pcimatch)) |  |
| `start` | `(dev: Device) => Running \| null \| Promise<Running>` ([Device](#device), [Running](#running)) | Null, or a throw, before it has waited for anything that wasn't there yet (an await of something that's settled already is no wait): it doesn't take the device, and the next driver that matches is asked. Later, a throw or null is a failure: the device stays its own, stopped, with that for its problem. A driver that runs for 10 seconds without waiting is ended, and has no device any more. |

### PciMatch

| | Type | |
| --- | --- | --- |
| `vendor?` | `number` |  |
| `device?` | `number` |  |
| `classCode?` | `number` |  |
| `subclass?` | `number` |  |
| `progIf?` | `number` |  |
| `name?` | `string` |  |

### Running

| | Type | |
| --- | --- | --- |
| `status?` | `() => string` | A few words, for Devices and lsdev. Called often: cheap, no hardware. |
| `stop?` | `() => void` | Quiets the hardware. What `dev` gave is taken back after it: registers throw from then on. |

## The device

### Device

| | Type | |
| --- | --- | --- |
| `path` | `string` |  |
| `vendor` | `number` |  |
| `device` | `number` |  |
| `revision` | `number` |  |
| `subsystemVendor` | `number` |  |
| `subsystemDevice` | `number` |  |
| `classCode` | `number` |  |
| `subclass` | `number` |  |
| `progIf` | `number` |  |
| `gone` | `boolean` | True once it's stopped: loops end on it. |
| `config` | `Registers` ([Registers](#registers)) |  |
| `bar` | `(n: number) => Registers` ([Registers](#registers)) | BAR n, memory or I/O ports alike; turns its decoding on. Throws if there's none. |
| `busMaster` | `() => void` | Lets it reach memory (DMA, MSI). |
| `dma` | `(bytes: number, o?: DmaOptions) => Dma` ([DmaOptions](#dmaoptions), [Dma](#dma)) |  |
| `interrupts` | `(handler: (vector: number) => void, o?: InterruptOptions) => Interrupts` ([InterruptOptions](#interruptoptions), [Interrupts](#interrupts)) | Once. The handler runs from the event loop, never inside the interrupt; a shared line's may have nothing to do. INTx is off for good once the handler threw, or when the device goes on raising it whatever it does. |
| `problem` | `(why: string \| null) => void` | What's wrong with it after the start; null: nothing any more. |

### Registers

Little-endian. Outside of it, or not aligned, is a RangeError. What's read isn't negative; of what's written, the low bits count.

| | Type | |
| --- | --- | --- |
| `size` | `number` |  |
| `read8` | `(at: number) => number` |  |
| `read16` | `(at: number) => number` |  |
| `read32` | `(at: number) => number` |  |
| `write8` | `(at: number, v: number) => void` |  |
| `write16` | `(at: number, v: number) => void` |  |
| `write32` | `(at: number, v: number) => void` |  |

### DmaOptions

| | Type | |
| --- | --- | --- |
| `align?` | `number` | A power of two, at most 4096 (64). |
| `addressBits?` | `number` | The address bits the device has, 24 to 64 (32). |

### Dma

Zeroed and contiguous. A page or less doesn't cross a page's boundary.

| | Type | |
| --- | --- | --- |
| `address` | `number` | The device's, below 2^53. |
| `bytes` | `Uint8Array` | A part of `bytes.buffer`, which has other pieces too: another view of this one is made with `bytes.byteOffset` and `bytes.length`. |
| `words` | `Uint32Array` | The same memory, whole words of it. |

### InterruptOptions

| | Type | |
| --- | --- | --- |
| `max?` | `number` | At most so many vectors (1). There may be fewer; 32 is the most one gets. |
| `kinds?` | `readonly ("msix" \| "msi" \| "intx")[]` |  |

### Interrupts

| | Type | |
| --- | --- | --- |
| `kind` | `"msix" \| "msi" \| "intx"` |  |
| `count` | `number` |  |
| `description` | `string` | "MSI-X (2 vectors)" |

### barrier

```typescript
function barrier(): void;
```

Before a doorbell, and between looks at memory the device writes.

## Time, the log

### now

```typescript
function now(): number;
```

Milliseconds since the system started, with a fraction.

### sleep

```typescript
function sleep(ms: number): Promise<void>;
```

### timer

```typescript
function timer(ms: number, f: () => void): Timer;
```

Calls `f` once, `ms` from now, unless it's cancelled. Timers (and sleeps) end in the order they're due. A throw of `f` is written to the log.

### Timer

| | Type | |
| --- | --- | --- |
| `cancel` | `() => void` |  |

### log

```typescript
function log(text: string): void;
```

A line of the system's log, after the driver's name.

## Network cards (PCI's and USB's)

### addNetwork

```typescript
function addNetwork(dev: Device | UsbInterface, card: NetworkCard): Network;
```

### NetworkCard

| | Type | |
| --- | --- | --- |
| `description` | `string` |  |
| `mac` | `Uint8Array` | 6 bytes. |
| `mtu?` | `number` | 1500 |
| `send` | `(frame: Uint8Array) => boolean` | A frame of 60 to `mtu` + 14 bytes, without FCS, the driver's only during the call. False: there's no room, and it's dropped. Not called while there's no link. |
| `multicast?` | `(groups: readonly Uint8Array[]) => void` | All the groups wanted now, 6 bytes each. Without it, the driver takes every multicast frame. |

### Network

| | Type | |
| --- | --- | --- |
| `name` | `string` | "eth0" |
| `received` | `(frame: Uint8Array) => void` | Without FCS. It's copied: a piece of the ring will do. |
| `link` | `(l: { mbps: number; fullDuplex: boolean } \| null) => void` | Null: no link, as it is until this is called. |
| `dropped` | `(frames: number) => void` | Frames the card had no room for. |

## Sound

### addSound

```typescript
function addSound(dev: Device, out: SoundOutput): Sound;
```

### SoundOutput

| | Type | |
| --- | --- | --- |
| `description` | `string` |  |
| `rates` | `readonly number[]` | Frames a second, best first: 1000 to 384000. |
| `channels` | `number` | The most it plays, 1 to 8. |
| `addressBits?` | `number` | The address bits it has for the ring, 24 to 64 (32). |
| `start` | `(s: SoundStream) => void` ([SoundStream](#soundstream)) | Plays the ring over and over, calling elapsed() every period. A throw: it can't. |
| `position` | `() => number` | The frame of the ring it's reading. At once. |
| `stop` | `() => void` |  |
| `setVolume?` | `(volume: number, muted: boolean) => void` | 0 to 1 (0 dB), where it has amplifiers. |

### SoundStream

| | Type | |
| --- | --- | --- |
| `rate` | `number` | One of `rates`, and at most `channels`. |
| `channels` | `number` |  |
| `frames` | `number` | The ring's: 2 to 32 periods, at most 1 MiB. |
| `period` | `number` | A period's frames, whose bytes (2 a sample) are a multiple of 128. |
| `ring` | `Dma` ([Dma](#dma)) | Silence, page aligned: signed 16-bit samples, interleaved. |

### Sound

| | Type | |
| --- | --- | --- |
| `name` | `string` |  |
| `elapsed` | `() => void` |  |

## USB

### defineUsbDriver

```typescript
function defineUsbDriver(d: UsbDriver): void;
```

What defineDriver is for PCI devices, for USB's: a file has one of the two.

### UsbDriver

| | Type | |
| --- | --- | --- |
| `name` | `string` |  |
| `title` | `string` |  |
| `manufacturer` | `string` |  |
| `class` | `"Net" \| "Ports" \| "System"` |  |
| `matches` | `readonly UsbMatch[]` ([UsbMatch](#usbmatch)) |  |
| `start` | `(dev: UsbInterface) => Running \| null \| Promise<Running>` ([UsbInterface](#usbinterface), [Running](#running)) | As Driver's; once for each interface of a device that matches. What's asked of a device takes a wait: whose it is has to be seen by what's here at once. |

### UsbMatch

The device's IDs, the interface's class.

| | Type | |
| --- | --- | --- |
| `vendor?` | `number` |  |
| `product?` | `number` |  |
| `class?` | `number` |  |
| `subclass?` | `number` |  |
| `protocol?` | `number` |  |
| `name?` | `string` |  |

### UsbInterface

An interface of a USB device that's in its configuration already. What's asked of it fails with a UsbError; once it's unplugged, all of it does.

| | Type | |
| --- | --- | --- |
| `path` | `string` |  |
| `vendor` | `number` |  |
| `product` | `number` |  |
| `release` | `number` | bcdDevice: 0x0400 is 4.00. |
| `manufacturerName` | `string` | "" where it has none. |
| `productName` | `string` |  |
| `serialNumber` | `string` |  |
| `speed` | `"low" \| "full" \| "high" \| "super"` |  |
| `number` | `number` | Its number, and its class. |
| `class` | `number` |  |
| `subclass` | `number` |  |
| `protocol` | `number` |  |
| `endpoints` | `readonly UsbEndpoint[]` ([UsbEndpoint](#usbendpoint)) |  |
| `descriptors` | `Uint8Array` | The interface's descriptors, whole, its own first: for those of its class. |
| `gone` | `boolean` | True once it's unplugged, or stopped: loops end on it. |
| `controlIn` | `(setup: UsbSetup, length: number) => Promise<Uint8Array>` ([UsbSetup](#usbsetup)) | At most `length` bytes, at most 65535. |
| `controlOut` | `(setup: UsbSetup, bytes?: Uint8Array) => Promise<void>` ([UsbSetup](#usbsetup)) |  |
| `read` | `(e: UsbEndpoint, length: number) => Promise<Uint8Array>` ([UsbEndpoint](#usbendpoint)) | Settles once the device has sent something: at most `length` bytes, at most 1 MiB; fewer when it sent fewer. |
| `write` | `(e: UsbEndpoint, bytes: Uint8Array) => Promise<void>` ([UsbEndpoint](#usbendpoint)) | Settles once the device has it all. Those of an endpoint go in order. |
| `cancel` | `(e: UsbEndpoint) => Promise<void>` ([UsbEndpoint](#usbendpoint)) | Calls off what's under way there, which fails as "cancelled". |
| `clearHalt` | `(e: UsbEndpoint) => Promise<void>` ([UsbEndpoint](#usbendpoint)) | After a "stall" or an "error" there, before anything else. |
| `problem` | `(why: string \| null) => void` |  |

### UsbEndpoint

| | Type | |
| --- | --- | --- |
| `address` | `number` | With 0x80 where it's in. |
| `direction` | `"in" \| "out"` |  |
| `type` | `"bulk" \| "interrupt" \| "isochronous"` |  |
| `packetSize` | `number` | The most a packet has. |

### UsbSetup

Standard requests may only ask (GET_STATUS and the like): what changes the device's address, configuration and interfaces is the system's.

| | Type | |
| --- | --- | --- |
| `type` | `"standard" \| "class" \| "vendor"` |  |
| `to` | `"device" \| "interface" \| "endpoint"` |  |
| `request` | `number` |  |
| `value?` | `number` | 0 |
| `index?` | `number` | 0; for an interface its number, as the device wants it. |

### UsbError

| | Type | |
| --- | --- | --- |
| `status` | `"stall" \| "timeout" \| "cancelled" \| "gone" \| "error"` |  |

## Serial ports

### addSerial

```typescript
function addSerial(dev: UsbInterface, port: SerialHardware): Serial;
```

### SerialHardware

| | Type | |
| --- | --- | --- |
| `description` | `string` |  |
| `open` | `(line: SerialLine, dtr: boolean, rts: boolean) => Promise<SerialLine \| void>` ([SerialLine](#serialline)) | Somebody opens it: sets the line, DTR and RTS, and from then on what comes is received(). A RangeError for a line it can't have; the line as it's set, where that's another. |
| `close` | `() => Promise<void>` | Writes still under way have to end. |
| `setLine` | `(line: SerialLine) => Promise<SerialLine \| void>` ([SerialLine](#serialline)) | As open: the line stays as it was if this throws. Each of these is called once the one before it is done; writes are among themselves. |
| `setModem` | `(dtr: boolean, rts: boolean) => Promise<void>` |  |
| `setBreak` | `(on: boolean) => Promise<void>` |  |
| `write` | `(bytes: Uint8Array) => Promise<void>` | Settles once the hardware has it all. |

### SerialLine

| | Type | |
| --- | --- | --- |
| `rate` | `number` |  |
| `dataBits` | `5 \| 6 \| 7 \| 8` |  |
| `parity` | `"none" \| "odd" \| "even" \| "mark" \| "space"` |  |
| `stopBits` | `1 \| 1.5 \| 2` |  |
| `rtscts` | `boolean` | RTS/CTS flow control. |

### Serial

| | Type | |
| --- | --- | --- |
| `name` | `string` | "ttyUSB0" |
| `room` | `(bytes: number) => Promise<void>` | Settles when there's room for so many bytes, or nobody has it open: before a read of so many. |
| `received` | `(bytes: Uint8Array) => void` | It's copied. What there's no room for is lost. |
| `lines` | `(l: { cts?: boolean; dsr?: boolean; dcd?: boolean; ri?: boolean }) => void` | The lines that come in; those left out are as they were. |
| `event` | `(e: "break" \| "framing" \| "parity" \| "overrun") => void` | What went wrong, or came, on the line besides its data. |

## Built-ins

What there is of ECMAScript's built-ins. `@@iterator` is `Symbol.iterator`, and so on; `%TypedArray%` is what the typed arrays have in common.

| | |
| --- | --- |
| `Object` | `assign` `create` `defineProperties` `defineProperty` `entries` `freeze` `fromEntries` `getOwnPropertyDescriptor` `getOwnPropertyNames` `getOwnPropertySymbols` `getPrototypeOf` `hasOwn` `is` `isExtensible` `isFrozen` `isSealed` `keys` `preventExtensions` `seal` `setPrototypeOf` `values` |
| `Object.prototype` | `constructor` `hasOwnProperty` `isPrototypeOf` `propertyIsEnumerable` `toLocaleString` `toString` `valueOf` |
| `Function` |  |
| `Function.prototype` | `apply` `bind` `call` `constructor` `toString` |
| `Array` | `from` `isArray` `of` |
| `Array.prototype` | `@@iterator` `at` `concat` `constructor` `copyWithin` `entries` `every` `fill` `filter` `find` `findIndex` `flat` `flatMap` `forEach` `includes` `indexOf` `join` `keys` `lastIndexOf` `length` `map` `pop` `push` `reduce` `reduceRight` `reverse` `shift` `slice` `some` `sort` `splice` `toLocaleString` `toString` `unshift` `values` |
| `String` | `fromCharCode` `fromCodePoint` `raw` |
| `String.prototype` | `@@iterator` `at` `charAt` `charCodeAt` `codePointAt` `concat` `constructor` `endsWith` `includes` `indexOf` `lastIndexOf` `match` `matchAll` `normalize` `padEnd` `padStart` `repeat` `replace` `replaceAll` `search` `slice` `split` `startsWith` `substr` `substring` `toLocaleLowerCase` `toLocaleUpperCase` `toLowerCase` `toString` `toUpperCase` `trim` `trimEnd` `trimStart` `valueOf` |
| `Number` | `EPSILON` `MAX_SAFE_INTEGER` `MAX_VALUE` `MIN_SAFE_INTEGER` `MIN_VALUE` `NEGATIVE_INFINITY` `NaN` `POSITIVE_INFINITY` `isFinite` `isInteger` `isNaN` `isSafeInteger` `parseFloat` `parseInt` |
| `Number.prototype` | `constructor` `toFixed` `toLocaleString` `toString` `valueOf` |
| `Boolean` |  |
| `Boolean.prototype` | `constructor` `toString` `valueOf` |
| `Symbol` | `asyncIterator` `for` `hasInstance` `isConcatSpreadable` `iterator` `keyFor` `match` `matchAll` `replace` `search` `species` `split` `toPrimitive` `toStringTag` `unscopables` |
| `Symbol.prototype` | `constructor` `description` `toString` `valueOf` |
| `BigInt` | `asIntN` `asUintN` |
| `BigInt.prototype` | `@@toStringTag` `constructor` `toLocaleString` `toString` `valueOf` |
| `Math` | `@@toStringTag` `E` `LN10` `LN2` `LOG10E` `LOG2E` `PI` `SQRT1_2` `SQRT2` `abs` `acos` `acosh` `asin` `asinh` `atan` `atan2` `atanh` `cbrt` `ceil` `clz32` `cos` `cosh` `exp` `expm1` `floor` `fround` `hypot` `imul` `log` `log10` `log1p` `log2` `max` `min` `pow` `random` `round` `sign` `sin` `sinh` `sqrt` `tan` `tanh` `trunc` |
| `JSON` | `@@toStringTag` `parse` `stringify` |
| `Reflect` | `@@toStringTag` `apply` `construct` `defineProperty` `deleteProperty` `get` `getOwnPropertyDescriptor` `getPrototypeOf` `has` `isExtensible` `ownKeys` `preventExtensions` `set` `setPrototypeOf` |
| `Promise` | `@@species` `all` `allSettled` `any` `race` `reject` `resolve` |
| `Promise.prototype` | `@@toStringTag` `catch` `constructor` `finally` `then` |
| `Map` |  |
| `Map.prototype` | `@@iterator` `@@toStringTag` `clear` `constructor` `delete` `entries` `forEach` `get` `has` `keys` `set` `size` `values` |
| `Set` |  |
| `Set.prototype` | `@@iterator` `@@toStringTag` `add` `clear` `constructor` `delete` `entries` `forEach` `has` `keys` `size` `values` |
| `WeakMap` |  |
| `WeakMap.prototype` | `@@toStringTag` `constructor` `delete` `get` `has` `set` |
| `WeakSet` |  |
| `WeakSet.prototype` | `@@toStringTag` `add` `constructor` `delete` `has` |
| `Date` | `UTC` `now` `parse` |
| `Date.prototype` | `@@toPrimitive` `constructor` `getDate` `getDay` `getFullYear` `getHours` `getMilliseconds` `getMinutes` `getMonth` `getSeconds` `getTime` `getTimezoneOffset` `getUTCDate` `getUTCDay` `getUTCFullYear` `getUTCHours` `getUTCMilliseconds` `getUTCMinutes` `getUTCMonth` `getUTCSeconds` `setDate` `setFullYear` `setHours` `setMilliseconds` `setMinutes` `setMonth` `setSeconds` `setTime` `setUTCDate` `setUTCFullYear` `setUTCHours` `setUTCMilliseconds` `setUTCMinutes` `setUTCMonth` `setUTCSeconds` `toDateString` `toISOString` `toJSON` `toLocaleDateString` `toLocaleString` `toLocaleTimeString` `toString` `toTimeString` `toUTCString` `valueOf` |
| `RegExp` | `@@species` |
| `RegExp.prototype` | `@@match` `@@matchAll` `@@replace` `@@search` `@@split` `constructor` `dotAll` `exec` `flags` `global` `hasIndices` `ignoreCase` `multiline` `source` `sticky` `test` `toString` `unicode` |
| `Error` |  |
| `Error.prototype` | `constructor` `message` `name` `toString` |
| `EvalError` |  |
| `EvalError.prototype` | `constructor` `message` `name` |
| `RangeError` |  |
| `RangeError.prototype` | `constructor` `message` `name` |
| `ReferenceError` |  |
| `ReferenceError.prototype` | `constructor` `message` `name` |
| `SyntaxError` |  |
| `SyntaxError.prototype` | `constructor` `message` `name` |
| `TypeError` |  |
| `TypeError.prototype` | `constructor` `message` `name` |
| `URIError` |  |
| `URIError.prototype` | `constructor` `message` `name` |
| `AggregateError` |  |
| `AggregateError.prototype` | `constructor` `message` `name` |
| `ArrayBuffer` | `isView` |
| `ArrayBuffer.prototype` | `@@toStringTag` `byteLength` `constructor` `slice` |
| `SharedArrayBuffer` |  |
| `SharedArrayBuffer.prototype` | `@@toStringTag` `byteLength` `constructor` `slice` |
| `DataView` |  |
| `DataView.prototype` | `@@toStringTag` `buffer` `byteLength` `byteOffset` `constructor` `getBigInt64` `getBigUint64` `getFloat32` `getFloat64` `getInt16` `getInt32` `getInt8` `getUint16` `getUint32` `getUint8` `setBigInt64` `setBigUint64` `setFloat32` `setFloat64` `setInt16` `setInt32` `setInt8` `setUint16` `setUint32` `setUint8` |
| `Int8Array` | `BYTES_PER_ELEMENT` |
| `Int8Array.prototype` | `@@toStringTag` `BYTES_PER_ELEMENT` `constructor` |
| `Uint8Array` | `BYTES_PER_ELEMENT` |
| `Uint8Array.prototype` | `@@toStringTag` `BYTES_PER_ELEMENT` `constructor` |
| `Uint8ClampedArray` | `BYTES_PER_ELEMENT` |
| `Uint8ClampedArray.prototype` | `@@toStringTag` `BYTES_PER_ELEMENT` `constructor` |
| `Int16Array` | `BYTES_PER_ELEMENT` |
| `Int16Array.prototype` | `@@toStringTag` `BYTES_PER_ELEMENT` `constructor` |
| `Uint16Array` | `BYTES_PER_ELEMENT` |
| `Uint16Array.prototype` | `@@toStringTag` `BYTES_PER_ELEMENT` `constructor` |
| `Int32Array` | `BYTES_PER_ELEMENT` |
| `Int32Array.prototype` | `@@toStringTag` `BYTES_PER_ELEMENT` `constructor` |
| `Uint32Array` | `BYTES_PER_ELEMENT` |
| `Uint32Array.prototype` | `@@toStringTag` `BYTES_PER_ELEMENT` `constructor` |
| `Float32Array` | `BYTES_PER_ELEMENT` |
| `Float32Array.prototype` | `@@toStringTag` `BYTES_PER_ELEMENT` `constructor` |
| `Float64Array` | `BYTES_PER_ELEMENT` |
| `Float64Array.prototype` | `@@toStringTag` `BYTES_PER_ELEMENT` `constructor` |
| `parseInt` |  |
| `parseFloat` |  |
| `isNaN` |  |
| `isFinite` |  |
| `%TypedArray%` | `from` `of` |
| `%TypedArray%.prototype` | `@@iterator` `at` `buffer` `byteLength` `byteOffset` `constructor` `copyWithin` `entries` `every` `fill` `filter` `find` `findIndex` `forEach` `includes` `indexOf` `join` `keys` `lastIndexOf` `length` `map` `reduce` `reduceRight` `reverse` `set` `slice` `some` `sort` `subarray` `toLocaleString` `toString` `values` |
| `%Iterator%.prototype` | `@@iterator` |
| `%Generator%.prototype` | `@@toStringTag` `constructor` `next` `return` `throw` |
| `globalThis` |  |
| `undefined` |  |
| `NaN` |  |
| `Infinity` |  |
