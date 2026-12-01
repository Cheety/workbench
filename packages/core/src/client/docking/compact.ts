export type Size = { readonly width: number; readonly height: number };

const FULL_PRESENTATION = { width: 320, height: 160 };

export function isCompactSize({ width, height }: Size): boolean {
	if (width === 0 && height === 0) return false;
	return width < FULL_PRESENTATION.width || height < FULL_PRESENTATION.height;
}
