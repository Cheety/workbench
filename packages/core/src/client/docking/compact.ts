export type Size = { readonly width: number; readonly height: number };

/** Below either, in CSS pixels, a view gets too small for its full presentation. */
const FULL_PRESENTATION = { width: 320, height: 160 };

export function isCompactSize({ width, height }: Size): boolean {
	return width < FULL_PRESENTATION.width || height < FULL_PRESENTATION.height;
}
