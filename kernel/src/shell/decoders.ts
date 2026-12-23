// The system's own pictures (pictures.ts) for components that choose among
// them: loadImage gives them at once, but not each before its decoder's there.
import { useEffect, useState } from "react";
import { canDecodeAll, loadDecoders } from "@/image";
import { log } from "./log";

/** Whether loadImage() has all of the system's pictures: it's seen to that it will. */
export function useDecoders(): boolean {
  const [ready, setReady] = useState(canDecodeAll);
  useEffect(() => {
    if (ready) return;
    let gone = false;
    loadDecoders().then(
      () => {
        if (!gone) setReady(true);
      },
      (e: unknown) =>
        log(
          "shell",
          `not every picture can be shown: ${e instanceof Error ? e.message : String(e)}`,
        ),
    );
    return () => {
      gone = true;
    };
  }, []);
  return ready;
}
