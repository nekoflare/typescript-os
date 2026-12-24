// Pictures for people: some next to each other, as a .png, each pixel as
// large as it has to be to be seen.
import fs from "node:fs";
import zlib from "node:zlib";

function chunk(type, data) {
  const b = Buffer.alloc(12 + data.length);
  b.writeUInt32BE(data.length, 0);
  b.write(type, 4, "latin1");
  data.copy(b, 8);
  b.writeUInt32BE(zlib.crc32(b.subarray(4, 8 + data.length)), 8 + data.length);
  return b;
}

/** `all`: pictures of the same size, 0xAARRGGBB; what they have of alpha isn't shown. */
export function save(file, width, height, all) {
  const by = Math.max(1, Math.floor(320 / width));
  const gap = 4;
  const across = (width * by + gap) * all.length - gap;
  const rows = Buffer.alloc((across * 3 + 1) * height * by, 0xff);
  for (let y = 0; y < height * by; y++) {
    const row = y * (across * 3 + 1);
    rows[row] = 0;
    all.forEach((p, n) => {
      for (let x = 0; x < width * by; x++) {
        const c = p[Math.floor(y / by) * width + Math.floor(x / by)];
        const at = row + 1 + (n * (width * by + gap) + x) * 3;
        rows[at] = (c >>> 16) & 255;
        rows[at + 1] = (c >>> 8) & 255;
        rows[at + 2] = c & 255;
      }
    });
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(across, 0);
  head.writeUInt32BE(height * by, 4);
  head.set([8, 2, 0, 0, 0], 8);
  fs.writeFileSync(
    file,
    Buffer.concat([
      Buffer.from("\x89PNG\r\n\x1a\n", "latin1"),
      chunk("IHDR", head),
      chunk("IDAT", zlib.deflateSync(rows)),
      chunk("IEND", Buffer.alloc(0)),
    ]),
  );
}
