import { callConnector } from './gateway.js';
import { AbilityError } from './trouble.js';

const TOOL_MS = 30_000;
const FOUND = 8;
const NAME_CHARS = 200;
// Google's names for its own kinds of file, in plain words. Any other kind is shown without one.
const KINDS = {
  'application/vnd.google-apps.document': 'Google Doc',
  'application/vnd.google-apps.spreadsheet': 'Google Sheet',
  'application/vnd.google-apps.presentation': 'Google Slides',
  'application/vnd.google-apps.folder': 'folder',
  'application/pdf': 'PDF',
};
// A link to a file in Drive or in Google's editors: https, then docs.google.com or drive.google.com.
const FILE_LINK = /^https:\/\/(?:docs|drive)\.google\.com\//;
// A day as Google writes the start of a time: four digits, two, two.
const DAY = /^\d{4}-\d{2}-\d{2}/;

const words = (value, max) => String(value ?? '').trim().slice(0, max);

// The owner's words as a text in Drive's search language. A text ends at a single quote there, so a quote or a
// backslash in the words is escaped: left as it is, the words could add terms of their own to the search.
const quoted = (text) => `'${text.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;

function readFile(file) {
  return {
    name: words(file?.name, NAME_CHARS),
    kind: KINDS[file?.mimeType] ?? '',
    edited: DAY.exec(String(file?.modifiedTime ?? ''))?.[0] ?? '',
    link: FILE_LINK.test(String(file?.webViewLink ?? '')) ? file.webViewLink : '',
  };
}

// Google Drive through Composio, like the mail and the calendar. One thing is done here: finding files by their name
// or the words in them. No file is opened, changed, shared or removed.
export class Drive {
  constructor({ connector, account, call = callConnector }) {
    Object.assign(this, { connector, account, call });
  }

  async #tool(slug, args) {
    const connector = await this.connector();
    const account = this.account();
    if (!connector || !account) throw new AbilityError('Google Drive is not connected');
    const response = await this.call(connector, `/api/v3.1/tools/execute/${slug}`, { method: 'POST', body: { connected_account_id: account, arguments: args }, timeoutMs: TOOL_MS });
    const answer = await response.json();
    // A refusal comes with status 200, so the answer has to be read.
    if (answer?.successful !== true) throw new AbilityError(`Google Drive did not do it: ${words(answer?.error, 200) || 'no reason given'}`);
    return answer.data ?? {};
  }

  // Files with the words in their name or text, those in the bin left out. An answer without a list is refused,
  // never read as "nothing there": the owner would be told a file does not exist when it was only not seen.
  async find(query) {
    const text = quoted(query);
    const data = await this.#tool('GOOGLEDRIVE_FIND_FILE', { q: `(name contains ${text} or fullText contains ${text}) and trashed = false`, pageSize: FOUND });
    const files = data.files ?? data.response_data?.files;
    if (!Array.isArray(files)) throw new AbilityError('Google Drive did not give a list of files');
    return files.slice(0, FOUND).map(readFile).filter((file) => file.name);
  }
}

// What a search shows the model. A file's name is whatever its writer called it, and the link carries the name too,
// so both sit inside the fence as something to read.
export function listed(files) {
  if (!files.length) return 'nothing found';
  return files.map((file) => `${file.kind || 'File'}${file.edited ? `, edited ${file.edited}` : ''}:\n<message>\n${`${file.name}\n${file.link}`.trim().replaceAll('<', '‹')}\n</message>`).join('\n');
}
