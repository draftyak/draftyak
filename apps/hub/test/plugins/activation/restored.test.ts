import { afterEach, describe, expect, it } from "vitest";
import {
	ask,
	outcome,
	plugin,
	removeFixtures,
	request,
	settled,
	type TestPlugin,
	World,
} from "./helpers.ts";

const gmail = plugin();
const newer = plugin("channel-gmail", "1.0.1");
const slack = plugin("channel-slack");

const worlds: World[] = [];
async function open(): Promise<World> {
	const world = await World.open([gmail, slack]);
	worlds.push(world);
	return world;
}
afterEach(async () => {
	for (const world of worlds.splice(0)) await world.close();
	await removeFixtures();
});
async function runs(world: World, item: TestPlugin): Promise<void> {
	await ask(await world.service.start(item.id), item);
}

describe("a plugin after a restore", { concurrent: false }, () => {
	it("takes no approval from before it", async () => {
		const world = await open();
		const before = await world.switchOn(gmail);
		await world.restore();
		const review = await world.review(gmail);
		await world.service.prepare(world.owner.peer, review.id);
		const { epoch } = before.subject;
		for (const changes of [{ statement: { epoch } }, { facts: { epoch } }])
			expect(outcome(() => world.apply(world.approval(review, changes)))).toEqual({
				code: "approval",
			});
		expect(world.active(gmail)).toBeUndefined();
		expect(world.service.isOn(gmail.id, gmail.version)).toBe(false);
		world.apply(world.approval(review));
		expect(world.service.isOn(gmail.id, gmail.version)).toBe(true);
		await runs(world, gmail);
	});

	it("can be switched on for the first time", async () => {
		const world = await open();
		await world.restore();
		const { subject } = await world.switchOn(slack);
		expect(subject).toMatchObject({ intent: "install", epoch: 1, from: null });
		await runs(world, slack);
	});
});

describe("a version that the running release doesn't hold", { concurrent: false }, () => {
	it("is refused with a code of its own", async () => {
		const world = await open();
		const candidate = await world.stage(gmail);
		await world.restart([newer, slack]);
		const { owner, service } = world;
		expect(await settled(service.open(owner.peer, request(candidate)))).toEqual({
			code: "release",
		});
		expect(await settled(world.stage(gmail))).toEqual({ code: "release" });
		expect(await settled(world.stage(plugin("channel-gmail", "1.0.2")))).toEqual({ code: "input" });
	});

	it("isn't on, and gives way to the one that the release holds", async () => {
		const world = await open();
		await world.switchOn(gmail);
		await world.restart([newer, slack]);
		expect(await settled(world.service.start(gmail.id))).toEqual({ code: "release" });
		expect(world.service.isOn(newer.id, newer.version)).toBe(false);
		await world.switchOn(newer, "plugin.upgrade");
		expect(world.service.isOn(newer.id, newer.version)).toBe(true);
		await runs(world, newer);
	});

	it("can be replaced after a restore as well", async () => {
		const world = await open();
		await world.switchOn(gmail);
		const instance = world.active(gmail);
		await world.restore();
		await world.restart([newer, slack]);
		expect(await settled(world.service.start(gmail.id))).toEqual({ code: "inactive" });
		await world.switchOn(newer, "plugin.upgrade");
		expect(world.active(newer)).toEqual({ ...instance, generation: 2 });
		await runs(world, newer);
	});
});
