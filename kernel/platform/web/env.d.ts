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
