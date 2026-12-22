// Vectors and 4x4 matrices for @/gfx, by D3DX's names and with its
// conventions: a matrix is 16 numbers, a row after another, and vectors are
// rows, so MatrixMultiply(a, b) does a first, then b. Spaces are
// right-handed (RH).
export type Vector3 = readonly [number, number, number];
export type Matrix = readonly number[];

export const MatrixIdentity: Matrix = [
  1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
];

export function MatrixMultiply(a: Matrix, b: Matrix): Matrix {
  const out: number[] = [];
  for (let r = 0; r < 16; r += 4)
    for (let c = 0; c < 4; c++)
      out.push(
        a[r] * b[c] +
          a[r + 1] * b[4 + c] +
          a[r + 2] * b[8 + c] +
          a[r + 3] * b[12 + c],
      );
  return out;
}

export function MatrixTranslation(x: number, y: number, z: number): Matrix {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1];
}

/** The same in every direction: shading counts on angles staying as they are. */
export function MatrixScaling(k: number): Matrix {
  return [k, 0, 0, 0, 0, k, 0, 0, 0, 0, k, 0, 0, 0, 0, 1];
}

/** By `angle` (radians) around `axis`, counterclockwise as seen from where it points. */
export function MatrixRotationAxis(axis: Vector3, angle: number): Matrix {
  const [x, y, z] = Vec3Normalize(axis);
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const t = 1 - c;
  return [
    t * x * x + c,
    t * x * y + s * z,
    t * x * z - s * y,
    0,
    t * x * y - s * z,
    t * y * y + c,
    t * y * z + s * x,
    0,
    t * x * z + s * y,
    t * y * z - s * x,
    t * z * z + c,
    0,
    0,
    0,
    0,
    1,
  ];
}

export const Vec3Subtract = (a: Vector3, b: Vector3): Vector3 => [
  a[0] - b[0],
  a[1] - b[1],
  a[2] - b[2],
];
export const Vec3Dot = (a: Vector3, b: Vector3): number =>
  a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const Vec3Cross = (a: Vector3, b: Vector3): Vector3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export function Vec3Normalize(a: Vector3): Vector3 {
  const l = Math.sqrt(Vec3Dot(a, a)) || 1;
  return [a[0] / l, a[1] / l, a[2] / l];
}

/** From the world to an eye's space, where it looks along -z. */
export function MatrixLookAtRH(
  eye: Vector3,
  target: Vector3,
  up: Vector3,
): Matrix {
  const z = Vec3Normalize(Vec3Subtract(eye, target));
  const x = Vec3Normalize(Vec3Cross(up, z));
  const y = Vec3Cross(z, x);
  return [
    x[0],
    y[0],
    z[0],
    0,
    x[1],
    y[1],
    z[1],
    0,
    x[2],
    y[2],
    z[2],
    0,
    -Vec3Dot(x, eye),
    -Vec3Dot(y, eye),
    -Vec3Dot(z, eye),
    1,
  ];
}

/**
 * From an eye's space to clip space: `fov` radians from the bottom to the
 * top. Depth is reversed, and nothing is too far: z is `near` everywhere, w
 * the distance, so z / w is 1 at the near plane and goes to 0.
 */
export function MatrixPerspectiveFovRH(
  fov: number,
  aspect: number,
  near: number,
): Matrix {
  const f = 1 / Math.tan(fov / 2);
  return [f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, 0, -1, 0, 0, near, 0];
}
