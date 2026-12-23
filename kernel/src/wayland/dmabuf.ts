// Buffers a GPU drew (linux-dmabuf): a client gives the server a descriptor
// of one it has from the DRM device (posix/drm.ts), and what's in it is read
// back when it's shown, as everything's composited in memory. How is the
// device's driver's to know (posix/drm/driver.ts Shown). That takes the GPU a
// moment: a commit with such a buffer is applied when it's there
// (surface.ts), and those after it wait for it.
import type { SharedBuffer } from "@/posix/drm";
import { RENDER, SharedBuffer as Shared } from "@/posix/drm";
import { DRM, device } from "@/fs/devices";
import type { Rows, Shown } from "@/posix/drm/driver";
import {
  wl_buffer as bufferType,
  zwp_linux_buffer_params_v1 as paramsType,
  zwp_linux_dmabuf_feedback_v1 as feedbackType,
} from "./protocols";
import type {
  wl_buffer,
  zwp_linux_buffer_params_v1,
  zwp_linux_dmabuf_feedback_v1,
  zwp_linux_dmabuf_v1,
} from "./protocols";
import type { Resource } from "./wire";
import type { Server } from "./server";
import { Buffer, SIDE, copyPixels, readFile } from "./surface";
import type { Rect } from "./surface";

// <drm_fourcc.h>'s: 8 bits a color, blue first, with alpha and without. How a
// buffer lies is what its driver says.
const ARGB8888 = 0x34325241;
const XRGB8888 = 0x34325258;
const FORMATS = [ARGB8888, XRGB8888];

/** zwp_linux_buffer_params_v1's errors. */
const ALREADY_USED = 0;
const PLANE_IDX = 1;
const PLANE_SET = 2;
const INCOMPLETE = 3;
const INVALID_FORMAT = 4;
const INVALID_DIMENSIONS = 5;
const INVALID_WL_BUFFER = 7;
/** A feedback's: what it's for can be sampled. */
const SAMPLING = 2;

class GpuBuffer extends Buffer {
  /** Where what was in it when it was last committed can be read; null: nowhere. */
  private rows: Rows | null = null;

  constructor(
    resource: Resource<typeof wl_buffer>,
    private readonly shown: Shown,
    width: number,
    height: number,
    format: number,
    private readonly flipped: boolean,
  ) {
    super(resource, width, height, format === XRGB8888);
    resource.data = this;
    resource.onEnd(() => shown.end());
  }

  override fetch(done: () => void): boolean {
    this.shown.fetch((rows) => {
      this.rows = rows;
      done();
    });
    return true;
  }

  read(to: Uint32Array, r: Rect): void {
    const { rows, flipped } = this;
    if (rows === null) return;
    if ("memory" in rows) {
      const { memory, offset, stride } = rows;
      if (flipped) {
        const last = offset + (this.height - 1) * stride;
        readFile(this, to, r, memory, last, -stride);
      } else readFile(this, to, r, memory, offset, stride);
      return;
    }
    const { pixels } = rows;
    const or = this.opaque ? 0xff000000 : 0;
    if (or === 0 && !flipped && r.x0 === 0 && r.x1 === this.width) {
      const [from, end] = [r.y0 * this.width, r.y1 * this.width];
      return void to.set(pixels.subarray(from, end), from);
    }
    for (let y = r.y0; y < r.y1; y++) {
      const from = flipped ? this.height - 1 - y : y;
      copyPixels(
        to,
        y * this.width + r.x0,
        pixels,
        from * this.width + r.x0,
        r.x1 - r.x0,
        or,
      );
    }
  }
}

export function bindDmabuf(
  server: Server,
  card: number,
  r: Resource<typeof zwp_linux_dmabuf_v1>,
): void {
  r.on({
    create_params: (id) => bindParams(r.make(paramsType, id)),
    get_default_feedback: (id) =>
      feedback(server, card, r.make(feedbackType, id)),
    get_surface_feedback: (id) =>
      feedback(server, card, r.make(feedbackType, id)),
  });
  const { modifier } = server.posix.kernel.drm.driver(card);
  // (From version 4 on, a feedback says it.)
  if (r.version < 4)
    for (const f of FORMATS) {
      r.send("format", f);
      if (r.version >= 3) r.send("modifier", f, ...modifier);
    }
}

function feedback(
  server: Server,
  card: number,
  f: Resource<typeof zwp_linux_dmabuf_feedback_v1>,
): void {
  const { modifier } = server.posix.kernel.drm.driver(card);
  const table = new DataView(new ArrayBuffer(FORMATS.length * 16));
  FORMATS.forEach((format, i) => {
    table.setUint32(i * 16, format, true);
    table.setUint32(i * 16 + 8, modifier[1], true);
    table.setUint32(i * 16 + 12, modifier[0], true);
  });
  const file = server.sharedFile(new Uint8Array(table.buffer));
  f.send("format_table", file, table.byteLength);
  const dev = new Uint8Array(8);
  new DataView(dev.buffer).setUint32(0, device(DRM, RENDER + card), true);
  f.send("main_device", dev);
  f.send("tranche_target_device", dev);
  f.send("tranche_flags", SAMPLING);
  f.send(
    "tranche_formats",
    new Uint8Array(new Uint16Array(FORMATS.map((_, i) => i)).buffer),
  );
  f.send("tranche_done");
  f.send("done");
}

function bindParams(p: Resource<typeof zwp_linux_buffer_params_v1>): void {
  /** The one there can be, and how what's in it lies. */
  let plane: {
    file: SharedBuffer;
    offset: number;
    stride: number;
    modifier: readonly [number, number];
  } | null = null;
  let used = false;
  p.onEnd(() => plane?.file.unref());

  /** Takes the buffer; null if it isn't one that can be shown. */
  const take = (
    width: number,
    height: number,
    format: number,
  ): Shown | null => {
    if (used) p.error(ALREADY_USED, "the parameters were used");
    used = true;
    if (plane === null) return p.error(INCOMPLETE, "there's no plane 0");
    if (!FORMATS.includes(format))
      p.error(INVALID_FORMAT, `invalid format 0x${format.toString(16)}`);
    if (width <= 0 || height <= 0 || width > SIDE || height > SIDE)
      p.error(INVALID_DIMENSIONS, "invalid width or height");
    const { file, offset, stride, modifier } = plane;
    return file.shared.show({ width, height, offset, stride, modifier });
  };
  /** (y_invert is the first flag.) */
  const flipped = (flags: number): boolean => (flags & 1) !== 0;

  p.on({
    add: (file, index, offset, stride, high, low) => {
      if (used || index !== 0 || plane !== null) {
        file.unref();
        if (used) p.error(ALREADY_USED, "the parameters were used");
        if (index !== 0) p.error(PLANE_IDX, `there's no plane ${index}`);
        p.error(PLANE_SET, "plane 0 was set");
      }
      if (!(file instanceof Shared)) {
        file.unref();
        return p.error(INVALID_WL_BUFFER, "not a GPU's buffer");
      }
      plane = { file, offset, stride, modifier: [high, low] };
    },
    create: (width, height, format, flags) => {
      const f = take(width, height, format);
      if (f === null) return p.send("failed");
      const b = p.client.makeOwn(bufferType, 1);
      new GpuBuffer(b, f, width, height, format, flipped(flags));
      p.send("created", b as unknown as Resource);
    },
    create_immed: (id, width, height, format, flags) => {
      const f = take(width, height, format);
      if (f === null)
        return p.error(INVALID_WL_BUFFER, "the buffer can't be shown");
      new GpuBuffer(
        p.make(bufferType, id),
        f,
        width,
        height,
        format,
        flipped(flags),
      );
    },
  });
}
