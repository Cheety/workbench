import axe from "axe-core";
import type { Page } from "playwright";
import { z } from "zod";

const WCAG_2_2_AA = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

const violationsSchema = z.array(
	z.object({ id: z.string(), nodes: z.array(z.unknown()) }),
);

export type WcagViolations = z.infer<typeof violationsSchema>;

/** Runs axe-core on the page against WCAG 2.2 AA; an accessible page has none. */
export async function wcagViolations(page: Page): Promise<WcagViolations> {
	await page.evaluate(axe.source);
	const violations = await page.evaluate(
		`axe.run(document, { runOnly: { type: "tag", values: ${JSON.stringify(WCAG_2_2_AA)} } }).then((results) => results.violations.map(({ id, nodes }) => ({ id, nodes: nodes.map(({ target }) => target) })))`,
	);
	return violationsSchema.parse(violations);
}
