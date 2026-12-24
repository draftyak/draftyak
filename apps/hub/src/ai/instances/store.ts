import { createHmac, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import { types } from "node:util";
import { canonicalize } from "@draftyak/protocol/jcs";
import type { AiProfile } from "@draftyak/protocol/manifest/ai-http";
import { DisplayName } from "@draftyak/protocol/pairing";
import { Sha256Hex } from "@draftyak/protocol/scalars";
import { AuditChain } from "../../audit/chain.ts";
import {
	type CredentialKindRegistry,
	findProfileCredentialKind,
} from "../../credentials/registry.ts";
import {
	type CredentialActor,
	type CredentialBinding,
	CredentialVault,
} from "../../credentials/vault.ts";
import { fields, integer, id as ulid } from "../../jobs/values.ts";
import { type Clock, systemClock } from "../../kernel/clock.ts";
import { newId } from "../../kernel/ids.ts";
import { MasterKey } from "../../kernel/master-key.ts";
import { type AiProfileRegistry, aiProfileDestination } from "../../plugins/broker/ai/index.ts";
import { readStamp, sameReadStamp } from "../../store/read-stamp.ts";
import {
	assertStoreTransaction,
	HubStore,
	type SqlReader,
	type SqlTransaction,
} from "../../store/store.ts";
import {
	type AiInstanceConfiguration,
	admitConfiguration,
	aiInstanceDestination,
	guard,
	readConfiguration,
	refuse,
} from "./configuration.ts";

export const AI_INSTANCE_MIGRATIONS: string = fileURLToPath(
	new URL(
		import.meta.url.endsWith(".ts") ? "./migrations/" : "./ai/instances/migrations/",
		import.meta.url,
	),
);
export const MAX_AI_INSTANCES = 32;

/** An instance that is being removed never comes back; its removal can be tried again. */
export type AiInstanceState = "enabled" | "disabled" | "removing";
/** What an instance is for its whole life. Another plugin or profile takes a new instance and key. */
export interface AiInstanceIdentity {
	/** The plugin that talks to the provider. The caller has checked that it serves the profile. */
	readonly pluginId: string;
	/** What the hub calls the instance, also where its owner consents: 1 to 64 ASCII characters. */
	readonly providerName: string;
	/** Any profile the broker's registry holds, so not only one of the hub's own. */
	readonly profile: string;
}
export interface NewAiInstance
	extends AiInstanceIdentity,
		Omit<AiInstanceConfiguration, "training"> {
	/** May-train unless the owner declares otherwise. */
	readonly training?: AiInstanceConfiguration["training"];
}
/** The hub's own record. It is data: no field permits a request, a credential use or a disclosure. */
export interface AiInstance extends AiInstanceIdentity, AiInstanceConfiguration {
	readonly id: string;
	readonly ownerUserId: string;
	/** Grows with every change of the configuration, never for a new state or credential. */
	readonly configurationRevision: number;
	/** The live credential the vault holds for this instance, or null unless there is exactly one. */
	readonly credentialRef: string | null;
	readonly state: AiInstanceState;
	readonly createdAt: number;
}
/** An enabled instance with a model, and the credential its requests use. */
export interface DraftingAiInstance extends AiInstance {
	readonly state: "enabled";
	readonly model: string;
	/**
	 * Null for a server that its owner uses without a key: one on this computer, or one known by
	 * name. The broker looks a name up and asks without a key only if it leads to this computer.
	 */
	readonly credential: {
		readonly reference: string;
		readonly binding: CredentialBinding;
	} | null;
}
/**
 * Each read checks its rows and the audit log from the oldest row's last change on, so it takes
 * longer with every entry since then. Within one transaction an entry is checked once.
 */
export interface AiInstanceReads {
	/** All of an owner's instances, oldest first. */
	list(db: SqlReader, ownerUserId: string): readonly AiInstance[];
	/** One of an owner's instances; another owner's reads as unknown. */
	get(db: SqlReader, ownerUserId: string, id: string): AiInstance | undefined;
	/** Any owner's instance, for the hub's own work. What a request names is read with `get`. */
	find(db: SqlReader, id: string): AiInstance | undefined;
}
/**
 * AI instances of each owner. Every change runs in the caller's transaction and writes an audit
 * entry that names ids only. After an error the caller must let its transaction fail.
 */
export interface AiInstances extends AiInstanceReads {
	/**
	 * What a draft needs, or a refusal for an instance that can't draft now. Read it again right
	 * before a request leaves: a new revision or credential means that the draft must not go on.
	 */
	forDrafting(db: SqlReader, ownerUserId: string, id: string): DraftingAiInstance;
	/** A new instance is enabled and holds no credential. */
	create(
		tx: SqlTransaction,
		ownerUserId: string,
		input: NewAiInstance,
		actor?: CredentialActor,
	): AiInstance;
	/**
	 * Replaces the whole configuration the caller saw. The same configuration changes nothing, and
	 * another endpoint deletes every credential the owner gave for the last one.
	 */
	configure(
		tx: SqlTransaction,
		ownerUserId: string,
		id: string,
		configurationRevision: number,
		configuration: AiInstanceConfiguration,
		actor?: CredentialActor,
	): AiInstance;
	setState(
		tx: SqlTransaction,
		ownerUserId: string,
		id: string,
		state: AiInstanceState,
		actor?: CredentialActor,
	): AiInstance;
	/** Deletes an instance in state removing, and every credential the vault holds for it. */
	remove(tx: SqlTransaction, ownerUserId: string, id: string, actor?: CredentialActor): void;
}
export interface AiInstancesOptions {
	readonly store: HubStore;
	readonly audit: AuditChain;
	readonly masterKey: MasterKey;
	readonly vault: CredentialVault;
	/** Decides which profiles an instance may have and where their drafts may go. */
	readonly profiles: AiProfileRegistry;
	/** Names the credentials of profiles that take a kind of their own. */
	readonly credentialKinds?: CredentialKindRegistry;
	readonly clock?: Clock;
}

/** An instance as its row holds it. */
interface Facts {
	readonly id: string;
	readonly owner_user_id: string;
	readonly plugin_id: string;
	readonly provider_name: string;
	readonly profile: string;
	readonly endpoint: string;
	readonly allow_plaintext_lan: number;
	readonly format: string | null;
	readonly model: string | null;
	readonly settings: string;
	readonly training: string;
	readonly configuration_revision: number;
	readonly state: string;
	readonly created_at: number;
}
interface Row extends Facts {
	/** The audit entry of the last change, so that an older row put back is seen to be one. */
	readonly audit_seq: number;
	readonly audit_mac: string;
}
type StoredRow = Row & { readonly mac: unknown };
const COLUMNS = [
	"id",
	"owner_user_id",
	"plugin_id",
	"provider_name",
	"profile",
	"endpoint",
	"allow_plaintext_lan",
	"format",
	"model",
	"settings",
	"training",
	"configuration_revision",
	"state",
	"created_at",
	"audit_seq",
	"audit_mac",
] as const satisfies readonly (keyof Row)[];
const STATES: readonly unknown[] = ["enabled", "disabled", "removing"];
const PLUGIN_ID = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const PROFILE = /^[a-z0-9][a-z0-9-]*$/;
const HUB: CredentialActor = Object.freeze({ kind: "hub", id: null });
/** Where the broker may ask a server without a key; null is a name, whose place it looks up. */
const UNKEYED: readonly unknown[] = ["local", null];
// An oversized or mistyped value reads as null, which its MAC then refuses.
const text = (column: string, bytes: number): string =>
	`CASE WHEN typeof(${column})='text' AND length(CAST(${column} AS BLOB))<=${bytes} THEN ${column} END AS ${column}`;
const ROW = `SELECT ${[
	text("id", 26),
	text("owner_user_id", 26),
	text("plugin_id", 214),
	text("provider_name", 64),
	text("profile", 64),
	text("endpoint", 2_048),
	"allow_plaintext_lan",
	text("format", 32),
	text("model", 256),
	text("settings", 4_096),
	text("training", 9),
	"configuration_revision",
	text("state", 8),
	"created_at",
	"audit_seq",
	text("audit_mac", 64),
	text("mac", 64),
].join(",")} FROM main.ai_instances`;
const CHANGES = ["created", "configured", "enabled", "disabled", "removing", "removed"] as const;
const refsOf = (row: Facts) => ({ instance: row.id, user: row.owner_user_id });
/** The newest audit entry of each instance, in one pass over the chain from a given entry on. */
const newest = (instances: number): string =>
	`SELECT refs,seq,${text("mac", 64)} FROM main.audit_events WHERE seq IN(SELECT max(seq) FROM main.audit_events NOT INDEXED WHERE seq>=? AND action IN(${CHANGES.map((change) => `'ai_instance.${change}'`).join(",")}) AND refs IN(${Array(instances).fill("?").join(",")}) GROUP BY refs)`;

const assertKey = HubStore.prototype.assertMasterKey;
const derive = MasterKey.prototype.derive;
const appendAudit = AuditChain.prototype.append,
	verifySegment = AuditChain.prototype.verifySegment;
const purgeOwner = CredentialVault.prototype.purgeOwnerInTransaction;

/** The parts of a new instance that never change. */
function identity(raw: Readonly<Record<string, unknown>>) {
	const { pluginId, providerName, profile } = raw;
	if (
		typeof pluginId !== "string" ||
		pluginId.length > 214 ||
		!PLUGIN_ID.test(pluginId) ||
		typeof providerName !== "string" ||
		!/^[ -~]+$/.test(providerName) ||
		!DisplayName.safeParse(providerName).success ||
		typeof profile !== "string" ||
		profile.length > 64 ||
		!PROFILE.test(profile)
	)
		return refuse("AI_INSTANCE_INVALID");
	return { plugin_id: pluginId, provider_name: providerName, profile };
}
const checkedId = (value: unknown): string => guard("AI_INSTANCE_INVALID", () => ulid(value));
/** A failed read says nothing about the row it met. */
function reading<T>(work: () => T): T {
	try {
		return work();
	} catch {
		return refuse("AI_INSTANCE_UNAVAILABLE");
	}
}

/** The rows as only the hub writes them, and what reads them back. */
function openRows({ store, audit, masterKey, credentialKinds }: AiInstancesOptions) {
	guard("AI_INSTANCE_UNAVAILABLE", () => assertKey.call(store, masterKey));

	// Derived for each use and erased after it, so a destroyed master key ends every use.
	function sign(row: Row): string {
		const key = derive.call(masterKey, "approvals");
		try {
			return createHmac("sha256", key)
				.update("draftyak/ai-instance/v1\n")
				.update(canonicalize(row))
				.digest("hex");
		} finally {
			key.fill(0);
		}
	}
	/**
	 * The rows as the hub signed them, unless one changed since or an older one was put back. Only a
	 * newer entry gives that one away, so the log is checked from the oldest row's own entry on. A
	 * read is no transaction: it is refused if another connection wrote between the two steps.
	 */
	function authentic(db: SqlReader, stored: readonly StoredRow[]): readonly Row[] {
		const rows = stored.map(({ mac, ...row }): Row => {
			if (
				!Sha256Hex.safeParse(mac).success ||
				!timingSafeEqual(Buffer.from(mac as string, "hex"), Buffer.from(sign(row), "hex"))
			)
				refuse("AI_INSTANCE_UNAVAILABLE");
			return row;
		});
		if (rows.length === 0) return rows;
		const refs = rows.map((row) => canonicalize(refsOf(row)));
		const stamp = readStamp(db);
		const oldest = Math.min(...rows.map((row) => row.audit_seq));
		const entries = new Map(
			db
				.all<{ refs: string; seq: number; mac: string }>(newest(rows.length), [oldest, ...refs])
				.map((entry) => [entry.refs, entry]),
		);
		for (const [index, row] of rows.entries()) {
			const entry = entries.get(refs[index] ?? "");
			if (entry?.seq !== row.audit_seq || entry.mac !== row.audit_mac)
				refuse("AI_INSTANCE_UNAVAILABLE");
		}
		verifySegment.call(audit, db, oldest);
		if (!sameReadStamp(stamp, readStamp(db))) refuse("AI_INSTANCE_UNAVAILABLE");
		return rows;
	}
	function owned(db: SqlReader, ownerUserId: string, id: string): Row | undefined {
		return authentic(
			db,
			db.all<StoredRow>(`${ROW} WHERE owner_user_id=? AND id=?`, [ownerUserId, id]),
		)[0];
	}
	/** A profile takes a registered kind's credential alone, and a provider key without one. */
	const credentialKind = (profile: string): string =>
		(credentialKinds && findProfileCredentialKind(credentialKinds, profile as AiProfile)?.kind) ??
		"provider-key";
	function credentialRef(db: SqlReader, row: Row): string | null {
		const rows = db.all<{ id: unknown }>(
			`SELECT ${text("id", 26)} FROM main.credentials WHERE owner_kind='provider' AND owner_id=? AND kind=? AND status IN('active','refreshing') LIMIT 2`,
			[row.id, credentialKind(row.profile)],
		);
		return rows.length === 1 ? ulid(rows[0]?.id) : null;
	}
	/** Read back under the rules it was written with, so a damaged row is never an instance. */
	const instance = (db: SqlReader, row: Row): AiInstance =>
		reading(() => {
			if (!STATES.includes(row.state)) refuse("AI_INSTANCE_UNAVAILABLE");
			const { plugin_id, provider_name, profile } = identity({
				pluginId: row.plugin_id,
				providerName: row.provider_name,
				profile: row.profile,
			});
			return Object.freeze({
				id: ulid(row.id),
				ownerUserId: ulid(row.owner_user_id),
				pluginId: plugin_id,
				providerName: provider_name,
				profile,
				...readConfiguration(row),
				configurationRevision: integer(row.configuration_revision, 1),
				credentialRef: credentialRef(db, row),
				state: row.state as AiInstanceState,
				createdAt: integer(row.created_at),
			});
		});
	const reads: AiInstanceReads = Object.freeze<AiInstanceReads>({
		list(db, ownerUserId) {
			const owner = checkedId(ownerUserId);
			return reading(() => {
				const rows = db.all<StoredRow>(`${ROW} WHERE owner_user_id=? ORDER BY id LIMIT ?`, [
					owner,
					MAX_AI_INSTANCES + 1,
				]);
				if (rows.length > MAX_AI_INSTANCES) refuse("AI_INSTANCE_UNAVAILABLE");
				return Object.freeze(authentic(db, rows).map((row) => instance(db, row)));
			});
		},
		get(db, ownerUserId, id) {
			const owner = checkedId(ownerUserId),
				wanted = checkedId(id);
			return reading(() => {
				const row = owned(db, owner, wanted);
				return row && instance(db, row);
			});
		},
		find(db, id) {
			const wanted = checkedId(id);
			return reading(() => {
				const [row] = authentic(db, db.all<StoredRow>(`${ROW} WHERE id=?`, [wanted]));
				return row && instance(db, row);
			});
		},
	});
	return { sign, owned, instance, credentialKind, reads };
}

export function createAiInstances(options: AiInstancesOptions): AiInstances {
	const { store, audit, vault, profiles } = options;
	const clock = options.clock ?? systemClock;
	const { sign, owned, instance, credentialKind, reads } = openRows(options);
	guard("AI_INSTANCE_UNAVAILABLE", () => {
		if ([audit, vault, clock].some(types.isProxy)) refuse("AI_INSTANCE_UNAVAILABLE");
		aiProfileDestination(profiles, null);
	});

	/** The row a change starts from. */
	function current(tx: SqlTransaction, ownerUserId: string, id: string): Row {
		assertStoreTransaction(store, tx);
		return owned(tx, checkedId(ownerUserId), checkedId(id)) ?? refuse("AI_INSTANCE_NOT_FOUND");
	}
	/** Audits a change and names its entry in the row that holds the outcome. */
	function record(
		tx: SqlTransaction,
		facts: Facts,
		change: (typeof CHANGES)[number],
		actor: CredentialActor,
	): Row {
		const at = integer(clock.wallMs());
		appendAudit.call(audit, tx, {
			id: newId(at),
			at,
			action: `ai_instance.${change}`,
			actor,
			refs: refsOf(facts),
		});
		const head = tx.get<Pick<Row, "audit_seq" | "audit_mac">>(
			"SELECT audit_seq,audit_head AS audit_mac FROM main.audit_meta WHERE singleton=1",
		);
		return Object.freeze({ ...facts, ...(head ?? refuse("AI_INSTANCE_UNAVAILABLE")) });
	}
	function replace(tx: SqlTransaction, row: Row, next: Row): AiInstance {
		if (
			tx.run(
				"UPDATE main.ai_instances SET endpoint=?,allow_plaintext_lan=?,format=?,model=?,settings=?,training=?,configuration_revision=?,state=?,audit_seq=?,audit_mac=?,mac=? WHERE id=? AND owner_user_id=? AND audit_seq=?",
				[
					next.endpoint,
					next.allow_plaintext_lan,
					next.format,
					next.model,
					next.settings,
					next.training,
					next.configuration_revision,
					next.state,
					next.audit_seq,
					next.audit_mac,
					sign(next),
					row.id,
					row.owner_user_id,
					row.audit_seq,
				],
			).changes !== 1
		)
			refuse("AI_INSTANCE_STALE");
		return instance(tx, next);
	}
	/** Whether the vault holds a credential of any kind that a request could carry. */
	const holdsCredential = (db: SqlReader, id: string): boolean =>
		db.get(
			"SELECT 1 FROM main.credentials WHERE owner_kind='provider' AND owner_id=? AND status IN('active','refreshing') LIMIT 1",
			[id],
		) !== undefined;
	const purge = (tx: SqlTransaction, row: Row, actor: CredentialActor): void => {
		purgeOwner.call(vault, tx, { ownerKind: "provider", ownerId: row.id }, actor);
	};

	return Object.freeze<AiInstances>({
		...reads,
		forDrafting: (db, ownerUserId, id) =>
			guard("AI_INSTANCE_UNAVAILABLE", () => {
				const found = reads.get(db, ownerUserId, id) ?? refuse("AI_INSTANCE_NOT_FOUND");
				if (found.state !== "enabled") return refuse("AI_INSTANCE_DISABLED");
				const { endpoint, format, model, settings, training, allowPlaintextLan, credentialRef } =
					found;
				// Under the rules of today, which may not be those of the day it was saved.
				admitConfiguration(aiProfileDestination(profiles, found.profile), {
					endpoint,
					format,
					model,
					settings,
					training,
					allowPlaintextLan,
				});
				if (model === null) return refuse("AI_INSTANCE_MODEL_MISSING");
				// Two keys, or one of another kind, don't mean that the server needs none.
				if (
					credentialRef === null &&
					(!UNKEYED.includes(aiInstanceDestination(found)) || holdsCredential(db, found.id))
				)
					return refuse("AI_INSTANCE_CREDENTIAL_MISSING");
				return Object.freeze({
					...found,
					state: "enabled",
					model,
					credential:
						credentialRef === null
							? null
							: Object.freeze({
									reference: credentialRef,
									binding: Object.freeze({
										ownerKind: "provider",
										ownerId: found.id,
										kind: credentialKind(found.profile),
									}),
								}),
				});
			}),
		create: (tx, ownerUserId, input, actor = HUB) =>
			guard("AI_INSTANCE_UNAVAILABLE", () => {
				assertStoreTransaction(store, tx);
				const { pluginId, providerName, profile, ...configuration } = guard(
					"AI_INSTANCE_INVALID",
					() =>
						fields(
							input,
							[
								"pluginId",
								"providerName",
								"profile",
								"endpoint",
								"format",
								"model",
								"settings",
								"allowPlaintextLan",
							],
							["training"],
						),
				);
				const fixed = identity({ pluginId, providerName, profile });
				const owner = checkedId(ownerUserId);
				const admitted = admitConfiguration(aiProfileDestination(profiles, fixed.profile), {
					training: "may-train",
					...configuration,
				});
				const held = tx.get<{ n: number }>(
					"SELECT count(*) AS n FROM main.ai_instances WHERE owner_user_id=?",
					[owner],
				);
				if (!held || held.n >= MAX_AI_INSTANCES) refuse("AI_INSTANCE_LIMIT");
				const at = integer(clock.wallMs());
				const row = record(
					tx,
					{
						id: newId(at),
						owner_user_id: owner,
						...fixed,
						...admitted,
						configuration_revision: 1,
						state: "enabled",
						created_at: at,
					},
					"created",
					actor,
				);
				tx.run(
					`INSERT INTO main.ai_instances(${COLUMNS.join(",")},mac) VALUES(${"?,".repeat(COLUMNS.length)}?)`,
					[...COLUMNS.map((column) => row[column]), sign(row)],
				);
				return instance(tx, row);
			}),
		configure: (tx, ownerUserId, id, configurationRevision, configuration, actor = HUB) =>
			guard("AI_INSTANCE_UNAVAILABLE", () => {
				const row = current(tx, ownerUserId, id);
				if (row.state === "removing" || row.configuration_revision !== configurationRevision)
					refuse("AI_INSTANCE_STALE");
				const admitted = admitConfiguration(
					aiProfileDestination(profiles, row.profile),
					configuration,
				);
				const next: Row = { ...row, ...admitted };
				if (canonicalize(next) === canonicalize(row)) return instance(tx, row);
				// The owner gave the key for the last address alone.
				if (next.endpoint !== row.endpoint) purge(tx, row, actor);
				const configuration_revision = integer(row.configuration_revision + 1);
				return replace(
					tx,
					row,
					record(tx, { ...next, configuration_revision }, "configured", actor),
				);
			}),
		setState: (tx, ownerUserId, id, state, actor = HUB) =>
			guard("AI_INSTANCE_UNAVAILABLE", () => {
				if (!STATES.includes(state)) refuse("AI_INSTANCE_INVALID");
				const row = current(tx, ownerUserId, id);
				if (row.state === state) return instance(tx, row);
				if (row.state === "removing") refuse("AI_INSTANCE_STALE");
				return replace(tx, row, record(tx, { ...row, state }, state, actor));
			}),
		remove: (tx, ownerUserId, id, actor = HUB) =>
			guard("AI_INSTANCE_UNAVAILABLE", () => {
				const row = current(tx, ownerUserId, id);
				if (row.state !== "removing") refuse("AI_INSTANCE_STALE");
				purge(tx, row, actor);
				if (
					tx.run(
						"DELETE FROM main.ai_instances WHERE id=? AND owner_user_id=? AND state='removing'",
						[row.id, row.owner_user_id],
					).changes !== 1
				)
					refuse("AI_INSTANCE_STALE");
				record(tx, row, "removed", actor);
			}),
	});
}
