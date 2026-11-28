// Names the owner wants left out: not read in, not learned, not recalled, and never sent without their yes. A name counts
// inside longer ones too ("acme" in "@acmehq"), because names travel as handles and domains.
export function has(names, ...texts) {
  const said = texts.map((text) => String(text ?? '').toLowerCase());
  return names.some((name) => said.some((text) => text.includes(name.toLowerCase())));
}

export const factHas = (names, { subject, relation, object }) => has(names, subject, relation, object);
