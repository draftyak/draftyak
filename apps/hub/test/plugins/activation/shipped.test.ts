import { appendFileSync, chmodSync, lstatSync } from "node:fs";
import path from "node:path";
import { setImmediate as turn } from "node:timers/promises";
import { afterEach, describe, expect, it } from "vitest";
import {
	type PluginRelease,
	type PluginReview,
	stageShippedPlugins,
} from "../../../src/plugins/activation/index.ts";
import { artifactNames, finalName, removeUnpacked } from "../installer-fixtures.ts";
import { plugin, removeFixtures, request, settled, type TestPlugin, World } from "./helpers.ts";

const gmail = plugin();
const newer = plugin("channel-gmail", "1.1.0");
const slack = plugin("channel-slack");
const messages = plugin("ai-messages-api");
const worlds: World[] = [];
afterEach(async () => {
	for (const world of worlds.splice(0)) await world.close();
	await removeFixtures();
});

async function open(...plugins: readonly TestPlugin[]): Promise<World> {
	const world = await World.open(plugins);
	worlds.push(world);
	return world;
}
const pass = (world: World) => stageShippedPlugins(world.service, world.release());
const waits = ({ registry }: World, { id, version }: TestPlugin): boolean =>
	registry.findCandidate(id, version) !== undefined;
/** The review of a version that waits, as the owner's screen asks for it: nothing is staged first. */
async function review(
	{ owner, registry, service }: World,
	{ id, version }: TestPlugin,
): Promise<PluginReview> {
	const candidate = registry.findCandidate(id, version);
	if (!candidate) throw new Error("DYTEST nothing waits");
	return service.open(owner.peer, request(candidate));
}
const folder = (world: World, item: TestPlugin): string =>
	path.join(world.current.files.root, finalName(item.bundle));
const harm = {
	gone: (world: World, item: TestPlugin): void => removeUnpacked(folder(world, item)),
	changed: (world: World, item: TestPlugin): void => {
		const entry = path.join(folder(world, item), "index.mjs");
		chmodSync(entry, 0o600);
		appendFileSync(entry, "\n// DYTEST changed\n");
	},
} as const;
/** Everything in the plugin folder, each by its own identity. */
const unpacked = ({ current: { files } }: World): unknown[] =>
	artifactNames(files.root)
		.toSorted()
		.map((name) => [name, lstatSync(path.join(files.root, name), { bigint: true }).ino]);
/** Every hand-out waits here until it is let go. */
function hold(world: World): { readonly reached: Promise<void>; readonly release: () => void } {
	const reached = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	world.handOut = () => {
		reached.resolve();
		return released.promise;
	};
	return { reached: reached.promise, release: released.resolve };
}

describe("the plugins of the running release", { concurrent: false }, () => {
	it("are unpacked for review one after the other, in the release's order", async () => {
		const world = await open(gmail, newer, slack, messages);
		let busy = 0;
		world.handOut = async () => {
			expect(++busy).toBe(1);
			await turn();
			busy--;
		};
		expect(await pass(world)).toEqual([]);
		expect(world.handedOut).toEqual([newer, slack, messages]);
		expect([gmail, newer, slack, messages].map((item) => waits(world, item))).toEqual([
			false,
			true,
			true,
			true,
		]);
		for (const { id } of world.plugins) expect(world.registry.get(id)).toBeUndefined();
	});

	it("aren't unpacked again while they wait or are on", async () => {
		const world = await open(gmail, slack);
		await pass(world);
		const before = unpacked(world);
		expect(before).toHaveLength(2);
		await world.switchOn(gmail);
		expect(await pass(world)).toEqual([]);
		await world.restart();
		expect(await pass(world)).toEqual([]);
		expect(unpacked(world)).toEqual(before);
		// Reading a package means reading all of the app's files, so no start does it for nothing.
		expect(world.handedOut).toEqual([gmail, slack]);
		expect([gmail, slack].map((item) => waits(world, item))).toEqual([false, true]);
	});

	it.each(["gone", "changed"] as const)(
		"are unpacked again while they wait when their files are %s",
		async (how) => {
			const world = await open(gmail, slack);
			await pass(world);
			harm[how](world, gmail);
			await world.restart();
			expect(await settled(review(world, gmail))).toEqual({ code: "files" });
			expect(await pass(world)).toEqual([]);
			expect(await review(world, gmail)).toMatchObject({ subject: { intent: "install" } });
		},
	);

	it("are reported and not offered when a switched-off version's files were changed", async () => {
		const world = await open(gmail, slack);
		await world.switchOn(gmail);
		world.switchOff("disable", gmail, 1);
		harm.changed(world, gmail);
		expect(await pass(world)).toEqual([gmail.id]);
		expect([gmail, slack].map((item) => waits(world, item))).toEqual([false, true]);
	});

	it("can all be reviewed again after a restore, which brings no unpacked files", async () => {
		const world = await open(gmail, slack);
		await world.switchOn(gmail);
		await pass(world);
		await world.restore();
		for (const item of [gmail, slack]) harm.gone(world, item);
		expect([gmail, slack].map((item) => waits(world, item))).toEqual([false, true]);
		expect(await pass(world)).toEqual([]);
		expect(await review(world, gmail)).toMatchObject({
			subject: { epoch: 1, from: { version: gmail.version, state: "staged" } },
		});
		expect(await review(world, slack)).toMatchObject({ subject: { epoch: 1, from: null } });
	});

	it("wait as an update beside the version that is on", async () => {
		const world = await open(gmail, newer);
		await world.switchOn(gmail);
		await pass(world);
		const candidate = world.registry.findCandidate(newer.id, newer.version);
		expect(candidate?.from).toMatchObject({ version: gmail.version, state: "staged" });
		await world.switchOn(newer, "plugin.upgrade");
		// Nothing older is offered in place of what is on now.
		await pass(world);
		expect(waits(world, gmail)).toBe(false);
		expect(world.active(newer)?.generation).toBe(2);
	});

	it.each(["disable", "quarantine"] as const)(
		"can be reviewed again after %s, once they are unpacked anew",
		async (how) => {
			const world = await open(gmail);
			await pass(world);
			await world.switchOn(gmail);
			world.switchOff(how, gmail, 1);
			expect(waits(world, gmail)).toBe(false);
			expect(await pass(world)).toEqual([]);
			expect(waits(world, gmail)).toBe(true);
			await world.switchOn(gmail);
			expect(world.active(gmail)?.generation).toBe(3);
		},
	);

	it("go on after one that fails, and that one is tried again", async () => {
		const world = await open(gmail, slack, messages);
		world.handOut = (item) => {
			if (item === slack) throw new Error("DYTEST damaged package");
		};
		expect(await pass(world)).toEqual([slack.id]);
		expect([gmail, slack, messages].map((item) => waits(world, item))).toEqual([true, false, true]);
		world.handOut = () => {};
		expect(await pass(world)).toEqual([]);
		expect(waits(world, slack)).toBe(true);
	});

	it("are still made ready after a call that failed as a whole", async () => {
		const world = await open(gmail);
		const unreadable: PluginRelease = {
			...world.release(),
			get versions(): never {
				throw new Error("DYTEST unreadable release");
			},
		};
		await expect(stageShippedPlugins(world.service, unreadable)).rejects.toThrow(
			"DYTEST unreadable release",
		);
		expect(await pass(world)).toEqual([]);
		expect(waits(world, gmail)).toBe(true);
	});

	it("aren't unpacked twice when two callers ask at once", async () => {
		const world = await open(gmail, slack);
		const { reached, release } = hold(world);
		const passes = [pass(world), pass(world)];
		await reached;
		await turn();
		expect(world.handedOut).toEqual([gmail]);
		release();
		expect(await Promise.all(passes)).toEqual([[], []]);
		expect(world.handedOut).toEqual([gmail, slack]);
		expect(unpacked(world)).toHaveLength(2);
	});

	it("are left alone once the hub closes, until its next start", async () => {
		const world = await open(gmail, slack);
		const { reached, release } = hold(world);
		const passes = [pass(world), pass(world)];
		await reached;
		const closing = world.lifetime.close();
		release();
		const all = [gmail.id, slack.id];
		expect(await Promise.all(passes)).toEqual([all, all]);
		await closing;
		expect(world.handedOut).toEqual([gmail]);
		expect(waits(world, slack)).toBe(false);
		await world.restart();
		expect(await pass(world)).toEqual([]);
		expect([gmail, slack].map((item) => waits(world, item))).toEqual([true, true]);
	});

	it("are all reported when the service has closed", async () => {
		const world = await open(gmail, slack);
		await world.lifetime.close();
		expect(await pass(world)).toEqual([gmail.id, slack.id]);
		expect(world.handedOut).toEqual([]);
		expect(
			await settled(Promise.resolve().then(() => world.service.isOn(gmail.id, "1.0.0"))),
		).toEqual({ code: "unavailable" });
	});
});
