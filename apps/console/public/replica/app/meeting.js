import { act, by, load, store, whyWords } from './store.js';
import { at, button, call, doing, h, icon, logo, toast } from './ui.js';

const MINUTE = 60_000;
// As many days of the week ahead as fit beside a name.
const DAYS_SHOWN = 5;

// Times are said on the owner's own clock, wherever the page is opened.
const said = (zone, options) => new Intl.DateTimeFormat('en-GB', { timeZone: zone, ...options });
const dayOf = (iso, zone) => said(zone, { weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(iso)).replace(',', '');
// Over a column of the week: "Tue 1". The month is said once, in the time both have.
const shortDay = (iso, zone) => said(zone, { weekday: 'short', day: 'numeric' }).format(new Date(iso)).replace(',', '');
const clockOf = (iso, zone) => said(zone, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso));

// "Thu 3 Dec, 11:30 to 11:40"
export function spanIn(start, minutes, zone) {
  const end = new Date(new Date(start).getTime() + minutes * MINUTE).toISOString();
  return `${dayOf(start, zone)}, ${clockOf(start, zone)} to ${clockOf(end, zone)}`;
}
export const spanOf = (start, minutes) => spanIn(start, minutes, store.state.settings.timeZone);

// One owner's week: the times that were offered, day by day, with theirs lit and the one both have marked.
function week({ face, name, note, offered, lit, start }) {
  const zone = store.state.settings.timeZone;
  const days = new Map();
  for (const time of offered) days.set(shortDay(time, zone), [...(days.get(shortDay(time, zone)) ?? []), time]);
  return h('div', { class: 'meet-row' },
    h('div', { class: 'meet-who' }, face, h('div', {}, h('b', {}, name), h('small', {}, note))),
    h('div', { class: 'meet-days' }, ...[...days].slice(0, DAYS_SHOWN).map(([day, times]) => h('div', { class: 'meet-day' }, h('small', {}, day),
      h('div', { class: 'meet-slots' }, ...times.map((time) => h('i', { class: `slot ${time === start ? 'slot-both' : lit.has(time) ? 'slot-on' : ''}`, title: `${clockOf(time, zone)}${time === start ? ', the time both have' : lit.has(time) ? ', free' : ', not free'}` })))))));
}

// The line for a meeting in a list of what waits. With no `with`, the other replica came to this one's door.
export const meetingRow = (r) => [h('b', {}, `Meeting with ${r.params.name}`), h('small', {}, r.params.with ? 'Two replicas agreed a time' : 'Their replica asks for this time')];

// A time two replicas agreed, or one another replica asks for, waiting for the owner's yes.
export function meetingCard(r) {
  const { owner, settings } = store.state;
  const { name, start, minutes, offered, yes, with: to } = r.params;
  const isExample = typeof to === 'string' && !to.startsWith('https://');
  const approve = doing(async () => {
    const { state: outcome, why } = await call('/owner/approve', { id: r.id });
    await load();
    store.changed();
    if (outcome !== 'done') toast(`It did not work: ${why}`, true);
    else toast('Done');
  });
  const theirs = isExample ? h('img', { src: `/replica/app/people/${to}.svg`, width: 40, height: 40, alt: '' }) : h('span', { class: 'app-face' }, icon('globe', 17));
  return h('article', { class: 'held meet' },
    h('header', {}, h('span', { class: 'app-face' }, logo('calendar', 18)), h('div', {}, h('b', {}, `Meeting with ${name}`), h('small', {}, `${r.words.charAt(0).toUpperCase()}${r.words.slice(1)}, ${minutes} minutes`)), h('span', { class: 'chip chip-amber' }, 'Waits for you')),
    h('div', { class: 'meet-week' },
      week({ face: h('img', { src: '/replica/app/face.svg', width: 40, height: 40, alt: '' }), name: owner.name, note: to ? 'Your replica offered these' : 'Your replica checked this', offered, lit: new Set(offered), start }),
      week({ face: theirs, name, note: to ? 'Their replica said yes to these' : 'Their replica asked for this', offered, lit: new Set(yes), start })),
    h('div', { class: 'meet-when' }, h('b', { class: 'meet-time' }, icon('calendar-check', 17), spanOf(start, minutes)),
      h('span', { class: 'meet-yes' }, icon('check', 15), r.about ?? `${name}'s replica said yes to this time`)),
    h('footer', {}, button(settings.calendarAccount ? 'Put it in my calendar' : 'Set the meeting', { look: 'main', mark: 'check', onclick: approve }),
      button('Decline', { onclick: doing(() => act('/owner/decline', { id: r.id }, 'Declined')) })),
    h('p', { class: 'held-why' }, icon('shield-check', 14), `${by(r.actor)}, ${at(r.at)}. Asked because ${whyWords(r.why)}`));
}
