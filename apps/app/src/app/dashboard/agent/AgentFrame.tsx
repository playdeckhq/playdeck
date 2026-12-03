import type { ReactNode } from "react";

/** The frame every page of the agent console shares: the settings page width and look, a title and one line. */
export function AgentFrame({ title, intro, children }: { title: string; intro: string; children?: ReactNode }) {
  return (
    <div className="settings-main sm-page agt-page">
      <div className="settings-header">
        <h1 className="display-s">{title}</h1>
        <p className="body secondary">{intro}</p>
      </div>
      {children}
    </div>
  );
}

/** Stands in for a console page while the chain screens are off (lib/chainUi.ts). */
export function SwitchedOff({ title }: { title: string }) {
  return <AgentFrame title={title} intro="This part of Playdeck is switched off for now." />;
}

// .sm-seal keeps space below itself for pages that set it above their body. Here it sits inside .agt-body, whose gap
// already spaces it, and the two together would push it away from what it heads.
const INSIDE_BODY = { marginBottom: 0 } as const;

/** One thing at a glance in a soft group: an icon, a bold line, a quiet line, and an optional pill or button. */
export function Seal({ icon, title, line, aside }: { icon: ReactNode; title: string; line: string; aside?: ReactNode }) {
  return (
    <div className="sm-seal" style={INSIDE_BODY}>
      <span className="sm-seal-ico" aria-hidden="true">
        {icon}
      </span>
      <div>
        <b>{title}</b>
        <small>{line}</small>
      </div>
      {aside}
    </div>
  );
}

/** A load that failed, in words, with a way to try again. */
export function LoadFailed({ message, busy, onRetry }: { message: string; busy: boolean; onRetry: () => void }) {
  return (
    <div className="sm-error" role="alert">
      <span>This did not load. {message}</span>
      <button type="button" className="pd-btn" onClick={onRetry} disabled={busy}>
        Try again
      </button>
    </div>
  );
}
