import { appendFileSync, chmodSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { OperationReview } from "@draftyak/protocol/device-api";
import { egressDigest, manifestDigest, sendTemplateDigest } from "@draftyak/protocol/digests";
import { jcsSha256 } from "@draftyak/protocol/hash";
import { STATEMENT_TTL_MS } from "@draftyak/protocol/statements";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAdminOps, runCliAdminOp } from "../../../src/authz/admin-ops.ts";
import type { AdminAcceptContext } from "../../../src/identity/challenges-admin.ts";
import type { WorkScope } from "../../../src/jobs/database.ts";
import { newId } from "../../../src/kernel/ids.ts";
import type { PluginActivations } from "../../../src/plugins/activation/index.ts";
import { recordInstance } from "../../../src/plugins/activation/instances.ts";
import { CHECK_TTL_MS, SAVE_RETRY_MS } from "../../../src/plugins/activation/service.ts";
import { BUNDLED_PLUGIN_IDS } from "../../../src/plugins/installer/index.ts";
import { END_BOUND_MS } from "../../../src/plugins/supervisor/policy.ts";
import { auditActions, idOf, PIN } from "../../authz/native-fixture.ts";
import { settle } from "../../kernel/fake-clock.ts";
import { removeUnpacked } from "../installer-fixtures.ts";
import { isAlive, ulid, until } from "../supervisor-helpers.ts";
import {
	type ApprovalChanges,
	ask,
	outcome,
	plugin,
	removeFixtures,
	repeatRows,
	request,
	settled,
	type TestPlugin,
	World,
} from "./helpers.ts";

const gmail = plugin();
const newer = plugin("channel-gmail", "1.0.1");
const slack = plugin("channel-slack");

const worlds: World[] = [];
async function open(plugins: readonly TestPlugin[] = [gmail, newer, slack]): Promise<World> {
	const world = await World.open(plugins);
	worlds.push(world);
	return world;
}
afterEach(async () => {
	for (const world of worlds.splice(0)) await world.close();
	await removeFixtures();
});

/** Changes the version's unpacked entry; the function it returns puts the file back. */
function changeFile(world: World, item: TestPlugin): () => void {
	const record = world.registry.findCandidate(item.id, item.version) ?? world.registry.get(item.id);
	if (!record) throw new Error("DYTEST nothing unpacked");
	const file = path.join(record.installed.bundle.directory, "index.mjs");
	const original = readFileSync(file);
	const { mode } = statSync(file);
	chmodSync(file, 0o600);
	appendFileSync(file, "\n// DYTEST changed\n");
	return () => {
		writeFileSync(file, original);
		chmodSync(file, mode);
	};
}
/** Records an approval of these files without the service, which would end a running process. */
async function approveAround(world: World, item: TestPlugin): Promise<void> {
	const candidate = await world.stage(item);
	const { database } = world.current;
	database.write((scope) => {
		const selected = world.registry.selectCandidate(scope, candidate);
		recordInstance(database.sql(scope), {
			...selected,
			registryId: selected.id,
			artifactDigest: "a".repeat(64),
			surfaceDigest: item.surfaceDigest,
			reviewDigest: "c".repeat(64),
			operationId: newId(),
			at: Date.now(),
		});
	});
}

describe("switching a reviewed plugin on", { concurrent: false }, () => {
	it("needs the review, a fresh file check and the owner's approval, in that order", async () => {
		const world = await open();
		const { service, owner, clock } = world;
		const candidate = await world.stage(gmail);
		expect(await world.stage(gmail)).toEqual(candidate);
		expect(world.active(gmail)).toBeUndefined();
		expect(await settled(service.start(gmail.id))).toEqual({ code: "inactive" });

		const review = await service.open(owner.peer, request(candidate));
		expect(OperationReview.parse(review)).toEqual(review);
		const { inventory } = candidate.installed.bundle;
		expect(review).toEqual({
			id: expect.stringMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/),
			kind: "plugin.install",
			subject: {
				v: 1,
				intent: "install",
				registryId: candidate.registryId,
				pluginId: gmail.id,
				ownerUserId: world.native.ownerUserId,
				epoch: 0,
				from: null,
				to: {
					versionId: candidate.versionId,
					version: "1.0.0",
					registryGeneration: 1,
					appVersion: "3.2.1",
					inventoryDigest: jcsSha256(inventory),
					manifestDigest: manifestDigest(gmail.bundle.manifest),
					egressDigest: egressDigest(gmail.bundle.manifest.egress),
					sendDigest: sendTemplateDigest(gmail.bundle.manifest.send),
					surfaceDigest: gmail.surfaceDigest,
				},
			},
			digest: jcsSha256(review.subject),
			expiresAt: clock.wallMs() + STATEMENT_TTL_MS,
			remainingMs: STATEMENT_TTL_MS,
		});
		expect(service.review(owner.peer, review.id)).toEqual(review);
		expect(outcome(() => world.apply(world.approval(review)))).toEqual({ code: "files" });
		await service.prepare(owner.peer, review.id);
		expect(world.active(gmail)).toBeUndefined();

		world.apply(world.approval(review));
		const instance = world.active(gmail);
		expect(instance).toEqual({ pluginInstanceId: expect.any(String), generation: 1 });
		expect(auditActions(world.native).slice(-2)).toEqual(["plugin.selected", "plugin.activated"]);
		expect(outcome(() => service.review(owner.peer, review.id))).toEqual({ code: "not_found" });

		const activation = await service.start(gmail.id);
		const { pid } = await ask(activation, gmail, { do: "facts" });
		expect(isAlive(pid as number)).toBe(true);
		await world.lifetime.close();
		await until(() => !isAlive(pid as number));
	});

	it("replaces the running version and ends its processes in the same turn", async () => {
		const world = await open();
		await world.switchOn(gmail);
		const instance = world.active(gmail);
		const old = await world.service.start(gmail.id);
		const { pid } = await ask(old, gmail, { do: "facts" });

		const review = await world.review(newer, "plugin.upgrade");
		expect(review.subject).toMatchObject({
			intent: "upgrade",
			from: { version: "1.0.0", registryGeneration: 1, state: "staged" },
			to: { version: "1.0.1", registryGeneration: 2 },
		});
		await world.service.prepare(world.owner.peer, review.id);
		expect(old.revoked).toBe(false);
		world.apply(world.approval(review));
		expect(old.revoked).toBe(true);
		expect(world.active(gmail)).toEqual({ ...instance, generation: 2 });

		// By this clock the old process takes too long to end: no turn passes that could show its exit.
		const early = settled(world.service.start(gmail.id));
		await new Promise<void>((resolve) => process.nextTick(resolve));
		world.clock.advance(END_BOUND_MS);
		expect(await early).toEqual({ code: "unavailable" });
		const next = await world.service.start(gmail.id);
		expect(isAlive(pid as number)).toBe(false);
		expect(next.generation).toBe("2");
	});

	it("runs the files of the version that was approved last", async () => {
		const world = await open();
		await world.switchOn(gmail);
		await world.service.start(gmail.id);
		await world.switchOn(newer, "plugin.upgrade");
		const record = world.registry.get(gmail.id);
		expect(record?.version).toBe("1.0.1");
		const { entry } = await ask(await world.service.start(gmail.id), newer, { do: "facts" });
		expect(path.dirname(String(entry))).toBe(record?.installed.bundle.directory);
	});

	it.each(["disable", "quarantine"] as const)(
		"brings a version back after %s only through another approval",
		async (how) => {
			const world = await open();
			const first = await world.switchOn(gmail);
			const instance = world.active(gmail);
			world.switchOff(how, gmail, 1);
			expect(outcome(() => world.apply(world.approval(first)))).toEqual({ code: "stale" });
			expect(world.active(gmail)).toBeUndefined();
			const review = await world.switchOn(gmail);
			expect(review.subject).toMatchObject({
				intent: "re-enable",
				from: { registryGeneration: 2, state: `${how}d` },
				to: { registryGeneration: 3 },
			});
			expect(world.active(gmail)).toEqual({ ...instance, generation: 3 });
		},
	);

	it("works for each of the five bundled plugins, one instance each", async () => {
		const all = BUNDLED_PLUGIN_IDS.map((id) => plugin(id));
		const world = await open(all);
		for (const item of all) await world.switchOn(item);
		const instances = all.map((item) => world.active(item));
		expect(instances.map((instance) => instance?.generation)).toEqual([1, 1, 1, 1, 1]);
		expect(new Set(instances.map((instance) => instance?.pluginInstanceId)).size).toBe(5);
	});
});

describe("staging a version whose folder is gone", { concurrent: false }, () => {
	it("unpacks it again for the candidate that is reserved already", async () => {
		const world = await open();
		const candidate = await world.stage(gmail);
		removeUnpacked(candidate.installed.bundle.directory);
		expect(await settled(world.service.open(world.owner.peer, request(candidate)))).toEqual({
			code: "files",
		});
		expect(await world.stage(gmail)).toEqual(candidate);
		await world.switchOn(gmail);
		const activation = await world.service.start(gmail.id);
		expect(await ask(activation, gmail, { value: 7 })).toEqual({ echo: 7 });
	});

	it("lets a version that is on run again without another approval", async () => {
		const world = await open();
		await world.switchOn(gmail);
		const directory = world.registry.get(gmail.id)?.installed.bundle.directory ?? "";
		removeUnpacked(directory);
		expect(await settled(world.service.start(gmail.id))).toEqual({ code: "files" });
		await world.stage(gmail);
		expect((await world.service.start(gmail.id)).generation).toBe("1");
	});
});

describe("a plugin that this hub can't run any more", { concurrent: false }, () => {
	it("can be switched off after a restore, and on again with a new approval", async () => {
		const world = await open();
		await world.switchOn(gmail);
		const instance = world.active(gmail);
		await world.restore();
		expect(await settled(world.service.start(gmail.id))).toEqual({ code: "inactive" });
		world.switchOff("disable", gmail, 1);
		expect(world.told).toEqual([
			{
				pluginId: gmail.id,
				pluginInstanceId: instance?.pluginInstanceId,
				state: "disabled",
			},
		]);
		const { subject } = await world.switchOn(gmail);
		expect(subject).toMatchObject({
			epoch: 1,
			intent: "re-enable",
			from: { registryGeneration: 2, state: "disabled" },
			to: { registryGeneration: 3 },
		});
		expect(world.active(gmail)).toEqual({ ...instance, generation: 3 });
		expect((await world.service.start(gmail.id)).generation).toBe("3");
	});

	it("can be approved again right after a restore, and isn't on before that", async () => {
		const world = await open();
		await world.switchOn(gmail);
		const instance = world.active(gmail);
		await world.restore();
		const review = await world.review(gmail);
		expect(review.subject).toMatchObject({ epoch: 1, intent: "install" });
		expect(world.active(gmail)).toBeUndefined();
		await world.service.prepare(world.owner.peer, review.id);
		world.apply(world.approval(review));
		expect(world.active(gmail)).toEqual({ ...instance, generation: 2 });
	});

	it.each(["switched off", "replaced"] as const)(
		"can be %s when an app update left its version out",
		async (how) => {
			const world = await open([gmail]);
			await world.switchOn(gmail);
			const instance = world.active(gmail);
			await world.restart([newer]);
			expect(await settled(world.service.start(gmail.id))).toEqual({ code: "unavailable" });
			if (how === "switched off") {
				world.switchOff("disable", gmail, 1);
				expect(world.active(gmail)).toBeUndefined();
				expect(world.told).toMatchObject([{ pluginId: gmail.id, state: "disabled" }]);
				return;
			}
			const { subject } = await world.switchOn(newer, "plugin.upgrade");
			expect(subject.from).toMatchObject({ version: "1.0.0", registryGeneration: 1 });
			expect(world.active(newer)).toEqual({ ...instance, generation: 2 });
			const activation = await world.service.start(newer.id);
			expect(await ask(activation, newer, { value: 7 })).toEqual({ echo: 7 });
		},
	);
});

describe("a plugin that isn't bundled", { concurrent: false }, () => {
	it("can't be switched on or run, even with every row of one that is on", async () => {
		const world = await open();
		await world.switchOn(gmail);
		const id = "channel-teams" as typeof gmail.id;
		const { registryId, versionId } = repeatRows(world.native.store, gmail.id, id);
		// It has a candidate too, so nothing but its id is missing for a review.
		world.native.store.write((sql) =>
			sql.run(
				"INSERT INTO main.plugin_candidates(id,registry_id,version_id,expected_generation,from_version_id,from_state,created_at) VALUES(?,?,?,1,?,'staged',1)",
				[newId(), registryId, versionId, versionId],
			),
		);
		const before = world.stored();
		const answers = async (): Promise<unknown> => {
			const { service, owner } = world;
			return [
				await settled(service.stage(id, gmail.version)),
				await settled(service.open(owner.peer, request({ registryId, versionId }))),
				await settled(service.start(id)),
				...(["disable", "quarantine"] as const).map((how) =>
					outcome(() => service.write((scope) => service[how](scope, id, 1))),
				),
			];
		};
		expect(await answers()).toEqual(Array(5).fill({ code: "input" }));
		await world.restart();
		expect(await answers()).toEqual(Array(5).fill({ code: "input" }));
		expect(world.stored()).toEqual(before);
		expect(world.told).toEqual([]);
		expect((await world.service.start(gmail.id)).generation).toBe("1");
	});
});

describe("asking to switch a plugin on", { concurrent: false }, () => {
	it("refuses everything but the contract's request for a staged version", async () => {
		const world = await open();
		const { service, owner } = world;
		const candidate = await world.stage(gmail);
		const other = await world.stage(slack);
		const valid = request(candidate) as { kind: string; ids: string[] };
		let read = 0;
		const touch = (): string => {
			read++;
			return "plugin.install";
		};
		for (const raw of [
			undefined,
			null,
			"plugin.install",
			[],
			{ ...valid, extra: 1 },
			{ kind: "plugin.enable", ids: valid.ids },
			{ kind: "account-mode.full", ids: [candidate.registryId] },
			{ ...valid, ids: [candidate.registryId] },
			{ ...valid, ids: [candidate.registryId, candidate.registryId] },
			{ ...valid, ids: [...valid.ids, newId()] },
			{ ...valid, kind: "plugin.upgrade" },
			Object.defineProperty({ ids: valid.ids }, "kind", { enumerable: true, get: touch }),
			new Proxy(valid, { get: touch }),
			{ ...valid, toJSON: touch },
		])
			expect(await settled(service.open(owner.peer, raw))).toEqual({ code: "input" });
		expect(read).toBe(0);
		for (const ids of [
			[newId(), newId()],
			[candidate.versionId, candidate.registryId],
			[candidate.registryId, other.versionId],
		])
			expect(await settled(service.open(owner.peer, { ...valid, ids }))).toEqual({
				code: "not_found",
			});
		for (const [id, version, code] of [
			["channel-teams", "1.0.0", "input"],
			["channel-gmail", "9.9.9", "input"],
		] as const)
			expect(await settled(service.stage(id as typeof gmail.id, version))).toEqual({ code });
	});

	it("is for a device with the admin right only", async () => {
		const world = await open();
		const asked = request(await world.stage(gmail));
		for (const preset of ["mobile", "none"] as const) {
			const { peer } = await world.addDevice(preset);
			expect(await settled(world.service.open(peer, asked))).toEqual({ code: "forbidden" });
		}
		const revoked = await world.addDevice("desktop");
		world.native.store.write((sql) =>
			world.native.registry.revoke(sql, idOf(revoked), { kind: "cli" }),
		);
		expect(await settled(world.service.open(revoked.peer, asked))).toEqual({ code: "forbidden" });
		for (const peer of [{}, null, undefined, new Proxy(world.owner.peer, {})])
			expect(await settled(world.service.open(peer as typeof revoked.peer, asked))).toEqual({
				code: "forbidden",
			});
	});

	it("shows an operation to the device that opened it, and to no other", async () => {
		const world = await open();
		const { service } = world;
		const review = await world.review(gmail);
		const other = await world.addDevice("desktop");
		for (const id of [review.id, newId(), "", undefined as never]) {
			expect(outcome(() => service.review(other.peer, id))).toEqual({ code: "not_found" });
			expect(outcome(() => service.cancel(other.peer, id))).toEqual({ code: "not_found" });
			expect(await settled(service.prepare(other.peer, id))).toEqual({ code: "not_found" });
		}
		await service.prepare(world.owner.peer, review.id);
		const before = world.stored();
		expect(outcome(() => world.apply(world.approval(review, {}, other)))).toEqual({
			code: "approval",
		});
		expect(world.stored()).toEqual(before);
		world.apply(world.approval(review));
		expect(world.active(gmail)?.generation).toBe(1);
	});

	it("allows one operation per plugin until it is cancelled or its time is over", async () => {
		const world = await open();
		const { service, owner, clock } = world;
		const [one, two] = [await world.stage(gmail), await world.stage(newer)];
		const races = await Promise.all([
			settled(service.open(owner.peer, request(one))),
			settled(service.open(owner.peer, request(two))),
		]);
		expect(races.filter((race) => "code" in race)).toEqual([{ code: "conflict" }]);
		const review = await world.review(slack);
		expect(await settled(world.review(slack))).toEqual({ code: "conflict" });
		service.cancel(owner.peer, review.id);
		expect(outcome(() => service.review(owner.peer, review.id))).toEqual({ code: "not_found" });

		const again = await world.review(slack);
		clock.advance(STATEMENT_TTL_MS - 1);
		expect(service.review(owner.peer, again.id).remainingMs).toBe(1);
		expect(await settled(world.review(slack))).toEqual({ code: "conflict" });
		clock.advance(1);
		expect(outcome(() => service.review(owner.peer, again.id))).toEqual({ code: "stale" });
		expect((await world.review(slack)).id).not.toBe(again.id);
	});

	it("gives up what was overtaken while its files were read", async () => {
		const world = await open();
		const { service, owner, native } = world;
		const review = await world.review(gmail);
		let checks = world.holdChecks();
		const preparing = settled(service.prepare(owner.peer, review.id));
		await checks.reached;
		service.cancel(owner.peer, review.id);
		checks.release();
		expect(await preparing).toEqual({ code: "stale" });

		const admin = await world.addDevice("desktop");
		checks = world.holdChecks();
		const opening = settled(world.review(gmail, "plugin.install", admin));
		await checks.reached;
		native.store.write((sql) => native.registry.revoke(sql, idOf(admin), { kind: "cli" }));
		checks.release();
		expect(await opening).toEqual({ code: "forbidden" });

		checks = world.holdChecks();
		const late = settled(world.review(gmail));
		await checks.reached;
		await world.registry.stageBundled(newer.id, newer.version, newer.bundle.archive, 0);
		checks.release();
		expect(await late).toEqual({ code: "not_found" });
		expect((await world.review(gmail, "plugin.upgrade")).subject.from?.version).toBe("1.0.1");
	});

	it("doesn't review a version that was reserved anew while its files were read", async () => {
		const world = await open();
		const { current, registry } = world;
		const candidate = await world.stage(gmail);
		const checks = world.holdChecks();
		const opening = settled(world.review(gmail));
		await checks.reached;
		current.database.write((scope) => registry.selectCandidate(scope, candidate));
		current.database.write((scope) => registry.disable(scope, gmail.id, 1));
		expect((await world.stage(gmail)).id).not.toBe(candidate.id);
		checks.release();
		expect(await opening).toEqual({ code: "stale" });
		expect((await world.review(gmail)).subject.to.registryGeneration).toBe(3);
	});

	it("isn't done by the command line's PIN, only by the device that signs the review", async () => {
		const world = await open();
		const { native, service } = world;
		const candidate = await world.stage(gmail);
		const ops = createAdminOps({
			store: native.store,
			audit: native.audit,
			devices: native.registry,
			pins: native.pins,
		});
		const answers: unknown[] = [];
		ops.registry.registerAdminOp("plugin.install", async (op) => {
			const { kind, ids } = op;
			for (const peer of [{ kind: "cli" }, op, undefined])
				answers.push(await settled(service.open(peer as never, { kind, ids })));
			answers.push(outcome(() => world.apply(op as never)));
			answers.push(world.active(gmail));
			// The runner holds no transaction, so a device can approve while its handler is running.
			await world.switchOn(gmail);
			return {
				notices: [],
				done: Promise.resolve({ ok: true, ownerAction: false, notices: [] }),
			};
		});
		const ids = [candidate.registryId, candidate.versionId];
		expect(await runCliAdminOp(ops, { kind: "plugin.install", ids, pin: PIN })).toEqual({
			ok: true,
			ownerAction: false,
			notices: [],
		});
		const forbidden = { code: "forbidden" };
		expect(answers).toEqual([forbidden, forbidden, forbidden, { code: "approval" }, undefined]);
		expect(world.active(gmail)?.generation).toBe(1);
		expect(auditActions(native).slice(-4)).toEqual([
			"admin.plugin.install.approved",
			"plugin.selected",
			"plugin.activated",
			"admin.plugin.install.completed",
		]);
		await ops.close();
	});

	it("can't be done without an approval service, while what is on still runs", async () => {
		const world = await open();
		await world.switchOn(gmail);
		await world.lifetime.close();
		await world.start(null);
		expect(await settled(world.review(slack))).toEqual({ code: "unavailable" });
		expect(outcome(() => world.apply({} as unknown as AdminAcceptContext))).toEqual({
			code: "unavailable",
		});
		const activation = await world.service.start(gmail.id);
		expect(await ask(activation, gmail, { value: 7 })).toEqual({ echo: 7 });
		world.switchOff("disable", gmail, 1);
		expect(activation.revoked).toBe(true);
	});
});

describe("applying an approval", { concurrent: false }, () => {
	it("takes the approval of exactly this review, once", async () => {
		const world = await open();
		const review = await world.review(gmail);
		await world.service.prepare(world.owner.peer, review.id);
		const before = world.stored();
		const wrong: readonly [ApprovalChanges, string][] = [
			[{ statement: { op: newId() } }, "stale"],
			[{ statement: { kind: "plugin.upgrade" } }, "approval"],
			[{ statement: { digest: "d".repeat(64) } }, "approval"],
			[{ statement: { hub: "d".repeat(64) } }, "approval"],
			[{ statement: { epoch: 1 } }, "approval"],
			[{ statement: { device: newId() } }, "approval"],
			[{ facts: { operationVersion: 2 } }, "approval"],
			[{ facts: { deviceId: newId() } }, "approval"],
			[{ facts: { owner: newId() } }, "approval"],
			[{ facts: { epoch: 1 } }, "approval"],
			[{ facts: { approvalKey: "A".repeat(122) } }, "approval"],
		];
		for (const [changes, code] of wrong)
			expect(outcome(() => world.apply(world.approval(review, changes)))).toEqual({ code });
		for (const context of [{}, null, undefined, "approval"])
			expect(outcome(() => world.apply(context as unknown as AdminAcceptContext))).toEqual({
				code: "approval",
			});
		expect(world.stored()).toEqual(before);

		const approval = world.approval(review);
		world.apply(approval);
		const applied = world.stored();
		expect(outcome(() => world.apply(approval))).toEqual({ code: "approval" });
		expect(outcome(() => world.apply(world.approval(review)))).toEqual({ code: "stale" });
		expect(world.stored()).toEqual(applied);
	});

	it("changes nothing when two approvals of one review share a transaction", async () => {
		const world = await open();
		const { service } = world;
		const review = await world.review(gmail);
		await service.prepare(world.owner.peer, review.id);
		const before = world.stored();
		const approvals = [world.approval(review), world.approval(review)];
		expect(
			outcome(() =>
				service.write((scope) => {
					for (const approval of approvals) service.apply(scope, approval);
				}),
			),
		).toEqual({ code: "stale" });
		expect(world.stored()).toEqual(before);
	});

	it("leaves the approval unspent when the caller's transaction is undone", async () => {
		const world = await open();
		const { service } = world;
		const review = await world.review(gmail);
		await service.prepare(world.owner.peer, review.id);
		const before = world.stored();
		const approval = world.approval(review);
		expect(() =>
			service.write((scope) => {
				service.apply(scope, approval);
				throw new Error("DYTEST later step");
			}),
		).toThrow("DYTEST later step");
		expect(world.stored()).toEqual(before);
		world.apply(approval);
		expect(world.active(gmail)?.generation).toBe(1);
	});

	it("counts only a file check that is still fresh", async () => {
		const world = await open();
		const { service, owner, clock } = world;
		const review = await world.review(gmail);
		await service.prepare(owner.peer, review.id);
		clock.advance(CHECK_TTL_MS + 1);
		expect(outcome(() => world.apply(world.approval(review)))).toEqual({ code: "files" });
		await service.prepare(owner.peer, review.id);
		clock.advance(CHECK_TTL_MS);
		world.apply(world.approval(review));
		expect(world.active(gmail)?.generation).toBe(1);
	});

	it("goes by the file check that was asked for last, and by none once one has failed", async () => {
		const world = await open();
		const { service, owner } = world;
		await world.switchOn(gmail);
		const running = await service.start(gmail.id);
		const review = await world.review(newer, "plugin.upgrade");
		const twice = async () => {
			const first = world.holdChecks();
			const older = settled(service.prepare(owner.peer, review.id));
			await first.reached;
			const second = world.holdChecks();
			const newest = settled(service.prepare(owner.peer, review.id));
			await second.reached;
			return { first, second, older, newest };
		};
		const applied = () => outcome(() => world.apply(world.approval(review)));

		// The newest check finds a changed file; the older one ends later and finds nothing wrong.
		let checks = await twice();
		const restore = changeFile(world, newer);
		checks.second.release();
		expect(await checks.newest).toEqual({ code: "files" });
		restore();
		checks.first.release();
		expect(await checks.older).toEqual({ code: "stale" });
		expect(applied()).toEqual({ code: "files" });

		// The other way round, and the older one's bad news counts too.
		checks = await twice();
		checks.second.release();
		expect(await checks.newest).toEqual({ done: undefined });
		const again = changeFile(world, newer);
		checks.first.release();
		expect(await checks.older).toEqual({ code: "files" });
		expect(applied()).toEqual({ code: "files" });
		again();
		expect(running.revoked).toBe(false);
		expect(world.active(gmail)?.generation).toBe(1);

		checks = await twice();
		checks.first.release();
		expect(await checks.older).toEqual({ code: "stale" });
		expect(applied()).toEqual({ code: "files" });
		checks.second.release();
		expect(await checks.newest).toEqual({ done: undefined });
		expect(applied()).toEqual({ done: undefined });
		expect(world.active(gmail)?.generation).toBe(2);
	});

	it("refuses a release that now expects another surface than the reviewed one", async () => {
		const world = await open();
		const review = await world.review(gmail);
		world.surfaces.set(gmail, "e".repeat(64));
		expect(await settled(world.service.prepare(world.owner.peer, review.id))).toEqual({
			code: "files",
		});
		expect(outcome(() => world.apply(world.approval(review)))).toEqual({ code: "files" });
	});

	it("refuses when the time runs out before the commit", async () => {
		const world = await open();
		const review = await world.review(gmail);
		await world.service.prepare(world.owner.peer, review.id);
		const before = world.stored();
		const approval = world.approval(review);
		Object.defineProperty(world, "releaseCurrent", {
			configurable: true,
			get() {
				world.clock.advance(STATEMENT_TTL_MS);
				return true;
			},
		});
		expect(outcome(() => world.apply(approval))).toEqual({ code: "stale" });
		expect(world.stored()).toEqual(before);
	});

	it("takes nothing from an approval service that doesn't say what was approved", async () => {
		const world = await open();
		const review = await world.review(gmail);
		await world.service.prepare(world.owner.peer, review.id);
		const before = world.stored();
		const consume = vi.spyOn(world.approvals, "consume");
		const { id: op, kind, digest } = review;
		for (const facts of [
			undefined,
			null,
			{},
			{ statement: null },
			{ statement: {} },
			{ statement: { op, kind, digest } },
		]) {
			consume.mockReturnValueOnce(facts as never);
			expect(outcome(() => world.apply({} as unknown as AdminAcceptContext))).toHaveProperty(
				"code",
			);
		}
		expect(world.stored()).toEqual(before);
	});

	it.each([
		["passing", (world: World) => world.clock.advance(STATEMENT_TTL_MS)],
		[
			"passing while the wall clock stands still",
			(world: World) => {
				world.clock.mono += STATEMENT_TTL_MS;
			},
		],
		[
			"set forward",
			(world: World) => {
				world.clock.wall += STATEMENT_TTL_MS;
			},
		],
	] as const)("refuses an old review, the time %s", async (_name, pass) => {
		const world = await open();
		const review = await world.review(gmail);
		await world.service.prepare(world.owner.peer, review.id);
		const before = world.stored();
		pass(world);
		expect(outcome(() => world.apply(world.approval(review)))).toEqual({ code: "stale" });
		expect(await settled(world.service.prepare(world.owner.peer, review.id))).toEqual({
			code: "stale",
		});
		expect(world.stored()).toEqual(before);
	});

	it("refuses a file changed after the review", async () => {
		const world = await open();
		const review = await world.review(gmail);
		changeFile(world, gmail);
		expect(await settled(world.service.prepare(world.owner.peer, review.id))).toEqual({
			code: "files",
		});
		expect(outcome(() => world.apply(world.approval(review)))).toEqual({ code: "files" });
		expect(world.active(gmail)).toBeUndefined();
	});

	it("keeps the running version when the next one's files don't check out", async () => {
		const world = await open();
		await world.switchOn(gmail);
		const activation = await world.service.start(gmail.id);
		const instance = ulid();
		expect(await ask(activation, gmail, { value: 1 }, instance)).toEqual({ echo: 1 });
		const review = await world.review(newer, "plugin.upgrade");
		await world.service.prepare(world.owner.peer, review.id);
		const before = world.stored();
		changeFile(world, newer);
		expect(await settled(world.service.prepare(world.owner.peer, review.id))).toEqual({
			code: "files",
		});
		expect(outcome(() => world.apply(world.approval(review)))).toEqual({ code: "files" });
		expect(world.stored()).toEqual(before);
		expect(activation.revoked).toBe(false);
		expect(await ask(activation, gmail, { value: 2 }, instance)).toEqual({ echo: 2 });
	});

	it("refuses when the release or the selection moved on since the review", async () => {
		const world = await open();
		const { service, owner } = world;
		const review = await world.review(gmail);
		await service.prepare(owner.peer, review.id);
		world.releaseCurrent = false;
		expect(outcome(() => world.apply(world.approval(review)))).toEqual({ code: "unavailable" });
		world.releaseCurrent = true;
		await world.registry.stageBundled(slack.id, slack.version, slack.bundle.archive, 0);
		const elsewhere = await world.stage(slack);
		const old = await service.open(owner.peer, request(elsewhere));
		await service.prepare(owner.peer, old.id);
		world.current.database.write((scope) => world.registry.disable(scope, slack.id, 1));
		expect(outcome(() => world.apply(world.approval(old)))).toEqual({ code: "stale" });
		expect(await settled(service.prepare(owner.peer, old.id))).toEqual({ code: "stale" });
		expect(world.active(slack)).toBeUndefined();
		world.apply(world.approval(review));
		expect(world.active(gmail)?.generation).toBe(1);
	});

	it("needs the approving device to keep its right until the end", async () => {
		const world = await open();
		const { service, native } = world;
		const admin = await world.addDevice("desktop");
		const review = await world.review(gmail, "plugin.install", admin);
		await service.prepare(admin.peer, review.id);
		const approval = world.approval(review, {}, admin);
		const before = world.stored();
		expect(
			outcome(() =>
				service.write((scope, sql) => {
					native.registry.revoke(sql, idOf(admin), { kind: "cli" });
					service.apply(scope, approval);
				}),
			),
		).toEqual({ code: "forbidden" });
		expect(world.stored()).toEqual(before);
		world.apply(approval);
		expect(world.active(gmail)?.generation).toBe(1);
	});

	it("works only in a transaction of this service", async () => {
		const [world, other] = [await open(), await open()];
		const { service, current } = world;
		const review = await world.review(gmail);
		await service.prepare(world.owner.peer, review.id);
		const approval = world.approval(review);
		const before = world.stored();
		const calls = [
			(scope: WorkScope) => service.apply(scope, approval),
			(scope: WorkScope) => service.disable(scope, gmail.id, 1),
			(scope: WorkScope) => service.quarantine(scope, gmail.id, 1),
		];
		for (const call of calls) {
			// Its caller hides the refusal, and still can't commit what it did itself.
			let refused: unknown;
			expect(() =>
				current.database.write((scope) => {
					world.native.audit.append(current.database.sql(scope), {
						id: newId(),
						at: Date.now(),
						action: "dytest.own",
						actor: { kind: "hub", id: null },
						refs: {},
					});
					refused = outcome(() => call(scope));
				}),
			).toThrow();
			expect(refused).toEqual({ code: "unavailable" });
			expect(outcome(() => other.service.write(call))).toEqual({ code: "unavailable" });
			let late: WorkScope | undefined;
			service.write((scope) => {
				late = scope;
			});
			for (const scope of [late, {}, null, undefined])
				expect(outcome(() => call(scope as WorkScope))).toEqual({ code: "unavailable" });
		}
		expect(() => service.write(async (scope) => service.apply(scope, approval))).toThrow();
		expect(world.stored()).toEqual(before);
		world.apply(approval);
		expect(world.active(gmail)?.generation).toBe(1);
	});
});

describe("switching a plugin off", { concurrent: false }, () => {
	it.each(["disable", "quarantine"] as const)(
		"ends its processes with the commit of %s and stays after a restart",
		async (how) => {
			const world = await open();
			await world.switchOn(gmail);
			const activation = await world.service.start(gmail.id);
			const instance = ulid();
			const { pid } = await ask(activation, gmail, { do: "facts" }, instance);
			expect(outcome(() => world.switchOff(how, gmail, 7))).toEqual({ code: "stale" });
			expect(() =>
				world.service.write((scope) => {
					world.service[how](scope, gmail.id, 1);
					throw new Error("DYTEST undone");
				}),
			).toThrow("DYTEST undone");
			expect(activation.revoked).toBe(false);
			expect(await ask(activation, gmail, { value: 1 }, instance)).toEqual({ echo: 1 });

			world.switchOff(how, gmail, 1);
			expect(activation.revoked).toBe(true);
			await until(() => !isAlive(pid as number));
			expect(await settled(world.service.start(gmail.id))).toEqual({ code: "inactive" });
			await world.restart();
			expect(await settled(world.service.start(gmail.id))).toEqual({ code: "inactive" });
			expect(world.active(gmail)).toBeUndefined();
			expect(world.registry.get(gmail.id)).toMatchObject({ generation: 2, state: `${how}d` });
		},
	);

	it("ends an open operation of the same plugin", async () => {
		const world = await open();
		await world.switchOn(gmail);
		const review = await world.review(newer, "plugin.upgrade");
		await world.service.prepare(world.owner.peer, review.id);
		const approval = world.approval(review);
		world.switchOff("quarantine", gmail, 1);
		expect(outcome(() => world.apply(approval))).toEqual({ code: "stale" });
		expect(world.active(gmail)).toBeUndefined();
	});

	it("refuses a plugin that isn't bundled or was never installed", async () => {
		const world = await open();
		const before = world.stored();
		for (const [id, code] of [
			["channel-teams", "input"],
			["__proto__", "input"],
			["channel-slack", "stale"],
		] as const)
			for (const how of ["disable", "quarantine"] as const)
				expect(
					outcome(() =>
						world.service.write((scope) => world.service[how](scope, id as typeof gmail.id, 1)),
					),
				).toEqual({ code });
		expect(world.stored()).toEqual(before);
	});
});

describe("running a plugin", { concurrent: false }, () => {
	it("starts one activation however often it is asked, and again after a restart", async () => {
		const world = await open();
		await world.switchOn(gmail);
		const instance = world.active(gmail);
		const [one, two] = await Promise.all([
			world.service.start(gmail.id),
			world.service.start(gmail.id),
		]);
		expect(one === two).toBe(true);
		expect((await world.service.start(gmail.id)) === one).toBe(true);
		await world.restart();
		expect(world.active(gmail)).toEqual(instance);
		const again = await world.service.start(gmail.id);
		expect(again === one).toBe(false);
		expect(again.generation).toBe("1");
		expect(await ask(again, gmail, { value: "DYTEST" })).toEqual({ echo: "DYTEST" });
	});

	it("refuses changed files before a process starts", async () => {
		const world = await open();
		await world.switchOn(gmail);
		changeFile(world, gmail);
		expect(await settled(world.service.start(gmail.id))).toEqual({ code: "files" });
		await world.restart();
		expect(await settled(world.service.start(gmail.id))).toEqual({ code: "files" });
	});

	it("refuses a release that expects another surface of the approved version", async () => {
		const world = await open();
		await world.switchOn(gmail);
		world.surfaces.set(gmail, "e".repeat(64));
		expect(await settled(world.service.start(gmail.id))).toEqual({ code: "files" });
	});

	it("doesn't start what is switched off or replaced while its files are read", async () => {
		const world = await open();
		await world.switchOn(gmail);
		await world.switchOn(slack);
		const review = await world.review(newer, "plugin.upgrade");
		await world.service.prepare(world.owner.peer, review.id);
		const started = async (id: typeof gmail.id, change: () => void) => {
			const checks = world.holdChecks();
			const starting = settled(world.service.start(id));
			await checks.reached;
			change();
			checks.release();
			return starting;
		};
		expect(await started(gmail.id, () => world.apply(world.approval(review)))).toEqual({
			code: "stale",
		});
		expect(await started(gmail.id, () => world.switchOff("disable", gmail, 2))).toEqual({
			code: "stale",
		});
		expect(await settled(world.service.start(gmail.id))).toEqual({ code: "inactive" });
		expect(await started(slack.id, () => {})).toHaveProperty("done");
	});

	it("starts the approved version for whoever asks after the approval", async () => {
		const world = await open();
		await world.switchOn(gmail);
		const review = await world.review(newer, "plugin.upgrade");
		await world.service.prepare(world.owner.peer, review.id);
		const checks = world.holdChecks();
		const early = settled(world.service.start(gmail.id));
		await checks.reached;
		world.apply(world.approval(review));
		const late = [world.service.start(gmail.id), world.service.start(gmail.id)];
		checks.release();
		expect(await early).toEqual({ code: "stale" });
		const [one, two] = await Promise.all(late);
		expect(one === two).toBe(true);
		expect(one?.generation).toBe("2");
	});

	it("runs nothing from files that changed while it was on, and goes on once they are back", async () => {
		const world = await open();
		await world.switchOn(gmail);
		const activation = await world.service.start(gmail.id);
		const instance = ulid();
		expect(await ask(activation, gmail, { value: 1 }, instance)).toEqual({ echo: 1 });
		await expect(ask(activation, gmail, { do: "exit" }, instance)).rejects.toThrow();
		const restore = changeFile(world, gmail);
		await expect(ask(activation, gmail, { value: 2 })).rejects.toThrow();
		await until(() => activation.revoked);
		// The owner approved the files, not this change of them: nothing is switched off for it.
		expect(world.registry.get(gmail.id)).toMatchObject({ generation: 1, state: "staged" });
		expect(await settled(world.service.start(gmail.id))).toEqual({ code: "files" });
		restore();
		const next = await world.service.start(gmail.id);
		expect(next === activation).toBe(false);
		expect(await ask(next, gmail, { value: 3 })).toEqual({ echo: 3 });
	});

	it("refuses other files than the approved ones, even if the registry holds them", async () => {
		const world = await open();
		await approveAround(world, gmail);
		expect(world.active(gmail)?.generation).toBe(1);
		expect(await settled(world.service.start(gmail.id))).toEqual({ code: "files" });
	});

	it("gives an instance its configuration and mode, and a new one after an upgrade", async () => {
		const world = await open();
		await world.switchOn(gmail);
		const id = ulid();
		const started = async (item: TestPlugin, mode: "full" | "read_only", label: string) => {
			const activation = await world.service.start(item.id);
			const instance = activation.instance(id, { config: { label }, accountMode: mode });
			const call = async (args: Record<string, unknown>) =>
				(await instance.callTool(item.tool, args)) as Record<string, unknown>;
			const { args } = await call({ do: "facts" });
			const { first } = await call({ do: "count" });
			expect(args).toEqual([`--account-mode=${mode}`]);
			expect(JSON.parse(String(first).slice(1))).toEqual({
				jsonrpc: "2.0",
				method: "host/bootstrap",
				params: { instance: { id, config: { label } } },
			});
			return { activation, call };
		};
		const old = await started(gmail, "full", "DYTEST one");
		expect(() => old.activation.instance(id, { config: { label: "DYTEST two" } })).toThrow();
		await world.switchOn(newer, "plugin.upgrade");
		await expect(old.call({ value: 1 })).rejects.toThrow();
		const next = await started(newer, "read_only", "DYTEST two");
		expect(await next.call({ value: 2 })).toEqual({ echo: 2 });
	});

	it("switches a plugin off for good after five crashes in ten minutes", async () => {
		const world = await open();
		await world.switchOn(gmail);
		const activation = await world.service.start(gmail.id);
		const crashes = Array.from({ length: 4 }, () => ask(activation, gmail, { do: "exit" }));
		for (const crash of await Promise.allSettled(crashes)) expect(crash.status).toBe("rejected");
		expect(activation.revoked).toBe(false);
		await expect(ask(activation, gmail, { do: "exit" })).rejects.toThrow();
		await until(() => activation.revoked);
		expect(world.registry.get(gmail.id)).toMatchObject({ generation: 2, state: "disabled" });
		await world.restart();
		expect(await settled(world.service.start(gmail.id))).toEqual({ code: "inactive" });
	});

	it("keeps a plugin on whose check answers with an error once", async () => {
		const world = await open();
		await world.switchOn(gmail);
		const activation = await world.service.start(gmail.id);
		const instance = ulid();
		const { pid } = await ask(activation, gmail, { do: "facts" }, instance);
		await ask(activation, gmail, { do: "set", failing: "server/discover" }, instance);
		world.clock.advance(60_000);
		await until(() => !isAlive(pid as number));
		expect(await ask(activation, gmail, { value: 1 }, instance)).toEqual({ echo: 1 });
		expect(world.registry.get(gmail.id)).toMatchObject({ generation: 1, state: "staged" });
		expect(world.told).toEqual([]);
	});

	it("quarantines a plugin that answers with another surface than the approved one", async () => {
		const world = await open();
		world.surfaces.set(gmail, "e".repeat(64));
		await world.switchOn(gmail);
		const activation = await world.service.start(gmail.id);
		await expect(ask(activation, gmail)).rejects.toThrow();
		await until(() => activation.revoked);
		expect(world.registry.get(gmail.id)).toMatchObject({ generation: 2, state: "quarantined" });
		expect(await settled(world.service.start(gmail.id))).toEqual({ code: "inactive" });
	});

	it("doesn't start a plugin again while that decision can't be saved", async () => {
		const world = await open();
		world.surfaces.set(gmail, "f".repeat(64));
		await world.switchOn(gmail);
		const activation = await world.service.start(gmail.id);
		world.current.clock.failed = true;
		await expect(ask(activation, gmail)).rejects.toThrow();
		await until(() => activation.revoked);
		expect(world.registry.get(gmail.id)).toMatchObject({ generation: 1, state: "staged" });
		expect(await settled(world.service.start(gmail.id))).toEqual({ code: "unavailable" });
		world.current.clock.failed = false;
		expect(await settled(world.service.start(gmail.id))).toEqual({ code: "inactive" });
		expect(world.registry.get(gmail.id)).toMatchObject({ generation: 2, state: "quarantined" });
	});

	it("takes no approval either while that decision can't be saved", async () => {
		const world = await open();
		world.surfaces.set(gmail, "f".repeat(64));
		await world.switchOn(gmail);
		const activation = await world.service.start(gmail.id);
		const review = await world.review(newer, "plugin.upgrade");
		await world.service.prepare(world.owner.peer, review.id);
		const approval = world.approval(review);
		const candidate = await world.stage(newer);
		world.current.clock.failed = true;
		await expect(ask(activation, gmail)).rejects.toThrow();
		await until(() => activation.revoked);
		const asked = () =>
			settled(world.service.open(world.owner.peer, request(candidate, "plugin.upgrade")));
		expect(await asked()).toEqual({ code: "unavailable" });
		world.current.clock.failed = false;
		expect(outcome(() => world.apply(approval))).toEqual({ code: "stale" });
		expect(await asked()).toEqual({ code: "not_found" });
		expect((await world.switchOn(newer, "plugin.upgrade")).subject.from).toMatchObject({
			registryGeneration: 2,
			state: "quarantined",
		});
		expect(world.told).toMatchObject([{ pluginId: gmail.id, state: "quarantined" }]);
	});

	it("drops that decision once the owner has switched the plugin off", async () => {
		const world = await open();
		world.surfaces.set(gmail, "f".repeat(64));
		await world.switchOn(gmail);
		const activation = await world.service.start(gmail.id);
		world.current.clock.failed = true;
		await expect(ask(activation, gmail)).rejects.toThrow();
		await until(() => activation.revoked);
		world.current.clock.failed = false;
		world.switchOff("disable", gmail, 1);
		expect(await settled(world.service.start(gmail.id))).toEqual({ code: "inactive" });
		expect(world.registry.get(gmail.id)).toMatchObject({ generation: 2, state: "disabled" });
	});

	it("ends a plugin that misused its access, and saves that later when it can't now", async () => {
		const world = await open();
		const { clock, service } = world;
		const stored = () => world.registry.get(gmail.id);
		await world.switchOn(gmail);
		const activation = await service.start(gmail.id);
		const { pid } = await ask(activation, gmail, { do: "facts" });
		const review = await world.review(newer, "plugin.upgrade");
		world.current.clock.failed = true;
		service.misused(gmail.id, activation.generation);
		expect(activation.revoked).toBe(true);
		await until(() => !isAlive(pid as number));
		expect(stored()).toMatchObject({ generation: 1, state: "staged" });
		expect(await settled(service.start(gmail.id))).toEqual({ code: "unavailable" });
		expect(outcome(() => service.review(world.owner.peer, review.id))).toEqual({
			code: "not_found",
		});
		expect(service.save()).toBe(false);

		// From here on nobody asks for the plugin.
		clock.advance(SAVE_RETRY_MS);
		await settle();
		expect(stored()).toMatchObject({ generation: 1, state: "staged" });
		expect(world.told).toEqual([]);
		world.current.clock.failed = false;
		clock.advance(SAVE_RETRY_MS);
		await settle();
		expect(stored()).toMatchObject({ generation: 2, state: "quarantined" });
		expect(world.told).toMatchObject([{ pluginId: gmail.id, state: "quarantined" }]);
		expect(service.save()).toBe(true);
		const waits = clock.waits.length;
		clock.advance(SAVE_RETRY_MS);
		await settle();
		expect(clock.waits).toHaveLength(waits);
	});

	it("doesn't blame a version for what an earlier one did", async () => {
		const world = await open();
		await world.switchOn(gmail);
		const before = await world.service.start(gmail.id);
		await world.switchOn(newer, "plugin.upgrade");
		const activation = await world.service.start(gmail.id);
		const review = await world.review(gmail, "plugin.upgrade");
		const stored = world.stored();
		for (const id of [gmail.id, slack.id, "DYTEST unknown"])
			world.service.misused(id, before.generation);
		expect(activation.revoked).toBe(false);
		expect(world.stored()).toEqual(stored);
		expect(world.service.review(world.owner.peer, review.id).id).toBe(review.id);
	});

	it("stops waiting to save a switch-off when the hub closes", async () => {
		const world = await open();
		await world.switchOn(gmail);
		const activation = await world.service.start(gmail.id);
		world.current.clock.failed = true;
		world.service.misused(gmail.id, activation.generation);
		expect(world.clock.pending().map(({ ms }) => ms)).toContain(SAVE_RETRY_MS);
		await world.lifetime.close();
		await settle();
		expect(world.clock.pending()).toEqual([]);
	});

	it("serves a plugin's requests only while its generation is the approved one", async () => {
		const world = await open();
		await world.switchOn(gmail);
		const activation = await world.service.start(gmail.id);
		const instance = ulid();
		const log = {
			do: "host",
			method: "host/log",
			params: { level: "info", message: "DYTEST message" },
		};
		expect(await ask(activation, gmail, log, instance)).toEqual({ answer: { result: null } });
		expect(world.calls).toMatchObject([
			{
				method: "host/log",
				context: { pluginId: gmail.id, generation: "1", instanceId: instance },
			},
		]);
		// The records alone, without the service that would end the process.
		await approveAround(world, gmail);
		expect(world.active(gmail)?.generation).toBe(2);
		expect(await ask(activation, gmail, log, instance)).toEqual({ answer: { error: "DENIED" } });
		world.current.database.write((scope) => world.registry.disable(scope, gmail.id, 2));
		expect(await ask(activation, gmail, log, instance)).toEqual({ answer: { error: "DENIED" } });
		expect(world.calls).toHaveLength(1);
	});

	it("doesn't carry a review or its approval over a restart", async () => {
		const world = await open();
		const review = await world.review(gmail);
		await world.service.prepare(world.owner.peer, review.id);
		const candidate = await world.stage(gmail);
		await world.restart();
		const { service, owner } = world;
		expect(outcome(() => service.review(owner.peer, review.id))).toEqual({ code: "not_found" });
		expect(outcome(() => world.apply(world.approval(review)))).toEqual({ code: "stale" });
		expect(world.active(gmail)).toBeUndefined();
		expect(await world.stage(gmail)).toEqual(candidate);
		await world.switchOn(gmail);
		expect(world.active(gmail)?.generation).toBe(1);
	});

	it("does nothing any more once the hub is closing", async () => {
		const world = await open();
		const review = await world.review(gmail);
		await world.service.prepare(world.owner.peer, review.id);
		const approval = world.approval(review);
		await world.switchOn(slack);
		const before = world.stored();
		await world.lifetime.close();
		const { service, owner } = world;
		const calls: ((service: PluginActivations) => unknown)[] = [
			() => service.stage(gmail.id, gmail.version),
			() => service.open(owner.peer, {}),
			() => service.prepare(owner.peer, review.id),
			() => service.start(slack.id),
			() => service.review(owner.peer, review.id),
			() => service.cancel(owner.peer, review.id),
			() => world.apply(approval),
			() => world.switchOff("disable", slack, 1),
		];
		for (const call of calls)
			expect(await settled(Promise.resolve().then(() => call(service)))).toEqual({
				code: "unavailable",
			});
		expect(world.stored()).toEqual(before);
	});
});
