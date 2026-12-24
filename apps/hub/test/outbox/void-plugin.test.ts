import { afterEach, describe, expect, it } from "vitest";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";

requireLoopbackNetworkGuard();
const { closeFixture, fixture, proposal } = await import("../identity/challenges-fixture.ts");
const { approve, claim, itemRow, manySends } = await import("./claim-fixture.ts");
const { newId } = await import("../../src/kernel/ids.ts");
const { ProposalError } = await import("../../src/outbox/propose-errors.ts");
const { OUTBOX_VOID_PAGE_SIZE } = await import("../../src/outbox/void.ts");
const { stopNativePluginOutbox } = await import("../../src/outbox/void-plugin.ts");

type Fixture = Awaited<ReturnType<typeof fixture>>;
const fixtures: Fixture[] = [];
async function setup(): Promise<Fixture> {
	const f = await fixture();
	fixtures.push(f);
	return f;
}
afterEach(async () => {
	for (const f of fixtures.splice(0)) await closeFixture(f);
});
/** A message of an account in this plugin instance. */
const on = (pluginInstanceId: string): Parameters<typeof proposal>[1] => ({
	account: (value) => ({ ...value, pluginInstanceId }),
});
const stateOf = (f: Fixture, id: string): string => {
	const { state, payload } = itemRow(f, id);
	const { stateReason } = JSON.parse(String(payload)) as { stateReason: string | null };
	return `${state} ${stateReason}`;
};
const statesOf = (f: Fixture, ids: readonly string[]): string[] => [
	...new Set(ids.map((id) => stateOf(f, id))),
];
const WAITING = "PENDING_APPROVAL null";
const STOPPED = "NEEDS_REAPPROVAL plugin_quarantined";

describe("the waiting messages of a plugin that went off", () => {
	it("are stopped in all its accounts, however many there are, and in no other", async () => {
		const f = await setup();
		const plugin = newId();
		const second = proposal(f, on(plugin));
		const approved = await approve(f, "now", on(plugin));
		const sending = await approve(f, "now", on(plugin));
		claim(f, sending.input);
		const other = proposal(f, on(newId()));
		const { ids } = manySends(f, OUTBOX_VOID_PAGE_SIZE + 2, on(plugin));
		const underWay = stateOf(f, sending.id);

		stopNativePluginOutbox(f.target, plugin);
		expect(statesOf(f, [second.id, approved.id, ...ids])).toEqual([STOPPED]);
		expect(stateOf(f, other.id)).toBe(WAITING);
		expect(stateOf(f, sending.id)).toBe(underWay);
		// Nothing is left to stop, which is no failure.
		stopNativePluginOutbox(f.target, plugin);
	});

	it("aren't protected by a damaged one, which is reported as long as it is there", async () => {
		const f = await setup();
		const plugin = newId();
		const { ids } = manySends(f, OUTBOX_VOID_PAGE_SIZE + 3, on(plugin));
		const damaged = ids.toSorted().at(-2) ?? "";
		f.native.store.write((tx) =>
			tx.run("UPDATE main.outbox SET mac=? WHERE id=?", ["0".repeat(64), damaged]),
		);
		for (let attempt = 0; attempt < 2; attempt++) {
			expect(() => stopNativePluginOutbox(f.target, plugin)).toThrow(ProposalError);
			expect(
				statesOf(
					f,
					ids.filter((id) => id !== damaged),
				),
			).toEqual([STOPPED]);
			expect(stateOf(f, damaged)).toBe(WAITING);
		}
	});

	it("can't be stopped through another service or for something that is no plugin", async () => {
		const f = await setup();
		const plugin = newId();
		const { id } = proposal(f, on(plugin));
		for (const target of [undefined, {}, { ...f.target }])
			expect(() => stopNativePluginOutbox(target, plugin)).toThrow(ProposalError);
		for (const wrong of ["", "channel-gmail", undefined])
			expect(() => stopNativePluginOutbox(f.target, wrong as string)).toThrow(ProposalError);
		expect(stateOf(f, id)).toBe(WAITING);
	});
});
