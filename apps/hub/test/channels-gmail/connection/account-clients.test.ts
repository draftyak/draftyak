import path from "node:path";
import { GOOGLE_OAUTH_CLIENT_ID } from "@draftyak/fakes";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	GMAIL_CONNECTION_MIGRATIONS,
	GmailAccountClients,
} from "../../../src/channels/gmail/connection/account-clients.ts";
import { GMAIL_CREDENTIAL_MIGRATIONS } from "../../../src/channels/gmail/connection/google-credentials.ts";
import type { GmailFlowClient } from "../../../src/channels/gmail/connection/google-oauth.ts";
import { CredentialVault } from "../../../src/credentials/vault.ts";
import { EVENT_MIGRATIONS, EventLog } from "../../../src/events/log.ts";
import { WorkDatabase } from "../../../src/jobs/database.ts";
import { JOB_MIGRATIONS } from "../../../src/jobs/queue.ts";
import { newId } from "../../../src/kernel/ids.ts";
import { closeFixture, fixture, type NativeFixture } from "../../authz/native-fixture.ts";
import {
	CLIENT_SECRET,
	createGoogleFixture,
	type GoogleFixture,
	type GoogleStep,
	PUBLIC_POLICY,
} from "./google-fixture.ts";

const HUB = { kind: "hub", id: null } as const;
const FIRST = { clientId: GOOGLE_OAUTH_CLIENT_ID, clientSecret: CLIENT_SECRET };
const SECOND = { clientId: "DYTEST-second-client", clientSecret: CLIENT_SECRET };
const PUBLIC = { clientId: "DYTEST-public-client", clientSecret: null };

let google: GoogleFixture;
let f: NativeFixture;
let vault: CredentialVault;
let database: WorkDatabase;
let clients: GmailAccountClients;
beforeEach(async () => {
	google = await createGoogleFixture();
	f = await fixture({
		jobs: JOB_MIGRATIONS,
		events: EVENT_MIGRATIONS,
		accounts: path.resolve(import.meta.dirname, "../../../src/accounts/migrations"),
		credentials: path.resolve(import.meta.dirname, "../../../src/credentials/migrations"),
		gmailcredentials: GMAIL_CREDENTIAL_MIGRATIONS,
		gmailconnections: GMAIL_CONNECTION_MIGRATIONS,
	});
	vault = new CredentialVault(f.store, f.audit, f.key);
	database = new WorkDatabase(f.store);
	clients = new GmailAccountClients({
		store: f.store,
		vault,
		database,
		events: new EventLog(database, Date.now),
		audit: f.audit,
		withOutbox: () => {
			throw new Error("DYTEST no outbox");
		},
		egressPolicy: PUBLIC_POLICY,
	});
});
afterEach(async () => {
	vault.destroy();
	await closeFixture(f);
	await google.close();
});

const bind = (accountId: string, client: GmailFlowClient): void =>
	database.write((scope) => clients.bindInTransaction(scope, accountId, client, HUB));
const secrets = (): number =>
	f.store.read(
		(sql) =>
			sql.get<{ n: number }>(
				"SELECT count(*) AS n FROM main.credentials WHERE owner_kind='provider'",
			)?.n ?? -1,
	);
/** A mailbox with an expired access token that this client got from the fake. */
async function mailbox(client: GmailFlowClient): Promise<string> {
	const tokens = await google.signIn(client);
	const accountId = newId();
	database.write((scope) => {
		clients.credentials.createInTransaction(scope, accountId, newId(), {
			kind: "gmail-oauth",
			...tokens,
			expiresAt: 0,
		});
		clients.bindInTransaction(scope, accountId, client, HUB);
	});
	return accountId;
}
function use(accountId: string): Promise<string> {
	const row = f.store.read((sql) =>
		sql.get<{ ref: string }>(
			"SELECT credential_ref AS ref FROM main.gmail_credentials WHERE account_id=?",
			[accountId],
		),
	);
	return google.run(() =>
		vault.withCredential(
			row?.ref ?? "",
			{ ownerKind: "account", ownerId: accountId, kind: "gmail-oauth" },
			{ requestClass: "read", refresh: clients.refresh },
			(value) => (value.kind === "gmail-oauth" ? value.accessToken : ""),
		),
	);
}

describe("a mailbox's own Google client", () => {
	it("is the one its tokens are refreshed with, also when mailboxes refresh together", async () => {
		const accounts = [await mailbox(FIRST), await mailbox(SECOND), await mailbox(PUBLIC)];
		const tokens = await Promise.all(accounts.map(use));
		expect(new Set(tokens).size).toBe(3);
		for (const token of tokens) expect(google.oauth.accessGrant(token)).toBeDefined();
		const sent = google.requests
			.map(({ body }) => new URLSearchParams(body))
			.map((form) => [form.get("client_id"), form.get("client_secret")]);
		expect(sent).toHaveLength(3);
		expect(sent).toEqual(
			expect.arrayContaining([
				[FIRST.clientId, CLIENT_SECRET],
				[SECOND.clientId, CLIENT_SECRET],
				[PUBLIC.clientId, null],
			]),
		);
	});

	it("keeps its secret sealed, and gives it up only as this mailbox's", async () => {
		const accountId = newId();
		bind(accountId, FIRST);
		const [row] = f.store.read((sql) =>
			sql.all<Record<string, unknown>>("SELECT * FROM main.gmail_account_clients"),
		);
		expect(row).toEqual({
			account_id: accountId,
			client_id: FIRST.clientId,
			secret_ref: expect.any(String),
		});
		const reference = String(row?.secret_ref);
		await expect(
			vault.withCredential(
				reference,
				{ ownerKind: "provider", ownerId: newId(), kind: "provider-key" },
				{ requestClass: "read" },
				() => true,
			),
		).rejects.toThrow("Credential unavailable");
		expect(JSON.stringify([clients, clients.credentials])).toBe('["[REDACTED]","[REDACTED]"]');
	});

	it("replaces the one before it, secret and all", () => {
		const accountId = newId();
		const ids = (): unknown =>
			f.store.read((sql) => sql.all("SELECT client_id FROM main.gmail_account_clients"));
		bind(accountId, FIRST);
		bind(accountId, SECOND);
		expect(ids()).toEqual([{ client_id: SECOND.clientId }]);
		expect(secrets()).toBe(1);
		bind(accountId, PUBLIC);
		expect(ids()).toEqual([{ client_id: PUBLIC.clientId }]);
		expect(secrets()).toBe(0);
		f.store.read((sql) => {
			expect(clients.relation(sql, accountId, PUBLIC.clientId)).toBe("own");
			expect(clients.relation(sql, accountId, FIRST.clientId)).toBe("unknown");
			expect(clients.relation(sql, newId(), PUBLIC.clientId)).toBe("unknown");
		});
	});

	it.each([
		["a client of another project", "100000000002-a.example", "other-project"],
		["another client of its project", "100000000001-b.example", "same-project"],
		["an ID without a number", "DYTEST-second-client", "unknown"],
		["a number without a dash", "100000000002.example", "unknown"],
		["an odd number", "0100000000002-a.example", "unknown"],
	])("is told apart by its Cloud project from %s", (_name, clientId, relation) => {
		const accountId = newId();
		const own = "100000000001-a.example";
		for (const [bound, given] of [
			[own, clientId],
			[clientId, own],
		] as const) {
			bind(accountId, { clientId: bound, clientSecret: null });
			expect(f.store.read((sql) => clients.relation(sql, accountId, given))).toBe(relation);
		}
	});

	it("goes in a purge, and nothing else is used in its place", async () => {
		const [kept, purged] = [await mailbox(FIRST), await mailbox(SECOND)];
		database.write((scope) => clients.removeInTransaction(scope, purged));
		expect(secrets()).toBe(1);
		await expect(use(purged)).rejects.toThrow("Credential unavailable");
		expect(google.requests).toEqual([]);
		expect(await use(kept)).toContain("DYTEST-access");
		database.write((scope) => clients.removeInTransaction(scope, purged));
	});

	it("isn't half written when the transaction fails", () => {
		const accountId = newId();
		bind(accountId, FIRST);
		expect(() =>
			database.write((scope) => {
				clients.bindInTransaction(scope, accountId, SECOND, HUB);
				throw new Error("DYTEST rolled back");
			}),
		).toThrow("DYTEST rolled back");
		expect(f.store.read((sql) => clients.relation(sql, accountId, FIRST.clientId))).toBe("own");
		expect(secrets()).toBe(1);
	});
});

describe("ending a mailbox's access at Google", () => {
	const end = (accountId: string, signal = new AbortController().signal) =>
		google.run(() => clients.credentials.revoke(accountId, signal));
	const UNKNOWN: GoogleStep = { kind: "reply", status: 400, body: '{"error":"invalid_token"}' };
	const credentials = () =>
		f.store.read((sql) => sql.all("SELECT * FROM main.credentials ORDER BY id"));

	it("asks with the refresh token and needs no new access token for it", async () => {
		const accountId = await mailbox(FIRST),
			before = credentials();
		expect(await end(accountId)).toBe("revoked");
		expect(google.requests).toEqual([
			{ path: "/revoke", method: "POST", body: expect.stringMatching(/^token=[^&]+$/) },
		]);
		// Asked again, as after a lost answer, Google no longer knows the token.
		expect(await end(accountId)).toBe("revoked");
		expect(google.requests).toHaveLength(2);
		// The token stays until the account's data is deleted.
		expect(credentials()).toEqual(before);
	});

	it.each<[string, GoogleStep]>([
		["a server error", { kind: "reply", status: 503, body: '{"error":"server_error"}' }],
		["too many requests", { kind: "reply", status: 429, body: '{"error":"invalid_token"}' }],
		["another refusal", { kind: "reply", status: 400, body: '{"error":"invalid_request"}' }],
		["a refusal that is no object", { kind: "reply", status: 400, body: "null" }],
		["a redirect", { kind: "reply", status: 302, body: "{}", headers: { location: "/token" } }],
		[
			"a web page",
			{ kind: "reply", status: 200, body: "", headers: { "content-type": "text/html" } },
		],
		["an endless answer", { kind: "reply", status: 200, body: JSON.stringify("x".repeat(24_577)) }],
		["a broken connection", { kind: "lost" }],
	])("claims nothing after %s", async (_, step) => {
		const accountId = await mailbox(FIRST);
		google.next("/revoke", step);
		expect(await end(accountId)).toBe("failed");
		expect(google.requests).toHaveLength(1);
	});

	it("claims nothing when Google can't be reached or the hub stops waiting", async () => {
		const accountId = await mailbox(FIRST);
		google.down = true;
		expect(await end(accountId)).toBe("failed");
		expect(google.requests).toEqual([]);
		google.down = false;
		google.next("/revoke", { kind: "hang" });
		const stop = new AbortController(),
			waiting = end(accountId, stop.signal);
		await expect.poll(() => google.requests.length).toBe(1);
		stop.abort();
		expect(await waiting).toBe("failed");
		expect(await end(accountId, stop.signal)).toBe("failed");
		expect(google.requests).toHaveLength(1);
	});

	it("uses the token of a refresh that was cut off, which is still the stored one", async () => {
		const [ended, forgotten] = [await mailbox(FIRST), await mailbox(FIRST)];
		for (const accountId of [ended, forgotten]) {
			google.next("/token", { kind: "lost" });
			await expect(use(accountId)).rejects.toThrow();
		}
		google.requests.splice(0);
		expect(await end(ended)).toBe("revoked");
		google.next("/revoke", UNKNOWN);
		expect(await end(forgotten)).toBe("revoked");
		expect(google.requests).toHaveLength(2);
	});

	it("asks nothing without a token, or once Google refused it", async () => {
		const [refused, emptied] = [await mailbox(FIRST), await mailbox(FIRST)];
		google.next("/token", { kind: "reply", status: 400, body: '{"error":"invalid_grant"}' });
		await expect(use(refused)).rejects.toThrow();
		google.requests.splice(0);
		expect(await end(refused)).toBe("revoked");
		f.store.write((sql) => vault.revokeForRestoreInTransaction(sql));
		expect(await end(emptied)).toBe("unavailable");
		expect(await end(newId())).toBe("unavailable");
		expect(google.requests).toEqual([]);
	});
});
