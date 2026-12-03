// Operation regions and fields: how they reach the host, and the field list's
// elements.
import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluate } from "../dist/index.js";
import {
  BYTE_ACC,
  DWORD_ACC,
  buf,
  field,
  int,
  loadedWith,
  name,
  opRegion,
  path,
  SYSTEM_MEMORY,
} from "./aml.js";

const WORD_ACC = 0x02;

// OperationRegion (REG0, SystemMemory, 0x1000, length)
const memoryRegion = (length) =>
  opRegion("REG0", SYSTEM_MEMORY, int(0x1000), int(length));

test("a field list's AccessAs, ExtendedAccessAs and Connection", () => {
  const { aml, accesses, log } = loadedWith([
    ...memoryRegion(8),
    ...name("GPIO", int(0)),
    ...field("REG0", DWORD_ACC, [
      // AccessAs (ByteAcc, 0)
      [0x01, BYTE_ACC, 0x00],
      ["F1__", 8],
      // Offset (2), ExtendedAccessAs (WordAcc, 0, 0)
      [0x00, 8],
      [0x03, WORD_ACC, 0x00, 0x00],
      ["F2__", 16],
      // Connection (GPIO), then one by a resource template
      [0x02, ...path("GPIO")],
      ["F3__", 8],
      [0x02, ...buf([0x79, 0x00])],
      [0x00, 8],
      ["F4__", 16],
    ]),
  ]);
  assert.equal(aml.loadErrors, 0, log.join("\n"));
  for (const f of ["\\F1", "\\F2", "\\F3", "\\F4"]) evaluate(aml, f);
  assert.deepEqual(accesses, [
    ["read", 0x1000, 8],
    ["read", 0x1002, 16],
    ["read", 0x1004, 16],
    ["read", 0x1006, 16],
  ]);
});
