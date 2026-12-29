import { afterEach, expect, it } from "vitest";
import type { AccountReadErrorCode } from "../../src/api/accounts.ts";
import { newId } from "../../src/kernel/ids.ts";
import { HubStore, type SqlReader } from "../../src/store/store.ts";
import { bootstrap } from "../authz/native-fixture.ts";
import { closeNativeApis, openNativeApi, seedAccounts } from "./native-api-fixture.ts";

// accounts.ts keeps the store's read method when it loads, so this hook goes in first.
const read = HubStore.prototype.read;
let beforeRead: (() => void) | undefined;
HubStore.prototype.read = function <T>(this: HubStore, work: (db: SqlReader) => T): T {
	beforeRead?.();
	return read.call(this, work) as T;
};
const { AccountReadError, createNativeAccountReads } = await import("../../src/api/accounts.ts");

function refused(work: () => unknown, code: AccountReadErrorCode): void {
	let failure: unknown;
	try {
		work();
	} catch (error) {
		failure = error;
	}
	expect(failure).toBeInstanceOf(AccountReadError);
	expect(failure).toMatchObject({ code, message: code });
	expect(Object.hasOwn(failure as object, "cause")).toBe(false);
}

afterEach(async () => {
	beforeRead = undefined;
	await closeNativeApis();
});

it("returns frozen metadata for the owner's accounts only", async () => {
	const f = await openNativeApi();
	const { peer } = await bootstrap(f.native);
	const [first, second] = seedAccounts(f, 2) as [string, string];
	const [foreign] = seedAccounts(f, 1, newId()) as [string];
	const reads = createNativeAccountReads(f.session);
	const record = reads.get(peer, first);
	expect(record).toMatchObject({
		account: { id: first, userId: f.native.ownerUserId },
		generation: 1,
		signInNeeded: null,
	});
	expect(reads.get(peer, foreign)).toBeUndefined();
	expect(reads.get(peer, newId())).toBeUndefined();
	const page = reads.page(peer, null);
	expect(page).toEqual({ accounts: [record, reads.get(peer, second)], nextId: null });
	expect(reads.page(peer, first).accounts).toEqual(page.accounts.slice(1));
	expect(reads.page(peer, second)).toEqual({ accounts: [], nextId: null });
	const records = [record, ...page.accounts];
	for (const value of [reads, page, page.accounts, ...records, ...records.map((r) => r?.account)])
		expect(Object.isFrozen(value)).toBe(true);
});

it("writes nothing for a point read", async () => {
	const f = await openNativeApi();
	const { peer } = await bootstrap(f.native);
	const [id] = seedAccounts(f, 1) as [string];
	const reads = createNativeAccountReads(f.session);
	const changes = (): unknown =>
		f.session.store.read((sql) => sql.get("SELECT total_changes() AS count"));
	const before = changes();
	expect(reads.get(peer, id)?.account.id).toBe(id);
	expect(changes()).toEqual(before);
});

it("refuses invalid ids and cursors without coercing them", async () => {
	const f = await openNativeApi();
	const { peer } = await bootstrap(f.native);
	const reads = createNativeAccountReads(f.session);
	let touches = 0;
	const object = {
		toString() {
			touches++;
			return newId();
		},
	};
	const proxy = new Proxy(object, {
		get() {
			touches++;
			throw new Error("DYTEST id proxy ran");
		},
	});
	const revoked = Proxy.revocable({}, {});
	revoked.revoke();
	const invalid = [
		undefined,
		0,
		false,
		"",
		"0".repeat(25),
		"0".repeat(27),
		"8".repeat(26),
		`${"0".repeat(25)}I`,
		newId().toLowerCase(),
		[],
		Object(newId()),
		object,
		proxy,
		revoked.proxy,
	] as string[];
	refused(() => reads.get(peer, null as unknown as string), "INVALID_REQUEST");
	for (const value of invalid) {
		refused(() => reads.get(peer, value), "INVALID_REQUEST");
		refused(() => reads.page(peer, value), "INVALID_REQUEST");
	}
	expect(touches).toBe(0);
});

it.each(["get", "page"] as const)(
	"refuses %s when the peer's connection closes after the account transaction",
	async (operation) => {
		const f = await openNativeApi();
		const { peer } = await bootstrap(f.native);
		const [id] = seedAccounts(f, 1) as [string];
		const reads = createNativeAccountReads(f.session);
		let closing: Promise<void> | undefined;
		beforeRead = () => {
			closing ??= f.native.tls.close();
		};
		refused(
			() => (operation === "get" ? reads.get(peer, id) : reads.page(peer, null)),
			"FORBIDDEN",
		);
		expect(closing).toBeDefined();
		await closing;
	},
);
