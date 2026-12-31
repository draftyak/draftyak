import { appendFileSync, chmodSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { END_BOUND_MS } from "../../../src/plugins/supervisor/policy.ts";
import { finalName, removeUnpacked } from "../installer-fixtures.ts";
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
const CHANGE = "\n// DYTEST changed\n";

const worlds: World[] = [];
async function open(): Promise<World> {
	const world = await World.open([gmail, newer]);
	worlds.push(world);
	return world;
}
afterEach(async () => {
	for (const world of worlds.splice(0)) await world.close();
	await removeFixtures();
});
function folder(world: World, item: TestPlugin): string {
	return path.join(world.current.files.root, finalName(item.bundle));
}
const harm = {
	gone: (world: World, item: TestPlugin): void => removeUnpacked(folder(world, item)),
	damaged: (world: World, item: TestPlugin): void => {
		const entry = path.join(folder(world, item), "index.mjs");
		chmodSync(entry, 0o600);
		appendFileSync(entry, CHANGE);
	},
} as const;
function entry(name: string): string {
	return readFileSync(path.join(name, "index.mjs"), "utf8");
}
/** What was set aside in the plugin folder. */
function aside(world: World): string[] {
	const { root } = world.current.files;
	return readdirSync(root)
		.filter((name) => name.startsWith(".damaged-"))
		.map((name) => entry(path.join(root, name)));
}
/** The recorded versions and candidates. */
function records(world: World): unknown {
	return world.native.store.read((sql) => [
		sql.all("SELECT * FROM main.plugin_versions ORDER BY id"),
		sql.all("SELECT * FROM main.plugin_candidates ORDER BY id"),
	]);
}

describe("a staged version whose files are gone or damaged", { concurrent: false }, () => {
	it.each(["gone", "damaged"] as const)(
		"is unpacked again into the same record when they are %s",
		async (how) => {
			const world = await open();
			const { owner, service } = world;
			const candidate = await world.stage(gmail);
			const original = entry(folder(world, gmail));
			const before = records(world);
			harm[how](world, gmail);
			expect(await settled(service.open(owner.peer, request(candidate)))).toEqual({
				code: "files",
			});

			expect(await world.stage(gmail)).toEqual(candidate);
			expect(records(world)).toEqual(before);
			expect(entry(folder(world, gmail))).toBe(original);
			expect(aside(world)).toEqual(how === "gone" ? [] : [original + CHANGE]);
			expect(world.active(gmail)).toBeUndefined();

			await world.switchOn(gmail);
			await ask(await service.start(gmail.id), gmail);
		},
	);

	it("is unpacked again when it was selected once and another version is now", async () => {
		const world = await open();
		await world.switchOn(gmail);
		await world.switchOn(newer, "plugin.upgrade");
		harm.damaged(world, gmail);
		await world.switchOn(gmail, "plugin.upgrade");
		await ask(await world.service.start(gmail.id), gmail);
		expect(aside(world)).toHaveLength(1);
		await world.restart();
		expect(aside(world)).toEqual([]);
		await ask(await world.service.start(gmail.id), gmail);
	});
});

describe("the files of a version in use", { concurrent: false }, () => {
	it("are never replaced while it is selected, but come back when they are gone", async () => {
		const world = await open();
		await world.switchOn(gmail);
		const { pid } = await ask(await world.service.start(gmail.id), gmail, { do: "facts" });
		const original = entry(folder(world, gmail));
		harm.damaged(world, gmail);
		expect(await settled(world.stage(gmail))).toEqual({ code: "files" });
		world.switchOff("disable", gmail, 1);
		expect(await settled(world.stage(gmail))).toEqual({ code: "files" });
		expect(entry(folder(world, gmail))).toBe(original + CHANGE);
		expect(aside(world)).toEqual([]);
		expect(pid).toEqual(expect.any(Number));

		harm.gone(world, gmail);
		const review = await world.switchOn(gmail);
		expect(review.subject).toMatchObject({ intent: "re-enable" });
		await ask(await world.service.start(gmail.id), gmail);
	});

	it("stay until the last process of a replaced version has ended", async () => {
		const world = await open();
		await world.switchOn(gmail);
		await ask(await world.service.start(gmail.id), gmail);
		const review = await world.review(newer, "plugin.upgrade");
		await world.service.prepare(world.owner.peer, review.id);
		harm.damaged(world, gmail);
		expect(outcome(() => world.apply(world.approval(review)))).toEqual({ done: undefined });

		// By this clock the old process takes too long to end: no turn passes that could show its exit.
		const early = settled(world.stage(gmail));
		await new Promise<void>((resolve) => process.nextTick(resolve));
		world.clock.advance(END_BOUND_MS);
		expect(await early).toEqual({ code: "unavailable" });
		expect(aside(world)).toEqual([]);
		await world.stage(gmail);
		expect(aside(world)).toHaveLength(1);
	});
});
