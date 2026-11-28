// The system's global state, in a zustand store: React components read it
// with the hook (`useSystem((s) => s.pointerVisible)`), other code with
// `useSystem.getState()` and `useSystem.subscribe`.
import { create } from "zustand";

export interface SystemState {
  /** Whether the mouse pointer is drawn (input.ts follows this). */
  pointerVisible: boolean;
  setPointerVisible(visible: boolean): void;
  /** Whether clocks show 24-hour time (off: 12-hour, AM/PM); Settings sets it. */
  clock24: boolean;
  setClock24(on: boolean): void;
}

export const useSystem = create<SystemState>()((set) => ({
  pointerVisible: true,
  setPointerVisible: (visible) => set({ pointerVisible: visible }),
  clock24: true,
  setClock24: (on) => set({ clock24: on }),
}));
