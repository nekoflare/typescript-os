import { print, gc } from "jsos:intrinsics";

const sab = new SharedArrayBuffer(16);
print(sab.byteLength);
print(Object.prototype.toString.call(sab));
print(sab instanceof SharedArrayBuffer);
print(sab instanceof ArrayBuffer);

const ints = new Int32Array(sab);
ints[0] = 42;
ints[3] = -7;
const bytes = new Uint8Array(sab, 12, 4);
print(bytes.join(","));
print(ints.buffer === sab);

const view = new DataView(sab);
view.setInt16(4, 1234, true);
print(ints[1]);

const copy = sab.slice(0, 8);
print(`${copy instanceof SharedArrayBuffer} ${copy.byteLength} ${new Int32Array(copy)[0]}`);
ints[0] = 1;
print(new Int32Array(copy)[0]);

try {
  ArrayBuffer.prototype.slice.call(sab, 0);
} catch (e) {
  print(e instanceof TypeError);
}
try {
  SharedArrayBuffer(4);
} catch (e) {
  print(e.message);
}

// Many short-lived ones: their memory goes back as they're collected.
let total = 0;
for (let i = 0; i < 2000; i++) total += new Int32Array(new SharedArrayBuffer(65536)).length;
gc();
print(total);
