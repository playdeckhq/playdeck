"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { BadgeCheck, Inbox, LockKeyhole, Sun, Users, X, type IconComponent } from "@/components/ui/icons";

import { Monogram } from "@/components/ui";
import { useDashboard } from "@/contexts/DashboardContext";
import { patchOnboardingMeta, readOnboardingMeta } from "@/lib/onboarding";
import { getDashboardTourSteps, START_TOUR_EVENT, type TourIcon } from "@/lib/tour";
import { pageZoom } from "@/lib/design-scale";
import { CHAIN_UI } from "@/lib/chainUi";

/** Below this width the sidebar is a drawer that slides in, so there is nothing fixed to point at. */
const MIN_TOUR_WIDTH = 900;
/** Lets the dashboard settle before the tour opens by itself. */
const AUTO_START_DELAY_MS = 900;
const CARD_WIDTH = 348;
/** Room left around the lit block, so its edge does not touch the words inside it. */
const SPOT_PAD = 6;
const CARD_GAP = 20;
const VIEWPORT_MARGIN = 16;
/** How close to the card's corner the pointer may sit, so it never hangs off the rounded edge. */
const POINTER_INSET = 30;
const VERIFY_HREF = "/dashboard/settings/identity";

const ICONS: Record<TourIcon, IconComponent> = {
  today: Sun,
  "needs-you": Inbox,
  people: Users,
  control: LockKeyhole,
  owner: BadgeCheck,
};

interface Rect {
  top: number;
  left: number;
  right: number;
  bottom: number;
}

/** The smallest box around every target that is on the page, or null when none is. */
function measureTargets(targets: string[]): Rect | null {
  let box: Rect | null = null;
  for (const target of targets) {
    const element = document.querySelector(`[data-tour="${target}"]`);
    if (!element) continue;
    // The page may be zoomed to fit the window: rects come back in zoomed pixels, styles are set in page pixels.
    const zoom = pageZoom();
    const z = element.getBoundingClientRect();
    if (z.width === 0 && z.height === 0) continue;
    const r = { top: z.top / zoom, left: z.left / zoom, right: z.right / zoom, bottom: z.bottom / zoom };
    box =
      box === null
        ? { top: r.top, left: r.left, right: r.right, bottom: r.bottom }
        : {
            top: Math.min(box.top, r.top),
            left: Math.min(box.left, r.left),
            right: Math.max(box.right, r.right),
            bottom: Math.max(box.bottom, r.bottom),
          };
  }
  return box;
}

const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), Math.max(low, high));

interface GuidedTourProps {
  sidebarCollapsed: boolean;
  onExpandSidebar: () => void;
}

export default function GuidedTour({ sidebarCollapsed, onExpandSidebar }: GuidedTourProps) {
  const router = useRouter();
  const { user, onboardingStep, knownOnboarded, ownerVerified } = useDashboard();
  const [active, setActive] = useState(false);
  const [stepIndex, setStepIndex] = useState(0);
  const [rect, setRect] = useState<Rect | null>(null);
  const [viewport, setViewport] = useState({ width: 0, height: 0 });
  const [cardHeight, setCardHeight] = useState(0);
  const cardRef = useRef<HTMLDivElement>(null);
  const primaryRef = useRef<HTMLButtonElement>(null);
  const autoTried = useRef(false);

  const steps = useMemo(() => getDashboardTourSteps(ownerVerified === true), [ownerVerified]);
  const lastIndex = steps.length - 1;
  const step = active ? steps[Math.min(stepIndex, lastIndex)] : null;
  const isWelcome = stepIndex === 0;
  const isLast = stepIndex === lastIndex;

  const start = useCallback(() => {
    // A box measured on an earlier run would place the first card where the last run ended.
    setRect(null);
    setStepIndex(0);
    setActive(true);
  }, []);

  const finish = useCallback(() => {
    setActive(false);
    void patchOnboardingMeta({ dashboard_tour_seen: true });
  }, []);

  const next = useCallback(() => {
    if (stepIndex >= lastIndex) finish();
    else setStepIndex(stepIndex + 1);
  }, [finish, lastIndex, stepIndex]);

  const back = useCallback(() => setStepIndex((index) => Math.max(0, index - 1)), []);

  const verifyNow = useCallback(() => {
    finish();
    router.push(VERIFY_HREF);
  }, [finish, router]);

  // Opens by itself once, for a person who has finished the first steps and has not seen it.
  useEffect(() => {
    if (autoTried.current || active || !user) return;
    if (window.innerWidth < MIN_TOUR_WIDTH) return;
    const seen = readOnboardingMeta(user).dashboard_tour_seen;
    if (!(onboardingStep === "done" || knownOnboarded) || seen) return;
    autoTried.current = true;
    const timer = window.setTimeout(start, AUTO_START_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [user, onboardingStep, knownOnboarded, active, start]);

  useEffect(() => {
    const onStart = () => {
      if (window.innerWidth >= MIN_TOUR_WIDTH) start();
    };
    window.addEventListener(START_TOUR_EVENT, onStart);
    return () => window.removeEventListener(START_TOUR_EVENT, onStart);
  }, [start]);

  // A collapsed sidebar shows icons only. The tour points at names, so it opens the sidebar.
  useEffect(() => {
    if (active && sidebarCollapsed) onExpandSidebar();
  }, [active, sidebarCollapsed, onExpandSidebar]);

  useEffect(() => {
    if (!active) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        finish();
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        next();
      } else if (event.key === "ArrowLeft") {
        event.preventDefault();
        back();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, finish, next, back]);

  useEffect(() => {
    if (!active || !step) return;
    const measure = () => {
      setRect(measureTargets(step.targets));
      const zoom = pageZoom();
      setViewport({ width: window.innerWidth / zoom, height: window.innerHeight / zoom });
    };
    measure();
    // Once more a frame later: the sidebar may still be opening from its collapsed state.
    const frame = requestAnimationFrame(measure);
    window.addEventListener("resize", measure);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", measure);
    };
  }, [active, step, sidebarCollapsed]);

  useLayoutEffect(() => {
    if (cardRef.current) setCardHeight(cardRef.current.getBoundingClientRect().height / pageZoom());
  }, [step, rect, viewport.width]);

  // Each stop starts with the keyboard on its main button, so Enter moves on and a screen reader lands in the card.
  useEffect(() => {
    if (active) primaryRef.current?.focus({ preventScroll: true });
  }, [active, stepIndex]);

  if (!active || !step || viewport.width === 0) return null;

  // A stop whose targets are not on the page stands in the middle, like the opening card, instead of vanishing.
  const spot =
    rect === null
      ? null
      : {
          top: rect.top - SPOT_PAD,
          left: rect.left - SPOT_PAD,
          width: rect.right - rect.left + SPOT_PAD * 2,
          height: rect.bottom - rect.top + SPOT_PAD * 2,
        };

  let cardStyle: React.CSSProperties | undefined;
  let pointerTop = 0;
  if (spot !== null) {
    const middle = spot.top + spot.height / 2;
    const top = clamp(middle - cardHeight / 2, VIEWPORT_MARGIN, viewport.height - cardHeight - VIEWPORT_MARGIN);
    const left = clamp(spot.left + spot.width + CARD_GAP, VIEWPORT_MARGIN, viewport.width - CARD_WIDTH - VIEWPORT_MARGIN);
    cardStyle = { top, left, width: CARD_WIDTH };
    pointerTop = clamp(middle - top, POINTER_INSET, cardHeight - POINTER_INSET);
  }

  const Icon = step.icon ? ICONS[step.icon] : null;
  const stops = steps.length - 1;
  const ownerStopOpen = CHAIN_UI && isLast && ownerVerified !== true;

  return (
    <div className="tour-root" role="dialog" aria-modal="true" aria-labelledby="tour-title" aria-describedby="tour-body">
      {/* Keeps clicks off the page behind while the tour is open. */}
      <div className={spot === null ? "tour-veil is-dim" : "tour-veil"} />
      {spot !== null && <div className="tour-spot" style={spot} aria-hidden="true" />}

      <div
        ref={cardRef}
        className={spot === null ? "tour-card tour-card--center" : "tour-card"}
        style={cardStyle}
      >
        {spot !== null && <span className="tour-pointer" style={{ top: pointerTop }} aria-hidden="true" />}

        <div className="tour-card-top">
          {isWelcome ? (
            <span className="tour-mark">
              <Monogram size="sm" />
            </span>
          ) : (
            Icon && (
              <span className={`tour-ico tour-ico--${step.tone ?? "sun"}`} aria-hidden="true">
                <Icon size={18} strokeWidth={2} />
              </span>
            )
          )}
          {!isWelcome && (
            <span className="tour-count">
              {stepIndex} of {stops}
            </span>
          )}
          <button type="button" className="tour-close" onClick={finish} aria-label="Close the tour">
            <X size={16} strokeWidth={2} />
          </button>
        </div>

        {/* Keyed by stop, so the words of each stop come in with one short movement. */}
        <div className="tour-words" key={step.key}>
          <h2 id="tour-title">
            <span className="tour-serif">{step.title}</span>
            {step.subtitle && <span>{step.subtitle}</span>}
          </h2>
          <p id="tour-body">{step.body}</p>
        </div>

        <div className="tour-foot">
          {isWelcome ? (
            <span />
          ) : (
            <ol className="tour-steps" aria-hidden="true">
              {steps.slice(1).map((item, index) => (
                <li key={item.key} className={index < stepIndex ? "is-done" : undefined} />
              ))}
            </ol>
          )}
          <div className="tour-actions">
            {isWelcome ? (
              <button type="button" className="tour-btn tour-btn--quiet" onClick={finish}>
                Not now
              </button>
            ) : ownerStopOpen ? (
              <button type="button" className="tour-btn tour-btn--quiet" onClick={finish}>
                Later
              </button>
            ) : (
              <button type="button" className="tour-btn tour-btn--quiet" onClick={back}>
                Back
              </button>
            )}
            <button
              ref={primaryRef}
              type="button"
              className="tour-btn"
              onClick={ownerStopOpen ? verifyNow : next}
            >
              {isWelcome ? "Show me around" : ownerStopOpen ? "Verify now" : isLast ? "Done" : "Next"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
