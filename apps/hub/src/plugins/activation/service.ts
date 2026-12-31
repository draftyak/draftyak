import { OperationRequest } from "@draftyak/protocol/device-api";
import { jcsSha256 } from "@draftyak/protocol/hash";
import type { HostMethod, HostMethods } from "@draftyak/protocol/host-channel";
import { STATEMENT_TTL_MS } from "@draftyak/protocol/statements";
import type { AuditChain } from "../../audit/chain.ts";
import type { Authorizer } from "../../authz/authorizer.ts";
import { AuthzError } from "../../authz/errors.ts";
import type { NativeDevicePeer } from "../../authz/native-peer.ts";
import { isThenable } from "../../extensions/values.ts";
import type { AdminAcceptContext, AdminAcceptedFacts } from "../../identity/challenges-admin.ts";
import { dataCopy } from "../../identity/challenges-support.ts";
import type { DeviceGrant } from "../../identity/devices.ts";
import type { WorkDatabase, WorkScope } from "../../jobs/database.ts";
import { MAX_WAIT_MS, systemClock, type TimerClock } from "../../kernel/clock.ts";
import { newId } from "../../kernel/ids.ts";
import type { HubStore, SqlReader, SqlTransaction } from "../../store/store.ts";
import { validateDiscovery } from "../discovery/index.ts";
import {
	BUNDLED_PLUGINS,
	type BundledPlugin,
	type BundledPluginId,
	type InstalledPlugin,
} from "../installer/index.ts";
import {
	type PluginCandidateRecord,
	type PluginRecord,
	type PluginRegistry,
	PluginRegistryError,
	type PluginSelection,
} from "../registry/index.ts";
import { encode } from "../registry/values.ts";
import { deepFreeze } from "../supervisor/generation.ts";
import {
	type ActivationRevokeReason,
	createPluginSupervisor,
	type PluginActivation,
	type PluginHostHandler,
	PluginHostRefusal,
	type PluginHostRequestContext,
	type PluginSupervisor,
	type SupervisorEvent,
} from "../supervisor/index.ts";
import { PluginActivationError, refuseActivation } from "./errors.ts";
import {
	type ApprovedInstance,
	approvedInstance,
	recordInstance,
	reviewedSurface,
	type SwitchedOffInstance,
	switchedOffInstance,
} from "./instances.ts";
import type { PluginActivationLifetime } from "./lifetime.ts";
import type { CheckedPlugin, PluginRelease } from "./release.ts";
import {
	inventoryDigest,
	type PluginReview,
	type PluginReviewKind,
	type PluginReviewSubject,
	reviewKind,
	reviewSubject,
} from "./review.ts";

/** How long after the files were checked an approval of them can still be applied. */
export const CHECK_TTL_MS = 30_000;
/** The wait before the hub tries again to save what it switched off itself. */
export const SAVE_RETRY_MS: number = MAX_WAIT_MS;

export interface PluginApprovals {
	/** Spends the owner's PIN approval of a plugin review inside this transaction. */
	consume(context: AdminAcceptContext, sql: SqlTransaction, scope: WorkScope): AdminAcceptedFacts;
}
export interface PluginActivationsOptions {
	/** This hub's id, which every approval of it names. */
	readonly hub: string;
	readonly store: HubStore;
	readonly database: WorkDatabase;
	readonly authorizer: Authorizer;
	readonly audit: AuditChain;
	readonly registry: PluginRegistry;
	readonly release: PluginRelease;
	readonly lifetime: PluginActivationLifetime;
	/** Every plugin that the session admits; by default only the hub's own. */
	readonly plugins?: readonly BundledPlugin[];
	/** The supervisor's two folders; both exist already and are private to the hub. */
	readonly dataRoot: string;
	readonly stdioRoot: string;
	/** Answers what a running plugin asks of the hub. */
	readonly host: PluginHostHandler;
	/** Without it nothing can be switched on. What is on already still runs, and can be switched off. */
	readonly approvals?: PluginApprovals | undefined;
	/**
	 * Stops what the plugin's accounts still have waiting, such as unsent messages. Called after the
	 * commit of each switch-off, before anything else can run, and again when the service opens while
	 * the plugin is off. It can't undo the switch-off: if it throws, the plugin stays off, and can't be
	 * switched on again until a later call succeeds. Nothing waits for a promise, so returning one
	 * counts as a failure too.
	 */
	readonly switchedOff: (instance: SwitchedOffInstance) => void;
	/**
	 * The same for a version that answers with another surface than the one approved before it. It
	 * runs in the write that switches the version on, because nothing says afterwards that something
	 * is left to stop. If it throws, the approval isn't spent and the last version stays on.
	 */
	readonly surfaceReplaced: (sql: SqlTransaction, pluginInstanceId: string) => void;
	readonly clock?: TimerClock;
}
export interface PluginActivations {
	/**
	 * Unpacks a version of the running app release for review, and again if its files are gone or
	 * damaged. It doesn't select it.
	 */
	stage(id: BundledPluginId, version: string): Promise<PluginCandidateRecord>;
	/** Whether the plugin is switched on at this very version. */
	isOn(id: BundledPluginId, version: string): boolean;
	/**
	 * Asks to switch a staged version on, with the contract's operation request. One operation per
	 * plugin can be open at a time, for two minutes, and only for the device that opened it.
	 */
	open(peer: NativeDevicePeer, request: unknown): Promise<PluginReview>;
	review(peer: NativeDevicePeer, operationId: string): PluginReview;
	cancel(peer: NativeDevicePeer, operationId: string): void;
	/** Checks the unpacked files again. An approval is applied only right after this. */
	prepare(peer: NativeDevicePeer, operationId: string): Promise<void>;
	/** The transaction that `apply`, `disable` and `quarantine` share with their caller. */
	write<T>(work: (scope: WorkScope, sql: SqlTransaction) => T): T;
	/** Spends the approval and switches the reviewed version on, or does neither. */
	apply(scope: WorkScope, context: AdminAcceptContext): void;
	disable(scope: WorkScope, id: BundledPluginId, expectedGeneration: number): PluginSelection;
	quarantine(scope: WorkScope, id: BundledPluginId, expectedGeneration: number): PluginSelection;
	/** Lets the plugin's approved generation run. A process starts with its first call. */
	start(id: BundledPluginId): Promise<PluginActivation>;
	/**
	 * Quarantines a running generation that broke the hub's rules. Its processes end at once. If that
	 * can't be saved now, the plugin stays off all the same, and it is tried again until it is.
	 */
	misused(id: string, generation: string): void;
	/** Tries that once more before the hub stops, as its next start knows only what is saved then. */
	save(): boolean;
}

type DeviceFacts = Pick<DeviceGrant, "deviceId" | "userId" | "epoch" | "approvalKey">;
/** Only in memory: a restart ends it, and its approval then has nothing left to apply to. */
interface Operation {
	readonly id: string;
	readonly asked: PluginReviewSubject;
	readonly digest: string;
	readonly candidate: PluginCandidateRecord;
	readonly device: DeviceFacts;
	readonly openedMono: number;
	readonly expiresAt: number;
	/** The file check that was asked for last. No other one counts. */
	check: symbol | undefined;
	checkedMono: number | undefined;
}
interface SwitchOff {
	readonly state: "disabled" | "quarantined";
	readonly generation: number;
}
interface Plugin {
	readonly id: BundledPluginId;
	opening: boolean;
	operation: Operation | undefined;
	/** The last one started. Once revoked it stays until all its processes have ended. */
	activation: PluginActivation | undefined;
	starting: Promise<PluginActivation> | undefined;
	/** What the hub decided itself and the database doesn't hold yet. */
	unsaved: SwitchOff | undefined;
	/** Whether `switchedOff` has dealt with the plugin's last switch-off, if there was one. */
	told: boolean;
}
type PluginRequest = { readonly kind: PluginReviewKind; readonly ids: readonly string[] };

function activationError(error: unknown): PluginActivationError {
	if (error instanceof PluginActivationError) return error;
	if (error instanceof AuthzError && error.code !== "UNAVAILABLE")
		return new PluginActivationError("forbidden");
	if (error instanceof PluginRegistryError) {
		if (error.code === "conflict") return new PluginActivationError("stale");
		if (error.code === "install") return new PluginActivationError("files");
		if (error.code === "release") return new PluginActivationError("release");
		if (error.code === "input") return new PluginActivationError("input");
	}
	return new PluginActivationError();
}
function sameDevice(left: DeviceFacts, right: DeviceFacts): boolean {
	return (
		left.deviceId === right.deviceId &&
		left.userId === right.userId &&
		left.epoch === right.epoch &&
		left.approvalKey === right.approvalKey
	);
}
function readRequest(raw: unknown): PluginRequest {
	let request: OperationRequest;
	try {
		request = OperationRequest.parse(dataCopy(raw));
	} catch {
		return refuseActivation("input");
	}
	const { kind, ids } = request;
	return kind === "plugin.install" || kind === "plugin.upgrade"
		? { kind, ids }
		: refuseActivation("input");
}

class Activations implements PluginActivations {
	readonly #options: PluginActivationsOptions;
	readonly #clock: TimerClock;
	readonly #supervisor: PluginSupervisor;
	readonly #plugins: ReadonlyMap<string, Plugin>;
	/** The plugins each open transaction of `write` has changed so far. */
	readonly #changes = new WeakMap<WorkScope, Map<Plugin, ActivationRevokeReason>>();
	/** Aborted once the hub closes. */
	readonly #ended = new AbortController();
	#saving = false;

	constructor(options: PluginActivationsOptions, supervisor: PluginSupervisor) {
		this.#options = options;
		this.#clock = options.clock ?? systemClock;
		this.#supervisor = supervisor;
		const { plugins = BUNDLED_PLUGINS } = options;
		this.#plugins = new Map(
			plugins.map(({ id }): [string, Plugin] => [
				id,
				{
					id,
					opening: false,
					operation: undefined,
					activation: undefined,
					starting: undefined,
					unsaved: undefined,
					told: false,
				},
			]),
		);
	}

	stage(id: BundledPluginId, version: string): Promise<PluginCandidateRecord> {
		return this.#track(async () => {
			const { registry, release } = this.#options;
			const found = registry.findCandidate(id, version);
			if (found && (await registry.isUnpacked(found))) return found;
			const generation = registry.selection(id)?.generation ?? 0;
			const archive = await release.archive(id, version);
			// What ran before the last switch-off or upgrade may still run from these files.
			const { activation } = this.#plugin(id);
			if (activation?.revoked && (await activation.revoke("upgrade")).cleanupFailures !== 0)
				return refuseActivation();
			return found
				? registry.unpackCandidate(found, archive)
				: registry.reserveBundledCandidate(id, version, archive, generation);
		});
	}

	isOn(id: BundledPluginId, version: string): boolean {
		const { lifetime, plugins, registry, store } = this.#options;
		try {
			if (lifetime.closing) return refuseActivation();
			const approved = store.read((sql) => approvedInstance(sql, id, plugins));
			return approved !== undefined && registry.selection(id)?.version === version;
		} catch (error) {
			throw activationError(error);
		}
	}

	open(peer: NativeDevicePeer, raw: unknown): Promise<PluginReview> {
		return this.#track(async () => {
			if (!this.#options.approvals) return refuseActivation();
			const request = readRequest(raw);
			const { candidate, device } = this.#run((scope, sql) =>
				this.#requested(scope, sql, peer, request),
			);
			const plugin = this.#plugin(candidate.pluginId);
			if (plugin.opening || (plugin.operation && this.#remainingMs(plugin.operation) > 0))
				return refuseActivation("conflict");
			plugin.opening = true;
			try {
				const surfaceDigest = await this.#check(candidate);
				// Nothing is switched on again before the last switch-off has been dealt with.
				if (!this.#save(plugin)) return refuseActivation();
				if (!this.#tell(plugin)) return refuseActivation("unsettled");
				const now = this.#run((scope, sql) => this.#requested(scope, sql, peer, request));
				if (now.candidate.id !== candidate.id || !sameDevice(now.device, device))
					return refuseActivation("stale");
				const { appVersion } = this.#options.release;
				const asked = deepFreeze(reviewSubject(candidate, appVersion, surfaceDigest));
				const at = this.#clock.wallMs();
				plugin.operation = {
					id: newId(at),
					asked,
					digest: jcsSha256(asked.subject),
					candidate,
					device,
					openedMono: this.#clock.monotonicMs(),
					expiresAt: at + STATEMENT_TTL_MS,
					check: undefined,
					checkedMono: undefined,
				};
				return this.#review(plugin.operation);
			} finally {
				plugin.opening = false;
			}
		});
	}

	review(peer: NativeDevicePeer, operationId: string): PluginReview {
		return this.#run((scope, sql) => {
			const operation = this.#own(sql, peer, operationId);
			this.#assertCurrent(scope, operation);
			return this.#review(operation);
		});
	}

	cancel(peer: NativeDevicePeer, operationId: string): void {
		const { candidate } = this.#run((_scope, sql) => this.#own(sql, peer, operationId));
		this.#plugin(candidate.pluginId).operation = undefined;
	}

	prepare(peer: NativeDevicePeer, operationId: string): Promise<void> {
		return this.#track(async () => {
			const operation = this.#run((scope, sql) => {
				const own = this.#own(sql, peer, operationId);
				this.#assertCurrent(scope, own);
				return own;
			});
			const check = Symbol();
			operation.check = check;
			operation.checkedMono = undefined;
			const { asked, candidate } = operation;
			const surfaceDigest = await this.#check(candidate).catch(() => undefined);
			if (surfaceDigest !== asked.subject.to.surfaceDigest) {
				// Whatever another check found meanwhile.
				operation.checkedMono = undefined;
				refuseActivation("files");
			}
			if (this.#plugin(candidate.pluginId).operation !== operation || operation.check !== check)
				refuseActivation("stale");
			operation.checkedMono = this.#clock.monotonicMs();
		});
	}

	write<T>(work: (scope: WorkScope, sql: SqlTransaction) => T): T {
		const { database, lifetime } = this.#options;
		if (lifetime.closing) return refuseActivation();
		const changes = new Map<Plugin, ActivationRevokeReason>();
		const result = database.write((scope) => {
			this.#changes.set(scope, changes);
			return work(scope, database.sql(scope));
		});
		// Committed: in this same turn, before a plugin can ask for anything more.
		for (const [plugin, reason] of changes) {
			plugin.operation = undefined;
			void plugin.activation?.revoke(reason);
		}
		for (const plugin of changes.keys()) {
			plugin.told = false;
			this.#tell(plugin);
		}
		return result;
	}

	apply(scope: WorkScope, context: AdminAcceptContext): void {
		this.#change(scope, (sql, changes) => {
			const { registry, release, audit, hub, plugins, surfaceReplaced } = this.#options;
			const facts = this.#spend(scope, sql, context);
			const { statement, deviceId, owner: userId, epoch, approvalKey } = facts;
			const operation = this.#operation(statement.op) ?? refuseActivation("stale");
			const { asked, candidate, checkedMono, device, digest } = operation;
			const { to } = asked.subject;
			if (
				statement.kind !== asked.kind ||
				statement.digest !== digest ||
				statement.hub !== hub ||
				statement.epoch !== asked.subject.epoch ||
				statement.device !== device.deviceId ||
				facts.operationVersion !== to.registryGeneration ||
				!sameDevice(device, { deviceId, userId, epoch, approvalKey })
			)
				refuseActivation("approval");
			this.#assertCurrent(scope, operation);
			if (checkedMono === undefined || this.#clock.monotonicMs() - checkedMono > CHECK_TTL_MS)
				refuseActivation("files");
			release.assertCurrent();
			const surface = reviewedSurface(sql, candidate.pluginId);
			const selected = registry.selectCandidate(scope, candidate);
			const at = this.#clock.wallMs();
			const approval = {
				pluginId: selected.pluginId,
				registryId: selected.id,
				versionId: selected.versionId,
				epoch: selected.epoch,
				generation: selected.generation,
				artifactDigest: to.inventoryDigest,
				surfaceDigest: to.surfaceDigest,
				reviewDigest: digest,
				operationId: operation.id,
				at,
			};
			const instance = recordInstance(sql, approval, plugins);
			audit.append(sql, {
				id: newId(at),
				at,
				action: "plugin.activated",
				actor: { kind: "device", id: deviceId },
				refs: {
					plugin: selected.id,
					version: selected.versionId,
					instance,
					operation: operation.id,
				},
			});
			if (surface !== undefined && surface !== to.surfaceDigest) surfaceReplaced(sql, instance);
			// The last word before the commit: the approving device's rights, and the time.
			if (
				!sameDevice(device, this.#admit(sql, facts.peer, asked.kind)) ||
				this.#remainingMs(operation) === 0
			)
				refuseActivation("stale");
			changes.set(this.#plugin(selected.pluginId), "upgrade");
		});
	}

	disable(scope: WorkScope, id: BundledPluginId, expectedGeneration: number): PluginSelection {
		return this.#change(scope, (_sql, changes) => {
			const plugin = this.#plugin(id);
			changes.set(plugin, "disable");
			return this.#options.registry.disable(scope, plugin.id, expectedGeneration);
		});
	}
	quarantine(scope: WorkScope, id: BundledPluginId, expectedGeneration: number): PluginSelection {
		return this.#change(scope, (_sql, changes) => {
			const plugin = this.#plugin(id);
			changes.set(plugin, "quarantine");
			return this.#options.registry.quarantine(scope, plugin.id, expectedGeneration);
		});
	}

	async start(id: BundledPluginId): Promise<PluginActivation> {
		const plugin = this.#plugin(id);
		if (plugin.starting) {
			try {
				return await plugin.starting;
			} catch (error) {
				// An approval can have overtaken that start, but not this one: it was asked for later.
				if (activationError(error).code !== "stale") throw error;
			}
		}
		plugin.starting ??= this.#track(() => this.#start(plugin)).finally(() => {
			plugin.starting = undefined;
		});
		return plugin.starting;
	}

	/** Serves a plugin's request only while its generation is the approved one in the database. */
	async request<M extends HostMethod>(
		method: M,
		params: HostMethods[M]["params"],
		context: PluginHostRequestContext,
	): Promise<HostMethods[M]["result"]> {
		const { store, host, plugins } = this.#options;
		const approved = store.read((sql) => approvedInstance(sql, context.pluginId, plugins));
		if (!approved || String(approved.generation) !== context.generation)
			throw new PluginHostRefusal("DENIED");
		return host.request(method, params, context);
	}

	observe(event: SupervisorEvent): void {
		if (event.type !== "revoked") return;
		const { pluginId, reason } = event;
		if (reason !== "crash-limit" && reason !== "surface") return;
		this.#switchOff(this.#plugin(pluginId), {
			state: reason === "surface" ? "quarantined" : "disabled",
			generation: Number(event.generation),
		});
	}

	misused(id: string, generation: string): void {
		const plugin = this.#plugins.get(id);
		// Nothing of an earlier generation runs any more, and the next one isn't to blame.
		if (plugin?.activation?.generation !== generation) return;
		void plugin.activation.revoke("quarantine");
		this.#switchOff(plugin, { state: "quarantined", generation: Number(generation) });
	}

	save(): boolean {
		let saved = true;
		for (const plugin of this.#plugins.values()) if (!this.#save(plugin)) saved = false;
		return saved;
	}

	/** Ends the wait for the next try. */
	end(): void {
		this.#ended.abort();
	}

	/** Tells of each plugin that was switched off before the hub started. */
	tell(): void {
		for (const plugin of this.#plugins.values()) this.#tell(plugin);
	}

	#tell(plugin: Plugin): boolean {
		if (plugin.told) return true;
		const { store, switchedOff } = this.#options;
		try {
			const instance = store.read((sql) => switchedOffInstance(sql, plugin.id));
			plugin.told = !instance || !isThenable(switchedOff(instance));
		} catch {
			/* The plugin is off all the same, and `open` asks again. */
		}
		return plugin.told;
	}

	/** The hub's own decision. Until it is saved, the plugin isn't started, and no approval counts. */
	#switchOff(plugin: Plugin, decision: SwitchOff): void {
		plugin.unsaved = decision;
		if (this.#save(plugin)) return;
		plugin.operation = undefined;
		void this.#keepSaving();
	}

	/** Nobody has to ask for the plugin again before the hub stops. */
	async #keepSaving(): Promise<void> {
		if (this.#saving) return;
		this.#saving = true;
		try {
			do await this.#clock.after(SAVE_RETRY_MS, this.#ended.signal);
			while (!this.save());
		} catch {
			/* The hub closes, or its clock can't wait. Whoever starts the plugin still tries it again. */
		} finally {
			this.#saving = false;
		}
	}

	/** Whether the database holds the hub's own decision about the plugin, if there was one. */
	#save(plugin: Plugin): boolean {
		const { unsaved } = plugin;
		if (!unsaved) return true;
		const { state, generation } = unsaved;
		try {
			this.write((scope) =>
				state === "disabled"
					? this.disable(scope, plugin.id, generation)
					: this.quarantine(scope, plugin.id, generation),
			);
			plugin.unsaved = undefined;
		} catch (error) {
			// A record that has moved on no longer lets that generation run either.
			if (activationError(error).code === "stale") plugin.unsaved = undefined;
		}
		return plugin.unsaved === undefined;
	}

	async #start(plugin: Plugin): Promise<PluginActivation> {
		if (!this.#save(plugin)) return refuseActivation();
		const { approved, record } = this.#approved(plugin) ?? refuseActivation("inactive");
		const generation = String(approved.generation);
		const previous = plugin.activation;
		if (previous) {
			if (!previous.revoked && previous.generation === generation) return previous;
			// Two generations of a plugin never run side by side.
			const { cleanupFailures } = await previous.revoke("upgrade");
			if (cleanupFailures !== 0) return refuseActivation();
			plugin.activation = undefined;
		}
		const surfaceDigest = await this.#check(record);
		if (
			surfaceDigest !== approved.surfaceDigest ||
			inventoryDigest(record) !== approved.artifactDigest
		)
			return refuseActivation("files");
		const { bundle, manifest } = record.installed;
		const epoch = new AbortController();
		const activation = await this.#supervisor.activate(
			{
				pluginId: plugin.id,
				generation,
				bundle,
				manifest,
				acceptSurface: ({ discover, tools }) => {
					const found = validateDiscovery(manifest.kind, discover, tools);
					return found.ok && found.digest === approved.surfaceDigest;
				},
			},
			{ epoch: { id: String(approved.epoch), signal: epoch.signal } },
		);
		this.#options.lifetime.retainActivation(activation, epoch);
		plugin.activation = activation;
		// It may have been switched off or replaced while its files were read.
		if (this.#approved(plugin)?.approved.generation !== approved.generation) {
			void activation.revoke("disable");
			return refuseActivation("stale");
		}
		return activation;
	}

	#plugin(id: string): Plugin {
		return this.#plugins.get(id) ?? refuseActivation("input");
	}
	#operation(operationId: string): Operation | undefined {
		for (const { operation } of this.#plugins.values())
			if (operation?.id === operationId) return operation;
		return undefined;
	}
	#approved({ id }: Plugin): { approved: ApprovedInstance; record: PluginRecord } | undefined {
		return this.#run((scope, sql) => {
			const approved = approvedInstance(sql, id, this.#options.plugins);
			const record = approved && this.#options.registry.getInTransaction(scope, id);
			return approved && record && { approved, record };
		});
	}
	/** Compares the unpacked files with the signed package and with what the registry recorded. */
	async #check(
		recorded: Pick<PluginRecord, "pluginId" | "version"> & { readonly installed: InstalledPlugin },
	): Promise<string> {
		let checked: CheckedPlugin;
		try {
			checked = await this.#options.release.check(recorded.pluginId, recorded.version);
		} catch {
			return refuseActivation("files");
		}
		if (encode(checked.installed) !== encode(recorded.installed)) return refuseActivation("files");
		return checked.surfaceDigest;
	}

	#admit(sql: SqlReader, peer: NativeDevicePeer, kind: PluginReviewKind): DeviceFacts {
		return this.#options.authorizer.requirePeerKind(sql, peer, kind);
	}
	#requested(
		scope: WorkScope,
		sql: SqlTransaction,
		peer: NativeDevicePeer,
		{ kind, ids }: PluginRequest,
	): { readonly candidate: PluginCandidateRecord; readonly device: DeviceFacts } {
		const device = this.#admit(sql, peer, kind);
		const [registryId = "", versionId = ""] = ids;
		const candidate = this.#options.registry.getCandidateInTransaction(
			scope,
			registryId,
			versionId,
		);
		if (!candidate) return refuseActivation("not_found");
		if (reviewKind(candidate) !== kind) return refuseActivation("input");
		return { candidate, device };
	}
	#own(sql: SqlReader, peer: NativeDevicePeer, operationId: string): Operation {
		const operation = this.#operation(operationId);
		const device = this.#admit(sql, peer, operation?.asked.kind ?? "plugin.install");
		return operation && sameDevice(operation.device, device)
			? operation
			: refuseActivation("not_found");
	}
	#assertCurrent(scope: WorkScope, operation: Operation): void {
		const { id, registryId, versionId } = operation.candidate;
		const found = this.#options.registry.getCandidateInTransaction(scope, registryId, versionId);
		if (found?.id !== id || this.#remainingMs(operation) === 0) refuseActivation("stale");
	}
	#spend(scope: WorkScope, sql: SqlTransaction, context: AdminAcceptContext): AdminAcceptedFacts {
		const { approvals } = this.#options;
		if (!approvals) return refuseActivation();
		try {
			return approvals.consume(context, sql, scope);
		} catch {
			return refuseActivation("approval");
		}
	}
	#remainingMs({ openedMono, expiresAt }: Operation): number {
		const passed = this.#clock.monotonicMs() - openedMono;
		const left = Math.min(STATEMENT_TTL_MS - passed, expiresAt - this.#clock.wallMs());
		return left > 0 ? Math.floor(left) : 0;
	}
	#review(operation: Operation): PluginReview {
		const { id, asked, digest, expiresAt } = operation;
		return Object.freeze({
			id,
			...asked,
			digest,
			expiresAt,
			remainingMs: this.#remainingMs(operation),
		});
	}

	#run<T>(work: (scope: WorkScope, sql: SqlTransaction) => T): T {
		const { database, lifetime } = this.#options;
		try {
			if (lifetime.closing) return refuseActivation();
			return database.write((scope) => work(scope, database.sql(scope)));
		} catch (error) {
			throw activationError(error);
		}
	}
	#change<T>(
		scope: WorkScope,
		work: (sql: SqlTransaction, changes: Map<Plugin, ActivationRevokeReason>) => T,
	): T {
		const { database } = this.#options;
		try {
			const changes = this.#changes.get(scope) ?? refuseActivation();
			return work(database.sql(scope), changes);
		} catch (error) {
			try {
				database.abort(scope);
			} catch {
				/* A transaction that is over, or another database's, has nothing to undo here. */
			}
			throw activationError(error);
		}
	}
	async #track<T>(work: () => Promise<T>): Promise<T> {
		try {
			return await this.#options.lifetime.track(work);
		} catch (error) {
			throw activationError(error);
		}
	}
}

export async function openPluginActivations(
	options: PluginActivationsOptions,
): Promise<PluginActivations> {
	const { clock = systemClock, dataRoot, lifetime, stdioRoot } = options;
	let service: Activations;
	let supervisor: PluginSupervisor;
	try {
		supervisor = await createPluginSupervisor({
			dataRoot,
			stdioRoot,
			clock,
			host: Object.freeze({
				request: <M extends HostMethod>(
					method: M,
					params: HostMethods[M]["params"],
					context: PluginHostRequestContext,
				) => service.request(method, params, context),
			}),
			onEvent: (event) => service.observe(event),
		});
	} catch {
		return refuseActivation();
	}
	lifetime.retainSupervisor(supervisor);
	service = new Activations(Object.freeze({ ...options }), supervisor);
	lifetime.retainSupervisor({
		async close() {
			service.end();
			return { cleanupFailures: 0 };
		},
	});
	service.tell();
	return Object.freeze({
		stage: service.stage.bind(service),
		isOn: service.isOn.bind(service),
		open: service.open.bind(service),
		review: service.review.bind(service),
		cancel: service.cancel.bind(service),
		prepare: service.prepare.bind(service),
		write: <T>(work: (scope: WorkScope, sql: SqlTransaction) => T): T => service.write(work),
		apply: service.apply.bind(service),
		disable: service.disable.bind(service),
		quarantine: service.quarantine.bind(service),
		start: service.start.bind(service),
		misused: service.misused.bind(service),
		save: service.save.bind(service),
	});
}
