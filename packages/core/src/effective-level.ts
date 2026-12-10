import { SETTING_LEVELS } from "@workbench/sdk";

/** Where the effective value of a setting comes from: a level, or the default where no level has a value that counts. */
export const EFFECTIVE_LEVELS = [...SETTING_LEVELS, "default"] as const;

export type EffectiveLevel = (typeof EFFECTIVE_LEVELS)[number];
