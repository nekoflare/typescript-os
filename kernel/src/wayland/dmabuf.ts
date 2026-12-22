// Buffers a GPU drew (linux-dmabuf): a client gives the server a descriptor
// of one it has from the DRM device (posix/drm.ts), and what's in it is read
// back when it's shown, as everything's composited in memory. That takes the
// GPU a moment: a commit with such a buffer is applied when it's there
// (surface.ts), and those after it wait for it.
import type { SharedBuffer } from "@/posix/drm";
import { RENDER, SharedBuffer as Shared } from "@/posix/drm";
import { DRM, device } from "@/fs/devices";
import type { Memory } from "@/posix/renderer";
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

// <drm_fourcc.h>'s: 8 bits a color, blue first, with alpha and without; and
// that how a buffer lies is between who made it and who reads it.
const ARGB8888 = 0x34325241;
const XRGB8888 = 0x34325258;
const FORMATS = [ARGB8888, XRGB8888];
const IMPLICIT = [0x00ffffff, 0xffffffff] as const;
/** The buffers' formats (virgl's) those are of. */
const BGRA = [1, 2, 100, 101];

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
  /** What was in it when it was last committed, unless that's in its own memory. */
  private pixels: Uint32Array | null = null;

  constructor(
    resource: Resource<typeof wl_buffer>,
    private readonly file: SharedBuffer,
    width: number,
    height: number,
    format: number,
    private readonly flipped: boolean,
  ) {
    super(resource, width, height, format === XRGB8888);
    resource.data = this;
    resource.onEnd(() => file.unref());
  }

  override fetch(done: () => void): boolean {
    const { buffer } = this.file;
    // (It's there until then, whatever its client does.)
    const end = buffer.begin();
    if (buffer.renderer.direct) {
      // To its own memory, which is read where it is.
      this.download(buffer.backing, () => {
        // (It's read where it is: only then may it go.)
        done();
        end();
      });
      return true;
    }
    const pixels = new Uint32Array(this.width * this.height);
    const bytes = new Uint8Array(pixels.buffer);
    const to: Memory = {
      read: () => 0,
      write: (data, pos) => {
        bytes.set(data, pos);
        return data.length;
      },
    };
    this.download(to, () => {
      this.pixels = pixels;
      end();
      done();
    });
    return true;
  }
  private download(to: Memory, done: () => void): void {
    const { renderer, resource } = this.file.buffer;
    renderer.download(
      resource,
      to,
      {
        level: 0,
        box: { x: 0, y: 0, z: 0, w: this.width, h: this.height, d: 1 },
        offset: 0,
        stride: this.width * 4,
        layerStride: 0,
      },
      done,
    );
  }

  read(to: Uint32Array, r: Rect): void {
    const { renderer, memory } = this.file.buffer;
    if (renderer.direct) {
      const stride = this.width * 4;
      if (this.flipped)
        readFile(this, to, r, memory, (this.height - 1) * stride, -stride);
      else readFile(this, to, r, memory, 0, stride);
      return;
    }
    if (this.pixels === null) return;
    const or = this.opaque ? 0xff000000 : 0;
    if (or === 0 && !this.flipped && r.x0 === 0 && r.x1 === this.width) {
      const [from, end] = [r.y0 * this.width, r.y1 * this.width];
      return void to.set(this.pixels.subarray(from, end), from);
    }
    for (let y = r.y0; y < r.y1; y++) {
      const from = this.flipped ? this.height - 1 - y : y;
      copyPixels(
        to,
        y * this.width + r.x0,
        this.pixels,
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
  // (From version 4 on, a feedback says it.)
  if (r.version < 4)
    for (const f of FORMATS) {
      r.send("format", f);
      if (r.version >= 3) r.send("modifier", f, ...IMPLICIT);
    }
}

function feedback(
  server: Server,
  card: number,
  f: Resource<typeof zwp_linux_dmabuf_feedback_v1>,
): void {
  const table = new DataView(new ArrayBuffer(FORMATS.length * 16));
  FORMATS.forEach((format, i) => {
    table.setUint32(i * 16, format, true);
    table.setUint32(i * 16 + 8, IMPLICIT[1], true);
    table.setUint32(i * 16 + 12, IMPLICIT[0], true);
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
  let plane: SharedBuffer | null = null;
  let used = false;
  p.onEnd(() => plane?.unref());

  /** Takes the buffer; null if it isn't one that can be shown. */
  const take = (
    width: number,
    height: number,
    format: number,
  ): SharedBuffer | null => {
    if (used) p.error(ALREADY_USED, "the parameters were used");
    used = true;
    if (plane === null) return p.error(INCOMPLETE, "there's no plane 0");
    if (!FORMATS.includes(format))
      p.error(INVALID_FORMAT, `invalid format 0x${format.toString(16)}`);
    if (width <= 0 || height <= 0 || width > SIDE || height > SIDE)
      p.error(INVALID_DIMENSIONS, "invalid width or height");
    const { desc } = plane.buffer;
    const f = plane;
    if (
      !BGRA.includes(desc.format) ||
      width > desc.width ||
      height > desc.height ||
      desc.samples > 1
    )
      return null;
    plane = null;
    return f;
  };
  /** (y_invert is the first flag.) */
  const flipped = (flags: number): boolean => (flags & 1) !== 0;

  p.on({
    add: (file, index) => {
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
      plane = file;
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
