/**
 * Themes the design system ships: each assigns values to the design tokens in
 * `@workbench/ui/theme.css`, chosen by `THEME_ATTRIBUTE` (`data-theme`) on the
 * root element. Without the attribute, `DEFAULT_THEME` (`"light"`) applies.
 */
export const THEMES = ["light", "dark"] as const;

export type Theme = (typeof THEMES)[number];

export const DEFAULT_THEME: Theme = "light";

/** The attribute of the root element that chooses the theme. */
export const THEME_ATTRIBUTE = "data-theme";
