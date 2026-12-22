// The table of agents' modules (vite.config.ts), by their paths in kernel/.
declare module "virtual:jsos-entries" {
  const entries: Record<string, (() => Promise<unknown>) | undefined>;
  export default entries;
}
// page-world.ts, bundled into one script (vite.config.ts).
declare module "virtual:jsos-page-world" {
  const code: string;
  export default code;
}

/** The script agents run as where workers can't be modules, next to the page (null: the dev server has none). */
declare module "virtual:jsos-classic-agent" {
  const file: string | null;
  export default file;
}

// WebGPU's flags, which TypeScript's DOM library has only the types of.
declare const GPUShaderStage: {
  readonly VERTEX: number;
  readonly FRAGMENT: number;
};
declare const GPUMapMode: { readonly READ: number };
declare const GPUTextureUsage: Record<
  "COPY_SRC" | "COPY_DST" | "RENDER_ATTACHMENT" | "TEXTURE_BINDING",
  number
>;
declare const GPUBufferUsage: Record<
  | "MAP_READ"
  | "COPY_SRC"
  | "COPY_DST"
  | "INDEX"
  | "VERTEX"
  | "UNIFORM"
  | "STORAGE"
  | "QUERY_RESOLVE",
  number
>;
