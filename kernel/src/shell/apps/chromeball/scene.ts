// Chromeball's picture: the whole of it ray traced by @/gfx, chrome, plastic
// and gold over a checkered floor that's a mirror, too.
import {
  MatrixLookAtRH,
  MatrixPerspectiveFovRH,
  RaytracingAccelerationStructure,
} from "@/gfx";
import type { Capsule, DeviceContext, Vector3 } from "@/gfx";
import {
  BALL,
  BOTTOM,
  FLOOR,
  HALF,
  LEFT,
  PADDLE,
  PADDLE_Z,
  RIGHT,
  TOP,
  WALL,
} from "./game";
import type { Game } from "./game";

const PLASTIC = 0.14;
const METAL = 0.85;
/** The eye's height, how far back it is, how wide it sees (up and down), and where it looks. */
const EYE_Y = 13.2;
const EYE_Z = 14.2;
const FOV = 0.78;
const LOOK_Z = -0.9;
/** How far the eye goes along with the paddle. */
const SWAY = 0.12;

const rod = (
  From: Vector3,
  To: Vector3,
  Radius: number,
  Color: number,
  Reflectivity: number,
): Capsule => ({ From, To, Radius, Color, Reflectivity });
const ball = (at: Vector3, r: number, color: number, how: number): Capsule =>
  rod(at, at, r, color, how);

const WALLS: Capsule[] = [
  rod([LEFT, 0, BOTTOM], [LEFT, 0, TOP], WALL, 0xc8ccd8, METAL),
  rod([LEFT, 0, TOP], [RIGHT, 0, TOP], WALL, 0xc8ccd8, METAL),
  rod([RIGHT, 0, TOP], [RIGHT, 0, BOTTOM], WALL, 0xc8ccd8, METAL),
  ball([LEFT, 0.12, TOP], 0.5, 0xffcc50, METAL),
  ball([RIGHT, 0.12, TOP], 0.5, 0xffcc50, METAL),
  ball([LEFT, 0.12, BOTTOM], 0.5, 0xffcc50, METAL),
  ball([RIGHT, 0.12, BOTTOM], 0.5, 0xffcc50, METAL),
];

export class Scene {
  private readonly scene = new RaytracingAccelerationStructure();

  private capsules(g: Game): Capsule[] {
    const out = WALLS.slice();
    for (const k of g.bricks) {
      const r = g.radius(k);
      if (k.kind === "gold")
        out.push(ball([k.x, FLOOR + r, k.z], r, k.color, METAL));
      else
        out.push(
          rod(
            [k.x - HALF, 0, k.z],
            [k.x + HALF, 0, k.z],
            r,
            // (Chrome that was hit is darker.)
            k.kind === "chrome" && k.hits === 1 ? 0x788098 : k.color,
            k.kind === "chrome" ? METAL : PLASTIC,
          ),
        );
    }
    const [a, b] = [g.paddle - g.half, g.paddle + g.half];
    out.push(
      rod([a, 0, PADDLE_Z], [b, 0, PADDLE_Z], PADDLE, 0xf02424, PLASTIC),
      ball([a, 0, PADDLE_Z], PADDLE + 0.06, CHROME, METAL),
      ball([b, 0, PADDLE_Z], PADDLE + 0.06, CHROME, METAL),
    );
    for (const x of g.balls) out.push(ball([x.x, 0, x.z], BALL, CHROME, METAL));
    for (const s of g.sparks)
      out.push(
        ball(
          [s.x, s.y, s.z],
          0.09 * Math.min(1, s.left * 2),
          s.color,
          s.metal ? METAL : PLASTIC,
        ),
      );
    return out;
  }

  draw(context: DeviceContext, g: Game): void {
    this.scene.Build(this.capsules(g));
    const x = g.paddle * SWAY;
    context.SetTransform(
      "VIEW",
      MatrixLookAtRH([x, EYE_Y, EYE_Z], [x * 0.4, 0, LOOK_Z], [0, 1, 0]),
    );
    context.SetTransform("PROJECTION", projection(context));
    context.SetLight({ Direction: [-0.5, -1, -0.45], Ambient: 0.38 });
    context.DispatchRays({
      Scene: this.scene,
      MaxTraceRecursionDepth: 5,
      SampleCount: 4,
      Sky: [0x101c50, 0x8098d0],
      Floor: {
        Height: FLOOR,
        Colors: [0x181a28, 0xb8bcc8],
        Reflectivity: 0.24,
      },
    });
  }
}
const CHROME = 0xf4f6fc;

/** The whole field is seen, however narrow the picture is. */
function projection(c: { Width: number; Height: number }) {
  const aspect = c.Width / c.Height;
  const wide = 2 * Math.atan(Math.tan(FOV / 2) * Math.max(1, 1.2 / aspect));
  return MatrixPerspectiveFovRH(wide, aspect, 0.1);
}

/** Where on the paddle's line a point of a picture that big is: what the mouse is over. */
export function pointed(px: number, width: number, height: number): number {
  const aspect = width / height;
  const half = Math.tan(FOV / 2) * Math.max(1, 1.2 / aspect) * aspect;
  // How far the paddle is ahead of the eye, where it looks.
  const [y, z] = [-EYE_Y, LOOK_Z - EYE_Z];
  const long = Math.hypot(y, z);
  const ahead = (-EYE_Y * y + (PADDLE_Z - EYE_Z) * z) / long;
  return ((2 * px) / width - 1) * half * ahead;
}
