/**
 * The modules the shell lends to plugin chunks through the import map of its
 * page, so that a plugin renders with the shell's React instance. A plugin
 * artifact keeps exactly these imports external; a subpath not listed here
 * has no entry in the map and fails to load in the browser.
 */
export const SHARED_CLIENT_MODULES = [
	"react",
	"react/jsx-runtime",
	"react-dom",
	"@workbench/ui",
	"@workbench/sdk/client",
] as const;
