"use client";

import { useState, type ReactNode } from "react";
import { Rnd } from "react-rnd";
import { Minus, Plus, X } from "@/components/ui/icons";

import type { DeskApp } from "@/lib/agent-desktop";
import type { Rect } from "@/lib/agent-desktop-layout";
import { usePageZoom } from "@/lib/design-scale";

import { ToolbarSlot } from "./window-toolbar";

interface DeskWindowProps {
  app: DeskApp;
  title: string;
  /** False for an app that names itself in its own toolbar (a folder's name, a page's address). */
  showTitle: boolean;
  /** A window whose app puts controls in the bar has the taller bar. */
  tall: boolean;
  rect: Rect;
  min: { w: number; h: number };
  /** 0 for the window at the back; the highest is in front. */
  depth: number;
  isFront: boolean;
  isZoomed: boolean;
  isMinimised: boolean;
  onFocus: () => void;
  onRect: (rect: Rect) => void;
  onClose: () => void;
  onMinimise: () => void;
  onZoom: () => void;
  children: ReactNode;
}

/**
 * One window on the agent's desktop: three buttons at its top left, dragged by its bar, resized from any edge.
 * A minimised window stays mounted and is only put out of sight, so what is in it (a terminal's lines) is kept.
 */
export function DeskWindow(props: DeskWindowProps) {
  const { app, title, showTitle, tall, rect, min, depth, isFront, isZoomed, isMinimised } = props;
  // The element in the bar where the app inside renders its own controls (see WindowToolbar).
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  // The page is drawn zoomed (lib/design-scale.ts), so the pointer travels in zoomed pixels while the window is
  // placed in the page's own. Without the zoom the window runs ahead of the pointer, or falls behind it.
  const zoom = usePageZoom();

  const className = ["dk-win", isFront && "is-front", isZoomed && "is-zoomed", isMinimised && "is-min", tall && "is-tall"].filter(Boolean).join(" ");

  return (
    <Rnd
      className={className}
      style={{ zIndex: 10 + depth }}
      position={{ x: rect.x, y: rect.y }}
      size={{ width: rect.w, height: rect.h }}
      bounds="parent"
      scale={zoom}
      minWidth={min.w}
      minHeight={min.h}
      dragHandleClassName="dk-win-bar"
      cancel=".dk-nodrag"
      disableDragging={isZoomed || isMinimised}
      enableResizing={!isZoomed && !isMinimised}
      onMouseDown={props.onFocus}
      onDragStop={(_event, data) => props.onRect({ ...rect, x: data.x, y: data.y })}
      onResizeStop={(_event, _direction, element, _delta, position) =>
        props.onRect({ x: position.x, y: position.y, w: element.offsetWidth, h: element.offsetHeight })
      }
    >
      <section className="dk-win-shell" data-app={app} role="group" aria-label={title} aria-hidden={isMinimised} inert={isMinimised}>
        <header className="dk-win-bar" onDoubleClick={props.onZoom}>
          <div className="dk-lights dk-nodrag" onDoubleClick={(event) => event.stopPropagation()}>
            <button type="button" className="dk-light dk-light--close" onClick={props.onClose} aria-label={`Close ${title}`}>
              <X size={8} strokeWidth={3.2} aria-hidden />
            </button>
            <button type="button" className="dk-light dk-light--min" onClick={props.onMinimise} aria-label={`Minimise ${title}`}>
              <Minus size={8} strokeWidth={3.6} aria-hidden />
            </button>
            <button type="button" className="dk-light dk-light--zoom" onClick={props.onZoom} aria-label={isZoomed ? `Restore ${title}` : `Zoom ${title}`}>
              <Plus size={8} strokeWidth={3.6} aria-hidden />
            </button>
          </div>
          {showTitle && <b className="dk-win-title">{title}</b>}
          <div className="dk-win-tools" ref={setSlot} />
        </header>
        <div className="dk-win-body">
          <ToolbarSlot.Provider value={slot}>{props.children}</ToolbarSlot.Provider>
        </div>
      </section>
    </Rnd>
  );
}
