// What the style sheets' code (src/shell/apps/ie/html) has of the kernel, where
// a web page's scripts run (page-world.ts): a clock, and no log.
export const timeNow = (): number => performance.now();
export function log(): void {}
