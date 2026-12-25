import { afterEach, describe, expect, it } from "vitest";
import {
	type CredentialBinding,
	CredentialError,
	CredentialRefreshError,
	type CredentialValue,
	CredentialVault,
	revokeCredentialsForRestoreInTransaction,
} from "../../src/credentials/vault.ts";
import type { SqlTransaction } from "../../src/store/store.ts";
import {
	appValue,
	cleanupFixtures,
	fakeClock,
	gmail,
	keyValue,
	provider,
	slack,
	slackApp,
	slackValue,
	token,
	type VaultFixture,
	vaultFixture,
} from "./helpers.ts";

const vaults: CredentialVault[] = [];
afterEach(() => {
	for (const vault of vaults.splice(0)) vault.destroy();
	cleanupFixtures();
});

interface Setup {
	readonly f: VaultFixture;
	readonly vault: CredentialVault;
	/** The accounts that the vault told of, each with how many usable credentials it had left. */
	readonly told: unknown[];
	readonly port: { fails: boolean };
	readonly later: number;
}
async function setup(): Promise<Setup> {
	const { clock, state } = fakeClock(),
		f = await vaultFixture({ clock }),
		told: unknown[] = [],
		port = { fails: false },
		vault = new CredentialVault(f.store, f.audit, f.key, clock, undefined, (tx, accountId) => {
			if (port.fails) throw new Error("DYTEST not ended");
			const left = tx.get<{ n: number }>(
				"SELECT count(*) AS n FROM main.credentials WHERE owner_id=? AND status IN ('active','refreshing')",
				[accountId],
			);
			told.push([accountId, left?.n]);
		});
	vaults.push(vault);
	return { f, vault, told, port, later: state.wall + 3_600_000 };
}
type End = (
	vault: CredentialVault,
	tx: SqlTransaction,
	reference: string,
	owner: CredentialBinding,
) => void;
const invalidate =
	(how: "revoke" | "disconnect" | "delete"): End =>
	(vault, ...item) =>
		vault.invalidateInTransaction(...item, how);
const ends: [string, End][] = [
	["revoked", invalidate("revoke")],
	["disconnected", invalidate("disconnect")],
	["deleted", invalidate("delete")],
	["purged", (vault, ...item) => vault.purgeInTransaction(...item)],
	[
		"purged with its owner's others",
		(vault, tx, _reference, { ownerKind, ownerId }) => {
			vault.purgeOwnerInTransaction(tx, { ownerKind, ownerId });
		},
	],
];

describe("an account that loses the credential it sends with", () => {
	it.each(ends)("is told of in the same write when it is %s", async (_name, end) => {
		const { f, vault, told, port, later } = await setup();
		for (const [owner, value] of [
			[gmail(), token(later)],
			[slack(), slackValue()],
		] as [CredentialBinding, CredentialValue][]) {
			const reference = f.create(owner, value),
				before = [f.row(reference), f.actions()];
			port.fails = true;
			expect(() => f.store.write((tx) => end(vault, tx, reference, owner))).toThrow(
				CredentialError,
			);
			expect([f.row(reference), f.actions()]).toEqual(before);
			port.fails = false;
			f.store.write((tx) => end(vault, tx, reference, owner));
			expect(told.splice(0)).toEqual([[owner.ownerId, 0]]);
		}
	});

	it("is told of only once, however often its credential is ended after that", async () => {
		const { f, vault, told, later } = await setup();
		for (const [, end] of ends) {
			const owner = gmail(),
				reference = f.create(owner, token(later));
			f.create(slackApp(owner.ownerId), appValue());
			f.store.write((tx) => invalidate("revoke")(vault, tx, reference, owner));
			expect(told.splice(0)).toHaveLength(1);
			f.store.write((tx) => end(vault, tx, reference, owner));
			expect(told).toEqual([]);
		}
	});

	it("is not one that only loses an app token, nor a provider without its key", async () => {
		const { f, vault, told } = await setup();
		for (const [, end] of ends)
			for (const [owner, value] of [
				[slackApp(), appValue()],
				[provider(), keyValue()],
			] as [CredentialBinding, CredentialValue][]) {
				const reference = f.create(owner, value);
				f.store.write((tx) => end(vault, tx, reference, owner));
			}
		expect(told).toEqual([]);
	});

	it.each([
		["used up by one exchange", slack, slackValue, "refreshing"],
		["exchanged again and again", gmail, token, "active"],
	] as const)(
		"is told of when a refresh is refused for good, not when it only fails: a token %s",
		async (_name, binding, value, unclear) => {
			const { f, vault, told, port } = await setup(),
				refreshed = async (owner: CredentialBinding, failure: Error) => {
					const reference = f.create(owner, value(0));
					await expect(
						vault.withCredential(
							reference,
							owner,
							{
								requestClass: "read",
								refresh: async () => {
									throw failure;
								},
							},
							() => undefined,
						),
					).rejects.toThrow(CredentialError);
					return f.row(reference)?.status;
				};
			expect(await refreshed(binding(), new CredentialRefreshError("temporary"))).toBe("active");
			expect(await refreshed(binding(), new Error("DYTEST network"))).toBe(unclear);
			expect(told).toEqual([]);
			const owner = binding();
			expect(await refreshed(owner, new CredentialRefreshError("invalid_grant"))).toBe("revoked");
			expect(told.splice(0)).toEqual([[owner.ownerId, 0]]);
			// Undone with the revocation, so the credential stays as it was during the exchange.
			port.fails = true;
			expect(await refreshed(binding(), new CredentialRefreshError("invalid_grant"))).toBe(unclear);
			expect(told).toEqual([]);
		},
	);

	it("is told of by nobody during a restore, which ends unsent messages itself", async () => {
		const { f, vault, told, later } = await setup();
		f.create(gmail(), token(later));
		expect(f.store.write((tx) => revokeCredentialsForRestoreInTransaction(vault, tx))).toBe(1);
		expect(told).toEqual([]);
	});

	it("needs a function to tell", async () => {
		const { f } = await setup(),
			{ clock } = fakeClock();
		for (const port of [null, {}, new Proxy(() => {}, {})])
			expect(
				() => new CredentialVault(f.store, f.audit, f.key, clock, undefined, port as never),
			).toThrow(CredentialError);
	});
});
