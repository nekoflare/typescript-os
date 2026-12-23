# The .inf file

`NAME.inf` is what the system reads first: what devices the driver is for, and which file it's in. `tsos-driver build` writes it, from what the driver gives `defineDriver` or `defineUsbDriver` and from `package.json`, so there's nothing to write by hand. This is what it means.

```json card/package.json
{
  "version": "1.2.0",
  "tsos": {
    "interface": 1,
    "provider": "Jane Doe"
  }
}
```

```ts card/src/main.ts
import { defineDriver } from "tsos:driver";

defineDriver({
  name: "card",
  title: "Realtek RTL8139 Fast Ethernet",
  manufacturer: "Realtek",
  class: "Net",
  matches: [
    { vendor: 0x10ec, device: 0x8139 },
    { vendor: 0x1186, device: 0x1300, name: "D-Link DFE-530TX+" },
  ],
  start: () => null,
});
```

```console
$ cd card
$ npm run build
card.sys: 7 KB, driver interface 1
```

```ini card/dist/card.inf
; Realtek RTL8139 Fast Ethernet. Made by tsos-driver.
[Version]
Signature="$TypeScriptOS$"
Class=Net
Provider=%Provider%
Interface=1
DriverVer=1.2.0

[Manufacturer]
%Mfg%=Models

[Models]
%card.1%=card, PCI\VEN_10EC&DEV_8139
%card.2%=card, PCI\VEN_1186&DEV_1300

[card]
Driver=card
ServiceBinary=card.sys
Sha256=c2a62f0c8b8a3a1f1cb9ef0f43c9a4ce7d56dd6c52b35c1ccf4de0c2a6f6e3b1

[Strings]
Provider="Jane Doe"
Mfg="Realtek"
card.1="Realtek RTL8139 Fast Ethernet"
card.2="D-Link DFE-530TX+"
```

It's Windows' format, as far as a driver needs it. `;` begins a comment, `%NAME%` is a string of `[Strings]`, and capitals don't matter in the names of sections and keys.

| | From | Means |
| --- | --- | --- |
| `Signature` | | that it's for TypeScriptOS |
| `Class` | `class` | what kind of device it is |
| `Provider` | `tsos.provider` of `package.json` | whose driver it is |
| `Interface` | `tsos.interface` of `package.json` | the [driver interface](versions.md) it needs |
| `DriverVer` | `version` of `package.json` | the driver's own version, for people |
| `[Manufacturer]` | `manufacturer` | who makes the devices, and the section that lists them |
| `[Models]` | `matches` | a line each: what it's called, the driver's section, its hardware ID |
| `Driver` | `name` | the driver, in the log and in Devices |
| `ServiceBinary` | `name` | the file, next to the `.inf` |
| `Sha256` | | what the file has to hash to: one that's damaged, or another build's, isn't loaded |

A hardware ID is `PCI\` and, joined by `&`, `VEN_` and `DEV_` with four hexadecimal digits, and `CC_` with a class: two digits, four with the subclass, six with the programming interface. `PCI\CC_0401` is every sound device. A USB driver's begins with `USB\` and has `VID_` and `PID_`, or `CLASS_`, `SUBCLASS_` and `PROT_` with two digits each.

Names can't have `"`, `%` or control characters.

The `.inf` files of the system's own drivers have `Abi=` where these have `Interface=`: a hash of the one kernel they're built with. The two are never in one file.

`npx tsos-driver check FILE.inf` says whether a kernel would take a `.inf` and its `.sys`, wherever they come from:

```console
$ npx tsos-driver check dist/card.inf
dist/card.sys: right, for driver interface 1 and later; card, by Jane Doe, for PCI\VEN_10EC&DEV_8139, PCI\VEN_1186&DEV_1300
```
