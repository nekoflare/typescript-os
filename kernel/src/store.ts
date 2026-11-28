// The system's global state, in a zustand store: React components read it
// with the hook (`useSystem((s) => s.pointerVisible)`), other code with
// `useSystem.getState()` and `useSystem.subscribe`.
import { create } from "zustand";

export interface SystemState {
  /** Whether the mouse pointer is drawn (input.ts follows this). */
  pointerVisible: boolean;
  setPointerVisible(visible: boolean): void;
}

export const useSystem = create<SystemState>()((set) => ({
  pointerVisible: true,
  setPointerVisible: (visible) => set({ pointerVisible: visible }),
}));
