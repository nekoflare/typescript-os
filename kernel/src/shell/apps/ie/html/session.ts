// A page's scripts in a component's life, the window's or a frame's: they
// run while the page is shown; gone back to, it starts again from how it
// came.
import { useEffect, useRef, useState } from "react";
import type { HtmlDoc } from "./load";
import { now } from "./perf";
import { PageScripts } from "./scripts";
import type { Place, ScriptHost } from "./scripts";
import type { ImageSize } from "./layout";

/** What a page has its window or frame do. */
export type PageHost = Omit<ScriptHost, "changed">;

export function usePageScripts(
  doc: HtmlDoc | null,
  place: Place,
  size: { w: number; h: number },
  host: PageHost,
  pictures: { size(src: string): ImageSize },
  /** Bumped when pictures come in. */
  version: number,
): { scripts: PageScripts | null; revision: number } {
  const [scripts, setScripts] = useState<PageScripts | null>(null);
  const [revision, setRevision] = useState(0);
  // (What's done is by the last render's.)
  const last = useRef(host);
  last.current = host;
  useEffect(() => {
    if (doc === null || doc.source === null) return;
    let s: PageScripts | null = null;
    /** What it asks for, while it's the page's. */
    const through =
      <A extends unknown[]>(f: (h: PageHost, ...a: A) => void) =>
      (...a: A): void => {
        if (s !== null && !s.over) f(last.current, ...a);
      };
    s = new PageScripts(
      doc,
      {
        changed: through(() => setRevision((v) => v + 1)),
        title: through((h, t: string) => h.title(t)),
        alert: through((h, t: string, done: () => void) => h.alert(t, done)),
        stuck: through((h, f: (end: boolean) => void) => h.stuck(f)),
        navigate: through(
          (h, u: string, r: boolean, p: string | null, t: string) =>
            h.navigate(u, r, p, t),
        ),
        history: through((h, n: number) => h.history(n)),
        open: through((h, u: string) => h.open(u)),
        address: through((h, u: string) => h.address(u)),
        scrollTo: through((h, y: number) => h.scrollTo(y)),
        status: through((h, t: string) => h.status(t)),
        failed: through((h, t: string) => h.failed(t)),
        picture: through((h, u: string) => h.picture(u)),
        loaded: through((h) => h.loaded()),
      },
      { width: size.w, height: size.h },
      now,
      place,
    );
    const mine = s;
    setScripts(mine);
    return () => {
      mine.end();
      setScripts(null);
    };
  }, [doc]);
  useEffect(() => {
    scripts?.picturesCame((src) => pictures.size(src));
  }, [scripts, version]);
  return { scripts, revision };
}
