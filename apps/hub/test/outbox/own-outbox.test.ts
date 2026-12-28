import { afterEach, beforeEach, expect, it } from "vitest";
import type { OwnOutboxParts } from "../../src/outbox/own-outbox.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
const { closeFixture, fixture } = await import("../identity/challenges-fixture.ts");
const { manySends } = await import("./claim-fixture.ts");
const { withOwnOutbox } = await import("../../src/outbox/own-outbox.ts");
const { readNativeOutboxOpenPage } = await import("../../src/outbox/void.ts");

let f: Awaited<ReturnType<typeof fixture>>;
let parts: OwnOutboxParts;
let sent: ReturnType<typeof manySends>;
beforeEach(async () => {
	f = await fixture();
	const { store, audit, registry: devices, identity, key: masterKey } = f.native;
	parts = { store, audit, devices, identity, masterKey, clock: f.clock };
	sent = manySends(f, 2);
});
afterEach(async () => {
	await closeFixture(f);
});
const open = (outbox: unknown): readonly string[] =>
	readNativeOutboxOpenPage(outbox, { accountId: sent.accountId }).ids;

it("finds the hub's items, and is no outbox any more after its work", () => {
	let kept: unknown;
	const found = withOwnOutbox(parts, (outbox) => {
		kept = outbox;
		return open(outbox);
	});
	expect(found).toEqual([...sent.ids].sort());
	expect(() => open(kept)).toThrow();
	expect(open(f.target)).toEqual(found);
});

it("ends with work that fails", () => {
	let kept: unknown;
	expect(() =>
		withOwnOutbox(parts, (outbox) => {
			kept = outbox;
			throw new Error("DYTEST work");
		}),
	).toThrow("DYTEST work");
	expect(() => open(kept)).toThrow();
	expect(open(f.target)).toHaveLength(2);
});

it("can't be opened inside a write", () => {
	expect(() => f.accountDatabase.write(() => withOwnOutbox(parts, open))).toThrow();
	expect(withOwnOutbox(parts, open)).toHaveLength(2);
});
