import { afterEach, describe, expect, it } from "vitest";
import {
	type CredentialBinding,
	CredentialError,
	type CredentialUse,
	type CredentialValue,
	CredentialVault,
	revokeCredentialsForRestoreInTransaction,
} from "../../src/credentials/vault.ts";
import type { SqlTransaction } from "../../src/store/store.ts";
import {
	appValue,
	cleanupFixtures,
	deferred,
	example,
	exampleKinds,
	exampleValue,
	gmail,
	holdsAny,
	keyValue,
	provider,
	slack,
	slackApp,
	slackValue,
	token,
	type VaultFixture,
	vaultFixture,
} from "./helpers.ts";

afterEach(cleanupFixtures);
const later = (): number => Date.now() + 3_600_000;
const revokeAll = (f: VaultFixture): number =>
	f.store.write((tx) => revokeCredentialsForRestoreInTransaction(f.vault, tx));

describe("credential revocation for a restore", () => {
	it("revokes every credential still in use and leaves the ended ones as they are", async () => {
		const f = await vaultFixture();
		const live: [CredentialBinding, CredentialValue][] = [
			[gmail(), token(later())],
			[slack(), slackValue()],
			[slackApp(), appValue()],
			[provider(), keyValue()],
		];
		const references = live.map(([owner, value]) => f.create(owner, value));
		// An exchange that ended without a known result keeps its sealed value in a refreshing row.
		const unfinished = gmail(),
			refreshing = f.create(unfinished, token());
		await expect(
			f.vault.withCredential(
				refreshing,
				unfinished,
				{
					requestClass: "read",
					refresh: async () => {
						throw new Error("DYTEST unknown exchange result");
					},
				},
				() => undefined,
			),
		).rejects.toThrow(CredentialError);
		expect(f.row(refreshing)).toMatchObject({ status: "refreshing", generation: 2 });
		expect(f.row(refreshing)?.value).toBeInstanceOf(Uint8Array);
		const ended = (["revoke", "disconnect", "delete"] as const).map((reason) => {
			const owner = slack(),
				reference = f.create(owner, slackValue());
			f.store.write((tx) => f.vault.invalidateInTransaction(tx, reference, owner, reason));
			return { reference, row: f.row(reference) };
		});
		const before = f.actions().length;
		const sealed = [...references, refreshing].map((each) => f.row(each)?.value as Uint8Array);
		for (const value of sealed) expect(holdsAny(f.store, f.filename, [value])).toBe(true);

		expect(revokeAll(f)).toBe(5);

		for (const reference of references)
			expect(f.row(reference)).toMatchObject({ status: "revoked", generation: 2, value: null });
		expect(f.row(refreshing)).toMatchObject({ status: "revoked", generation: 3, value: null });
		for (const { reference, row } of ended) expect(f.row(reference)).toEqual(row);
		const added = f.actions().slice(before);
		expect(added).toHaveLength(5);
		expect(
			added.every(
				(row) =>
					row.action === "credential.revoked" && row.actor_kind === "hub" && row.actor_id === null,
			),
		).toBe(true);
		expect(added.map(({ refs }) => JSON.parse(refs).credential).toSorted()).toEqual(
			[...references, refreshing].toSorted(),
		);
		f.store.read((db) => f.audit.verify(db));
		for (const [index, [owner]] of live.entries())
			expect(() => f.vault.describe(references[index] as string, owner)).toThrow(CredentialError);
		f.store.checkpoint();
		expect(holdsAny(f.store, f.filename, sealed)).toBe(false);
		expect(revokeAll(f)).toBe(0);
		expect(f.actions()).toHaveLength(before + 5);
	});

	it("revokes a registered kind's credential in a vault without its registration", async () => {
		const { kinds, state } = exampleKinds(),
			f = await vaultFixture({ credentialKinds: kinds }),
			owner = example(),
			reference = f.create(owner, exampleValue()),
			builtin = f.create(provider(), keyValue()),
			parsed = state.parsed,
			before = f.actions().length,
			bare = f.open(f.store, undefined, null);
		expect(f.store.write((tx) => revokeCredentialsForRestoreInTransaction(bare, tx))).toBe(2);
		for (const revoked of [reference, builtin])
			expect(f.row(revoked)).toMatchObject({ status: "revoked", generation: 2, value: null });
		const added = f.actions().slice(before);
		expect(added).toHaveLength(2);
		expect(added.map(({ refs }) => JSON.parse(refs))).toContainEqual({
			credential: reference,
			provider: owner.ownerId,
		});
		expect(state.parsed).toBe(parsed);
		expect(() => f.vault.describe(reference, owner)).toThrow(CredentialError);
	});

	it("ends uses in progress and lets an authorized replacement connect again", async () => {
		const f = await vaultFixture(),
			owner = provider(),
			reference = f.create(owner, keyValue()),
			using = deferred<CredentialUse>(),
			gate = deferred<void>();
		const use = f.vault
			.withCredential(reference, owner, { requestClass: "read" }, async (_, context) => {
				using.resolve(context);
				await gate.promise;
				return "late";
			})
			.catch((error: unknown) => error);
		const { signal } = await using.promise;
		expect(revokeAll(f)).toBe(1);
		expect(signal.aborted).toBe(true);
		expect(await use).toBeInstanceOf(CredentialError);
		gate.resolve();
		f.store.write((tx) => f.vault.replaceInTransaction(tx, reference, owner, keyValue()));
		expect(f.vault.describe(reference, owner)).toMatchObject({ reference, generation: 3 });
	});

	it("rolls every revocation back with its transaction", async () => {
		const f = await vaultFixture(),
			references = [f.create(gmail(), token(later())), f.create(provider(), keyValue())],
			rows = references.map((reference) => f.row(reference)),
			before = f.actions();
		expect(() =>
			f.store.write((tx) => {
				expect(revokeCredentialsForRestoreInTransaction(f.vault, tx)).toBe(2);
				throw new Error("rollback");
			}),
		).toThrow("rollback");
		expect(references.map((reference) => f.row(reference))).toEqual(rows);
		expect(f.actions()).toEqual(before);
	});

	it("refuses other vaults, transactions and a destroyed vault without a change", async () => {
		const f = await vaultFixture(),
			other = await vaultFixture(),
			reference = f.create(provider(), keyValue()),
			row = f.row(reference);
		let ended: SqlTransaction | undefined;
		f.store.write((tx) => {
			ended = tx;
		});
		let traps = 0;
		const proxied = new Proxy(f.vault, {
			get: () => {
				traps++;
				return undefined;
			},
		});
		for (const vault of [undefined, null, {}, Object.create(CredentialVault.prototype), proxied])
			expect(() =>
				f.store.write((tx) => revokeCredentialsForRestoreInTransaction(vault, tx)),
			).toThrow(CredentialError);
		expect(traps).toBe(0);
		expect(() =>
			revokeCredentialsForRestoreInTransaction(f.vault, ended as SqlTransaction),
		).toThrow(CredentialError);
		expect(() =>
			other.store.write((tx) => revokeCredentialsForRestoreInTransaction(f.vault, tx)),
		).toThrow(CredentialError);
		f.vault.destroy();
		expect(() => revokeAll(f)).toThrow(CredentialError);
		expect(f.row(reference)).toEqual(row);
	});
});
