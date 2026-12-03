// TextEncoder and TextDecoder (kernel/runtime/src/encoding.c).
import { print as line } from "jsos:intrinsics";

const print = (...xs) => line(xs.map(String).join(" "));
const hex = (u) => Array.from(u, (b) => b.toString(16).padStart(2, "0")).join(" ");
const units = (s) => Array.from({ length: s.length }, (_, i) => s.charCodeAt(i).toString(16)).join(" ");
const t = (name, f) => {
  try {
    print(name, f());
  } catch (e) {
    print(name, "threw", e.constructor.name, e.message.replace(/ Received .*$/, "")); // node says what it got
  }
};

// Encoding
const enc = new TextEncoder();
print(enc.encoding, Object.prototype.toString.call(enc), enc instanceof TextEncoder);
t("ascii", () => hex(enc.encode("hi!")));
t("empty", () => enc.encode().length + " " + enc.encode("").length + " " + (enc.encode() instanceof Uint8Array));
t("2-4 bytes", () => hex(enc.encode("é€😀")));
t("lone surrogates", () => hex(enc.encode("a\ud800b\udc00\ud83d")));
t("not a string", () => hex(enc.encode(12.5)) + " / " + hex(enc.encode(null)));
t("into", () => JSON.stringify(enc.encodeInto("a€😀", new Uint8Array(5))));
t("into exact", () => { const u = new Uint8Array(8); const r = enc.encodeInto("a€😀", u); return JSON.stringify(r) + " " + hex(u); });
t("into subarray", () => { const u = new Uint8Array(6); const r = enc.encodeInto("xyz", u.subarray(2, 4)); return JSON.stringify(r) + " " + hex(u); });
t("into array", () => enc.encodeInto("a", [0]));
t("into Int8Array", () => enc.encodeInto("a", new Int8Array(2)));
t("call", () => TextEncoder());
t("this", () => TextEncoder.prototype.encode.call({}, "a"));
const long = "αβγ".repeat(10000);
t("long round trip", () => new TextDecoder().decode(enc.encode(long)) === long);

// Decoding UTF-8
const dec = new TextDecoder();
print(dec.encoding, dec.fatal, dec.ignoreBOM, Object.prototype.toString.call(dec));
const u8 = (...b) => new Uint8Array(b);
t("utf8", () => dec.decode(u8(0x68, 0xc3, 0xa9, 0xe2, 0x82, 0xac, 0xf0, 0x9f, 0x98, 0x80)));
t("nothing", () => JSON.stringify(dec.decode()) + JSON.stringify(dec.decode(new ArrayBuffer(0))));
t("ArrayBuffer", () => dec.decode(u8(0x61, 0x62).buffer));
t("DataView", () => dec.decode(new DataView(u8(0x61, 0x62, 0x63).buffer, 1)));
t("subarray", () => dec.decode(u8(0x61, 0x62, 0x63, 0x64).subarray(1, 3)));
t("Uint16Array", () => dec.decode(new Uint16Array([0x6261])));
t("SharedArrayBuffer", () => { const s = new SharedArrayBuffer(2); new Uint8Array(s).set([0x6f, 0x6b]); return dec.decode(s); });
t("BOM dropped once", () => units(dec.decode(u8(0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf, 0x41))));
t("ignoreBOM", () => units(new TextDecoder("utf-8", { ignoreBOM: true }).decode(u8(0xef, 0xbb, 0xbf, 0x41))));
const bad = [
  [0xff], [0x80], [0xc0, 0x80], [0xc2], [0xe2, 0x82], [0xe2, 0x28, 0xa1], [0xed, 0xa0, 0x80], [0xf0, 0x8f, 0xbf, 0xbf],
  [0xf4, 0x90, 0x80, 0x80], [0xf0, 0x9f, 0x98], [0xf0, 0x9f, 0x41], [0x61, 0xe0, 0x80, 0x62], [0xfe, 0xfe, 0x61],
];
for (const b of bad) t("bad " + hex(b), () => units(dec.decode(u8(...b))));
const fatal = new TextDecoder("utf-8", { fatal: true });
print(fatal.fatal);
t("fatal ok", () => fatal.decode(u8(0xe2, 0x82, 0xac)));
t("fatal bad", () => fatal.decode(u8(0x61, 0xff)));
t("fatal cut", () => fatal.decode(u8(0xe2, 0x82)));
t("fatal after", () => fatal.decode(u8(0x62)));

// Streaming
const chunks = (d, parts) => parts.map((p, i) => units(d.decode(u8(...p), { stream: i < parts.length - 1 }))).join(" | ");
t("stream euro", () => chunks(new TextDecoder(), [[0xe2], [0x82], [0xac, 0x41]]));
t("stream emoji", () => chunks(new TextDecoder(), [[0x41, 0xf0, 0x9f], [0x98, 0x80]]));
t("stream cut at end", () => chunks(new TextDecoder(), [[0x41, 0xe2, 0x82], []]));
t("stream bad", () => chunks(new TextDecoder(), [[0xe2], [0x41]]));
t("stream BOM split", () => chunks(new TextDecoder(), [[0xef, 0xbb], [0xbf, 0x41], [0xef, 0xbb, 0xbf]]));
t("stream restarts", () => { const d = new TextDecoder(); d.decode(u8(0xe2), { stream: true }); d.decode(); return units(d.decode(u8(0xef, 0xbb, 0xbf, 0x42))); });
t("stream fatal", () => { const d = new TextDecoder("utf-8", { fatal: true }); return units(d.decode(u8(0xe2, 0x82), { stream: true })) + "|" + units(d.decode(u8(0xac))); });
t("stream fatal cut", () => { const d = new TextDecoder("utf-8", { fatal: true }); d.decode(u8(0xe2), { stream: true }); return d.decode(); });

// Labels and the other encodings
for (const l of ["UTF8", " utf-8\n", "unicode-1-1-utf-8", "latin1", "ASCII", "iso-8859-1", "us-ascii", "utf-16", "UTF-16LE", "utf-16be", "ucs-2"])
  t("label " + JSON.stringify(l), () => new TextDecoder(l).encoding);
for (const l of ["foo", "utf-32", "", "utf 8"]) t("label " + JSON.stringify(l), () => new TextDecoder(l).encoding);
t("label undefined", () => new TextDecoder(undefined).encoding);
const w = new TextDecoder("windows-1252");
t("1252", () => units(w.decode(u8(0x41, 0x80, 0x81, 0x8a, 0x9f, 0xa0, 0xe9, 0xff))));
t("1252 BOM kept", () => units(w.decode(u8(0xef, 0xbb, 0xbf))));
const le = new TextDecoder("utf-16le"), be = new TextDecoder("utf-16be");
t("utf16le", () => le.decode(u8(0x68, 0x00, 0xac, 0x20, 0x3d, 0xd8, 0x00, 0xde)));
t("utf16be", () => be.decode(u8(0x00, 0x68, 0x20, 0xac, 0xd8, 0x3d, 0xde, 0x00)));
t("utf16 BOM", () => units(le.decode(u8(0xff, 0xfe, 0x41, 0x00))) + " / " + units(be.decode(u8(0xfe, 0xff, 0x00, 0x41))) + " / " + units(le.decode(u8(0xfe, 0xff, 0x41, 0x00))));
t("utf16 odd byte", () => units(le.decode(u8(0x41, 0x00, 0x42))));
t("utf16 lone lead", () => units(le.decode(u8(0x00, 0xd8, 0x41, 0x00))));
t("utf16 lead at end", () => units(le.decode(u8(0x41, 0x00, 0x00, 0xd8))) + " / " + units(le.decode(u8(0x00, 0xd8, 0x41))));
t("utf16 lone trail", () => units(le.decode(u8(0x00, 0xdc, 0x41, 0x00))));
t("utf16 stream", () => chunks(new TextDecoder("utf-16le"), [[0x3d], [0xd8, 0x00], [0xde, 0x41], [0x00]]));
t("utf16 fatal", () => new TextDecoder("utf-16le", { fatal: true }).decode(u8(0x00, 0xdc)));

// Errors
t("call", () => TextDecoder());
t("decode a string", () => dec.decode("abc"));
t("decode null", () => dec.decode(null));
t("this", () => TextDecoder.prototype.decode.call({}, u8(1)));
t("getter this", () => Object.getOwnPropertyDescriptor(TextDecoder.prototype, "encoding").get.call({}));
t("options", () => new TextDecoder("utf-8", 5));

// Shape of the API
print(Object.getOwnPropertyNames(TextEncoder.prototype).join(), Object.getOwnPropertyNames(TextDecoder.prototype).join());
print(Object.keys(TextDecoder.prototype).join(), TextEncoder.length, TextDecoder.length, TextEncoder.prototype.encodeInto.length);
print(typeof globalThis.TextEncoder, typeof globalThis.TextDecoder, TextDecoder.name);
