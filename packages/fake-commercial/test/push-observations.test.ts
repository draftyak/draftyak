import { readFileSync } from "node:fs";
import type { ExtensionRegistry, PushProvider } from "@draftyak/extensions";
import { afterEach, expect, it } from "vitest";
import { COMMERCIAL_MODULES, FAKE_IDS, observations, resetObservations } from "../src/index.ts";

afterEach(() => resetObservations());

it("records only the device and delivery metadata in fake push observations", async () => {
	const fixture = COMMERCIAL_MODULES.find(({ id }) => id === "fc-push");
	if (fixture === undefined) throw new Error("Missing fake push fixture");
	const source = readFileSync(fixture.entry).toString("base64");
	const { default: module } = (await import(`data:text/javascript;base64,${source}`)) as {
		default: { register(registry: Pick<ExtensionRegistry, "push">): Promise<void> };
	};
	const providers: PushProvider[] = [];
	await module.register({
		push(provider) {
			providers.push(provider);
		},
	});
	expect(providers).toHaveLength(1);
	const [provider] = providers;
	if (provider === undefined) throw new Error("Missing fake push provider");

	await provider.register(FAKE_IDS.member, "DYTEST-push-registration");
	await provider.notify(FAKE_IDS.member, { kind: "message", sealed: Uint8Array.of(7, 8, 9) });
	await provider.notify(FAKE_IDS.owner, { kind: "consent" });

	expect(observations()).toEqual([
		{ module: "fc-push", kind: "register", value: { device: FAKE_IDS.member } },
		{
			module: "fc-push",
			kind: "notify",
			value: { device: FAKE_IDS.member, kind: "message", bytes: 3 },
		},
		{
			module: "fc-push",
			kind: "notify",
			value: { device: FAKE_IDS.owner, kind: "consent", bytes: 0 },
		},
	]);
});
