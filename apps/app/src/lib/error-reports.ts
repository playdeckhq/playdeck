import type { BrowserOptions } from "@sentry/nextjs";

/**
 * What the error reports may carry. Sentry collects all of these by default; here every kind of content is off,
 * so a report says what failed and where, and never what a person wrote, holds or is.
 */
export const NO_PERSONAL_DATA: NonNullable<BrowserOptions["dataCollection"]> = {
  userInfo: false,
  cookies: false,
  httpHeaders: false,
  httpBodies: [],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
};
