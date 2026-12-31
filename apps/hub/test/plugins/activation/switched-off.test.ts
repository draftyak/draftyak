import { afterEach, describe, expect, it } from "vitest";
import { endNativePluginSends } from "../../../src/outbox/void-triggers.ts";
import {
	type Fixture,
	fixture as outboxFixture,
	proposal,
} from "../../identity/challenges-fixture.ts";
import { approve, claim, itemRow, withFault } from "../../outbox/claim-fixture.ts";
import { until } from "../supervisor-helpers.ts";
import {
	ask,
	outcome,
	plugin,
	removeFixtures,
	settled,
	type TestPlugin,
	World,
} from "./helpers.ts";

const gmail = plugin();
const newer = plugin("channel-gmail", "1.0.1");
const slack = plugin("channel-slack");

const worlds: World[] = [];
async function open(
	plugins: readonly TestPlugin[] = [gmail, newer, slack],
	openNative?: Parameters<typeof World.open>[1],
): Promise<World> {
	const world = await World.open(plugins, openNative);
	worlds.push(world);
	return world;
}
afterEach(async () => {
	for (const world of worlds.splice(0)) await world.close();
	await removeFixtures();
});
const off = (item: TestPlugin, state: "disabled" | "quarantined") => ({
	pluginId: item.id,
	pluginInstanceId: expect.stringMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/),
	state,
});
const failing = (): never => {
	throw new Error("DYTEST not dealt with");
};

describe("the services behind a plugin's accounts", { concurrent: false }, () => {
	it.each(["disable", "quarantine"] as const)(
		"hear of %s once it is committed and the processes have lost their authority",
		async (how) => {
			const world = await open();
			await world.switchOn(gmail);
			const instance = world.active(gmail);
			const activation = await world.service.start(gmail.id);
			const heard: unknown[] = [];
			world.switchedOff = (instance) => {
				// A write of their own doesn't nest here.
				world.current.database.write(() => {});
				heard.push({ instance, revoked: activation.revoked, active: world.active(gmail) });
			};
			expect(outcome(() => world.switchOff(how, gmail, 7))).toEqual({ code: "stale" });
			expect(() =>
				world.service.write((scope) => {
					world.service[how](scope, gmail.id, 1);
					throw new Error("DYTEST undone");
				}),
			).toThrow("DYTEST undone");
			expect(heard).toEqual([]);

			world.switchOff(how, gmail, 1);
			const { pluginInstanceId } = instance ?? {};
			expect(heard).toEqual([
				{
					instance: { pluginId: gmail.id, pluginInstanceId, state: `${how}d` },
					revoked: true,
					active: undefined,
				},
			]);
		},
	);

	it("hear nothing of an approval, nor of a plugin that never had one", async () => {
		const world = await open();
		await world.switchOn(gmail);
		await world.switchOn(newer, "plugin.upgrade");
		await world.registry.stageBundled(slack.id, slack.version, slack.bundle.archive, 0);
		world.switchOff("disable", slack, 1);
		expect(world.told).toEqual([]);
	});

	it("hear of what the hub switches off itself", async () => {
		const world = await open();
		world.surfaces.set(slack, "e".repeat(64));
		await world.switchOn(gmail);
		await world.switchOn(slack);
		const crashing = await world.service.start(gmail.id);
		await Promise.allSettled(Array.from({ length: 5 }, () => ask(crashing, gmail, { do: "exit" })));
		await until(() => crashing.revoked);
		const drifted = await world.service.start(slack.id);
		await expect(ask(drifted, slack)).rejects.toThrow();
		await until(() => drifted.revoked);
		expect(world.told).toEqual([off(gmail, "disabled"), off(slack, "quarantined")]);
	});

	it("can't undo a switch-off, but hold back the next approval until they have dealt with it", async () => {
		const world = await open();
		await world.switchOn(gmail);
		const activation = await world.service.start(gmail.id);
		const record = world.switchedOff;
		world.switchedOff = failing;
		world.switchOff("disable", gmail, 1);
		expect(activation.revoked).toBe(true);
		expect(world.registry.get(gmail.id)).toMatchObject({ generation: 2, state: "disabled" });
		expect(await settled(world.review(gmail))).toEqual({ code: "unsettled" });
		expect((await world.switchOn(slack)).subject.pluginId).toBe(slack.id);
		world.switchedOff = record;
		await world.switchOn(gmail);
		expect(world.told).toEqual([off(gmail, "disabled")]);
		expect(world.active(gmail)?.generation).toBe(3);
	});

	it("haven't dealt with it yet when they return a promise", async () => {
		const world = await open();
		await world.switchOn(gmail);
		const record = world.switchedOff;
		let calls = 0;
		const answers: readonly (() => unknown)[] = [
			async () => {},
			async () => failing(),
			// biome-ignore lint/suspicious/noThenProperty: a promise of another kind counts as well.
			() => ({ then: () => undefined }),
		];
		for (const answer of answers) {
			world.switchedOff = () => {
				calls++;
				return answer() as undefined;
			};
			if (calls === 0) world.switchOff("disable", gmail, 1);
			expect(await settled(world.review(gmail))).toEqual({ code: "unsettled" });
		}
		expect(calls).toBe(answers.length + 1);
		world.switchedOff = record;
		await world.switchOn(gmail);
		expect(world.told).toEqual([off(gmail, "disabled")]);
	});

	it("hear of it again when the hub starts while the plugin is off", async () => {
		const world = await open();
		await world.switchOn(gmail);
		await world.switchOn(slack);
		const record = world.switchedOff;
		// As if the hub had stopped right after the commit.
		world.switchedOff = failing;
		world.switchOff("quarantine", gmail, 1);
		world.switchedOff = record;
		await world.restart();
		expect(world.told).toEqual([off(gmail, "quarantined")]);
		await world.switchOn(gmail);
		await world.restart();
		expect(world.told).toHaveLength(1);
	});

	describe("that stop its unsent messages", { concurrent: false }, () => {
		const hubs: Fixture[] = [];
		afterEach(() => {
			for (const f of hubs.splice(0)) {
				f.challenges.lock();
				f.verifier.lock();
				f.target.destroy();
				f.revisions.destroy();
			}
		});
		/** The plugin is on, and the hub stops its messages when it is switched off. */
		async function sending() {
			const world = await open([gmail], async (extraMigrations) => {
				const hub = await outboxFixture(undefined, {}, { extraMigrations });
				hubs.push(hub);
				return hub.native;
			});
			const [f] = hubs.slice(-1);
			if (!f) throw new Error("DYTEST outbox missing");
			world.switchedOff = endNativePluginSends(f.target).switchedOff;
			await world.switchOn(gmail);
			const instance = world.active(gmail);
			if (!instance) throw new Error("DYTEST plugin off");
			const mine: Parameters<typeof proposal>[1] = {
				account: (value) => ({ ...value, pluginInstanceId: instance.pluginInstanceId }),
			};
			const states = (items: readonly { readonly id: string }[]) =>
				items.map(({ id }) => {
					const { state, payload } = itemRow(f, id);
					return [state, (JSON.parse(String(payload)) as { stateReason: unknown }).stateReason];
				});
			return { world, f, instance, mine, states };
		}
		const quarantined = ["NEEDS_REAPPROVAL", "plugin_quarantined"];

		it("stop exactly those of that plugin", async () => {
			const { world, f, instance, mine, states } = await sending();
			const items = [
				proposal(f, mine),
				await approve(f, "now", mine),
				await approve(f, "now"),
			] as const;
			const before = states(items).map(([state]) => state);
			expect(before).toEqual(["PENDING_APPROVAL", "APPROVED", "APPROVED"]);

			world.switchOff("quarantine", gmail, 1);
			const after = [quarantined, quarantined, ["APPROVED", null]];
			expect(states(items)).toEqual(after);
			await world.switchOn(gmail);
			expect(world.active(gmail)).toEqual({ ...instance, generation: 3 });
			expect(states(items)).toEqual(after);
		});

		const ended = ["CANCELLED", null];
		const tag = (f: Fixture, id: string, mac: unknown = "0".repeat(64)) =>
			f.native.store.write((sql) =>
				sql.run("UPDATE main.outbox SET mac=? WHERE id=?", [String(mac), id]),
			);

		it("don't keep the plugin off because of a damaged one, which ends for good", async () => {
			const { world, f, mine, states } = await sending();
			const damaged = await approve(f, "at", mine);
			const other = await approve(f, "now", mine);
			const { mac } = itemRow(f, damaged.id);
			tag(f, damaged.id);
			world.switchOff("disable", gmail, 1);
			expect(states([damaged, other])).toEqual([ended, quarantined]);
			await world.switchOn(gmail);
			expect(world.active(gmail)?.generation).toBe(3);
			// The log says so too, so no earlier copy of its row counts.
			f.native.store.write((sql) =>
				sql.run("UPDATE main.outbox SET state='SCHEDULED' WHERE id=?", [damaged.id]),
			);
			tag(f, damaged.id, mac);
			expect(() => claim(f, damaged.input)).toThrow();
		});

		it("keep the plugin off until a damaged one has ended too", async () => {
			const { world, f, mine, states } = await sending();
			const items = [await approve(f, "now", mine), await approve(f, "now", mine)] as const;
			const [damaged] = items;
			tag(f, damaged.id);
			withFault(f, "INSERT ON main.audit_events WHEN NEW.action='outbox.damaged'", () =>
				world.switchOff("disable", gmail, 1),
			);
			expect(states(items)).toEqual([["APPROVED", null], quarantined]);
			await world.switchOn(gmail);
			expect(states(items)).toEqual([ended, quarantined]);
		});

		it("keep the plugin off for as long as they can't be stopped", async () => {
			const { world, f, mine, states } = await sending();
			const items = [await approve(f, "now", mine)];
			const generation = () => world.registry.get(gmail.id)?.generation;
			withFault(f, "UPDATE ON main.outbox", () => world.switchOff("disable", gmail, 1));
			expect([generation(), states(items)]).toEqual([2, [["APPROVED", null]]]);
			await world.switchOn(gmail);
			expect(states(items)).toEqual([quarantined]);
		});
	});
});
