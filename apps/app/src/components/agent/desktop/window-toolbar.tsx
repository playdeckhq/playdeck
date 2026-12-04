"use client";

import { createContext, useContext, type ReactNode } from "react";
import { createPortal } from "react-dom";

/** The place in a window's bar, beside its three buttons, where the app inside puts its own controls. */
export const ToolbarSlot = createContext<HTMLElement | null>(null);

/** Renders its children in the bar of the window this app is in. Outside a window it renders nothing. */
export function WindowToolbar({ children }: { children: ReactNode }) {
  const slot = useContext(ToolbarSlot);
  return slot === null ? null : createPortal(children, slot);
}
