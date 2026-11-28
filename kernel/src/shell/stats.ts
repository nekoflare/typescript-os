// What the renderer reports after each commit (the System Monitor shows it).
import type { CommitStats } from "../react-fb";

export const renderStats = {
  commits: 0,
  /** Milliseconds the last few commits took to lay out and paint, newest last. */
  times: [] as number[],
  /** Share of the screen the last commit repainted, 0..1. */
  repainted: 0,
};

export function recordCommit(s: CommitStats, screenArea: number): void {
  renderStats.commits = s.commit;
  renderStats.times.push(s.ms);
  if (renderStats.times.length > 60) renderStats.times.shift();
  renderStats.repainted = s.pixels / screenArea;
}
