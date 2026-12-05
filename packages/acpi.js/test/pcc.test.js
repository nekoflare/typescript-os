// PCC: a PCC region's buffer, sent when its command is written, and
// PccHandler, against a platform simulated here.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  PccHandler,
  SPACE_PCC,
  evaluate,
  initialize,
  installRegionHandler,
  integer,
  u64ToNumber,
} from "../dist/index.js";
import {
  DWORD_ACC,
  arg,
  field,
  int,
  loadedWith,
  method,
  opRegion,
  path,
  ret,
  store,
} from "./aml.js";

const SHMEM = 0x10000;
const DOORBELL = 0x20000;
const COMPLETE = 0x20010;
const UPDATE = 0x20020;
const ERRORS = 0x20030;
const mem32 = (address) => ({
  space: 0,
  bitWidth: 32,
  bitOffset: 0,
  accessSize: 3,
  address,
});
const mask = (lo) => ({ lo, hi: 0 });

/** An extended (type 3) subspace 0, and a generic (type 0) one, 1, whose shared memory is 0x100 further. */
function pcct() {
  const common = {
    length: 0x100,
    latency: 1000,
    maxRate: 0,
    minTurnaround: 0,
    interrupt: null,
    ack: null,
  };
  return {
    sciDoorbell: false,
    subspaces: [
      {
        ...common,
        index: 0,
        type: 3,
        base: SHMEM,
        doorbell: {
          register: mem32(DOORBELL),
          preserve: mask(0),
          set: mask(1),
        },
        commandComplete: { register: mem32(COMPLETE), mask: mask(1) },
        commandUpdate: {
          register: mem32(COMPLETE),
          preserve: mask(0),
          set: mask(0),
        },
        errorStatus: { register: mem32(ERRORS), mask: mask(4) },
      },
      {
        ...common,
        index: 1,
        type: 0,
        base: SHMEM + 0x100,
        doorbell: {
          register: mem32(DOORBELL + 4),
          preserve: mask(0),
          set: mask(1),
        },
        commandComplete: null,
        commandUpdate: null,
        errorStatus: null,
      },
    ],
  };
}

/**
 * Memory, by byte, with a platform behind the doorbells: subspace 0's
 * command 1 doubles the dword after the status (and sets its complete
 * register); command 2 fails. Subspace 1's command 7 adds 1 to the dword
 * after its status, and sets "complete".
 */
function platform(host) {
  const bytes = new Map();
  const r = (a, w) => {
    let v = 0;
    for (let i = w / 8 - 1; i >= 0; i--) v = v * 256 + (bytes.get(a + i) ?? 0);
    return v;
  };
  const w = (a, width, v) => {
    for (let i = 0; i < width / 8; i++)
      bytes.set(a + i, Math.floor(v / 2 ** (8 * i)) & 0xff);
  };
  const rings = [];
  host.readMemory = r;
  host.writeMemory = (a, width, v) => {
    w(a, width, v);
    if (a === DOORBELL && v & 1) {
      rings.push(["ext", r(SHMEM, 32), r(SHMEM + 12, 32), r(SHMEM + 20, 32)]);
      w(DOORBELL, 32, 0);
      if (r(SHMEM + 12, 32) === 1) w(SHMEM + 20, 32, r(SHMEM + 20, 32) * 2);
      else w(ERRORS, 32, 4);
      w(COMPLETE, 32, 1);
    }
    if (a === DOORBELL + 4 && v & 1) {
      const b = SHMEM + 0x100;
      rings.push(["gen", r(b, 32), r(b + 4, 16), r(b + 8, 32)]);
      w(DOORBELL + 4, 32, 0);
      if (r(b + 4, 16) === 7) w(b + 8, 32, r(b + 8, 32) + 1);
      w(b + 6, 16, 1);
    }
  };
  return { rings, r, w };
}

// OperationRegion (PCC0, PCC, 0, 0x20)
// Field (PCC0, DWordAcc, NoLock, Preserve) { FLGS, 32, LENG, 32, CMD, 32, STAT, 32, DATA, 32 }
// Method (SEND, 2) { DATA = Arg1; LENG = 0x14; CMD = Arg0; Return (DATA) }
function table() {
  return loadedWith([
    ...opRegion("PCC0", SPACE_PCC, int(0), int(0x20)),
    ...field("PCC0", DWORD_ACC, [
      ["FLGS", 32],
      ["LENG", 32],
      ["CMD_", 32],
      ["STAT", 32],
      ["DATA", 32],
    ]),
    ...method("WDAT", 1, store(arg(0), path("DATA"))),
    ...method("SEND", 2, [
      ...store(arg(1), path("DATA")),
      ...store(int(0x14), path("LENG")),
      ...store(arg(0), path("CMD_")),
      ...ret(path("DATA")),
    ]),
  ]);
}

test("a PCC region is sent when its command is written, and reads what came back", () => {
  const { aml, host } = table();
  const p = platform(host);
  initialize(aml);
  installRegionHandler(aml, SPACE_PCC, new PccHandler(aml, pcct()));
  const send = (cmd, data) =>
    evaluate(aml, "\\SEND", [integer(cmd), integer(data)]);
  assert.equal(u64ToNumber(send(1, 21)), 42);
  // Sent once, with the signature, the command and the data; the length went too.
  assert.deepEqual(p.rings, [["ext", 0x50434300, 1, 21]]);
  assert.equal(p.r(SHMEM + 8, 32), 0x14);
  // Writing what isn't the command doesn't send.
  evaluate(aml, "\\WDAT", [integer(5)]);
  assert.equal(p.rings.length, 1);
  // The platform's error register: the method fails.
  assert.equal(send(2, 1), null);
  assert.equal(p.rings.length, 2);
});

test("PccHandler: a generic subspace's command, and one that isn't done", () => {
  const { aml, host } = table();
  const p = platform(host);
  let t = 0;
  host.now = () => (t += 1);
  const h = new PccHandler(aml, pcct());
  // Command 7, status, then 41: 42 comes back, and "complete" is set.
  const b = new Uint8Array([7, 0, 0, 0, 41, 0, 0, 0]);
  h.command(1, b);
  assert.deepEqual(p.rings, [["gen", 0x50434301, 7, 41]]);
  assert.deepEqual([...b], [7, 0, 1, 0, 42, 0, 0, 0]);
  // A subspace that isn't there.
  assert.throws(() => h.command(2, b), /no PCC subspace 2/);
  // A platform that doesn't answer: 500 times its latency (1 ms here).
  host.writeMemory = (a, w, v) => p.w(a, w, v);
  t = 0;
  assert.throws(() => h.command(0, new Uint8Array(16)), /timed out/);
  assert.ok(t >= 500 && t < 600, String(t));
});
