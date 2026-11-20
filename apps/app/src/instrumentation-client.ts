import * as Sentry from "@sentry/nextjs";
import { NO_PERSONAL_DATA } from "@/lib/error-reports";

const dsn = process.env.NEXT_PUBLIC_SENTRY_DSN;

// Error reports and session replays go to Sentry only when the build carries a DSN. Nothing a person writes or
// sees is sent: replays mask every text, input and image, and no user details are attached.
if (dsn) {
  Sentry.init({
    dsn,
    dataCollection: NO_PERSONAL_DATA,
    // One page load in ten is timed, enough to see slow screens without spending the plan on every visit.
    tracesSampleRate: 0.1,
    // A quarter of visits are replayed, to see where people stop (sign-in, first steps, connecting apps), and
    // every visit that hits an error.
    replaysSessionSampleRate: 0.25,
    replaysOnErrorSampleRate: 1.0,
    integrations: [Sentry.replayIntegration({ maskAllText: true, maskAllInputs: true, blockAllMedia: true })],
    beforeSend(event) {
      delete event.user;
      return event;
    },
  });
}

export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
