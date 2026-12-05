// _DSD's properties and data nodes, and _DSM's functions, against a DSDT
// assembled here.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Buffer,
  deviceData,
  dsm,
  dsmSupported,
  u64ToNumber,
  uuid,
} from "../dist/index.js";
import {
  arg,
  buf,
  device,
  iff,
  int,
  loadedWith,
  method,
  name,
  op,
  path,
  pkgOf,
  ret,
  str,
} from "./aml.js";

const PROPERTIES = [...uuid("daffd814-6eba-4d8c-8a91-bc9bbf4aa301")];
const HIERARCHY = [...uuid("dbb8e3e6-5886-4ba6-8795-1319f52a966b")];
const HID_DSM = "3cdff6f7-4267-4555-ad05-b30a3d8938de";

test("uuid is ToUUID's byte order", () => {
  // ToUUID ("e5c937d0-3553-4d7a-9117-ea4d19c3434d"), as iasl compiles it.
  assert.deepEqual(
    [...uuid("E5C937D0-3553-4D7A-9117-EA4D19C3434D")],
    [
      0xd0, 0x37, 0xc9, 0xe5, 0x53, 0x35, 0x7a, 0x4d, 0x91, 0x17, 0xea, 0x4d,
      0x19, 0xc3, 0x43, 0x4d,
    ],
  );
  assert.throws(() => uuid("e5c937d0-3553-4d7a-9117"), RangeError);
  assert.throws(() => uuid("x5c937d0-3553-4d7a-9117-ea4d19c3434d"), RangeError);
});

// Device (GPI0) {}
// Device (DEV0) {
//   Name (_DSD, Package () {
//     ToUUID ("daffd814-..."), Package () {
//       Package () { "int", 5 }, Package () { "str", "hi" },
//       Package () { "bytes", Buffer () { 1, 2 } },
//       Package () { "reset-gpios", Package () { GPI0, 1, 2, 0 } },
//       Package () { "odd" },                      // not a pair: left out
//     },
//     ToUUID ("dbb8e3e6-..."), Package () {
//       Package () { "port@0", "PRT0" }, Package () { "gone", "NONE" },
//     },
//     ToUUID ("00000000-..."), Package () { Package () { "x", 1 } },
//   })
//   Name (PRT0, Package () {
//     ToUUID ("daffd814-..."), Package () { Package () { "reg", 0 } },
//   })
//   Method (_DSM, 4) {
//     If (Arg0 == ToUUID (HID_DSM)) {
//       If (Arg2 == 0) { Return (Buffer () { 0x03 }) }
//       Return (0x20)                              // the HID descriptor's address
//     }
//     Return (Buffer () { 0 })
//   }
// }
function table() {
  const pair = (k, v) => pkgOf(str(k), v);
  return loadedWith([
    ...device("GPI0", []),
    ...device("DEV0", [
      ...name(
        "_DSD",
        pkgOf(
          buf(PROPERTIES),
          pkgOf(
            pair("int", int(5)),
            pair("str", str("hi")),
            pair("bytes", buf([1, 2])),
            pair("reset-gpios", pkgOf(path("GPI0"), int(1), int(2), int(0))),
            pkgOf(str("odd")),
          ),
          buf(HIERARCHY),
          pkgOf(pair("port@0", str("PRT0")), pair("gone", str("NONE"))),
          buf(new Array(16).fill(0)),
          pkgOf(pair("x", int(1))),
        ),
      ),
      ...name("PRT0", pkgOf(buf(PROPERTIES), pkgOf(pair("reg", int(0))))),
      ...method("_DSM", 4, [
        ...iff(op(0x93, arg(0), buf([...uuid(HID_DSM)])), [
          ...iff(op(0x93, arg(2), int(0)), ret(buf([0x03]))),
          ...ret(int(0x20)),
        ]),
        ...ret(buf([0])),
      ]),
    ]),
    ...device("DEV1", []),
  ]);
}

test("deviceData reads _DSD's properties and data nodes", () => {
  const { aml } = table();
  const d = deviceData(aml, aml.find("\\DEV0"));
  assert.deepEqual(
    [...d.properties],
    [
      ["int", 5],
      ["str", "hi"],
      ["bytes", new Uint8Array([1, 2])],
      ["reset-gpios", [aml.find("\\GPI0"), 1, 2, 0]],
    ],
  );
  assert.deepEqual([...d.children.keys()], ["port@0"]);
  assert.deepEqual([...d.children.get("port@0").properties], [["reg", 0]]);
  assert.equal(deviceData(aml, aml.find("\\DEV1")), null);
});

test("dsm calls _DSM, and dsmSupported reads its function 0", () => {
  const { aml } = table();
  const dev = aml.find("\\DEV0");
  assert.equal(u64ToNumber(dsm(aml, dev, HID_DSM, 1, 1)), 0x20);
  assert.equal(dsmSupported(aml, dev, HID_DSM, 1, [1]), true);
  assert.equal(dsmSupported(aml, dev, HID_DSM, 1, []), true);
  assert.equal(dsmSupported(aml, dev, HID_DSM, 1, [1, 2]), false);
  assert.equal(dsmSupported(aml, dev, HID_DSM, 1, [64]), false);
  // Another interface: function 0 has no bit 0.
  const other = "00000000-0000-0000-0000-000000000000";
  assert.equal(dsmSupported(aml, dev, other, 1, []), false);
  assert.equal(dsm(aml, aml.find("\\DEV1"), HID_DSM, 1, 0), null);
  // The UUID as bytes does as its text.
  assert.equal(
    u64ToNumber(
      dsm(aml, dev, uuid(HID_DSM), 1, 1, new Buffer(new Uint8Array(0))),
    ),
    0x20,
  );
});
