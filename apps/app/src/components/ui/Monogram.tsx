import { useId, type HTMLAttributes } from "react";

type Size = "lg" | "md" | "sm" | "xs";

interface MonogramProps extends HTMLAttributes<HTMLSpanElement> {
  size?: Size;
}

const SIZE_PX: Record<Size, number> = {
  lg: 40,
  md: 28,
  sm: 22,
  xs: 16,
};

/** The Playdeck mark, the same drawing as on the website: an ink "p" with its green double behind it. */
export function Monogram({
  size = "md",
  className = "",
  style,
  ...rest
}: MonogramProps) {
  const px = SIZE_PX[size];
  // Both shapes are cut with masks, not painted over, so the counter of the p shows whatever is behind the mark.
  // Two marks on one page need their own mask ids.
  const id = useId();
  const front = `${id}-front`;
  const behind = `${id}-behind`;

  return (
    <span
      aria-hidden="true"
      className={`monogram monogram-${size} ${className}`.trim()}
      style={{ width: px, height: px, minWidth: px, minHeight: px, ...style }}
      {...rest}
    >
      <svg viewBox="0 0 64 64" width={px} height={px}>
        <mask id={front}>
          <rect x="8" y="14" width="12" height="46" rx="6" fill="#fff" />
          <circle cx="29" cy="31" r="17" fill="#fff" />
          <circle cx="29" cy="31" r="7" fill="#000" />
        </mask>
        {/* The double is hidden wherever the front letter stands. The cut is a hair smaller than the letter, so
            the two edges overlap and no line of background shows between them. */}
        <mask id={behind}>
          <rect width="64" height="64" fill="#fff" />
          <rect x="8.6" y="14.6" width="10.8" height="44.8" rx="5.4" fill="#000" />
          <circle cx="29" cy="31" r="16.4" fill="#000" />
        </mask>
        <g fill="#b4ec5c" mask={`url(#${behind})`}>
          <rect x="18" y="6" width="12" height="34" rx="6" />
          <circle cx="39" cy="23" r="17" />
        </g>
        <rect width="64" height="64" fill="currentColor" mask={`url(#${front})`} />
      </svg>
    </span>
  );
}
