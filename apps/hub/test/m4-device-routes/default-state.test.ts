import { CONFIRMATION_PRESETS } from "@draftyak/protocol/entities/device";
import { expect, it, vi } from "vitest";
import type { PeerFacts } from "../../src/authz/decide.ts";
import {
	DEVICE_ROUTE_ALLOWLIST,
	decideDeviceRequest,
} from "../../src/identity/device-routes/allowlist.ts";

// The hub's operations and one more, for which the allowlist has no state.
vi.mock("../../src/api/router.ts", async (importOriginal) => {
	const original = await importOriginal<typeof import("../../src/api/router.ts")>();
	const [first, ...others] = original.NATIVE_API_ROUTE_DESCRIPTORS;
	const added = { ...first, operationId: "dytestOperation", path: "/api/v1/dytest" };
	return { ...original, NATIVE_API_ROUTE_DESCRIPTORS: [first, ...others, added] };
});

const desktop: PeerFacts = {
	role: "device",
	known: true,
	revoked: false,
	epoch: 2,
	confirmedEpoch: 2,
	capabilities: CONFIRMATION_PRESETS.desktop,
	sidecarClaim: false,
	bootstrapDone: true,
};

it("keeps an operation closed until the allowlist gives it a state", () => {
	const states = DEVICE_ROUTE_ALLOWLIST.filter(({ path }) => path === "/api/v1/dytest");
	expect(states.map(({ id, state }) => [id, state])).toEqual([["dytestOperation", "reserved"]]);
	expect(decideDeviceRequest(desktop, "GET", "/api/v1/dytest")).toBe("NOT_FOUND");
	expect(decideDeviceRequest(desktop, "GET", "/api/v1/settings")).toBeUndefined();
});
