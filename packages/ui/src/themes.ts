/**
 * The themes the design system ships: each is a set of values of the shadcn
 * tokens in `styles.css`, chosen by the attribute `data-theme` on the root
 * element. Without the attribute `light` applies.
 */
export const THEMES = ["light", "dark"] as const;

export type Theme = (typeof THEMES)[number];

export const DEFAULT_THEME: Theme = "light";

/** The attribute of the root element that chooses the theme. */
export const THEME_ATTRIBUTE = "data-theme";
