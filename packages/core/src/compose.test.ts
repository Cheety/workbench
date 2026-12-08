import { expect, test } from "bun:test";
import { z } from "zod";

const COMPOSE = new URL("../../../compose.yaml", import.meta.url).pathname;

const composeFile = z.object({
	services: z.object({ workbench: z.object({ restart: z.string() }) }),
});

test("compose.yaml starts the instance again after it ends, so core.restartInstance restarts it", async () => {
	const compose = composeFile.parse(
		Bun.YAML.parse(await Bun.file(COMPOSE).text()),
	);

	expect(compose.services.workbench.restart).toBe("unless-stopped");
});
