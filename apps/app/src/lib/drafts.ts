/**
 * Drafts the persona wrote in the owner's name and waits to send. The owner may change their words before
 * approving; the server refuses an edit to anything else (who it goes to, which conversation), so only these
 * fields are ever editable. Kept in step with DRAFT_FIELDS in services/api/agent/persona_voice.py.
 */

export interface DraftField {
  key: string;
  label: string;
  /** A one-line field (a subject) rather than a block of text. */
  short?: boolean;
}

const MAIL: readonly DraftField[] = [
  { key: "subject", label: "Subject", short: true },
  { key: "body", label: "Message" },
];
const POST: readonly DraftField[] = [{ key: "text", label: "Post" }];
const MESSAGE: readonly DraftField[] = [{ key: "text", label: "Message" }];

const DRAFT_FIELDS: Record<string, readonly DraftField[]> = {
  send_gmail_email: MAIL,
  post_tweet: POST,
  post_to_linkedin: POST,
  send_linkedin_dm: MESSAGE,
  send_twitter_dm: MESSAGE,
};

export type DraftValues = Record<string, string>;

export function draftFieldsFor(toolName: string): readonly DraftField[] | null {
  return DRAFT_FIELDS[toolName] ?? null;
}

export function draftValues(fields: readonly DraftField[], args: Record<string, unknown> | undefined): DraftValues {
  const values: DraftValues = {};
  for (const field of fields) {
    const value = args?.[field.key];
    values[field.key] = typeof value === "string" ? value : "";
  }
  return values;
}

/** The fields the owner changed, or null when the draft goes out as written. */
export function changedFields(drafted: DraftValues, edited: DraftValues): DraftValues | null {
  const changed: DraftValues = {};
  for (const [key, value] of Object.entries(edited)) {
    if (value !== drafted[key]) changed[key] = value;
  }
  return Object.keys(changed).length > 0 ? changed : null;
}

/** The message itself (the last field) must keep some words; the server refuses an empty one too. */
export function isSendable(fields: readonly DraftField[], values: DraftValues): boolean {
  const message = fields[fields.length - 1];
  return Boolean(message && values[message.key]?.trim());
}
