import { useId } from 'react';

/**
 * The Playdeck mark: the letter p with its double standing behind it. The front letter is you, the one behind is
 * your persona, and the pair sits like two cards in a deck. `app/icon.svg` holds the same drawing on a dark tile.
 */
export function Mark({ size = 24, tone = 'ink' }: { size?: number; tone?: 'ink' | 'white' }) {
    // Both shapes are cut with masks, not painted over, so the counter of the p shows whatever is behind the mark.
    // Two marks on one page need their own mask ids.
    const id = useId();
    const front = `${id}-front`;
    const behind = `${id}-behind`;
    return (
        <svg className="mark" viewBox="0 0 64 64" width={size} height={size} aria-hidden="true">
            <mask id={front}>
                <rect x="8" y="14" width="12" height="46" rx="6" fill="#fff" />
                <circle cx="29" cy="31" r="17" fill="#fff" />
                <circle cx="29" cy="31" r="7" fill="#000" />
            </mask>
            {/* The double is hidden wherever the front letter stands, its counter included. The cut is a hair
                smaller than the letter, so the two edges overlap and no line of background shows between them. */}
            <mask id={behind}>
                <rect width="64" height="64" fill="#fff" />
                <rect x="8.6" y="14.6" width="10.8" height="44.8" rx="5.4" fill="#000" />
                <circle cx="29" cy="31" r="16.4" fill="#000" />
            </mask>
            <g fill="#b4ec5c" mask={`url(#${behind})`}>
                <rect x="18" y="6" width="12" height="34" rx="6" />
                <circle cx="39" cy="23" r="17" />
            </g>
            <rect width="64" height="64" fill={tone === 'ink' ? '#101114' : '#fff'} mask={`url(#${front})`} />
        </svg>
    );
}
