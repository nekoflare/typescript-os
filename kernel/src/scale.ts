// Making surfaces smaller.
import type { Surface } from "./fb";

/**
 * `s` shrunk to fit in w x h, keeping its shape (never enlarged): each pixel
 * the average of the premultiplied pixels it covers (a box filter, with
 * fractional coverage at the edges).
 */
export function fitSurface(s: Surface, w: number, h: number): Surface {
  const k = Math.min(1, w / s.width, h / s.height);
  if (k === 1) return s;
  return shrinkSurface(
    s,
    Math.max(1, Math.round(s.width * k)),
    Math.max(1, Math.round(s.height * k)),
  );
}

/** `s` shrunk to dw x dh (neither more than it is), by the same box filter. */
export function shrinkSurface(s: Surface, dw: number, dh: number): Surface {
  const sx = s.width / dw;
  const sy = s.height / dh;
  const src = s.pixels;
  const sw = s.width;
  const sh = s.height;
  const out = new Uint32Array(dw * dh);
  for (let y = 0; y < dh; y++) {
    const y0 = y * sy;
    const y1 = Math.min(y0 + sy, sh);
    for (let x = 0; x < dw; x++) {
      const x0 = x * sx;
      const x1 = Math.min(x0 + sx, sw);
      let a = 0;
      let r = 0;
      let g = 0;
      let b = 0;
      for (let py = Math.floor(y0); py < y1; py++) {
        const wy = Math.min(py + 1, y1) - Math.max(py, y0);
        for (let px = Math.floor(x0); px < x1; px++) {
          const wt = wy * (Math.min(px + 1, x1) - Math.max(px, x0));
          const c = src[py * sw + px];
          a += (c >>> 24) * wt;
          r += ((c >>> 16) & 255) * wt;
          g += ((c >>> 8) & 255) * wt;
          b += (c & 255) * wt;
        }
      }
      const area = (x1 - x0) * (y1 - y0);
      out[y * dw + x] =
        ((Math.round(a / area) << 24) |
          (Math.round(r / area) << 16) |
          (Math.round(g / area) << 8) |
          Math.round(b / area)) >>>
        0;
    }
  }
  return { pixels: out, width: dw, height: dh };
}
