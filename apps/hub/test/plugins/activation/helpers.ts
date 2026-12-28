import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { aiProviderV1 } from "@draftyak/protocol/ai-provider-v1";
import { channelV1 } from "@draftyak/protocol/channel-v1";
import { surfaceDigest } from "@draftyak/protocol/digests";
import { extensionDeclaration } from "@draftyak/protocol/extension";
import { STATEMENT_TTL_MS } from "@draftyak/protocol/statements";
import { AdminStatement } from "@draftyak/protocol/statements/admin";
import { expect } from "vitest";
import { Authorizer } from "../../../src/authz/authorizer.ts";
import { NativeDeviceTls } from "../../../src/authz/native-peer.ts";
import type {
	AdminAcceptContext,
	AdminAcceptedFacts,
} from "../../../src/identity/challenges-admin.ts";
import type { Clock } from "../../../src/kernel/clock.ts";
import { newId } from "../../../src/kernel/ids.ts";
import { HUB_NAMESPACES } from "../../../src/kernel/namespaces.ts";
import {
	type ActivePluginInstance,
	activePluginInstance,
	openPluginActivations,
	PluginActivationError,
	type PluginActivations,
	type PluginActivationsOptions,
	type PluginApprovals,
	type PluginReview,
	type SwitchedOffInstance,
	stageShippedPlugins,
} from "../../../src/plugins/activation/index.ts";
import { PluginActivationLifetime } from "../../../src/plugins/activation/lifetime.ts";
import type { PluginRelease } from "../../../src/plugins/activation/release.ts";
import {
	type BundledPluginId,
	type InstalledPlugin,
	openNativePluginInstaller,
} from "../../../src/plugins/installer/index.ts";
import type { PluginCandidateRecord, PluginRegistry } from "../../../src/plugins/registry/index.ts";
import type { PluginActivation, PluginHostHandler } from "../../../src/plugins/supervisor/index.ts";
import type { HubStore, SqlTransaction, SqlValue } from "../../../src/store/store.ts";
import {
	device,
	idOf,
	type NativeFixture,
	owner,
	type TestDevice,
} from "../../authz/native-fixture.ts";
import { FakeClock } from "../../kernel/fake-clock.ts";
import { type Bundle, bundle, fixture as installerFixture } from "../installer-fixtures.ts";
import { fixture, removeFixtures, restore } from "../registry/helpers.ts";
import { type HostCall, LINE_PLUGIN, recordingHost, ulid } from "../supervisor-helpers.ts";

export type Outcome = { readonly code: string } | { readonly done: unknown };

/** One of the bundled plugins, with an entry that answers as its contract asks. */
export interface TestPlugin {
	readonly id: BundledPluginId;
	readonly version: string;
	readonly bundle: Bundle;
	readonly surfaceDigest: string;
	readonly tool: string;
}
export function plugin(id: BundledPluginId = "channel-gmail", version = "1.0.0"): TestPlugin {
	const contract = id.startsWith("channel-") ? channelV1 : aiProviderV1;
	const capabilities = { extensions: { [contract.id]: extensionDeclaration(contract) } };
	const tools = Object.entries(contract.tools)
		.filter(([, tool]) => tool.optional !== true)
		.map(([name]) => name);
	return {
		id,
		version,
		bundle: bundle(id, {
			version,
			body: `import { start } from "./line-plugin.mjs";\nstart(${JSON.stringify({ capabilities, tools })});\n`,
			extras: [{ name: "package/line-plugin.mjs", body: LINE_PLUGIN }],
		}),
		surfaceDigest: surfaceDigest(
			capabilities,
			tools.map((name) => ({ name, inputSchema: { type: "object" } })),
		),
		tool: tools[0] ?? "",
	};
}

/** Stands in for a session's signed release, which only the packaged app has. */
export async function signedRelease(session: unknown, item: TestPlugin): Promise<PluginRelease> {
	const installer = await openNativePluginInstaller(session);
	return {
		appVersion: "3.2.1",
		versions: [{ id: item.id, version: item.version }],
		archive: async () => item.bundle.archive,
		check: async (id, version) => ({
			installed: await installer.inspect(id, version, item.bundle.archive),
			surfaceDigest: item.surfaceDigest,
		}),
		assertCurrent: () => {},
	};
}

/** Resolves once everything is done that the service has begun to make ready by itself. */
export const madeReady = (service: PluginActivations): Promise<unknown> =>
	stageShippedPlugins(service, { versions: [] });

/** Stands in for the approval service: an approval is spent once, inside the transaction. */
class Approvals implements PluginApprovals {
	readonly #facts = new WeakMap<object, AdminAcceptedFacts>();
	give(facts: AdminAcceptedFacts): AdminAcceptContext {
		const context = Object.freeze({}) as unknown as AdminAcceptContext;
		this.#facts.set(context, facts);
		return context;
	}
	consume(context: AdminAcceptContext, sql: SqlTransaction): AdminAcceptedFacts {
		const facts = this.#facts.get(context);
		if (!facts) throw new Error("DYTEST unknown approval");
		sql.run("INSERT INTO main.spent_approvals(id) VALUES(?)", [facts.challengeId]);
		return facts;
	}
}

export interface ApprovalChanges {
	readonly statement?: Partial<AdminStatement>;
	readonly facts?: Partial<AdminAcceptedFacts>;
}
/** What an approval service hands over once the device's PIN approval of a review is checked. */
export function acceptedFacts(
	native: NativeFixture,
	clock: Clock,
	review: PluginReview,
	by: TestDevice,
	{ statement, facts }: ApprovalChanges = {},
): AdminAcceptedFacts {
	const grant = native.store.read((sql) =>
		native.authorizer.requirePeerKind(sql, by.peer, review.kind),
	);
	const now = { wall: clock.wallMs(), mono: clock.monotonicMs() };
	return {
		statement: AdminStatement.parse({
			v: 1,
			hub: native.identity.hid,
			epoch: grant.epoch,
			device: grant.deviceId,
			nonce: randomBytes(16).toString("base64url"),
			iat: now.wall,
			exp: now.wall + STATEMENT_TTL_MS,
			op: review.id,
			kind: review.kind,
			digest: review.digest,
			...statement,
		}),
		peer: by.peer,
		operationVersion: review.subject.to.registryGeneration,
		owner: grant.userId,
		epoch: grant.epoch,
		deviceId: grant.deviceId,
		approvalKey: grant.approvalKey,
		now,
		challengeId: newId(),
		...facts,
	};
}
type RegistryFixture = Awaited<ReturnType<typeof fixture>>;
export type DevicePreset = "desktop" | "mobile" | "none";

/** One hub with an owner's device, the plugins of one app release and the service under test. */
export class World {
	readonly current: RegistryFixture;
	readonly clock: FakeClock = new FakeClock(Date.now());
	plugins: readonly TestPlugin[];
	readonly calls: HostCall[];
	readonly approvals: Approvals = new Approvals();
	/** What the app release says a version answers with, when it isn't what the plugin says. */
	readonly surfaces: Map<TestPlugin, string> = new Map();
	releaseCurrent: boolean = true;
	/** Each package the release has handed out so far, for unpacking. */
	readonly handedOut: TestPlugin[] = [];
	/** What happens before it hands one out; it can take its time, or fail. */
	handOut: (item: TestPlugin) => Promise<void> | void = () => {};
	/** What the service has told of, unless a test puts something else in its place. */
	readonly told: SwitchedOffInstance[] = [];
	switchedOff: (instance: SwitchedOffInstance) => void = (instance) => {
		this.told.push(instance);
	};
	/** The instances whose surface an approval has changed, in the approval's own write. */
	readonly changed: string[] = [];
	surfaceReplaced: PluginActivationsOptions["surfaceReplaced"] = (_sql, instance) => {
		this.changed.push(instance);
	};
	owner!: TestDevice;
	registry!: PluginRegistry;
	service!: PluginActivations;
	lifetime!: PluginActivationLifetime;
	#hold: { readonly entered: () => void; readonly wait: Promise<void> } | undefined;
	readonly #folder: string;
	readonly #host: PluginHostHandler;
	#files: Awaited<ReturnType<RegistryFixture["files"]["open"]>>;

	private constructor(
		current: RegistryFixture,
		folder: string,
		plugins: readonly TestPlugin[],
		files: Awaited<ReturnType<RegistryFixture["files"]["open"]>>,
	) {
		this.current = current;
		this.plugins = plugins;
		this.#folder = folder;
		this.#files = files;
		const host = recordingHost();
		this.calls = host.calls;
		this.#host = host as unknown as PluginHostHandler;
	}
	static async open(
		plugins: readonly TestPlugin[],
		openNative?: Parameters<typeof fixture>[3],
	): Promise<World> {
		const { dir } = installerFixture();
		for (const name of ["data", "run"]) mkdirSync(path.join(dir, name), { mode: 0o700 });
		const approvals = path.join(dir, "approvals");
		mkdirSync(approvals);
		writeFileSync(
			path.join(approvals, "0001_spent.sql"),
			"CREATE TABLE spent_approvals(id TEXT PRIMARY KEY NOT NULL) STRICT;\n",
		);
		const bundles = plugins.map((item) => item.bundle);
		const current = await fixture(
			true,
			bundles,
			{ pluginactivation: HUB_NAMESPACES.pluginactivation, approvals },
			openNative,
		);
		const world = new World(current, dir, plugins, await current.files.open(bundles));
		const [first] = current.native.devices;
		if (!first) throw new Error("DYTEST missing owner device");
		world.owner = first;
		world.registry = await current.open();
		await world.start();
		return world;
	}

	get native(): RegistryFixture["native"] {
		return this.current.native;
	}
	get folders(): { readonly dataRoot: string; readonly stdioRoot: string } {
		return {
			dataRoot: path.join(this.#folder, "data"),
			stdioRoot: path.join(this.#folder, "run"),
		};
	}
	/** Opens the service on what the database holds; `null` leaves the approval service out. */
	async start(approvals: PluginApprovals | null = this.approvals): Promise<void> {
		this.lifetime = new PluginActivationLifetime();
		this.service = await openPluginActivations({
			hub: this.native.identity.hid,
			store: this.native.store,
			database: this.current.database,
			authorizer: this.native.authorizer,
			audit: this.native.audit,
			registry: this.registry,
			release: this.release(),
			lifetime: this.lifetime,
			...this.folders,
			host: this.#host,
			...(approvals ? { approvals } : {}),
			switchedOff: (instance) => this.switchedOff(instance),
			surfaceReplaced: (sql, instance) => this.surfaceReplaced(sql, instance),
			clock: this.clock,
		});
	}
	/**
	 * The hub stops and starts again on the same data, perhaps from another app release, and the
	 * owner's device reconnects.
	 */
	async restart(release: readonly TestPlugin[] = this.plugins): Promise<void> {
		await this.lifetime.close();
		const bundles = release.map((item) => item.bundle);
		this.registry = await this.current.reopen(bundles);
		this.#files = await this.current.files.open(bundles);
		this.plugins = release;
		const { native } = this;
		native.authorizer = new Authorizer(native.registry);
		native.tls = new NativeDeviceTls(native.registry, native.identity, (peer) => {
			const resolve = native.waiting.shift();
			if (resolve) resolve(peer);
			else native.nextPeers.push(peer);
		});
		native.port = await native.tls.listen();
		this.owner = await device(native, this.owner);
		await this.start();
	}
	/** The hub's data comes back from a backup, and the owner pairs a device again. */
	async restore(): Promise<void> {
		restore(this.native);
		this.owner = await this.addDevice("desktop");
	}
	async close(): Promise<void> {
		await this.lifetime.close();
		await this.current.close();
	}

	#plugin(id: BundledPluginId, version: string): TestPlugin {
		const found = this.plugins.find((item) => item.id === id && item.version === version);
		if (!found) throw new Error("DYTEST not in this release");
		return found;
	}
	/** The release holds every plugin of this world, and wants the last version of each reviewed. */
	release(): PluginRelease {
		return {
			appVersion: "3.2.1",
			versions: [...new Map(this.plugins.map(({ id, version }) => [id, version]))].map(
				([id, version]) => ({ id, version }),
			),
			archive: async (id, version) => {
				const item = this.#plugin(id, version);
				this.handedOut.push(item);
				await this.handOut(item);
				return item.bundle.archive;
			},
			check: async (id, version) => {
				const item = this.#plugin(id, version);
				const hold = this.#hold;
				if (hold) {
					hold.entered();
					await hold.wait;
				}
				const installed: InstalledPlugin = await this.#files.inspect(
					id,
					version,
					item.bundle.archive,
				);
				return { installed, surfaceDigest: this.surfaces.get(item) ?? item.surfaceDigest };
			},
			assertCurrent: () => {
				if (!this.releaseCurrent) throw new Error("DYTEST another release");
			},
		};
	}
	/** Holds back every file check from now on until it is released. */
	holdChecks(): { readonly reached: Promise<void>; release(): void } {
		const reached = Promise.withResolvers<void>();
		const wait = Promise.withResolvers<void>();
		this.#hold = { entered: () => reached.resolve(), wait: wait.promise };
		return {
			reached: reached.promise,
			release: () => {
				this.#hold = undefined;
				wait.resolve();
			},
		};
	}

	stage(item: TestPlugin): Promise<PluginCandidateRecord> {
		return this.service.stage(item.id, item.version);
	}
	async review(
		item: TestPlugin,
		kind: PluginReview["kind"] = "plugin.install",
		by: TestDevice = this.owner,
	): Promise<PluginReview> {
		return this.service.open(by.peer, request(await this.stage(item), kind));
	}
	/** The owner's approval of this review, or one that differs from it. */
	approval(
		review: PluginReview,
		changes: ApprovalChanges = {},
		by: TestDevice = this.owner,
	): AdminAcceptContext {
		return this.approvals.give(acceptedFacts(this.native, this.clock, review, by, changes));
	}
	apply(approval: AdminAcceptContext): void {
		this.service.write((scope) => this.service.apply(scope, approval));
	}
	/** From the unpacked package to the switched-on version, each step as the owner takes it. */
	async switchOn(
		item: TestPlugin,
		kind: PluginReview["kind"] = "plugin.install",
	): Promise<PluginReview> {
		const review = await this.review(item, kind);
		await this.service.prepare(this.owner.peer, review.id);
		this.apply(this.approval(review));
		return review;
	}
	switchOff(how: "disable" | "quarantine", item: TestPlugin, generation: number): void {
		this.service.write((scope) => this.service[how](scope, item.id, generation));
	}
	active(item: TestPlugin): ActivePluginInstance | undefined {
		return this.native.store.read((sql) => activePluginInstance(sql, item.id));
	}
	/** Everything an approval or a switch-off can change. */
	stored(): unknown {
		return this.native.store.read((sql) => ({
			selections: sql.all("SELECT * FROM main.plugin_generations ORDER BY plugin_id"),
			instances: sql.all("SELECT * FROM main.plugin_instances ORDER BY plugin_id"),
			spent: sql.all("SELECT * FROM main.spent_approvals ORDER BY id"),
			events: sql.get("SELECT count(*) AS n FROM main.events"),
			audit: sql.get("SELECT count(*) AS n FROM main.audit_events"),
		}));
	}
	/** Another connected device; `none` is one the owner hasn't confirmed yet. */
	async addDevice(preset: DevicePreset): Promise<TestDevice> {
		const { native } = this;
		const client = await device(native);
		const { epoch } = native.registry.currentState();
		const at = Date.now();
		client.id = newId();
		const confirmed = {
			desktop: [31, epoch, "recovery", "desktop", null, at],
			mobile: [7, epoch, "approver", "mobile", idOf(this.owner), at],
			none: [0, null, null, null, null, null],
		}[preset];
		native.store.write((sql) =>
			sql.run(
				"INSERT INTO main.devices(id,user_id,role,name,spki_sha256,approval_key,claim_window,paired_epoch,paired_at,capabilities,confirmed_epoch,confirmed_via,confirmed_preset,confirmed_by,confirmed_at) VALUES(?,?,'device','DYTEST other',?,?,'pairing',?,?,?,?,?,?,?,?)",
				[
					idOf(client),
					owner(native),
					client.transportSpkiSha256,
					client.signingKey,
					epoch,
					at,
					...confirmed,
				],
			),
		);
		return client;
	}
}

/**
 * What the database would hold if another plugin were on as well: the first one's rows once more,
 * under the other id.
 */
export function repeatRows(
	store: HubStore,
	from: string,
	to: string,
): { readonly instanceId: string; readonly registryId: string; readonly versionId: string } {
	const [instanceId, registryId, versionId] = [newId(), newId(), newId()] as const;
	store.write((sql) => {
		const repeat = (table: string, changes: Readonly<Record<string, string>>): void => {
			const row = sql.get<Record<string, SqlValue>>(
				`SELECT * FROM main.${table} WHERE plugin_id=?`,
				[from],
			);
			if (!row) throw new Error("DYTEST plugin off");
			const values = Object.values({ ...row, plugin_id: to, ...changes });
			sql.run(
				`INSERT INTO main.${table}(${Object.keys(row).join()}) VALUES(${values.map(() => "?").join()})`,
				values,
			);
		};
		repeat("plugin_versions", { id: versionId });
		repeat("plugin_registry_identities", { id: registryId });
		repeat("plugin_generations", { id: registryId, version_id: versionId });
		repeat("plugin_instances", {
			id: instanceId,
			registry_id: registryId,
			version_id: versionId,
			operation_id: newId(),
		});
	});
	return { instanceId, registryId, versionId };
}

export function request(
	{ registryId, versionId }: Pick<PluginCandidateRecord, "registryId" | "versionId">,
	kind: PluginReview["kind"] = "plugin.install",
): unknown {
	return { kind, ids: [registryId, versionId] };
}

export async function ask(
	activation: PluginActivation,
	{ tool }: TestPlugin,
	args: Record<string, unknown> = {},
	instance: string = ulid(),
): Promise<Record<string, unknown>> {
	return (await activation.instance(instance).callTool(tool, args)) as Record<string, unknown>;
}

function outcomeOf(error: unknown): Outcome {
	if (!(error instanceof PluginActivationError)) throw error;
	expect(error.message).toBe("Native plugin activation unavailable.");
	expect(Object.keys(error).sort()).toEqual(["code", "name"]);
	return { code: error.code };
}
/** The fixed code the service refused with; anything else fails the test. */
export function outcome(work: () => unknown): Outcome {
	try {
		return { done: work() };
	} catch (error) {
		return outcomeOf(error);
	}
}
export async function settled(work: Promise<unknown>): Promise<Outcome> {
	try {
		return { done: await work };
	} catch (error) {
		return outcomeOf(error);
	}
}

export { removeFixtures };
