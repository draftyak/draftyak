import { expect, it } from "vitest";
import { served } from "./definitions-fixtures.ts";
import { turn } from "./lookup-fixtures.ts";

it("tracks no reply for a request that cannot be built and serves the next one", async () => {
	const unhandled: unknown[] = [];
	const listener = (reason: unknown): void => {
		unhandled.push(reason);
	};
	process.on("unhandledRejection", listener);
	try {
		await served(
			{
				name: "definitions-fixture",
				version: "1.0.0",
				plugin: "definitions-fixture",
				extensions: { "io.github.draftyak/tool": {} },
				tools: [],
			},
			async (ask) => {
				await expect(
					ask("server/discover", { _meta: { progressToken: null } }),
				).rejects.toMatchObject({ name: "ZodError" });
				await expect(ask("server/discover")).resolves.toHaveProperty("result");
			},
		);
		await turn();
	} finally {
		process.off("unhandledRejection", listener);
	}
	// Closing the fixture rejects every reply it still tracks.
	expect(unhandled).toEqual([]);
});
