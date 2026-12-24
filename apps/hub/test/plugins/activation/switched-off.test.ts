import { afterEach, describe, expect, it } from "vitest";
import { voidNativeOutboxItems } from "../../../src/outbox/void.ts";
import {
	type Fixture,
	fixture as outboxFixture,
	proposal,
} from "../../identity/challenges-fixture.ts";
import { approve, itemRow } from "../../outbox/claim-fixture.ts";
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
		expect(await settled(world.review(gmail))).toEqual({ code: "unavailable" });
		expect((await world.switchOn(slack)).subject.pluginId).toBe(slack.id);
		world.switchedOff = record;
		await world.switchOn(gmail);
		expect(world.told).toEqual([off(gmail, "disabled")]);
		expect(world.active(gmail)?.generation).toBe(3);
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

	it("can stop the unsent messages of exactly that plugin", async () => {
		let hub: Fixture | undefined;
		const world = await open([gmail], async (extraMigrations) => {
			hub = await outboxFixture(undefined, {}, { extraMigrations });
			return hub.native;
		});
		if (!hub) throw new Error("DYTEST outbox missing");
		const f = hub;
		const stopped: number[] = [];
		world.switchedOff = ({ pluginInstanceId }) => {
			for (let more = true; more; ) {
				const page = f.target.write((tx, scope) =>
					voidNativeOutboxItems(f.target, tx, scope, { pluginInstanceId }, "plugin_quarantined"),
				);
				stopped.push(page.voided);
				more = page.more;
			}
		};
		await world.switchOn(gmail);
		const instance = world.active(gmail);
		if (!instance) throw new Error("DYTEST plugin off");
		const mine: Parameters<typeof proposal>[1] = {
			account: (value) => ({ ...value, pluginInstanceId: instance.pluginInstanceId }),
		};
		const pending = proposal(f, mine);
		const approved = await approve(f, "now", mine);
		const other = await approve(f, "now");
		const states = () =>
			[pending, approved, other].map(({ id }) => {
				const { state, payload } = itemRow(f, id);
				return [state, (JSON.parse(String(payload)) as { stateReason: unknown }).stateReason];
			});
		expect(states().map(([state]) => state)).toEqual(["PENDING_APPROVAL", "APPROVED", "APPROVED"]);

		world.switchOff("quarantine", gmail, 1);
		const after = [
			["NEEDS_REAPPROVAL", "plugin_quarantined"],
			["NEEDS_REAPPROVAL", "plugin_quarantined"],
			["APPROVED", null],
		];
		expect(stopped).toEqual([2]);
		expect(states()).toEqual(after);
		await world.switchOn(gmail);
		expect(world.active(gmail)).toEqual({ ...instance, generation: 3 });
		expect(states()).toEqual(after);
		f.challenges.lock();
		f.verifier.lock();
		f.target.destroy();
		f.revisions.destroy();
	});
});
