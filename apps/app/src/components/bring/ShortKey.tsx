/** Characters kept from each end of a key or an account where it only has to be recognised. */
const SHORT_HEAD = 6;
const SHORT_TAIL = 4;

/** A key or an account cut to its two ends. The whole of it shows on hover. */
export function ShortKey({ value }: { value: string }) {
  const short = value.length > SHORT_HEAD + SHORT_TAIL + 1 ? `${value.slice(0, SHORT_HEAD)}…${value.slice(-SHORT_TAIL)}` : value;
  return <code title={value}>{short}</code>;
}
