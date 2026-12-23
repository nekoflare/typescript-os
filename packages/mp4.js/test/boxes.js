// Boxes taken apart and put together again, for files ffmpeg doesn't make.

/** Numbers of `bytes` bytes each, big endian. */
export function numbers(bytes, ...values) {
  const out = new Uint8Array(values.length * bytes);
  const view = new DataView(out.buffer);
  values.forEach((value, i) => {
    if (bytes === 1) view.setUint8(i, value);
    else if (bytes === 2) view.setUint16(i * 2, value);
    else if (bytes === 4) view.setUint32(i * 4, value);
    else view.setBigInt64(i * 8, BigInt(value));
  });
  return out;
}
export const u8 = (...values) => numbers(1, ...values);
export const u16 = (...values) => numbers(2, ...values);
export const u32 = (...values) => numbers(4, ...values);
export const u64 = (...values) => numbers(8, ...values);

export function join(...parts) {
  return new Uint8Array(Buffer.concat(parts));
}

export function box(type, ...parts) {
  const body = join(...parts);
  return join(u32(body.length + 8), Buffer.from(type, "latin1"), body);
}

const LISTS = ["moov", "trak", "edts", "mdia", "minf", "stbl", "mvex"];
LISTS.push("moof", "traf");

/** The boxes in some bytes: [{ type, body, inside }], `inside` for lists of boxes. */
export function parse(bytes) {
  const boxes = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  for (let at = 0; at + 8 <= bytes.length;) {
    const size = view.getUint32(at);
    const type = Buffer.from(bytes.subarray(at + 4, at + 8)).toString("latin1");
    const body = bytes.subarray(at + 8, at + size);
    const inside = LISTS.includes(type) ? parse(body) : null;
    boxes.push({ type, at, size, body, inside });
    at += size;
  }
  return boxes;
}

export function build(boxes) {
  return join(
    ...boxes.map((b) => box(b.type, b.inside ? build(b.inside) : b.body)),
  );
}

/** The first box by this path in `boxes`: "trak/mdia/minf". */
export function find(boxes, path) {
  const [type, ...rest] = path.split("/");
  const found = boxes.find((b) => b.type === type);
  return found && rest.length > 0 ? find(found.inside, rest.join("/")) : found;
}

/** The file with its moov as `change` leaves it, at the end; everything else stays where it is. */
export function withMoov(bytes, change) {
  const top = parse(bytes);
  const moov = find(top, "moov");
  change(moov.inside);
  const out = join(bytes, build([moov]));
  out.set(Buffer.from("free"), moov.at + 4);
  return out;
}

/** A movie of one track, with these boxes in its stbl, and an mdat of `length` bytes before it. */
export function movie(stbl, length = 1000, options = {}) {
  const { handler = "vide", timescale = 100, language = 0x55c4 } = options;
  const matrix = u32(0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000);
  const mvhd = box("mvhd", u32(0, 0, 0, 1000, 0, 0x10000, 0, 0, 0), matrix);
  const padded = join(mvhd, new Uint8Array(24));
  new DataView(padded.buffer).setUint32(0, padded.length);
  const tkhd = join(u32(1, 0, 0, 1, 0, 0, 0, 0, 0, 0), matrix, u32(0, 0));
  return join(
    box("ftyp", Buffer.from("isom"), u32(0)),
    box("mdat", new Uint8Array(length)),
    box(
      "moov",
      padded,
      box(
        "trak",
        box("tkhd", tkhd),
        ...(options.trak ?? []),
        box(
          "mdia",
          box("mdhd", u32(0, 0, 0, timescale, 0), u16(language, 0)),
          box("hdlr", u32(0, 0), Buffer.from(handler), new Uint8Array(13)),
          box("minf", ...(options.minf ?? []), box("stbl", ...stbl)),
        ),
      ),
      ...(options.moov ?? []),
    ),
    ...(options.after ?? []),
  );
}
