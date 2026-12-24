import { afterEach, expect, it } from "vitest";
import { OBSERVATIONS_KEY, observations, resetObservations } from "../src/index.ts";

afterEach(resetObservations);

it("prevents consumers of a read from rewriting the recorded observation", () => {
	const value = Object.freeze({ sample: 1 });
	const original = { module: "fake-example", kind: "recorded", value };
	const globals = globalThis as Record<symbol, unknown>;
	globals[Symbol.for(OBSERVATIONS_KEY)] = [original];

	const [snapshot] = observations();
	if (snapshot === undefined) throw new Error("Expected one observation");
	expect(Reflect.set(snapshot, "kind", "rewritten")).toBe(false);
	expect(observations()).toEqual([{ module: "fake-example", kind: "recorded", value }]);
	expect(snapshot.value).toBe(value);
});
