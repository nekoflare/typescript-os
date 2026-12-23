// The desktop's own shaders, every one there is: each entry point of every
// pipeline (yardstick/corpus.ts), once for each number of samples it's used
// with.
import { check } from "../../src/gfx/virgl/wgsl-check";
import type { Checked } from "../../src/gfx/virgl/wgsl-check";
import { pipelines } from "./yardstick/corpus";

export type Shader = {
  /** compositor-frosted, triangles4-direct. */
  name: string;
  entryPoint: string;
  stage: "vertex" | "fragment";
  module: Checked;
  source: string;
  samples: 1 | 4;
};

export function shaders(): Shader[] {
  const modules = new Map<string, Checked>();
  const all = new Map<string, Shader>();
  for (const p of pipelines()) {
    let module = modules.get(p.source);
    if (module === undefined) modules.set(p.source, (module = check(p.source)));
    for (const stage of ["vertex", "fragment"] as const) {
      const entryPoint = p[stage];
      // (To a vertex shader it's all the same.)
      const samples = stage === "fragment" && p.samples > 1 ? 4 : 1;
      const name = `${p.module}-${entryPoint}`;
      all.set(`${name} ${samples}`, {
        name,
        entryPoint,
        stage,
        module,
        source: p.source,
        samples,
      });
    }
  }
  return [...all.values()];
}
