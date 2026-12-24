import { describe, expect, it } from "vitest";
import { createLegacySyncFixture } from "./helpers/legacy-sync-fake.ts";

describe("legacy Slack sync fixture gates", () => {
	it.each(["gateNextBody", "gateNextCleanup"] as const)(
		"refuses %s as soon as fixture closure starts",
		async (register) => {
			const fixture = createLegacySyncFixture();
			fixture[register]();

			const closing = fixture.close();
			try {
				expect(() => fixture[register]()).toThrow("DYTEST legacy fixture closed");
			} finally {
				await closing;
			}
		},
	);
});
