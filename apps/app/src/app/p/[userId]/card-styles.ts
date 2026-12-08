/**
 * The looks an owner can pick for their public card. Each is a painting in the sign-in page's style (public/card-styles)
 * and the colours taken from it: the button's gradient, the ink for links and rings, and a pale wash for panels.
 * The ids must match agent/card_style.py STYLES in the API, which refuses any other.
 */
export interface CardStyle {
  id: string;
  label: string;
  image: string;
  small: string;
  /** Three colours from the painting, left to right across the main button. */
  paint: [string, string, string];
  /** Text and rings in the painting's colour; each passes 4.5:1 on white. */
  ink: string;
  wash: string;
}

export const CARD_STYLES: readonly CardStyle[] = [
  {
    id: "beach",
    label: "Beach",
    image: "/card-styles/beach.webp",
    small: "/card-styles/beach-small.webp",
    paint: ["#2f7fc8", "#c4559a", "#e48a3c"],
    ink: "#1f5f99",
    wash: "#eef5fc",
  },
  {
    id: "balloons",
    label: "Balloons",
    image: "/card-styles/balloons.webp",
    small: "/card-styles/balloons-small.webp",
    paint: ["#4f6fd6", "#b8509f", "#e27a4c"],
    ink: "#3b4fa8",
    wash: "#f1f0fc",
  },
  {
    id: "town",
    label: "Harbour town",
    image: "/card-styles/town.webp",
    small: "/card-styles/town-small.webp",
    paint: ["#277fa8", "#c2548a", "#d98a2b"],
    ink: "#1d6283",
    wash: "#fdf2f4",
  },
  {
    id: "valley",
    label: "Valley",
    image: "/card-styles/valley.webp",
    small: "/card-styles/valley-small.webp",
    paint: ["#23806a", "#3f78c8", "#c0508a"],
    ink: "#1b6b58",
    wash: "#eef8f3",
  },
];

export function cardStyle(id: string | null | undefined): CardStyle {
  return CARD_STYLES.find((style) => style.id === id) ?? CARD_STYLES[0];
}
