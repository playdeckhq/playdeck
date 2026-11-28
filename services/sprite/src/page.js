import { lookup as dnsLookup } from 'node:dns';
import { get } from 'node:https';
import { BlockList, isIP } from 'node:net';

const AGENT = 'playdeck-replica';
const TIMEOUT_MS = 10_000;
const MAX_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 3;

export class PageError extends Error {}

// Addresses that are not the public internet. A link, or a page that redirects, must not reach what only this machine
// can reach.
const PRIVATE = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]]) PRIVATE.addSubnet(net, bits, 'ipv4');
// Public IPv6 is 2000::/3. Inside it, 2002::/16 and 2001::/32 carry an IPv4 address that could be a private one.
const PUBLIC6 = new BlockList();
PUBLIC6.addSubnet('2000::', 3, 'ipv6');
const CARRIES4 = new BlockList();
CARRIES4.addSubnet('2002::', 16, 'ipv6');
CARRIES4.addSubnet('2001::', 32, 'ipv6');

export function isPublic(address) {
  if (isIP(address) === 4) return !PRIVATE.check(address, 'ipv4');
  return isIP(address) === 6 && PUBLIC6.check(address, 'ipv6') && !CARRIES4.check(address, 'ipv6');
}

// Asked by the connection itself, so the address checked is the address used.
export function publicLookup(host, options, done) {
  dnsLookup(host, { ...options, all: true }, (error, found) => {
    if (error) return done(error);
    const bad = found.find(({ address }) => !isPublic(address));
    if (bad || !found.length) return done(new PageError('that address is not on the public internet'));
    return options.all ? done(null, found) : done(null, found[0].address, found[0].family);
  });
}

export function pageUrl(value) {
  const text = String(value ?? '').trim();
  let url;
  try {
    // "alex.dev" and "https://alex.dev" are both what people type; any other scheme is kept as it is and refused below.
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`);
  } catch (error) {
    throw new PageError('that is not a web address', { cause: error });
  }
  if (url.protocol === 'http:') url.protocol = 'https:';
  // An address given as a number is connected to without a lookup, so the check above would never run.
  if (url.protocol !== 'https:' || url.port || url.username || url.password || isIP(url.hostname.replace(/^\[|\]$/g, '')) || !url.hostname.includes('.')) throw new PageError('only plain https addresses');
  url.hash = '';
  return url;
}

function once(url) {
  return new Promise((resolve, reject) => {
    const request = get(url, { lookup: publicLookup, timeout: TIMEOUT_MS, signal: AbortSignal.timeout(TIMEOUT_MS * 2), headers: { 'User-Agent': AGENT, Accept: 'text/html,text/plain' } }, (response) => {
      const parts = [];
      let size = 0;
      response.on('data', (part) => {
        size += part.length;
        if (size > MAX_BYTES) request.destroy(new PageError('that page is too big'));
        else parts.push(part);
      });
      response.on('end', () => resolve({ status: response.statusCode, location: response.headers.location, type: response.headers['content-type'] ?? '', body: Buffer.concat(parts).toString('utf8') }));
      response.on('error', reject);
    });
    request.on('timeout', () => request.destroy(new PageError('that page took too long')));
    request.on('error', reject);
  });
}

async function follow(start, fetchOnce) {
  let url = start;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const answer = await fetchOnce(url);
    if (![301, 302, 303, 307, 308].includes(answer.status) || !answer.location) return { ...answer, url };
    const next = pageUrl(new URL(answer.location, url).href);
    if (next.origin !== url.origin && !(await allowed(next, fetchOnce))) throw new PageError('that site asks not to be read by programs');
    url = next;
  }
  throw new PageError('that page redirects too often');
}

// In a rule * stands for anything and a closing $ for the end of the path. Each piece between stars is looked for once,
// so a rule made of stars costs no more than any other.
function robotsFits(rule, path) {
  const atEnd = rule.endsWith('$');
  const [first, ...rest] = (atEnd ? rule.slice(0, -1) : rule).split('*');
  if (!path.startsWith(first)) return false;
  let at = first.length;
  for (const [index, piece] of rest.entries()) {
    if (atEnd && index === rest.length - 1) return path.length - piece.length >= at && path.endsWith(piece);
    const found = path.indexOf(piece, at);
    if (found < 0) return false;
    at = found + piece.length;
  }
  return !atEnd || at === path.length;
}

// RFC 9309: the group for this program, else the group for everyone; the longest rule that fits decides, and Allow
// wins a tie. A site without the file allows reading.
export function robotsAllow(text, path, agent = AGENT) {
  const groups = [];
  let naming = false;
  for (const raw of text.split(/\r?\n/)) {
    // field: value, up to a comment
    const [, field, value] = /^\s*([a-z-]+)\s*:\s*([^#]*)/i.exec(raw) ?? [];
    if (!field) continue;
    const name = field.toLowerCase();
    if (name === 'user-agent') {
      if (!naming) groups.push({ agents: [], rules: [] });
      groups.at(-1).agents.push(value.trim().toLowerCase());
      naming = true;
    } else {
      naming = false;
      if ((name === 'allow' || name === 'disallow') && value.trim()) groups.at(-1)?.rules.push({ allow: name === 'allow', path: value.trim() });
    }
  }
  const own = groups.filter((g) => g.agents.includes(agent));
  const rules = (own.length ? own : groups.filter((g) => g.agents.includes('*'))).flatMap((g) => g.rules);
  const fits = (rule) => robotsFits(rule.path, path);
  const best = rules.filter(fits).sort((a, b) => b.path.length - a.path.length || Number(b.allow) - Number(a.allow))[0];
  return best ? best.allow : true;
}

async function allowed(url, fetchOnce) {
  const answer = await fetchOnce(new URL('/robots.txt', url));
  // 4xx means there is no such file. A server that fails has not said yes.
  if (answer.status >= 500) return false;
  return answer.status !== 200 || robotsAllow(answer.body, url.pathname + url.search);
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', hellip: '…' };

// Elements whose content nobody reads, and ones that end a line.
const UNREAD = new Set(['script', 'style', 'noscript', 'svg', 'template']);
const BLOCKS = new Set(['p', 'div', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'br', 'tr', 'section', 'article', 'header', 'footer', 'ul', 'ol', 'title']);

// One pass over the page, so a page made to be slow to read is not.
export function textOf(html) {
  let words = '';
  let at = 0;
  const past = (mark, start) => {
    const found = html.indexOf(mark, start);
    return found < 0 ? html.length : found + mark.length;
  };
  while (at < html.length) {
    const open = html.indexOf('<', at);
    words += html.slice(at, open < 0 ? html.length : open);
    if (open < 0) break;
    // The name of a tag that opens or closes here
    const [, closing, tag] = /^<(\/?)([a-z][a-z0-9]*)/i.exec(html.slice(open, open + 20)) ?? [];
    const name = tag?.toLowerCase();
    if (html.startsWith('<!--', open)) at = past('-->', open);
    else if (!name && html[open + 1] !== '!') {
      words += '<';
      at = open + 1;
    } else if (UNREAD.has(name) && !closing) {
      const end = new RegExp(`</${name}`, 'gi');
      end.lastIndex = open;
      const found = end.exec(html);
      at = found ? past('>', found.index) : html.length;
    } else {
      words += BLOCKS.has(name) ? '\n' : ' ';
      at = past('>', open);
    }
  }
  return words
    // Named and numbered character references
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, code) => {
      if (code[0] !== '#') return ENTITIES[code.toLowerCase()] ?? whole;
      const point = /^#x/i.test(code) ? parseInt(code.slice(2), 16) : parseInt(code.slice(1), 10);
      return point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : ' ';
    })
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n[ \n]*/g, '\n')
    .trim();
}

// The words of one public page, read the way its site allows.
export async function readPage(value, { fetchOnce = once } = {}) {
  const url = pageUrl(value);
  let answer;
  try {
    if (!(await allowed(url, fetchOnce))) throw new PageError('that site asks not to be read by programs');
    answer = await follow(url, fetchOnce);
  } catch (error) {
    if (error instanceof PageError) throw error;
    throw new PageError(error.cause instanceof PageError ? error.cause.message : 'that page could not be reached', { cause: error });
  }
  if (answer.status !== 200) throw new PageError(`that page answered ${answer.status}`);
  if (!/^text\/(html|plain)\b/i.test(answer.type)) throw new PageError('that is not a page of text');
  return { url: answer.url.href, text: /html/i.test(answer.type) ? textOf(answer.body) : answer.body.trim() };
}
