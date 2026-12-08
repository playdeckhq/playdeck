// Line glyphs for the card's small controls. The app's icon set is duotone and fills its shapes, which at 14px
// reads as a blot on a round button; these are drawn as single strokes so they stay sharp that small.

interface GlyphProps {
  size?: number;
}

function Glyph({ size = 16, d }: GlyphProps & { d: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d={d} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export const MinusGlyph = (props: GlyphProps) => <Glyph {...props} d="M6 12h12" />;
export const PlusGlyph = (props: GlyphProps) => <Glyph {...props} d="M12 6v12M6 12h12" />;
export const CloseGlyph = (props: GlyphProps) => <Glyph {...props} d="M7 7l10 10M17 7 7 17" />;
export const BackGlyph = (props: GlyphProps) => <Glyph {...props} d="m14.5 6-6 6 6 6" />;
export const NextGlyph = (props: GlyphProps) => <Glyph {...props} d="m9.5 6 6 6-6 6" />;
export const ReturnGlyph = (props: GlyphProps) => <Glyph {...props} d="M19 5v6a3 3 0 0 1-3 3H6m0 0 4-4m-4 4 4 4" />;

export function VideoGlyph({ size = 18 }: GlyphProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="3" y="6.5" width="12.5" height="11" rx="2.5" fill="currentColor" />
      <path d="m16.5 10.6 3.6-2.4c.6-.4 1.4 0 1.4.8v6c0 .8-.8 1.2-1.4.8l-3.6-2.4z" fill="currentColor" />
    </svg>
  );
}
