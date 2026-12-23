# TypeScript and npm packages

A driver is compiled ahead of time to machine code, by the compiler TypeScriptOS itself is compiled with. It's JavaScript as it's specified, in strict mode, with modules in as many files as you like: `src/main.ts` is where it starts, and `import` takes the rest.

## What there is

- ECMAScript's language and built-ins, up to ES2022: classes, private names, generators, async functions, `Map`, typed arrays, `BigInt`, regular expressions, `JSON`, `Math`.
- `tsos:driver`, and nothing else of the system's.
- `console` (each of its functions is a line of the log), `setTimeout`, `setInterval`, `clearTimeout`, `clearInterval` and `queueMicrotask`, because npm packages expect them. The SDK puts them into the driver, if it uses them.

Some of the language isn't there yet, and the build says so with the line: `super` in a method of an object literal, class fields whose names are worked out (`[key] = 1`), `new.target`, and assigning to `super.x`. In a package that has one of these, that part can't be used.

There's no `fs`, `process`, `Buffer`, `fetch`, `TextDecoder` or DOM. Of ECMAScript's own, `Proxy`, `WeakRef`, `FinalizationRegistry`, `Atomics`, `Intl`, `encodeURIComponent` and its like, and `eval` are missing. Every built-in that a driver may count on is in the [reference](reference.md#built-ins).

All that isn't in that list isn't there, whatever the kernel has besides: `typeof TextDecoder` is `"undefined"` on every kernel, so a package that looks for something before it uses it goes the same way always.

`tsos-driver build` refuses those, in npm packages too, and besides them `import * as` of `tsos:driver`, `import()` of a name that's only known when the driver runs, `new Worker`, and `await` at the top level.

## npm packages

Those work that need nothing of Node's or of a browser's. What the driver uses of them gets into its `.sys`. This one works out whether firmware is whole:

```console
$ npx tsos-driver new hash
...
$ cd hash
$ npm install @noble/hashes
```

```ts hash/src/main.ts
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { defineDriver, log } from "tsos:driver";

const FIRMWARE = Uint8Array.of(0x61, 0x62, 0x63);

defineDriver({
  name: "hash",
  title: "QEMU's educational device",
  manufacturer: "QEMU",
  class: "System",
  matches: [{ vendor: 0x1234, device: 0x11e8 }],
  start() {
    log(`the firmware's SHA-256 is ${bytesToHex(sha256(FIRMWARE))}`);
    return {};
  },
});
```

```console image
$ npx tsos-driver try --headless
...
hash: the firmware's SHA-256 is ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad
...
```

With `encodeURIComponent` in it, which isn't there, it wouldn't be built:

```console fails with bytesToHex(sha256(FIRMWARE)) => encodeURIComponent("firmware")
$ npm run build
src/main.ts:14:38: error: driver interface 1 has no encodeURIComponent
```

A package may add what's missing to the built-ins (a polyfill): the driver has its agent to itself, so nothing else sees it. One that replaces or deletes what's in the list is on its own: the system's code in that agent uses the same built-ins.

A driver can't read files, so firmware for a device is part of the driver: a module that exports its bytes.

## One thing at a time

A driver has an agent of its own: a thread, a heap, an event loop. Its code is never interrupted by its own code. All devices of one driver share the agent, and nothing else does.

The other side of that: while a function of the driver's runs, its interrupts wait. Waiting is `await sleep(ms)`, never a loop that looks at `now()` for longer than some microseconds. Drivers also run before the filesystem and before all apps, so a loop holds those up too.

```ts
const end = now() + 500;
while (!(regs.read32(0x20) & 1)) {
  if (now() > end || dev.gone) throw new Error("it isn't ready");
  await sleep(1);
}
```

## What makes it fast

Most of a driver is reading and writing registers, and speed doesn't matter. In what runs for each frame or sample:

- Elements of a typed array are read and written directly where the compiler sees which array it is: a parameter, or a `const` made with `new`. Give a function that loops over bytes the array as a parameter, rather than going through `this.ring.bytes[i]`.
- `set`, `fill` and `subarray` are one call, whatever the length.
- Bitwise operators are for 32 bits, and give negative numbers for bit 31: `>>> 0` makes one positive. `BigInt` is exact and slow; addresses are plain numbers, exact below 2^53.

```ts
function checksum(bytes: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < bytes.length; i++) sum = (sum + bytes[i]) & 0xff;
  return sum;
}
log(`${checksum(dev.dma(4096).bytes)}`);
```
