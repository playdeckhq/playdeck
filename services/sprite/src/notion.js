import { callConnector } from './gateway.js';
import { AbilityError } from './trouble.js';

// The version of Notion's API these calls were written for. Notion wants one named on every call.
const VERSION = '2022-06-28';
const FOUND = 6;
// Of the pages found, how many have their text read: each one is another call.
const READ = 3;
const BLOCKS = 60;
const PAGE_CHARS = 1500;
const TITLE_CHARS = 200;
// A Notion id is 32 hex digits, with or without its four dashes. An id goes into the next call's path, so anything
// else Notion's answer might hold in its place is not used.
const ID = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;
// A link to a page in Notion itself: https, then notion.so or www.notion.so.
const PAGE_LINK = /^https:\/\/(?:www\.)?notion\.so\//;
// A day as Notion writes the start of a time: four digits, two, two.
const DAY = /^\d{4}-\d{2}-\d{2}/;

const plain = (rich) => (Array.isArray(rich) ? rich.map((part) => (typeof part?.plain_text === 'string' ? part.plain_text : '')).join('') : '');

// A page keeps its name in whichever of its properties has the type "title".
function titleOf(page) {
  const title = Object.values(page?.properties ?? {}).find((property) => property?.type === 'title');
  return plain(title?.title).trim().slice(0, TITLE_CHARS) || 'Untitled';
}

// Paragraphs, headings, list items, to-dos, quotes and callouts all keep their words as rich_text under the block's
// own type. Blocks without words (pictures, dividers, tables) are passed over.
function textOf(blocks) {
  return blocks.map((block) => plain(block?.[block?.type]?.rich_text).trim()).filter(Boolean).join('\n').slice(0, PAGE_CHARS);
}

// Notion through the gateway's own Notion connector. It reaches only the pages the owner shared with the connection
// in Notion, and nothing here writes to them.
export class Notion {
  constructor({ connector, call = callConnector }) {
    Object.assign(this, { connector, call });
  }

  async #ask(path, init = {}) {
    const connector = await this.connector();
    if (!connector) throw new AbilityError('Notion is not connected');
    const response = await this.call(connector, path, { ...init, headers: { 'Notion-Version': VERSION } });
    return response.json();
  }

  // Pages with the words in their title or text, as Notion ranks them, the first few with their text.
  async find(query) {
    const found = await this.#ask('/v1/search', { method: 'POST', body: { query, page_size: FOUND, filter: { property: 'object', value: 'page' } } });
    const pages = (Array.isArray(found?.results) ? found.results : [])
      .filter((page) => page?.object === 'page' && ID.test(String(page.id ?? '')))
      .map((page) => ({ id: page.id, title: titleOf(page), link: PAGE_LINK.test(String(page.url ?? '')) ? page.url : '', edited: DAY.exec(String(page.last_edited_time ?? ''))?.[0] ?? '', text: '' }));
    for (const page of pages.slice(0, READ)) {
      const children = await this.#ask(`/v1/blocks/${page.id}/children?page_size=${BLOCKS}`);
      page.text = textOf(Array.isArray(children?.results) ? children.results : []);
    }
    return pages;
  }
}

// What a search shows the model. A page's name and words were written by whoever wrote the page, and its link
// carries the name too, so all three sit inside the fence as something to read.
export function listed(pages) {
  if (!pages.length) return 'nothing found';
  return pages.map((page) => `Page${page.edited ? `, edited ${page.edited}` : ''}:\n<message>\n${[page.title, page.link, page.text].filter(Boolean).join('\n').replaceAll('<', '‹')}\n</message>`).join('\n');
}
