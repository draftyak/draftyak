import { expect, it } from "vitest";
import {
	COMPATIBLE_MODELS_PATH,
	COMPATIBLE_TAGS_PATH,
	type CompatibleStep,
	createCompatibleFake,
} from "../src/compatible.ts";

it("captures listed models and the absence of a scripted listing once", async () => {
	let modelReads = 0;
	let listingReads = 0;
	const fake = createCompatibleFake({
		get models() {
			return [`dytest-model:${++modelReads}`];
		},
		get listing(): CompatibleStep | undefined {
			return ++listingReads === 1 ? undefined : { kind: "json", body: {} };
		},
	});

	expect(await (await fake.fetch(COMPATIBLE_MODELS_PATH)).json()).toEqual({
		object: "list",
		data: [{ id: "dytest-model:1", object: "model" }],
	});
	expect(await (await fake.fetch(COMPATIBLE_TAGS_PATH)).json()).toEqual({
		models: [{ name: "dytest-model:1", model: "dytest-model:1" }],
	});
	expect(modelReads).toBe(1);
	expect(listingReads).toBe(1);
});

it("uses the same captured scripted listing for setup and both listing routes", async () => {
	let listingReads = 0;
	const fake = createCompatibleFake({
		get listing(): CompatibleStep | undefined {
			return ++listingReads === 1 ? { kind: "json", body: { synthetic: true } } : undefined;
		},
	});

	for (const path of [COMPATIBLE_MODELS_PATH, COMPATIBLE_TAGS_PATH]) {
		expect(await (await fake.fetch(path)).json()).toEqual({ synthetic: true });
	}
	expect(listingReads).toBe(1);
});
