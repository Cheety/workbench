export const THEMES = ["light", "dark"] as const;

export type Theme = (typeof THEMES)[number];

export const DEFAULT_THEME: Theme = "light";

/** The attribute of the root element that chooses the theme. */
export const THEME_ATTRIBUTE = "data-theme";
