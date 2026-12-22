// The render test's scenes: chrome knots that turn, as many as it takes. One
// is little work, and a GPU spends most of its time on getting the picture
// back to the desktop; with hundreds of thousands of triangles it's the
// triangles that count, which is what GPUs are for.
import {
  CreateSphere,
  CreateTorusKnot,
  MatrixLookAtRH,
  MatrixMultiply,
  MatrixRotationAxis,
  MatrixScaling,
  MatrixTranslation,
} from "@/gfx";
import type { DeviceContext } from "@/gfx";

export type Scene = {
  name: string;
  /** Knots across and down, and rows of them one behind another. */
  side: number;
  deep: number;
};

export const SCENES: Scene[] = [
  { name: "Light: 1 knot, 7K triangles", side: 1, deep: 1 },
  { name: "Heavy: 100 knots, 512K triangles", side: 5, deep: 4 },
  { name: "Crushing: 500 knots, 2.6M triangles", side: 10, deep: 5 },
];

const KNOT = CreateTorusKnot();
const BALL = CreateSphere();
const COLORS = [0xff4040, 0x40c040, 0x4080ff, 0xffd040];
/** How much of the world is seen from the top to the bottom, in the middle. */
const TALL = 4.8;
/** A knot's radius, with its tube. */
const KNOT_R = 1.8;

export function drawScene(
  context: DeviceContext,
  { side, deep }: Scene,
  time: number,
): void {
  const t = time / 1000;
  context.Clear(0x000000);
  context.ColorFill(0, 0, context.Width, context.Height, 0x000030, 1, 0x4060a0);
  context.SetLight({ Direction: [-1, -1.5, -1.5], Ambient: 0.2 });
  if (side === 1) return drawOne(context, t);
  context.SetTransform("VIEW", MatrixLookAtRH([0, 0, 6], [0, 0, 0], [0, 1, 0]));
  const cell = TALL / side;
  const scale = MatrixScaling((cell / 2 / KNOT_R) * 1.1);
  for (let z = 0; z < deep; z++)
    for (let y = 0; y < side; y++)
      for (let x = 0; x < side; x++) {
        const n = (z * side + y) * side + x;
        context.SetMaterial({
          Diffuse: n % 3 === 0 ? 0xb0b0c0 : COLORS[n % COLORS.length],
          Specular: 0.9,
          Power: 40,
        });
        const turned = MatrixMultiply(
          scale,
          MatrixRotationAxis([Math.sin(n), 1, Math.cos(n)], t + n * 0.7),
        );
        context.SetTransform(
          "WORLD",
          MatrixMultiply(
            turned,
            MatrixTranslation(
              (x - (side - 1) / 2) * cell * 1.25,
              (y - (side - 1) / 2) * cell,
              -z * cell,
            ),
          ),
        );
        context.DrawIndexedPrimitive(KNOT);
      }
}

/** A knot, with four balls going round through it. */
function drawOne(context: DeviceContext, t: number): void {
  context.SetTransform(
    "VIEW",
    MatrixLookAtRH([0, 1.5, 6], [0, 0, 0], [0, 1, 0]),
  );
  context.SetMaterial({ Diffuse: 0xb0b0c0, Specular: 0.9, Power: 40 });
  context.SetTransform(
    "WORLD",
    MatrixMultiply(
      MatrixRotationAxis([0, 0, 1], t * 0.7),
      MatrixRotationAxis([0, 1, 0], t),
    ),
  );
  context.DrawIndexedPrimitive(KNOT);
  COLORS.forEach((Diffuse, i) => {
    const a = t * 1.3 + (i * 2 * Math.PI) / COLORS.length;
    context.SetMaterial({ Diffuse, Specular: 0.7, Power: 24 });
    context.SetTransform(
      "WORLD",
      MatrixMultiply(
        MatrixScaling(0.28),
        MatrixTranslation(
          2.1 * Math.cos(a),
          0.5 * Math.sin(2 * a),
          2.1 * Math.sin(a),
        ),
      ),
    );
    context.DrawIndexedPrimitive(BALL);
  });
}
