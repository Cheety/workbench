/** A name in camelCase, as a part of a larger pattern. */
export const CAMEL_CASE_PATTERN = "[a-z][a-zA-Z0-9]*";

export const CAMEL_CASE = new RegExp(`^${CAMEL_CASE_PATTERN}$`);
