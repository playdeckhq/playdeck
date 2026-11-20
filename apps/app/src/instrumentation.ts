import * as Sentry from "@sentry/nextjs";
import { NO_PERSONAL_DATA } from "@/lib/error-reports";

export function register() {
  const dsn = process.env.NEXT_PUBLIC_SENTRY_DSN;
  if (!dsn || process.env.NEXT_RUNTIME !== "nodejs") return;
  Sentry.init({ dsn, dataCollection: NO_PERSONAL_DATA, tracesSampleRate: 0.1 });
}

export const onRequestError = Sentry.captureRequestError;
