// What the aero look draws over (or in place of) the windows, that's no
// window: the pane of glass where one that's dragged to an edge will be, the
// outlines Aero Peek leaves of windows, and the windows that were just closed.
import { useRef } from "react";
import type { ReactNode, Ref } from "react";
import { View } from "@/react-fb";
import type { Style } from "@/react-fb";
import { useMotion } from "@/motion";
import { useTheme } from "../theme";
import { isShown, placeOf } from "../wm";
import type { Place, WMState } from "../wm";
import { useGhost, useGhosts } from "./animate";
import type { Ghost } from "./animate";
import { CORNER, glassOf } from "./glass";
import { peekedThrough, usePeek } from "./windows";
import type { Painted } from "./windows";

/** A pane of glass with a light edge, as Windows 7 shows where something is or will be. */
function Pane({
  at,
  opacity,
  testID,
}: {
  at: Place;
  opacity: number;
  testID?: string;
}): ReactNode {
  const { theme } = useTheme();
  return (
    <View
      testID={testID}
      layer
      style={{
        position: "absolute",
        left: at.x,
        top: at.y,
        width: at.w,
        height: at.h,
        opacity,
        glass: { ...glassOf(theme, { radius: CORNER, clear: true }), blur: 2 },
        borderWidth: 1,
        borderColor: 0x000000,
        borderAlpha: 130,
        borderRadius: CORNER,
        innerBorder: { color: 0xffffff, alpha: 190 },
        gradient: [
          { at: 0, color: 0xffffff, alpha: 60 },
          { at: 0.3, color: 0xffffff, alpha: 18 },
          { at: 1, color: 0xffffff, alpha: 40 },
        ],
        shadow: 8,
      }}
    />
  );
}

/** Where the window that's dragged will be: it opens to there from a little smaller. */
export function SnapPane({ at }: { at: Place }): ReactNode {
  const t = useMotion(1, 180, undefined, 0);
  const inset = 6 + Math.round((1 - t) * Math.min(at.w, at.h) * 0.2);
  return (
    <Pane
      testID="snap-preview"
      opacity={0.3 + 0.7 * t}
      at={{
        x: at.x + inset,
        y: at.y + inset,
        w: at.w - 2 * inset,
        h: at.h - 2 * inset,
      }}
    />
  );
}

/** The outlines of the windows that Aero Peek looks through. */
export function PeekPanes({ state }: { state: WMState }): ReactNode {
  const at = usePeek((s) => s.at);
  if (at === null || at === "flip") return null;
  return state.wins
    .filter(
      (w) =>
        w.kind !== "popup" &&
        isShown(state.wins, w) &&
        peekedThrough(at, state.wins, w),
    )
    .map((w) => (
      <Pane
        key={w.id}
        testID={`peek-${w.id}`}
        opacity={1}
        at={placeOf(w, state.area.w, state.area.h)}
      />
    ));
}

export function Ghosts(): ReactNode {
  const ghosts = useGhosts((s) => s.ghosts);
  return ghosts.map((g) => <Fading key={g.key} ghost={g} />);
}
function Fading({ ghost }: { ghost: Ghost }): ReactNode {
  const box = useRef<unknown>(null);
  useGhost(ghost, box);
  const { x, y } = ghost.painted.rect;
  return <WindowPicture ref={box} of={ghost.painted} x={x} y={y} />;
}

/** A window as it was painted, with its glass and its shadow, at (x, y). */
export function WindowPicture({
  of: { surface, at, look },
  x,
  y,
  style,
  ref,
}: {
  of: Painted;
  x: number;
  y: number;
  style?: Pick<Style, "opacity" | "motion">;
  ref?: Ref<unknown>;
}): ReactNode {
  return (
    <View
      ref={ref}
      layer
      style={{
        position: "absolute",
        left: x,
        top: y,
        width: at.w,
        height: at.h,
        ...look,
        ...style,
      }}
    >
      <View
        image={surface}
        style={{
          position: "absolute",
          left: -at.x,
          top: -at.y,
          width: surface.width,
          height: surface.height,
        }}
      />
    </View>
  );
}
