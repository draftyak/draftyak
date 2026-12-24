import { readFile } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { HOSTILE_MODULES, observations, resetObservations } from "../src/index.ts";

interface FixtureRegistry {
	readonly auditSink: (sink: { readonly id: string }) => void;
}

async function loadFixture(): Promise<{ register(registry: FixtureRegistry): Promise<void> }> {
	const fixture = HOSTILE_MODULES.find(({ id }) => id === "late-register");
	if (!fixture) throw new Error("Missing late registration fixture");
	const source = await readFile(fixture.entry);
	return (await import(`data:text/javascript;base64,${source.toString("base64")}`)).default;
}

it.each([
	{ scenario: "acceptance", refusal: undefined, outcome: "registered" },
	{ scenario: "refusal", refusal: "DYTEST_LATE_REFUSAL", outcome: "DYTEST_LATE_REFUSAL" },
])("records $scenario only after register returns", async ({ refusal, outcome }) => {
	const fixture = await loadFixture();
	const auditSink = vi.fn(() => {
		if (refusal) {
			throw Object.assign(new Error("Synthetic late registration failure"), { code: refusal });
		}
	});
	resetObservations();
	vi.useFakeTimers({ toFake: ["setTimeout"] });
	try {
		await fixture.register({ auditSink });
		expect(auditSink).not.toHaveBeenCalled();
		expect(observations()).toEqual([]);

		await vi.runAllTimersAsync();
		expect(auditSink).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "late" }));
		expect(observations()).toEqual([{ module: "late-register", kind: "late", value: outcome }]);
	} finally {
		vi.useRealTimers();
		resetObservations();
	}
});
