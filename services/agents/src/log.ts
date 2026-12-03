/**
 * One-line JSON logs. Never pass a key, a request body or a whole user id: user ids go through `shortId`.
 */

type Field = string | number | boolean | null;

/** The first 8 characters of a user id: enough to find a row by hand, not enough to act as that user. */
export function shortId(userId: string): string {
  return userId.slice(0, 8);
}

export function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : `non-error thrown (${typeof error})`;
}

export function logInfo(event: string, fields: Readonly<Record<string, Field>> = {}): void {
  console.log(JSON.stringify({ event, ...fields }));
}

export function logWarning(event: string, fields: Readonly<Record<string, Field>> = {}): void {
  console.warn(JSON.stringify({ event, ...fields }));
}

export function logError(event: string, error: unknown, fields: Readonly<Record<string, Field>> = {}): void {
  console.error(JSON.stringify({ event, error: describeError(error), ...fields }));
}
