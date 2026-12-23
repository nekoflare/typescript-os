// What's wrong with the system's files that who's logged on is to know: from
// before anybody was, or since.
let problems: string[] = [];
let showing: (() => void) | null = null;

export function noteProblems(p: string[]): void {
  problems = [...problems, ...p];
  if (problems.length > 0) showing?.();
}
/** Has `show` called with what there is to say, now and as more comes; returns what ends that. */
export function showProblems(show: (problems: string[]) => void): () => void {
  const all = (): void => {
    const p = problems;
    problems = [];
    if (p.length > 0) show(p);
  };
  showing = all;
  all();
  return () => {
    if (showing === all) showing = null;
  };
}
