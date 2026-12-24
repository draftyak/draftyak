import path from "node:path";
import { GOOGLE_OAUTH_CLIENT_ID } from "@draftyak/fakes";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	GMAIL_CONNECTION_MIGRATIONS,
	GmailAccountClients,
} from "../../../src/channels/gmail/connection/account-clients.ts";
import { GMAIL_CREDENTIAL_MIGRATIONS } from "../../../src/channels/gmail/connection/google-credentials.ts";
import {
	authorizationUrl,
	createFlowProof,
	type GmailFlowClient,
} from "../../../src/channels/gmail/connection/google-oauth.ts";
import { GoogleSignInRequests } from "../../../src/channels/gmail/connection/google-requests.ts";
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
	PUBLIC_POLICY,
	REDIRECT,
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
	const proof = createFlowProof();
	const url = authorizationUrl({
		clientId: client.clientId,
		redirectUri: REDIRECT,
		mode: "full",
		proof,
	});
	const code = (await google.consent(url)).searchParams.get("code") as string;
	const answer = await google.run(() =>
		new GoogleSignInRequests(PUBLIC_POLICY).exchange(
			{ client, code, verifier: proof.verifier, redirectUri: REDIRECT },
			new AbortController().signal,
		),
	);
	if (answer.kind !== "granted") throw new Error("No tokens");
	const { accessToken, refreshToken } = answer.grant;
	const accountId = newId();
	database.write((scope) => {
		clients.credentials.createInTransaction(scope, accountId, newId(), {
			kind: "gmail-oauth",
			accessToken,
			refreshToken,
			expiresAt: 0,
		});
		clients.bindInTransaction(scope, accountId, client, HUB);
	});
	google.requests.length = 0;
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
			expect(clients.sharing(sql, accountId, PUBLIC.clientId)).toBe("kept");
			expect(clients.sharing(sql, accountId, FIRST.clientId)).toBe("unconfirmed");
			expect(clients.sharing(sql, newId(), PUBLIC.clientId)).toBe("unconfirmed");
		});
	});

	it.each([
		["a client of another project", "100000000002-a.example", undefined],
		["another client of its project", "100000000001-b.example", "unconfirmed"],
		["an ID without a number", "DYTEST-second-client", "unconfirmed"],
		["a number without a dash", "100000000002.example", "unconfirmed"],
		["an odd number", "0100000000002-a.example", "unconfirmed"],
	])("shares its permission by Cloud project with %s", (_name, clientId, sharing) => {
		const accountId = newId();
		const own = "100000000001-a.example";
		for (const [bound, given] of [
			[own, clientId],
			[clientId, own],
		] as const) {
			bind(accountId, { clientId: bound, clientSecret: null });
			expect(f.store.read((sql) => clients.sharing(sql, accountId, given))).toBe(sharing);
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
		expect(f.store.read((sql) => clients.sharing(sql, accountId, FIRST.clientId))).toBe("kept");
		expect(secrets()).toBe(1);
	});
});
