import type {
	Accepted,
	Challenge,
	OperationRequest,
	OperationReview,
} from "@draftyak/protocol/device-api";
import type { Account } from "@draftyak/protocol/entities/account";
import { CONFIRMATION_PRESETS, type DeviceCapability } from "@draftyak/protocol/entities/device";
import type { NativeAccountProviders } from "../../src/ai/account-provider.ts";
import type { NativeDeviceAuthority } from "../../src/identity/device-confirmation/session-authority.ts";
import type { NativeApprovalPorts } from "../../src/identity/native-account-approvals.ts";
import type { PendingAdminService } from "../../src/identity/pending-admin/service.ts";
import type { WorkScope } from "../../src/jobs/database.ts";
import type { NativeProviderConsent as Consent } from "../../src/policy/consent.ts";
import type { ProviderInstance, ProviderInstances } from "../../src/policy/instances.ts";
import type { NativePolicyOperations, PolicyKind } from "../../src/policy/operations.ts";
import type {
	ProviderConsentTarget,
	ProviderDestination,
	ProviderEndpointDestination,
} from "../../src/policy/provider-values.ts";
import type { TestDevice } from "../authz/native-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ServiceFixture } from "../m4-pending-admin/service-fixture.ts";

requireLoopbackNetworkGuard();
const { envelope, SAS } = await import("../m4-pending-admin/fixture.ts");
const { native, serviceFixture } = await import("../m4-pending-admin/service-fixture.ts");
const { NativeAccounts } = await import("../../src/accounts/records.ts");
const { revokePinScope } = await import("../../src/authz/scopes.ts");
const { EventLog } = await import("../../src/events/log.ts");
const { createNativeApprovalsHandle } = await import(
	"../../src/identity/native-account-approvals.ts"
);
const { createPendingAdminService } = await import("../../src/identity/pending-admin/service.ts");
const { WorkDatabase } = await import("../../src/jobs/database.ts");
const { newId } = await import("../../src/kernel/ids.ts");
const { nativeDeviceAuthority } = await import("../../src/lifecycle/session.ts");
const { NativeProviderConsent } = await import("../../src/policy/consent.ts");

/** Literal addresses, so no test looks one up, and the one name that the hub itself knows. */
export const ENDPOINTS: Readonly<Record<"local" | "network" | "cloud" | "own", string>> =
	Object.freeze({
		local: "http://127.0.0.1:8080/v1/chat",
		network: "http://10.254.13.37:8080/v1/chat",
		cloud: "https://8.8.8.8/v1/chat",
		own: "https://api.anthropic.com/v1/messages",
	});
type ProviderKind = Readonly<Pick<ProviderInstance, "profile" | "endpoint">>;
/** A server of the owner's own at one of these addresses. */
export const serverAt = (place: "local" | "network" | "cloud"): ProviderKind =>
	Object.freeze({ profile: "chat-completions-v1", endpoint: ENDPOINTS[place] });

type Leads = Readonly<Record<ProviderEndpointDestination, ProviderDestination | null>>;
const NAMED = "https://model.example.com/v1/chat/completions";
const NOWHERE: Leads = { local: null, "local-network": null, cloud: null };
const ANYWHERE: Leads = { local: "local", "local-network": "local-network", cloud: "cloud" };
/**
 * Every case of the routing rule: what becomes of content with each kind of provider when its
 * endpoint leads to this computer, the local network or the internet. Null is a refusal.
 */
export const ROUTES: readonly (readonly [what: string, kind: ProviderKind, leads: Leads])[] = [
	[
		"a hosted provider at its own address",
		{ profile: "messages-api-v1", endpoint: ENDPOINTS.own },
		{ ...NOWHERE, cloud: "cloud-no-train" },
	],
	[
		"a hosted provider at another address",
		{ profile: "messages-api-v1", endpoint: NAMED },
		NOWHERE,
	],
	["a server the owner named", { profile: "chat-completions-v1", endpoint: NAMED }, ANYWHERE],
	[
		"a server the owner named, without encryption",
		{ profile: "chat-completions-v1", endpoint: NAMED.replace("https:", "http:") },
		{ ...ANYWHERE, cloud: null },
	],
	["a plan", { profile: "responses-plan-v1", endpoint: NAMED }, NOWHERE],
];
export const PROVIDER_NAME = "DYTEST Übersetzer 例";

export interface StandInProviders {
	readonly instances: ProviderInstances;
	/** Adds a provider at its own address, of the hub's owner unless told otherwise. */
	put(changes?: Partial<ProviderInstance>, owner?: string): string;
	/** A change as the store itself would make it, with the next revision. */
	change(id: string, changes: Partial<ProviderInstance>): void;
	remove(id: string): void;
}
/** Stands in for the store of provider instances; without an owner its rows are anybody's. */
export function standInProviders(hubOwner?: string): StandInProviders {
	const rows = new Map<string, ProviderInstance>();
	const owners = new Map<string, string | undefined>();
	const instances: ProviderInstances = Object.freeze({
		read: (_db: unknown, owner: string, id: string) =>
			(owners.get(id) ?? owner) === owner ? rows.get(id) : undefined,
		network: () => ({ deniedAddresses: [], deniedPorts: [], allowLocal: true }),
	});
	return {
		instances,
		put(changes = {}, owner = hubOwner) {
			const id = changes.id ?? newId();
			owners.set(id, owner);
			rows.set(id, {
				id,
				revision: 1,
				name: PROVIDER_NAME,
				profile: "messages-api-v1",
				endpoint: ENDPOINTS.own,
				training: "no-train",
				...changes,
			});
			return id;
		},
		change(id, changes) {
			const row = rows.get(id);
			if (!row) throw new Error("DYTEST provider missing");
			rows.set(id, { ...row, revision: row.revision + 1, ...changes });
		},
		remove(id) {
			rows.delete(id);
		},
	};
}

export interface PolicyFixture {
	readonly f: ServiceFixture;
	readonly providers: StandInProviders;
	readonly service: PendingAdminService;
	policy(): NativePolicyOperations;
	/** Which provider each account uses, by the same session. */
	choices(): NativeAccountProviders;
	/** A second reader over the same database, as the drafting services will have one. */
	readonly consent: Consent;
	inScope<T>(work: (scope: WorkScope) => T): T;
	chatAccount(): string;
	/** Another confirmed device of the owner, which may draft but not administer the hub. */
	phone(): Promise<TestDevice>;
	/** Another confirmed device of the owner, with every right that the first one has. */
	desktop(): Promise<TestDevice>;
	/** Takes a device's access away, itself or from another one. */
	revoke(device: TestDevice, by?: TestDevice): Promise<void>;
	/** The session's own decisions about devices. */
	authority(): NativeDeviceAuthority;
	/** Leaves a desktop only these rights and connects it again: its connections have ended. */
	narrow(device: TestDevice, rights: readonly DeviceCapability[]): Promise<TestDevice>;
	/** Gives a desktop all its rights again, as the owner approves it on the first device. */
	restoreRights(device: TestDevice): Promise<void>;
	setStatus(accountId: string, status: Account["status"]): void;
	open(kind: PolicyKind, ids: readonly [string, string], device?: TestDevice): Promise<string>;
	challenge(id: string, device?: TestDevice): Promise<Challenge>;
	accept(challenge: Challenge, device?: TestDevice, pin?: string): Promise<Accepted>;
	/** Every step for one device. Returns what it was shown. */
	approve(
		kind: PolicyKind,
		ids: readonly [string, string],
		device?: TestDevice,
	): Promise<OperationReview>;
	/** Whether a stored consent lets exactly this provider have the account's content. */
	covers(target: ProviderConsentTarget): boolean;
	/** Whether this provider could be approved to draft for the account by itself. */
	maySelfDraft(target: ProviderConsentTarget): boolean;
	/** The provider that may draft for the account by itself. */
	drafting(accountId: string): ProviderConsentTarget | undefined;
	/** The stored row that lets a provider draft by itself. */
	draftRow(): { instance_id: string; payload: string; mac: string } | undefined;
	/** The audit events about providers, oldest first. */
	events(): { action: string; refs: Record<string, string>; actor: string }[];
	/** The accounts whose providers the owner's devices were told to read again, oldest first. */
	told(): string[];
	/** Those that one step adds. */
	toldBy(step: () => unknown): Promise<string[]>;
	/** Closes the session and all it served; the data folder stays for the next hub. */
	retire(): Promise<void>;
	close(): Promise<void>;
}

export async function policyFixture(ports?: NativeApprovalPorts): Promise<PolicyFixture> {
	const f = await serviceFixture();
	const { session, key, clock, native: transport } = f;
	const owner = native.owner(transport);
	const providers = standInProviders(owner);
	const approvals = createNativeApprovalsHandle(
		session,
		key,
		clock,
		ports ?? { providerInstances: providers.instances, pairConfirmSas: () => SAS },
	);
	const service = createPendingAdminService(approvals);
	const wall = (): number => f.time.wall;
	const database = new WorkDatabase(session.store);
	const events = new EventLog(database, wall);
	const accounts = new NativeAccounts(database, events, session.audit, wall);
	const consent = new NativeProviderConsent(
		session.store,
		database,
		transport.authorizer,
		accounts,
		session.audit,
		session.pins,
		key,
		clock,
	);
	const inScope = <T>(work: (scope: WorkScope) => T): T => database.write(work);
	const told = (): string[] =>
		session.store
			.read((db) =>
				db.all<{ account: string }>(
					"SELECT account_id AS account FROM main.events WHERE kind='policies.changed' AND user_id=? AND ids=json_array(account_id) ORDER BY seq",
					[owner],
				),
			)
			.map(({ account }) => account);
	const open: PolicyFixture["open"] = async (kind, ids, device = f.device) => {
		const request = { kind, ids: [...ids] } as OperationRequest;
		await service.locate(device.peer, request);
		return service.open(device.peer, request).id;
	};
	const challenge: PolicyFixture["challenge"] = async (id, device = f.device) => {
		const request = { kind: "admin.v1", id } as const;
		await service.locate(device.peer, request);
		return service.challenge(device.peer, request);
	};
	const accept: PolicyFixture["accept"] = (asked, device = f.device, pin = native.PIN) =>
		service.accept(device.peer, "admin.v1", envelope(asked, device, pin));
	const confirmed = async (preset: "mobile" | "desktop"): Promise<TestDevice> => {
		const { peer } = f.device;
		const candidate = await f.candidate();
		const { id } = service.open(peer, {
			kind: "pair-confirm",
			ids: [native.idOf(candidate)],
			preset,
		});
		const asked = service.challenge(peer, { kind: "pair-confirm.v1", id });
		await service.accept(peer, "pair-confirm.v1", envelope(asked, f.device));
		return candidate;
	};
	return {
		f,
		providers,
		service,
		policy: () => approvals.get().policy,
		choices() {
			const { providers: choices } = approvals.get();
			if (!choices) throw new Error("DYTEST no store of providers");
			return choices;
		},
		consent,
		inScope,
		open,
		challenge,
		accept,
		chatAccount: () =>
			inScope((scope) =>
				accounts.create(scope, {
					id: newId(f.time.wall),
					userId: owner,
					alias: newId(f.time.wall).toLowerCase(),
					mode: "read_only",
					status: "active",
					deletionDeadline: null,
					historyLimitDays: 30,
					disclosureVersion: 1,
					createdAt: f.time.wall,
					pluginInstanceId: newId(f.time.wall),
					channel: "chat",
					teamId: "T_DYTEST",
					selfUserId: "U_DYTEST",
				}),
			).account.id,
		phone: () => confirmed("mobile"),
		desktop: () => confirmed("desktop"),
		async revoke(device, by = device) {
			const { pins, registry, store } = transport;
			const [target, id] = [native.idOf(device), native.idOf(by)];
			const proof = await pins.verify(owner, native.PIN, revokePinScope(target));
			store.write((tx) => registry.revoke(tx, target, { kind: "device", id, proof }));
		},
		authority: () => nativeDeviceAuthority(session),
		async narrow(device, capabilities) {
			const narrowed = { device: native.idOf(device), capabilities };
			nativeDeviceAuthority(session).capabilities.narrow(f.device.peer, narrowed);
			return native.device(transport, device);
		},
		async restoreRights(device) {
			const { id } = service.open(f.device.peer, {
				kind: "security.device-capabilities",
				ids: [native.idOf(device)],
				capabilities: [...CONFIRMATION_PRESETS.desktop],
			});
			await accept(await challenge(id));
		},
		setStatus: (accountId, status) => {
			inScope((scope) => {
				const held = accounts.get(scope, owner, accountId);
				if (!held) throw new Error("DYTEST account missing");
				accounts.replace(scope, { ...held.account, status }, held.generation);
			});
		},
		async approve(kind, ids, device = f.device) {
			const id = await open(kind, ids, device);
			const review = service.review(device.peer, id);
			await accept(await challenge(id, device), device);
			return review;
		},
		covers: (target) => inScope((scope) => consent.covers(scope, owner, target)),
		maySelfDraft: (target) => inScope((scope) => consent.maySelfDraft(scope, owner, target)),
		drafting: (accountId) => inScope((scope) => consent.autoDraft(scope, owner, accountId)),
		draftRow: () =>
			session.store.read((db) =>
				db.get("SELECT instance_id,payload,mac FROM main.native_auto_drafts"),
			),
		events: () =>
			session.store
				.read((db) =>
					db.all<{ action: string; refs: string; actor: string }>(
						"SELECT action,refs,actor_id AS actor FROM main.audit_events WHERE action LIKE 'provider_consent.%' OR action LIKE 'auto_draft.%' ORDER BY seq",
					),
				)
				.map(({ refs, ...event }) => ({ ...event, refs: JSON.parse(refs) })),
		told,
		async toldBy(step) {
			const before = told().length;
			await step();
			return told().slice(before);
		},
		async retire() {
			await service.close();
			consent.destroy();
			await f.retire();
		},
		async close() {
			await service.close();
			consent.destroy();
			await f.close();
		},
	};
}
