// The system's global state, in a zustand store: React components read it
// with the hook (`useSystem((s) => s.pointerVisible)`), other code with
// `useSystem.getState()` and `useSystem.subscribe`.
import { create } from "zustand";
import type { LayoutInfo } from "./keyboard";

export interface SystemState {
  /** Whether the mouse pointer is drawn (input.ts follows this). */
  pointerVisible: boolean;
  setPointerVisible(visible: boolean): void;
  /** Whether clocks show 24-hour time (off: 12-hour, AM/PM); Settings sets it. */
  clock24: boolean;
  setClock24(on: boolean): void;
  /** The screen saver idling starts (Display Properties' Screen Saver tab), and after how many minutes. */
  saver: SaverKind;
  saverMinutes: number;
  setSaver(kind: SaverKind, minutes: number): void;
  /** Bumped to show screen saver `kind` now (its Preview button). */
  saverPreview: { n: number; kind: SaverKind };
  previewSaver(kind: SaverKind): void;
  /** The keyboard layouts there are (shell/layouts.ts), by name. */
  layouts: LayoutInfo[];
  setLayouts(layouts: LayoutInfo[]): void;
  /** Those of who's logged on, in the order Meta+Space goes through them, and the one keys are typed with. */
  keyboards: string[];
  keyboard: string;
  setKeyboards(ids: string[], current: string): void;
}

export type SaverKind = "none" | "blank" | "pipes" | "pipes-rt";

export const useSystem = create<SystemState>()((set) => ({
  pointerVisible: true,
  setPointerVisible: (visible) => set({ pointerVisible: visible }),
  clock24: true,
  setClock24: (on) => set({ clock24: on }),
  saver: "pipes",
  saverMinutes: 2,
  setSaver: (saver, saverMinutes) => set({ saver, saverMinutes }),
  saverPreview: { n: 0, kind: "none" },
  previewSaver: (kind) =>
    set((s) => ({ saverPreview: { n: s.saverPreview.n + 1, kind } })),
  layouts: [{ id: "us", name: "English (US)", short: "US" }],
  setLayouts: (layouts) => set({ layouts }),
  keyboards: ["us"],
  keyboard: "us",
  setKeyboards: (keyboards, keyboard) => set({ keyboards, keyboard }),
}));
