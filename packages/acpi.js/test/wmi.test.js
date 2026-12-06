// WMI: a PNP0C14 device's _WDG blocks, and the methods named after them,
// against a DSDT assembled here.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  WMI_EVENT,
  WMI_EXPENSIVE,
  WMI_METHOD,
  WMI_STRING,
  uuid,
  wmiBlocks,
  wmiEnableEvent,
  wmiEventData,
  wmiMethod,
  wmiQuery,
  wmiSet,
} from "../dist/index.js";
import {
  arg,
  buf,
  device,
  int,
  loadedWith,
  method,
  name,
  op,
  path,
  ret,
  store,
} from "./aml.js";

const ADD = 0x72;
const DATA = "05901221-d566-11d1-b2f0-00a0c9062910";
const METH = "abbc0f6a-8ea1-11d1-00a0-c90629100000";
const EVENT = "9dbb5994-a997-11da-b012-b622a1ef5492";

/** A _WDG block: GUID, object ID (or notify value), instances, flags. */
const block = (guid, id, instances, flags) => [
  ...uuid(guid),
  ...(typeof id === "string" ? [...id].map((c) => c.charCodeAt(0)) : [id, 0]),
  instances,
  flags,
];

function table() {
  return loadedWith([
    ...name("LOG_", int(0)),
    ...device("WMI0", [
      ...name(
        "_WDG",
        buf([
          ...block(DATA, "AA", 2, WMI_EXPENSIVE),
          ...block(METH, "BB", 1, WMI_METHOD | WMI_STRING),
          ...block(EVENT, 0xd0, 1, WMI_EVENT),
        ]),
      ),
      // WCAA (on): LOG += 100 * on + 1; WQAA (instance): instance + LOG.
      ...method("WCAA", 1, [
        ...store(
          op(
            ADD,
            path("\\LOG_"),
            op(ADD, op(0x77, arg(0), int(100), [0]), int(1), [0]),
            [0],
          ),
          path("\\LOG_"),
        ),
      ]),
      ...method("WQAA", 1, ret(op(ADD, arg(0), path("\\LOG_"), [0]))),
      ...name("SETA", buf([0, 0])),
      ...method("WSAA", 2, store(arg(1), path("SETA"))),
      // WMBB (instance, id, input): input as it is.
      ...method("WMBB", 3, ret(arg(2))),
      ...name("ENAB", int(9)),
      ...method("WED0", 1, store(arg(0), path("ENAB"))),
      ...method("_WED", 1, ret(op(ADD, arg(0), int(1), [0]))),
    ]),
  ]);
}

test("wmiBlocks reads _WDG", () => {
  const { aml } = table();
  assert.deepEqual(wmiBlocks(aml, aml.find("\\WMI0")), [
    { guid: DATA, objectId: "AA", notifyId: null, instances: 2, flags: 1 },
    { guid: METH, objectId: "BB", notifyId: null, instances: 1, flags: 6 },
    { guid: EVENT, objectId: null, notifyId: 0xd0, instances: 1, flags: 8 },
  ]);
  assert.equal(wmiBlocks(aml, aml.find("\\LOG_")), null);
});

test("wmiQuery collects an expensive block around WQxx; wmiSet, wmiMethod", () => {
  const { aml } = table();
  const dev = aml.find("\\WMI0");
  const [data, meth] = wmiBlocks(aml, dev);
  // WCAA (1) ran first (LOG = 101), then WQAA (1): 102; then WCAA (0): LOG = 102.
  assert.equal(wmiQuery(aml, dev, data, 1).lo, 102);
  assert.equal(aml.find("\\LOG_").obj.lo, 102);
  assert.equal(wmiSet(aml, dev, data, 0, new Uint8Array([1, 2])), true);
  assert.deepEqual([...aml.find("\\WMI0.SETA").obj.data], [1, 2]);
  // A string block's input is a String.
  assert.equal(wmiMethod(aml, dev, meth, 0, 3, "hi").s, "hi");
  assert.equal(wmiQuery(aml, dev, meth, 0), null);
});

test("wmiEnableEvent calls WExx, wmiEventData _WED", () => {
  const { aml } = table();
  const dev = aml.find("\\WMI0");
  const event = wmiBlocks(aml, dev)[2];
  assert.equal(wmiEnableEvent(aml, dev, event, true), true);
  assert.equal(aml.find("\\WMI0.ENAB").obj.lo, 1);
  assert.equal(wmiEventData(aml, dev, 0xd0).lo, 0xd1);
  // A data block isn't an event.
  assert.equal(wmiEnableEvent(aml, dev, wmiBlocks(aml, dev)[0], true), null);
});
