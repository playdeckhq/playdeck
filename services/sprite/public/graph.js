import { choiceOf, toYou } from './store.js';
import { svg } from './ui.js';

// What is known, drawn from you outwards: you, then how something is tied to you, then the thing itself. The places are
// worked out, not searched for, so names never lie over each other and the drawing stays put between two looks.
const LARGE = { width: 1000, pillAt: 172, leafAt: 292, words: 31 };
// Beside a talk there is less room, and the same drawing made smaller could not be read.
const SMALL = { width: 740, pillAt: 138, leafAt: 224, words: 20 };
const ROW = 27;
const GAP = 16;
const EDGE = 26;
const PILL_H = 26;
const HUES = 6;
// About what a letter of the face at 12.5px needs.
const LETTER = 6.6;

const cut = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const text = (attrs, words) => {
  const el = svg('text', attrs);
  el.textContent = words;
  return el;
};

function branchesOf(facts) {
  const found = new Map();
  for (const fact of facts) {
    if (choiceOf(fact.relation)) continue;
    const isYours = fact.subject.toLowerCase() === 'owner';
    const label = isYours ? (fact.relation === 'when writing' ? 'when you write' : toYou(fact.relation)) : fact.subject;
    const id = `${isYours}${label.toLowerCase()}`;
    if (!found.has(id)) found.set(id, { label, isYours, leaves: [] });
    found.get(id).leaves.push({ words: isYours ? fact.object : `${fact.relation} ${fact.object}`, name: fact.object.toLowerCase(), fact });
  }
  return [...found.values()].sort((a, b) => b.leaves.length - a.leaves.length);
}

// Heaviest first, each on the side that has less on it so far.
function sides(branches, perBranch) {
  const out = [{ list: [], tall: 0 }, { list: [], tall: 0 }];
  for (const branch of branches) {
    const shown = branch.leaves.slice(0, perBranch);
    const more = branch.leaves.length - shown.length;
    const tall = Math.max(1, shown.length + (more ? 1 : 0)) * ROW;
    const side = out[0].tall <= out[1].tall ? out[0] : out[1];
    side.list.push({ ...branch, shown, more, tall });
    side.tall += tall + GAP;
  }
  return out;
}

export function drawGraph(facts, { perBranch = 7, most = 40, isSmall = false, onPick = () => {} } = {}) {
  const { width, pillAt: pillFrom, leafAt: leafFrom, words: longest } = isSmall ? SMALL : LARGE;
  const centre = width / 2;
  const branches = branchesOf(facts).slice(0, most);
  const [right, left] = sides(branches, perBranch);
  const height = Math.max(right.tall, left.tall, 190) - GAP + EDGE * 2;
  const mid = height / 2;
  const root = svg('svg', { viewBox: `0 0 ${width} ${height}`, class: `map${isSmall ? ' map-small' : ''}`, role: 'img', 'aria-label': `${branches.reduce((n, b) => n + b.leaves.length, 0)} facts` });
  const lines = svg('g');
  const marks = svg('g');
  const pillAt = new Map();
  const leafAt = [];
  let hue = 0;
  for (const [way, side] of [[1, right], [-1, left]]) {
    let y = mid - (side.tall - GAP) / 2;
    for (const branch of side.list) {
      const tone = `hue-${hue % HUES}`;
      hue += 1;
      const label = cut(branch.label, isSmall ? 18 : 20);
      const wide = label.length * LETTER + 24;
      const px = centre + way * pillFrom;
      const py = y + branch.tall / 2;
      pillAt.set(branch.isYours ? '' : branch.label.toLowerCase(), { x: px, y: py });
      const from = centre + way * 34;
      const near = px - way * (wide / 2);
      const far = px + way * (wide / 2);
      lines.append(svg('path', { class: `map-line map-stem ${tone}`, d: `M${from} ${mid} C${centre + way * 80} ${mid} ${near - way * 34} ${py} ${near} ${py}` }));
      const pill = svg('g', { class: `map-pill ${tone}${branch.isYours ? '' : ' map-other'}` }, svg('rect', { x: px - wide / 2, y: py - PILL_H / 2, width: wide, height: PILL_H, rx: PILL_H / 2 }), text({ x: px, y: py + 4.3, 'text-anchor': 'middle' }, label));
      pill.append(tip(branch.label));
      marks.append(pill);
      const rows = [...branch.shown, ...(branch.more ? [{ words: `and ${branch.more} more`, isMore: true }] : [])];
      rows.forEach((leaf, i) => {
        const ly = y + ROW * (i + 0.5);
        const lx = centre + way * leafFrom;
        lines.append(svg('path', { class: `map-line ${tone}`, d: `M${far} ${py} C${far + way * 26} ${py} ${lx - way * 26} ${ly} ${lx} ${ly}` }));
        const mark = svg('g', { class: `map-leaf ${tone}${leaf.isMore ? ' map-more' : ''}` }, svg('circle', { cx: lx, cy: ly, r: leaf.isMore ? 2.5 : 4 }), text({ x: lx + way * 11, y: ly + 4.3, 'text-anchor': way > 0 ? 'start' : 'end' }, cut(leaf.words, longest)));
        if (leaf.fact) {
          mark.append(tip(leaf.words));
          mark.addEventListener('click', () => onPick(leaf.fact));
          leafAt.push({ name: leaf.name, x: lx, y: ly, way });
        }
        marks.append(mark);
      });
      y += branch.tall + GAP;
    }
  }
  // The same thing named in two places is one thing.
  for (const leaf of leafAt) {
    const pill = pillAt.get(leaf.name);
    if (pill) lines.append(svg('path', { class: 'map-same', d: `M${leaf.x} ${leaf.y} Q${centre} ${mid} ${pill.x} ${pill.y}` }));
  }
  root.append(lines, marks, svg('circle', { class: 'map-you', cx: centre, cy: mid, r: 34 }), text({ class: 'map-you-name', x: centre, y: mid + 5, 'text-anchor': 'middle' }, 'You'));
  return root;
}

function tip(words) {
  const title = svg('title');
  title.textContent = words;
  return title;
}
