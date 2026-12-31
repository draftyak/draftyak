import { randomBytes } from "node:crypto";
import { lstatSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { AuditChain } from "../../src/audit/chain.ts";
import { type CredentialBinding, CredentialVault } from "../../src/credentials/vault.ts";
import { WorkDatabase } from "../../src/jobs/database.ts";
import { JOB_MIGRATIONS } from "../../src/jobs/queue.ts";
import { newId } from "../../src/kernel/ids.ts";
import { MasterKey } from "../../src/kernel/master-key.ts";
import { withNetworkTestHooks } from "../../src/plugins/broker/network/test-context.ts";
import type { EndpointClassification } from "../../src/policy/classification.ts";
import { type ProviderConsentTarget, ProviderPolicyError } from "../../src/policy/consent.ts";
import { NativeProviderRouting } from "../../src/policy/routing.ts";
import { HubStore } from "../../src/store/store.ts";
import { migrations, nativeBinding } from "../store/helpers.ts";
import { CLOUD, draftingFixture, LOCAL, NETWORK } from "./drafting-fixture.ts";

it("stands only by the routes it gave out, while the consent behind them lasts", async () => {
	const f = await draftingFixture();
	try {
		const { native } = f;
		const routing = new NativeProviderRouting(native.consent, NETWORK),
			other = new NativeProviderRouting(native.consent, NETWORK);
		const signal = new AbortController().signal;
		const target = f.target(CLOUD),
			local = f.target(LOCAL);
		const check = (
			classification: EndpointClassification,
			{ by = routing, of = target }: { by?: typeof routing; of?: ProviderConsentTarget } = {},
		) => native.database.write((scope) => by.revalidate(scope, native.peer, of, classification));

		// A server on this computer needs no consent, and its route is good for nothing else.
		const here = await routing.authorize(native.peer, local, signal);
		expect(here.resolution).toEqual({ hostname: "127.0.0.1", destination: "local" });
		check(here, { of: local });
		expect(() => check(here)).toThrow(ProviderPolicyError);

		await expect(routing.authorize(native.peer, target, signal)).rejects.toThrow(
			ProviderPolicyError,
		);
		await f.consent(target);
		await expect(
			routing.authorize(native.peer, { ...target, endpoint: "https://8.8.4.4/v1/x" }, signal),
		).rejects.toThrow(ProviderPolicyError);
		await expect(routing.authorize(native.peer, target, AbortSignal.abort())).rejects.toThrow(
			ProviderPolicyError,
		);
		const route = await routing.authorize(native.peer, target, signal);
		expect(route.resolution.destination).toBe("cloud");
		check(route);
		expect(() => check(route, { by: other })).toThrow(ProviderPolicyError);
		expect(() => check({ ...route })).toThrow(ProviderPolicyError);
		expect(() => check(route, { of: { ...target, provider: "slack" } })).toThrow(
			ProviderPolicyError,
		);
		const direct = await native.consent.authorize(native.peer, target, NETWORK, signal);
		expect(() => check(direct)).toThrow(ProviderPolicyError);

		native.consent.revoke(native.peer, target);
		expect(() => check(route)).toThrow(ProviderPolicyError);
		await f.consent(target);
		// A new consent doesn't bring an old route back.
		expect(() => check(route)).toThrow(ProviderPolicyError);
		await withNetworkTestHooks({ resolve: async () => [] }, () =>
			expect(
				routing.authorize(native.peer, f.target("https://model.example.com/v1/x"), signal),
			).rejects.toThrow(ProviderPolicyError),
		);
	} finally {
		await f.close();
	}
});

it("allows a synchronous same-store write from the real credential-use callback", async () => {
	const parent = realpathSync(tmpdir());
	const dir = realpathSync(mkdtempSync(path.join(parent, "draftyak-routing-vault-")));
	const initial = lstatSync(dir);
	const keyBytes = randomBytes(32);
	const key = new MasterKey(keyBytes);
	keyBytes.fill(0);
	const auditKey = key.derive("audit");
	const audit = new AuditChain(auditKey);
	auditKey.fill(0);
	let store: HubStore | undefined;
	let vault: CredentialVault | undefined;
	let failure: { error: unknown } | undefined;

	try {
		const hubStore = new HubStore({
			filename: path.join(dir, "hub.db"),
			masterKey: key,
			nativeBinding,
			create: true,
			migrations: {
				audit: path.join(migrations, "audit"),
				credentials: path.resolve(import.meta.dirname, "../../src/credentials/migrations"),
				jobs: JOB_MIGRATIONS,
			},
		});
		store = hubStore;
		for (const namespace of ["audit", "credentials", "jobs"]) await hubStore.migrate(namespace);
		const database = new WorkDatabase(hubStore);
		const credentials = new CredentialVault(hubStore, audit, key);
		vault = credentials;
		const binding: CredentialBinding = {
			ownerKind: "provider",
			ownerId: newId(),
			kind: "provider-key",
		};
		const reference = database.write((scope) =>
			credentials.createInTransaction(database.sql(scope), binding, {
				kind: "provider-key",
				key: `DYTEST-${randomBytes(24).toString("hex")}`,
			}),
		);
		const generation = () =>
			database.write(
				(scope) =>
					credentials.describeInTransaction(database.sql(scope), reference, binding).generation,
			);
		const initialGeneration = generation();
		// The same write really would be refused while a read still owned this store.
		expect(() => hubStore.read(generation)).toThrow("Database is unavailable or already in use");
		let calls = 0;
		await expect(
			credentials.withCredential(reference, binding, { requestClass: "read" }, (value, use) => {
				calls += 1;
				expect(value.kind).toBe("provider-key");
				expect(generation()).toBe(use.generation);
				return use.generation;
			}),
		).resolves.toBe(initialGeneration);
		expect(calls).toBe(1);
	} catch (error) {
		failure = { error };
	}
	try {
		await vault?.drain();
		store?.close();
		audit.destroy();
		key.destroy();
		const current = lstatSync(dir);
		if (
			!path.isAbsolute(dir) ||
			path.dirname(dir) !== parent ||
			!path.basename(dir).startsWith("draftyak-routing-vault-") ||
			realpathSync(dir) !== dir ||
			!current.isDirectory() ||
			current.dev !== initial.dev ||
			current.ino !== initial.ino
		)
			throw new Error("Routing test cleanup target changed");
		rmSync(dir, { recursive: true });
	} catch (cleanup) {
		if (failure) throw new AggregateError([failure.error, cleanup], "Routing test cleanup failed");
		throw cleanup;
	}
	if (failure) throw failure.error;
});
