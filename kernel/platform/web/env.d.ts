// The table of agents' modules (vite.config.ts), by their paths in kernel/.
declare module "virtual:jsos-entries" {
  const entries: Record<string, (() => Promise<unknown>) | undefined>;
  export default entries;
}
