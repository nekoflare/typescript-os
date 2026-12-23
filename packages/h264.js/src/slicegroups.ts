// Slice groups (flexible macroblock ordering).
import type { Pps, SliceHeader, Sps } from "./params.js";

const NONE = new Uint8Array(0);

/** MbToSliceGroupMap (8.2.2), by mbAddr; an empty array if there's one group. (ffmpeg can't judge it: it has no slice groups.) */
export function sliceGroupMap(sps: Sps, pps: Pps, sh: SliceHeader): Uint8Array {
  if (pps.sliceGroups === 1) return NONE;
  const width = sps.mbWidth;
  const height = sps.frameMbsOnly ? sps.mbHeight : sps.mbHeight >> 1;
  const map = unitMap(pps, sh, width, height);
  // Map units are macroblocks in field pictures and where there are only
  // frames; else pairs of them (8.2.2.8).
  if (sps.frameMbsOnly || sh.fieldPic) return map;
  const mbs = new Uint8Array(map.length * 2);
  for (let i = 0; i < mbs.length; i++)
    mbs[i] = sh.mbaff
      ? map[i >> 1]
      : map[Math.floor(i / (2 * width)) * width + (i % width)];
  return mbs;
}

/** mapUnitToSliceGroupMap, of `width` * `height` map units. */
function unitMap(
  pps: Pps,
  sh: SliceHeader,
  width: number,
  height: number,
): Uint8Array {
  const size = width * height;
  const map = new Uint8Array(size);
  const groups = pps.sliceGroups;
  const direction = pps.sliceGroupChangeDirection ? 1 : 0;
  const inGroup0 = Math.min(
    sh.sliceGroupChangeCycle * pps.sliceGroupChangeRate,
    size,
  );
  const upperLeft = direction !== 0 ? size - inGroup0 : inGroup0;
  switch (pps.sliceGroupType) {
    case 0: {
      // Interleaved (8.2.2.1).
      let i = 0;
      while (i < size)
        for (let g = 0; g < groups && i < size; g++) {
          const end = i + pps.runLength[g];
          map.fill(g, i, Math.min(end, size));
          i = end;
        }
      break;
    }
    case 1:
      // Dispersed (8.2.2.2).
      for (let i = 0; i < size; i++)
        map[i] =
          ((i % width) + ((Math.floor(i / width) * groups) >> 1)) % groups;
      break;
    case 2:
      // Rectangles, and what's left over (8.2.2.3).
      map.fill(groups - 1);
      for (let g = groups - 2; g >= 0; g--) {
        const from = pps.topLeft[g];
        const to = pps.bottomRight[g];
        const columns = (to % width) - (from % width) + 1;
        for (let at = from; at <= to; at += width)
          map.fill(g, at, at + columns);
      }
      break;
    case 3:
      boxOut(map, width, height, direction, inGroup0);
      break;
    case 4:
      // Raster scan (8.2.2.5).
      for (let i = 0; i < size; i++)
        map[i] = i < upperLeft ? direction : 1 - direction;
      break;
    case 5: {
      // Wipe (8.2.2.6).
      let k = 0;
      for (let x = 0; x < width; x++)
        for (let y = 0; y < height; y++)
          map[y * width + x] = k++ < upperLeft ? direction : 1 - direction;
      break;
    }
    case 6:
      map.set(pps.sliceGroupIds);
      break;
  }
  return map;
}

/** Box-out (8.2.2.4): a spiral from the middle, `count` units long. */
function boxOut(
  map: Uint8Array,
  width: number,
  height: number,
  direction: number,
  count: number,
): void {
  map.fill(1);
  let x = (width - direction) >> 1;
  let y = (height - direction) >> 1;
  let left = x;
  let right = x;
  let top = y;
  let bottom = y;
  let dx = direction - 1;
  let dy = direction;
  let k = 0;
  while (k < count) {
    const at = y * width + x;
    if (map[at] === 1) {
      map[at] = 0;
      k++;
    }
    if (dx === -1 && x === left) {
      left = Math.max(left - 1, 0);
      x = left;
      dx = 0;
      dy = 2 * direction - 1;
    } else if (dx === 1 && x === right) {
      right = Math.min(right + 1, width - 1);
      x = right;
      dx = 0;
      dy = 1 - 2 * direction;
    } else if (dy === -1 && y === top) {
      top = Math.max(top - 1, 0);
      y = top;
      dx = 1 - 2 * direction;
      dy = 0;
    } else if (dy === 1 && y === bottom) {
      bottom = Math.min(bottom + 1, height - 1);
      y = bottom;
      dx = 2 * direction - 1;
      dy = 0;
    } else {
      x += dx;
      y += dy;
    }
  }
}
