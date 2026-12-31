import { afterEach, describe, expect, it } from "vitest";
import { endNativePluginSends } from "../../../src/outbox/void-triggers.ts";
import { activePluginInstance } from "../../../src/plugins/activation/index.ts";
import {
	type Fixture,
	fixture as outboxFixture,
	proposal,
} from "../../identity/challenges-fixture.ts";
import { approve, claim, itemRow } from "../../outbox/claim-fixture.ts";
import { outcome, plugin, removeFixtures, World } from "./helpers.ts";

const gmail = plugin();
const newer = plugin("channel-gmail", "1.0.1");
const other = plugin("channel-gmail", "1.0.2");
const release = [gmail, newer, other];

const worlds: World[] = [];
const hubs: Fixture[] = [];
async function open(openNative?: Parameters<typeof World.open>[1]): Promise<World> {
	const world = await World.open(release, openNative);
	worlds.push(world);
	return world;
}
afterEach(async () => {
	for (const { challenges, verifier, target, revisions } of hubs.splice(0)) {
		challenges.lock();
		verifier.lock();
		target.destroy();
		revisions.destroy();
	}
	for (const world of worlds.splice(0)) await world.close();
	await removeFixtures();
});

describe("a version that answers with another surface than the approved one", {
	concurrent: false,
}, () => {
	it("is told of in the write of its approval, which a failure undoes", async () => {
		const world = await open();
		world.surfaces.set(other, "e".repeat(64));
		await world.switchOn(gmail);
		await world.switchOn(newer, "plugin.upgrade");
		expect(world.changed).toEqual([]);

		const { surfaceReplaced } = world;
		const instance = world.active(gmail);
		const activation = await world.service.start(gmail.id);
		const review = await world.review(other, "plugin.upgrade");
		await world.service.prepare(world.owner.peer, review.id);
		const approval = world.approval(review);
		const before = world.stored();
		world.surfaceReplaced = () => {
			throw new Error("DYTEST not dealt with");
		};
		expect(outcome(() => world.apply(approval))).toEqual({ code: "unavailable" });
		expect(world.stored()).toEqual(before);
		expect([world.active(gmail), activation.revoked]).toEqual([instance, false]);

		const seen: unknown[] = [];
		world.surfaceReplaced = (sql, id) => {
			seen.push(activePluginInstance(sql, gmail.id)?.generation);
			surfaceReplaced(sql, id);
		};
		world.apply(approval);
		expect([seen, world.changed]).toEqual([[3], [instance?.pluginInstanceId]]);
		// What was approved last counts, also when it was switched off in between.
		world.switchOff("disable", gmail, 3);
		await world.switchOn(gmail, "plugin.upgrade");
		expect(world.changed).toHaveLength(2);
		expect(world.told).toHaveLength(1);
	});
});

describe("a plugin's unsent messages", { concurrent: false }, () => {
	/** A hub with an outbox, joined to the service as the hub joins them. */
	async function hub() {
		const world = await open(async (extraMigrations) => {
			const f = await outboxFixture(undefined, {}, { extraMigrations });
			hubs.push(f);
			return f.native;
		});
		const [f] = hubs;
		if (!f) throw new Error("DYTEST outbox missing");
		Object.assign(world, endNativePluginSends(f.target));
		await world.switchOn(gmail);
		const { pluginInstanceId = "" } = world.active(gmail) ?? {};
		const mine: Parameters<typeof proposal>[1] = {
			account: (value) => ({ ...value, pluginInstanceId }),
		};
		const items = [proposal(f, mine), await approve(f, "now", mine), await approve(f, "now")];
		const states = () =>
			items.map(({ id }) => {
				const { state, payload } = itemRow(f, id);
				return [state, (JSON.parse(String(payload)) as { stateReason: unknown }).stateReason];
			});
		expect(states()).toEqual([
			["PENDING_APPROVAL", null],
			["APPROVED", null],
			["APPROVED", null],
		]);
		return { world, f, mine, states };
	}
	const after = [
		["NEEDS_REAPPROVAL", "plugin_quarantined"],
		["NEEDS_REAPPROVAL", "plugin_quarantined"],
		["APPROVED", null],
	];

	it.each(["disable", "quarantine"] as const)("need a new approval after %s", async (how) => {
		const { world, states } = await hub();
		world.switchOff(how, gmail, 1);
		expect(states()).toEqual(after);
		await world.switchOn(gmail);
		expect(world.active(gmail)?.generation).toBe(3);
		expect(states()).toEqual(after);
	});

	it("need one once a version that answers differently is approved, not with any other", async () => {
		const { world, states } = await hub();
		const before = states();
		await world.switchOn(newer, "plugin.upgrade");
		expect(states()).toEqual(before);
		world.surfaces.set(other, "e".repeat(64));
		const review = await world.review(other, "plugin.upgrade");
		expect(states()).toEqual(before);
		await world.service.prepare(world.owner.peer, review.id);
		const approval = world.approval(review);
		expect(() =>
			world.service.write((scope) => {
				world.service.apply(scope, approval);
				throw new Error("DYTEST undone");
			}),
		).toThrow("DYTEST undone");
		expect(states()).toEqual(before);
		world.apply(approval);
		expect(states()).toEqual(after);
	});

	it("end for good with such a version if they are damaged", async () => {
		const { world, f, mine } = await hub();
		const item = await approve(f, "at", mine);
		const { mac, state } = itemRow(f, item.id);
		const put = (...values: string[]) =>
			f.native.store.write((sql) =>
				sql.run("UPDATE main.outbox SET state=?,mac=? WHERE id=?", [...values, item.id]),
			);
		put("SCHEDULED", "0".repeat(64));
		world.surfaces.set(other, "e".repeat(64));
		await world.switchOn(other, "plugin.upgrade");
		expect(itemRow(f, item.id).state).toBe("CANCELLED");
		put(String(state), String(mac));
		expect(() => claim(f, item.input)).toThrow();
	});
});
