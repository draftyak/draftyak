import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect } from "vitest";
import {
	type AiInstanceConfiguration,
	AiInstanceError,
	type AiInstanceErrorCode,
} from "../../src/ai/instances/configuration.ts";
import {
	type AiInstances,
	type AiInstancesOptions,
	createAiInstances,
	type NewAiInstance,
} from "../../src/ai/instances/store.ts";
import { AuditChain } from "../../src/audit/chain.ts";
import type { CredentialKindRegistry } from "../../src/credentials/registry.ts";
import {
	type CredentialBinding,
	type CredentialValue,
	CredentialVault,
} from "../../src/credentials/vault.ts";
import { newId } from "../../src/kernel/ids.ts";
import { MasterKey } from "../../src/kernel/master-key.ts";
import { openNativeStorage } from "../../src/native-storage.ts";
import {
	type AiProfileRegistry,
	builtinRegistrations,
	createAiProfileRegistry,
	createBuiltinAiProfileRegistry,
} from "../../src/plugins/broker/ai/index.ts";
import { openEncrypted } from "../../src/store/open.ts";
import type { HubStore } from "../../src/store/store.ts";
import { fakeClock, keyValue, provider } from "../credentials/helpers.ts";
import { nativeBinding } from "../store/helpers.ts";

export const MESSAGES = "https://api.anthropic.com/v1/messages";
export const RESPONSES = "https://api.openai.com/v1/responses";
/** The address a composed module names for a profile the hub itself doesn't register. */
export const COMPOSED = "https://composed.example.com/v1/responses";
const verify = (): never => {
	throw new Error("DYTEST no request is made here");
};
/** The hub's own profiles and one more, as an optional module registers it. */
export const composedProfiles = (endpoint?: string): AiProfileRegistry =>
	createAiProfileRegistry([
		...builtinRegistrations,
		{ profile: "responses-plan-v1", verify, ...(endpoint === undefined ? {} : { endpoint }) },
	]);

/** A server on this computer that takes OpenAI-compatible requests. */
export const local = (changes: Partial<NewAiInstance> = {}): NewAiInstance => ({
	pluginId: "ai-chat-completions",
	providerName: "Local model",
	profile: "chat-completions-v1",
	endpoint: "http://127.0.0.1:8080/v1/chat/completions",
	format: "json_schema",
	model: "dytest-model",
	settings: {},
	allowPlaintextLan: false,
	...changes,
});
export const hosted = (changes: Partial<NewAiInstance> = {}): NewAiInstance => ({
	pluginId: "ai-messages-api",
	providerName: "Messages",
	profile: "messages-api-v1",
	endpoint: MESSAGES,
	format: null,
	model: null,
	settings: { effort: "low", maxTokens: 16_000 },
	allowPlaintextLan: false,
	...changes,
});
/** Of a plugin that a composed module brings, whose profile only that module registers. */
export const signedIn = (changes: Partial<NewAiInstance> = {}): NewAiInstance =>
	hosted({
		pluginId: "ai-plan",
		providerName: "DYTEST plan",
		profile: "responses-plan-v1",
		endpoint: COMPOSED,
		...changes,
	});
/** Only what `configure` takes, with the training a new instance gets by itself. */
export const configuration = ({
	endpoint,
	format,
	model,
	settings,
	training = "may-train",
	allowPlaintextLan,
}: NewAiInstance): AiInstanceConfiguration => ({
	endpoint,
	format,
	model,
	settings,
	training,
	allowPlaintextLan,
});

/** The code of a refusal, which must say nothing else. */
export function refusal(work: () => unknown): AiInstanceErrorCode {
	let thrown: unknown;
	try {
		work();
	} catch (error) {
		thrown = error;
	}
	expect(thrown).toBeInstanceOf(AiInstanceError);
	const error = thrown as AiInstanceError;
	expect(error.message).toBe("AI instance operation refused");
	expect(error.cause).toBeUndefined();
	expect(Object.keys(error).sort()).toEqual(["code", "name"]);
	return error.code;
}

export interface AuditRow {
	readonly action: string;
	readonly actor_kind: string;
	readonly actor_id: string | null;
	readonly refs: string;
}
export interface InstancesFixture {
	readonly filename: string;
	readonly store: HubStore;
	readonly audit: AuditChain;
	readonly key: MasterKey;
	readonly vault: CredentialVault;
	readonly instances: AiInstances;
	readonly profiles: AiProfileRegistry;
	readonly clock: ReturnType<typeof fakeClock>;
	/** A user nothing belongs to yet. */
	user(): string;
	/** Another facade over the same store. */
	open(changes?: Partial<AiInstancesOptions>): AiInstances;
	/** Creates an instance a millisecond after the last, so ids sort in the order of creation. */
	create(owner: string, input?: NewAiInstance): string;
	/** The audit entries `work` adds. */
	added(work: () => unknown): AuditRow[];
	/** Changes the file behind the store's back, triggers included. */
	tamper(sql: string): void;
	/** Closes the store and opens its file again with the same key. */
	restart(): Promise<void>;
	close(): void;
}

export async function instancesFixture(
	options: {
		readonly profiles?: AiProfileRegistry;
		readonly credentialKinds?: CredentialKindRegistry;
	} = {},
): Promise<InstancesFixture> {
	const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "draftyak-ai-instances-")));
	const filename = path.join(dir, "hub.db");
	const key = new MasterKey(randomBytes(32));
	const auditKey = key.derive("audit"),
		audit = new AuditChain(auditKey);
	auditKey.fill(0);
	const storeOptions = { filename, nativeBinding, masterKey: key };
	const clock = fakeClock();
	const profiles = options.profiles ?? createBuiltinAiProfileRegistry();
	const { credentialKinds } = options;
	let store = await openNativeStorage({ ...storeOptions, create: true });
	let vault = new CredentialVault(store, audit, key, clock.clock, credentialKinds);
	const open = (changes: Partial<AiInstancesOptions> = {}): AiInstances =>
		createAiInstances({
			store,
			audit,
			masterKey: key,
			vault,
			profiles,
			clock: clock.clock,
			...(credentialKinds === undefined ? {} : { credentialKinds }),
			...changes,
		});
	let instances = open();
	return {
		filename,
		get store() {
			return store;
		},
		audit,
		key,
		get vault() {
			return vault;
		},
		get instances() {
			return instances;
		},
		profiles,
		clock,
		user() {
			const id = newId();
			store.write((tx) => {
				tx.run("INSERT INTO main.users(id,created_at) VALUES(?,?)", [id, clock.state.wall]);
			});
			return id;
		},
		open,
		create(owner, input = local()) {
			clock.advance(1);
			return store.write((tx) => instances.create(tx, owner, input)).id;
		},
		added(work) {
			const rows = () =>
				store.read((db) =>
					db.all<AuditRow>(
						"SELECT action,actor_kind,actor_id,refs FROM main.audit_events ORDER BY seq",
					),
				);
			const before = rows().length;
			work();
			store.read((db) => audit.verify(db));
			return rows().slice(before);
		},
		tamper(sql) {
			const raw = openEncrypted({ filename, nativeBinding }, key);
			try {
				raw.exec(sql);
			} finally {
				raw.close();
			}
		},
		async restart() {
			vault.destroy();
			store.close();
			store = await openNativeStorage(storeOptions);
			vault = new CredentialVault(store, audit, key, clock.clock, credentialKinds);
			instances = open();
		},
		close() {
			vault.destroy();
			store.close();
			audit.destroy();
			key.destroy();
			rmSync(dir, { recursive: true, force: true });
			expect(existsSync(dir)).toBe(false);
		},
	};
}

/** Gives an instance a credential, a provider key unless it says otherwise. */
export const connect = (
	f: InstancesFixture,
	id: string,
	binding: CredentialBinding = provider(id),
	value: CredentialValue = keyValue(),
): string => f.store.write((tx) => f.vault.createInTransaction(tx, binding, value));
