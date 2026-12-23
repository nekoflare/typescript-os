// Clauses 8.3 and 8.5 as they're written, a sample at a time, for the tests
// to compare the real code with. Arrays are [row][column] (the
// specification's c_ij), samples p(x, y), null where they aren't available.

export const clip = (v, max) => Math.max(0, Math.min(max, v));
const all = (n, f) => Array.from({ length: n }, (_, i) => f(i));
export const array = (h, w, f) => all(h, (y) => all(w, (x) => f(x, y)));
const sum = (list) => list.reduce((a, b) => a + b, 0);

/** 8.3.1.2 and 8.3.2.2: pred[y][x] of an N x N block, or null if `mode` can't be used. */
export function predictNxN(N, mode, around, depth) {
  const got = new Map();
  const key = (x, y) => `${x},${y}`;
  for (let x = -1; x < 2 * N; x++) got.set(key(x, -1), around(x, -1));
  for (let y = 0; y < N; y++) got.set(key(-1, y), around(-1, y));
  if (all(N, (i) => got.get(key(N + i, -1))).includes(null))
    for (let i = N; i < 2 * N; i++)
      got.set(key(i, -1), got.get(key(N - 1, -1)));
  let p = (x, y) => {
    const v = got.get(key(x, y));
    if (v === undefined) throw new Error(`p[${x}, ${y}]`);
    return v;
  };
  const has = (list) => list.every(([x, y]) => p(x, y) !== null);
  const top = has(all(N, (x) => [x, -1]));
  const left = has(all(N, (y) => [-1, y]));
  const corner = p(-1, -1) !== null;
  if (N === 8) p = filtered(p, top, left, corner);
  const T = (x) => p(x, -1);
  const L = (y) => p(-1, y);
  const three = (a, b, c) => (a + 2 * b + c + 2) >> 2;
  const two = (a, b) => (a + b + 1) >> 1;
  switch (mode) {
    case 0:
      return top ? array(N, N, (x) => T(x)) : null;
    case 1:
      return left ? array(N, N, (x, y) => L(y)) : null;
    case 2: {
      const k = Math.log2(N);
      let dc = 1 << (depth - 1);
      if (top && left) dc = (sum(all(N, T)) + sum(all(N, L)) + N) >> (k + 1);
      else if (left) dc = (sum(all(N, L)) + N / 2) >> k;
      else if (top) dc = (sum(all(N, T)) + N / 2) >> k;
      return array(N, N, () => dc);
    }
    case 3:
      if (!top) return null;
      return array(N, N, (x, y) =>
        x === N - 1 && y === N - 1
          ? (T(2 * N - 2) + 3 * T(2 * N - 1) + 2) >> 2
          : three(T(x + y), T(x + y + 1), T(x + y + 2)),
      );
    case 7:
      if (!top) return null;
      return array(N, N, (x, y) => {
        const t = x + (y >> 1);
        return y % 2 === 0
          ? two(T(t), T(t + 1))
          : three(T(t), T(t + 1), T(t + 2));
      });
    case 8:
      if (!left) return null;
      return array(N, N, (x, y) => {
        const z = x + 2 * y;
        const l = y + (x >> 1);
        if (z > 2 * N - 3) return L(N - 1);
        if (z === 2 * N - 3) return (L(N - 2) + 3 * L(N - 1) + 2) >> 2;
        return z % 2 === 0
          ? two(L(l), L(l + 1))
          : three(L(l), L(l + 1), L(l + 2));
      });
  }
  if (!top || !left || !corner) return null;
  const middle = three(L(0), p(-1, -1), T(0));
  if (mode === 4)
    return array(N, N, (x, y) =>
      x > y
        ? three(T(x - y - 2), T(x - y - 1), T(x - y))
        : x < y
          ? three(L(y - x - 2), L(y - x - 1), L(y - x))
          : middle,
    );
  if (mode === 5)
    return array(N, N, (x, y) => {
      const z = 2 * x - y;
      const t = x - (y >> 1);
      if (z === -1) return middle;
      if (z < 0)
        return three(L(y - 2 * x - 1), L(y - 2 * x - 2), L(y - 2 * x - 3));
      return z % 2 === 0
        ? two(T(t - 1), T(t))
        : three(T(t - 2), T(t - 1), T(t));
    });
  return array(N, N, (x, y) => {
    const z = 2 * y - x;
    const l = y - (x >> 1);
    if (z === -1) return middle;
    if (z < 0)
      return three(T(x - 2 * y - 1), T(x - 2 * y - 2), T(x - 2 * y - 3));
    return z % 2 === 0 ? two(L(l - 1), L(l)) : three(L(l - 2), L(l - 1), L(l));
  });
}

/** 8.3.2.2.1. */
function filtered(p, top, left, corner) {
  const out = new Map();
  const set = (x, y, v) => out.set(`${x},${y}`, v);
  const M = corner ? p(-1, -1) : null;
  if (top) {
    set(
      0,
      -1,
      corner
        ? (M + 2 * p(0, -1) + p(1, -1) + 2) >> 2
        : (3 * p(0, -1) + p(1, -1) + 2) >> 2,
    );
    for (let x = 1; x < 15; x++)
      set(x, -1, (p(x - 1, -1) + 2 * p(x, -1) + p(x + 1, -1) + 2) >> 2);
    set(15, -1, (p(14, -1) + 3 * p(15, -1) + 2) >> 2);
  }
  if (corner) {
    const t = p(0, -1);
    const l = p(-1, 0);
    if (t !== null && l !== null) set(-1, -1, (t + 2 * M + l + 2) >> 2);
    else if (t !== null) set(-1, -1, (3 * M + t + 2) >> 2);
    else if (l !== null) set(-1, -1, (3 * M + l + 2) >> 2);
    else set(-1, -1, M);
  }
  if (left) {
    set(
      -1,
      0,
      corner
        ? (M + 2 * p(-1, 0) + p(-1, 1) + 2) >> 2
        : (3 * p(-1, 0) + p(-1, 1) + 2) >> 2,
    );
    for (let y = 1; y < 7; y++)
      set(-1, y, (p(-1, y - 1) + 2 * p(-1, y) + p(-1, y + 1) + 2) >> 2);
    set(-1, 7, (p(-1, 6) + 3 * p(-1, 7) + 2) >> 2);
  }
  return (x, y) => {
    const v = out.get(`${x},${y}`);
    if (v === undefined) throw new Error(`p'[${x}, ${y}]`);
    return v;
  };
}

/** 8.3.3. */
export function predict16x16(mode, p, depth) {
  const T = (x) => p(x, -1);
  const L = (y) => p(-1, y);
  const top = !all(16, T).includes(null);
  const left = !all(16, L).includes(null);
  if (mode === 0) return top ? array(16, 16, (x) => T(x)) : null;
  if (mode === 1) return left ? array(16, 16, (x, y) => L(y)) : null;
  if (mode === 2) {
    let dc = 1 << (depth - 1);
    if (top && left) dc = (sum(all(16, T)) + sum(all(16, L)) + 16) >> 5;
    else if (left) dc = (sum(all(16, L)) + 8) >> 4;
    else if (top) dc = (sum(all(16, T)) + 8) >> 4;
    return array(16, 16, () => dc);
  }
  if (!top || !left || p(-1, -1) === null) return null;
  const a = 16 * (L(15) + T(15));
  const H = sum(all(8, (i) => (i + 1) * (T(8 + i) - T(6 - i))));
  const V = sum(all(8, (i) => (i + 1) * (L(8 + i) - L(6 - i))));
  const b = (5 * H + 32) >> 6;
  const c = (5 * V + 32) >> 6;
  return array(16, 16, (x, y) =>
    clip((a + b * (x - 7) + c * (y - 7) + 16) >> 5, (1 << depth) - 1),
  );
}

/** 8.3.4, for ChromaArrayType 1 and 2. */
export function predictChroma(type, mode, p, depth) {
  const h = type === 1 ? 8 : 16;
  const T = (x) => p(x, -1);
  const L = (y) => p(-1, y);
  const top = !all(8, T).includes(null);
  const left = !all(h, L).includes(null);
  if (mode === 0) {
    const out = array(h, 8, () => 0);
    for (let blk = 0; blk < h / 2; blk++) {
      const xO = (blk % 2) * 4;
      const yO = (blk >> 1) * 4;
      const above = all(4, (x) => T(x + xO));
      const side = all(4, (y) => L(y + yO));
      const hasT = !above.includes(null);
      const hasL = !side.includes(null);
      const t = (sum(above) + 2) >> 2;
      const l = (sum(side) + 2) >> 2;
      let v = 1 << (depth - 1);
      if ((xO === 0 && yO === 0) || (xO > 0 && yO > 0)) {
        if (hasT && hasL) v = (sum(above) + sum(side) + 4) >> 3;
        else if (hasL) v = l;
        else if (hasT) v = t;
      } else if (xO > 0) {
        if (hasT) v = t;
        else if (hasL) v = l;
      } else if (hasL) v = l;
      else if (hasT) v = t;
      for (let y = 0; y < 4; y++)
        for (let x = 0; x < 4; x++) out[yO + y][xO + x] = v;
    }
    return out;
  }
  if (mode === 1) return left ? array(h, 8, (x, y) => L(y)) : null;
  if (mode === 2) return top ? array(h, 8, (x) => T(x)) : null;
  if (!top || !left || p(-1, -1) === null) return null;
  const yCF = type !== 1 ? 4 : 0;
  const a = 16 * (L(h - 1) + T(7));
  const H = sum(all(4, (i) => (i + 1) * (T(4 + i) - T(2 - i))));
  const V = sum(
    all(4 + yCF, (i) => (i + 1) * (L(4 + yCF + i) - L(2 + yCF - i))),
  );
  const b = (34 * H + 32) >> 6;
  const c = ((34 - 29 * (type !== 1 ? 1 : 0)) * V + 32) >> 6;
  return array(h, 8, (x, y) =>
    clip((a + b * (x - 3) + c * (y - 3 - yCF) + 16) >> 5, (1 << depth) - 1),
  );
}

// ---- 8.5

const V4 = [
  [10, 16, 13],
  [11, 18, 14],
  [13, 20, 16],
  [14, 23, 18],
  [16, 25, 20],
  [18, 29, 23],
];
const V8 = [
  [20, 18, 32, 19, 25, 24],
  [22, 19, 35, 21, 28, 26],
  [26, 23, 42, 24, 33, 31],
  [28, 25, 45, 26, 35, 33],
  [32, 28, 51, 30, 40, 38],
  [36, 32, 58, 34, 46, 43],
];

/** LevelScale4x4(m, i, j) (8-313), `weight` being weightScale4x4 [i][j]. */
export function levelScale4(weight, m, i, j) {
  const is = (a, b) => i % 2 === a && j % 2 === b;
  return weight[i][j] * V4[m][is(0, 0) ? 0 : is(1, 1) ? 1 : 2];
}
/** LevelScale8x8 (8-316). */
export function levelScale8(weight, m, i, j) {
  let n = 5;
  if (i % 4 === 0 && j % 4 === 0) n = 0;
  else if (i % 2 === 1 && j % 2 === 1) n = 1;
  else if (i % 4 === 2 && j % 4 === 2) n = 2;
  else if ((i % 4 === 0 && j % 2 === 1) || (i % 2 === 1 && j % 4 === 0)) n = 3;
  else if ((i % 4 === 0 && j % 4 === 2) || (i % 4 === 2 && j % 4 === 0)) n = 4;
  return weight[i][j] * V8[m][n];
}

const times = (a, b) =>
  a.map((row) => b[0].map((_, j) => sum(row.map((v, k) => v * b[k][j]))));
const HADAMARD = [
  [1, 1, 1, 1],
  [1, 1, -1, -1],
  [1, -1, -1, 1],
  [1, -1, 1, -1],
];
const H2 = [
  [1, 1],
  [1, -1],
];
const scaleDc = (f, scale, q) =>
  q >= 36
    ? (f * scale) << (((q / 6) | 0) - 6)
    : (f * scale + (1 << (5 - ((q / 6) | 0)))) >> (6 - ((q / 6) | 0));

/** 8.5.10. */
export function dc16(c, weight, qP) {
  const scale = levelScale4(weight, qP % 6, 0, 0);
  return times(times(HADAMARD, c), HADAMARD).map((r) =>
    r.map((f) => scaleDc(f, scale, qP)),
  );
}
/** 8.5.11, `levels` as they're read. */
export function dcChroma(type, levels, weight, qP) {
  if (type === 1) {
    const f = times(times(H2, [levels.slice(0, 2), levels.slice(2, 4)]), H2);
    const scale = levelScale4(weight, qP % 6, 0, 0);
    return f.map((r) => r.map((v) => ((v * scale) << ((qP / 6) | 0)) >> 5));
  }
  const q = qP + 3;
  const scale = levelScale4(weight, q % 6, 0, 0);
  return times(times(HADAMARD, placeChroma(type, levels)), H2).map((r) =>
    r.map((f) => scaleDc(f, scale, q)),
  );
}
/** c of 8-304 and 8-305. */
export function placeChroma(type, l) {
  return type === 1
    ? [
        [l[0], l[1]],
        [l[2], l[3]],
      ]
    : [
        [l[0], l[2]],
        [l[1], l[5]],
        [l[3], l[6]],
        [l[4], l[7]],
      ];
}

/** 8.5.12.1; `dc`: d00 if that's scaled already, else null. */
export function scale4(c, weight, qP, dc) {
  const q = (qP / 6) | 0;
  return c.map((row, i) =>
    row.map((v, j) => {
      if (dc !== null && i === 0 && j === 0) return dc;
      const s = levelScale4(weight, qP % 6, i, j);
      return qP >= 24
        ? (v * s) << (q - 4)
        : (v * s + (1 << (3 - q))) >> (4 - q);
    }),
  );
}
/** 8.5.13.1. */
export function scale8(c, weight, qP) {
  const q = (qP / 6) | 0;
  return c.map((row, i) =>
    row.map((v, j) => {
      const s = levelScale8(weight, qP % 6, i, j);
      return qP >= 36
        ? (v * s) << (q - 6)
        : (v * s + (1 << (5 - q))) >> (6 - q);
    }),
  );
}

const transpose = (m) => m[0].map((_, j) => m.map((r) => r[j]));
function one4(d) {
  const e = [d[0] + d[2], d[0] - d[2], (d[1] >> 1) - d[3], d[1] + (d[3] >> 1)];
  return [e[0] + e[3], e[1] + e[2], e[1] - e[2], e[0] - e[3]];
}
function one8(d) {
  const e = [
    d[0] + d[4],
    -d[3] + d[5] - d[7] - (d[7] >> 1),
    d[0] - d[4],
    d[1] + d[7] - d[3] - (d[3] >> 1),
    (d[2] >> 1) - d[6],
    -d[1] + d[7] + d[5] + (d[5] >> 1),
    d[2] + (d[6] >> 1),
    d[3] + d[5] + d[1] + (d[1] >> 1),
  ];
  const f = [
    e[0] + e[6],
    e[1] + (e[7] >> 2),
    e[2] + e[4],
    e[3] + (e[5] >> 2),
    e[2] - e[4],
    (e[3] >> 2) - e[5],
    e[0] - e[6],
    e[7] - (e[1] >> 2),
  ];
  return [
    f[0] + f[7],
    f[2] + f[5],
    f[4] + f[3],
    f[6] + f[1],
    f[6] - f[1],
    f[4] - f[3],
    f[2] - f[5],
    f[0] - f[7],
  ];
}
/** 8.5.12.2 and 8.5.13.2: r of d. */
export function transform(d) {
  const one = d.length === 4 ? one4 : one8;
  return transpose(transpose(d.map(one)).map(one)).map((r) =>
    r.map((v) => (v + 32) >> 6),
  );
}
/** 8.5.15. */
export function bypassSums(r, horizontal) {
  return r.map((row, i) =>
    row.map((_, j) =>
      horizontal
        ? sum(row.slice(0, j + 1))
        : sum(r.slice(0, i + 1).map((line) => line[j])),
    ),
  );
}
