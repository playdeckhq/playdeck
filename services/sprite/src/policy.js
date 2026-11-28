export const EFFECTS = ['allow', 'ask', 'deny'];
const STRICTNESS = { allow: 0, ask: 1, deny: 2 };
// An action ("mail.send") or a family of actions ("mail.*", "*"): lower-case words joined by dots.
const PATTERN = /^(?:\*|[a-z_]+(?:\.[a-z_]+)*(?:\.\*)?)$/;

function matches(pattern, action) {
  return pattern === '*' || pattern === action || (pattern.endsWith('.*') && action.startsWith(pattern.slice(0, -1)));
}

export function checkRule(rule) {
  if (!PATTERN.test(rule.action ?? '')) throw new Error(`not an action pattern: ${rule.action}`);
  if (!EFFECTS.includes(rule.effect)) throw new Error(`not an effect: ${rule.effect}`);
  if (rule.perDay !== undefined && (!Number.isInteger(rule.perDay) || rule.perDay < 1)) throw new Error('perDay must be a whole number above 0');
  if (rule.actor !== undefined && (typeof rule.actor !== 'string' || !rule.actor)) throw new Error('actor must be a name');
  return rule;
}

// A rule naming an actor beats one that does not, then the longer pattern wins, then the stricter effect. With no rule
// at all the owner is asked: a new ability is never usable before the owner has seen it once.
export function decide(rules, { action, actor, usedToday = 0 }) {
  const [rule] = rules
    .filter((r) => matches(r.action, action) && (r.actor === undefined || r.actor === actor))
    .sort((a, b) => (b.actor !== undefined) - (a.actor !== undefined)
      || b.action.length - a.action.length || STRICTNESS[b.effect] - STRICTNESS[a.effect]);
  if (!rule) return { effect: 'ask', why: 'no rule covers this' };
  if (rule.effect === 'allow' && rule.perDay !== undefined && usedToday >= rule.perDay) {
    return { effect: 'ask', why: `over the limit of ${rule.perDay} a day` };
  }
  return { effect: rule.effect, why: `rule for ${rule.action}${rule.actor ? ` by ${rule.actor}` : ''}` };
}
