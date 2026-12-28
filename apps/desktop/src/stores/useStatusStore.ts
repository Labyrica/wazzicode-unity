import { create } from "zustand";
import { shallow } from "zustand/shallow";
import type { StatusUpdate } from "@/types/status";

interface StatusState {
  status: StatusUpdate;
  set: (status: StatusUpdate) => void;
}

const INITIAL: StatusUpdate = {
  state: "disconnected",
  compiling: false,
  playMode: false,
  friendly: "Connecting…",
};

export const useStatusStore = create<StatusState>((set) => ({
  status: INITIAL,
  // Polled every 2 s, and mostly the same: only a change is worth a render.
  set: (status) =>
    set((current) => (shallow(current.status, status) ? current : { status })),
}));
