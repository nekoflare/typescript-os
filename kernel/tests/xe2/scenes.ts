// What the desktop's shaders are given when it draws: buffers and textures as
// the compositor, the HAL and its triangles' rays make them for a small
// picture (noted by a GPUDevice that keeps what's written to it), and inputs
// for some of its lanes. Textures that shaders draw are filled by whoever is
// asked for them, or with numbers made up.
import type { Shader } from "./shaders";
import type { Given, World } from "./world";

export type Scene = {
  world: World;
  /** Lanes, 16 to a thread. */
  given: Given[];
};

/** Some for a shader, always the same for a seed: those that go all of its ways, as far as that can be. */
export function scenes(shader: Shader, seed = 1): Scene[] {
  void seed;
  throw new Error(`scenes aren't written (${shader.name})`);
}
