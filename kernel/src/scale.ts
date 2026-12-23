// Making surfaces smaller, and bigger.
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

/** What the four numbers around a place come to, `t` of the way from the second to the third (Catmull and Rom's curve). */
const weights = (t: number): [number, number, number, number] => [
  t * (-0.5 + t * (1 - 0.5 * t)),
  1 + t * t * (-2.5 + 1.5 * t),
  t * (0.5 + t * (2 - 1.5 * t)),
  t * t * (-0.5 + 0.5 * t),
];

/** `s` enlarged to dw x dh, smoothly (bicubic). */
export function growSurface(s: Surface, dw: number, dh: number): Surface {
  const { width: sw, height: sh, pixels: src } = s;
  const out = new Uint32Array(dw * dh);
  const clamp = (v: number, most: number): number =>
    v < 0 ? 0 : v > most ? most : v;
  for (let y = 0; y < dh; y++) {
    const fy = ((y + 0.5) * sh) / dh - 0.5;
    const y0 = Math.floor(fy);
    const wy = weights(fy - y0);
    for (let x = 0; x < dw; x++) {
      const fx = ((x + 0.5) * sw) / dw - 0.5;
      const x0 = Math.floor(fx);
      const wx = weights(fx - x0);
      let a = 0;
      let r = 0;
      let g = 0;
      let b = 0;
      for (let j = 0; j < 4; j++)
        for (let i = 0; i < 4; i++) {
          const c =
            src[clamp(y0 - 1 + j, sh - 1) * sw + clamp(x0 - 1 + i, sw - 1)];
          const w = wy[j] * wx[i];
          a += (c >>> 24) * w;
          r += ((c >>> 16) & 255) * w;
          g += ((c >>> 8) & 255) * w;
          b += (c & 255) * w;
        }
      // (Premultiplied: no color is more than how opaque the pixel is.)
      a = Math.round(clamp(a, 255));
      out[y * dw + x] =
        ((a << 24) |
          (Math.round(clamp(r, a)) << 16) |
          (Math.round(clamp(g, a)) << 8) |
          Math.round(clamp(b, a))) >>>
        0;
    }
  }
  return { pixels: out, width: dw, height: dh };
}

/** `s` as big as fits in n x n, keeping its shape: made smaller or bigger. */
export function fillSurface(s: Surface, n: number): Surface {
  const k = n / Math.max(s.width, s.height);
  return k <= 1
    ? fitSurface(s, n, n)
    : growSurface(
        s,
        Math.max(1, Math.round(s.width * k)),
        Math.max(1, Math.round(s.height * k)),
      );
}
