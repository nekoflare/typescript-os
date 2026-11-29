import { print } from "jsos:intrinsics";
const log = (...a) => print(a.join(" "));
// DataView: views on an ArrayBuffer, read and written at any alignment in
// either byte order.
const buf = new ArrayBuffer(16);
const v = new DataView(buf);
log(v.byteLength, v.byteOffset, v.buffer === buf, Object.prototype.toString.call(v), ArrayBuffer.isView(v));
v.setUint16(1, 0x1234);
v.setUint16(3, 0x1234, true);
log(Array.from(new Uint8Array(buf, 0, 6)).join(","));
log(v.getUint16(1), v.getUint16(1, true), v.getInt8(1), v.getUint8(2));
v.setInt32(4, -2);
log(v.getInt32(4), v.getUint32(4), v.getUint32(4, true), v.getInt16(4), v.getUint16(6));
v.setFloat32(8, 1.5);
v.setFloat64(8, Math.PI, true);
log(v.getFloat64(8, true), v.getFloat64(8) === Math.PI, v.getFloat32(8, true));
v.setFloat32(0, 0.1);
log(v.getFloat32(0), v.getUint32(0).toString(16));
v.setUint8(0, 300);
v.setInt8(1, -1);
log(v.getUint8(0), v.getUint8(1), v.getInt8(1));
v.setUint32(0, 0xdeadbeef);
log(v.getUint32(0).toString(16), v.getUint32(0, true).toString(16), v.getInt32(0));

// A window onto part of the buffer.
const w = new DataView(buf, 4, 8);
log(w.byteOffset, w.byteLength, w.getInt32(0) === v.getInt32(4));
log(new DataView(buf, 16).byteLength, new DataView(buf, 3).byteLength);
w.setUint8(0, 7);
log(v.getUint8(4));

// Errors.
const tries = [
  () => DataView(buf),
  () => new DataView({}),
  () => new DataView(new Uint8Array(4)),
  () => new DataView(buf, 17),
  () => new DataView(buf, -1),
  () => new DataView(buf, 8, 9),
  () => v.getUint32(13),
  () => v.getUint8(-1),
  () => w.setFloat64(1, 0),
];
for (const t of tries) {
  try {
    t();
    log("no error");
  } catch (e) {
    log(e.constructor.name + ": " + e.message);
  }
}
log(Object.getOwnPropertyNames(DataView.prototype).filter((k) => !/Big|Float16/.test(k)).join(" "));
try {
  DataView.prototype.getUint8.call(new Uint8Array(4), 0);
} catch (e) {
  log(e instanceof TypeError);
}
log(DataView.length, DataView.name, DataView.prototype.getUint16.length, DataView.prototype.setUint16.length);
