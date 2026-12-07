import type { IconComponent } from "@/components/ui/icons";
import type { ReactNode } from "react";

import type { Tone } from "@/app/dashboard/nav";
import { AgentFigure, type FigureScene } from "./AgentFigure";

export interface StarterPoint {
  icon: IconComponent;
  title: string;
  line: string;
}

interface StarterProps {
  /** The page's own colour (app/dashboard/nav.ts), so the panel matches the page's tile in the sidebar. */
  tone: Tone;
  title: string;
  body: string;
  /** The one thing to do first, and at most one quieter thing beside it. */
  action?: ReactNode;
  /** What the page does once it is in use, as two to four plain facts. Each title must differ: it is the row's key. */
  points: readonly StarterPoint[];
  /** The page's own picture, drawn above the title. */
  scene?: FigureScene;
}

/**
 * What a page is for, shown while it holds nothing of the person's own. A first visit otherwise meets an empty list,
 * which says neither what would be listed nor why to start. Every line here has to be true of the product today.
 */
export function Starter({ tone, title, body, action, points, scene }: StarterProps) {
  return (
    <section className="pd-starter" data-tone={tone}>
      <div className="pd-starter-words">
        {scene && <AgentFigure scene={scene} className="pd-starter-figure" />}
        <h2>{title}</h2>
        <p>{body}</p>
        {action && <div className="pd-starter-action">{action}</div>}
      </div>
      <ul className="pd-starter-points">
        {points.map(({ icon: Icon, title: pointTitle, line }) => (
          <li key={pointTitle}>
            <span className="pd-starter-ico" aria-hidden="true">
              <Icon size={15} />
            </span>
            <b>{pointTitle}</b>
            <span>{line}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
