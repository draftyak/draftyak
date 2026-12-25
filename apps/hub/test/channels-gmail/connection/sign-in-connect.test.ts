import { jcsSha256 } from "@draftyak/protocol/hash";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GMAIL_FLOW_TTL_MS } from "../../../src/channels/gmail/connection/flow-values.ts";
import type { TokenAnswer } from "../../../src/channels/gmail/connection/google-oauth.ts";
import { gmailAccounts } from "../../../src/channels/gmail/connection/native-sign-in.ts";
import type { GmailConnectReview } from "../../../src/channels/gmail/connection/sign-in.ts";
import { EventLog } from "../../../src/events/log.ts";
import type { AdminAcceptContext } from "../../../src/identity/challenges-admin.ts";
import { newId } from "../../../src/kernel/ids.ts";
import { deferred } from "../../credentials/helpers.ts";
import { MAILBOX, REDIRECT } from "./google-fixture.ts";
import {
	CLIENT,
	type EmailAccount,
	type GmailTokens,
	granted,
	NEW_ACCOUNT,
	native,
	type SignInFixture,
	settle,
	signInFixture,
} from "./sign-in-fixture.ts";

const OTHER_MAILBOX = "second@draftyak.example";
let s: SignInFixture;
beforeEach(async () => {
	s = await signInFixture();
});
afterEach(async () => {
	await s.close();
});
const count = (table: string): number =>
	s.rows<{ n: number }>(`SELECT count(*) AS n FROM main.${table}`)[0]?.n ?? -1;
const again = (accountId: string, mode = "full"): Record<string, unknown> => ({
	mode,
	disclosureVersion: 3,
	accountId,
});
/** Signs in up to the owner's approval, then cancels instead. */
async function cancelledAtReview(input: Record<string, unknown>) {
	const { id: flowId } = await s.signInAs(input);
	s.signIn.cancel(s.device.peer, { flowId });
	await settle();
	return s.now();
}

describe("an approved new connection", () => {
	it("creates the account, its sealed tokens and its client in one step", async () => {
		const answer = granted();
		s.google.exchange.mockResolvedValueOnce(answer);
		const flow = await s.signInAs({ ...NEW_ACCOUNT, alias: "work" });
		const review = s.review();
		const subject = {
			v: 1,
			channel: "email",
			account: flow.accountId,
			ownerUserId: native.owner(s.f),
			alias: "work",
			mode: "full",
			historyLimitDays: 90,
			disclosureVersion: 2,
			pluginInstanceId: s.installation.pluginInstanceId,
			address: MAILBOX,
		};
		expect(review).toEqual({
			flowId: flow.id,
			subject,
			digest: jcsSha256(subject),
			version: 1,
			expiresAt: flow.expiresAt,
			remainingMs: GMAIL_FLOW_TTL_MS,
		});
		expect(s.accounts()).toEqual([]);

		s.complete(s.approval(review));
		await settle();
		expect(s.now()).toMatchObject({ phase: "connected", remainingMs: 0, cleanup: "none" });
		expect(s.accounts()).toEqual([
			{
				id: flow.accountId,
				userId: native.owner(s.f),
				alias: "work",
				mode: "full",
				status: "active",
				deletionDeadline: null,
				historyLimitDays: 90,
				disclosureVersion: 2,
				createdAt: flow.createdAt,
				channel: "email",
				pluginInstanceId: s.installation.pluginInstanceId,
				address: MAILBOX,
			},
		]);
		expect(await s.tokens(flow.accountId)).toEqual({
			kind: "gmail-oauth",
			accessToken: answer.grant.accessToken,
			refreshToken: answer.grant.refreshToken,
			expiresAt: s.clock.wall + 3_600_000,
		});
		expect(s.rows("SELECT account_id,client_id FROM main.gmail_account_clients")).toEqual([
			{ account_id: flow.accountId, client_id: CLIENT.clientId },
		]);
		expect(native.auditActions(s.f).slice(-4)).toEqual([
			"account.created",
			"credential.created",
			"gmail.connect.connected",
			"credential.created",
		]);
		expect(s.google.revoke).not.toHaveBeenCalled();
	});

	it("is asked for the account of the newest flow only, also once that has ended", async () => {
		const { connect } = gmailAccounts(() => s.signIn);
		expect(connect?.(newId())).toBeUndefined();
		const { accountId } = await s.signInAs();
		expect(connect?.(newId())).toBeUndefined();
		expect(connect?.(accountId)).toBe(s.signIn);
		s.signIn.cancel(s.device.peer, { flowId: s.now().id });
		await settle();
		expect(connect?.(accountId)).toBe(s.signIn);
		s.signIn.start(s.device.peer, NEW_ACCOUNT);
		expect(connect?.(accountId)).toBeUndefined();
	});

	it("takes each approval and each flow once", async () => {
		await s.signInAs();
		const review = s.review();
		const [first, second] = [s.approval(review), s.approval(review)];
		s.complete(first);
		expect(() => s.complete(first)).toThrow("UNAVAILABLE");
		expect(() => s.complete(second)).toThrow("STALE");
		expect(() => s.review()).toThrow("STALE");
		await settle();
		expect(() => s.complete(s.approval(review))).toThrow("STALE");
		expect(s.accounts()).toHaveLength(1);
		expect(s.signIn.cancel(s.device.peer, { flowId: review.flowId }).phase).toBe("connected");
		s.clock.advance(GMAIL_FLOW_TTL_MS);
		await settle();
		expect(s.now().phase).toBe("connected");
		expect(s.google.revoke).not.toHaveBeenCalled();
	});

	it("refuses an approval made for anything else, and stays open for the right one", async () => {
		await s.signInAs();
		const review = s.review();
		const wrong = [
			s.approval(review, {}, { digest: jcsSha256({ ...review.subject, mode: "read_only" }) }),
			s.approval(review, {}, { kind: "account.mode-full" }),
			s.approval(review, { operationVersion: review.version + 1 }),
			s.approval(review, { deviceId: newId() }),
			s.approval(review, { owner: newId() }),
			s.approval(review, { epoch: 7 }),
			s.approval(review, { approvalKey: "DYTEST-key" }),
			s.approval(review, { peer: s.secondDevice().peer }),
		];
		for (const context of wrong) expect(() => s.complete(context)).toThrow("STALE");
		expect(s.accounts()).toEqual([]);
		expect(count("credentials")).toBe(0);
		expect(s.now().phase).toBe("review");
		s.complete(s.approval(review));
		expect(s.accounts()).toHaveLength(1);
	});

	it("follows the caller's transaction: rolled back, the owner can approve again", async () => {
		await s.signInAs();
		const review = s.review();
		const context = s.approval(review);
		expect(() =>
			s.signIn.write((scope) => {
				s.signIn.complete(scope, context);
				throw new Error("DYTEST rolled back");
			}),
		).toThrow("DYTEST rolled back");
		await settle();
		expect(s.now().phase).toBe("review");
		expect(s.accounts()).toEqual([]);
		s.complete(s.approval(review));
		expect(s.accounts()).toHaveLength(1);
	});

	it("is there after a stop right behind the commit, and is never revoked", async () => {
		await s.signInAs();
		s.complete(s.approval(s.review()));
		s.signIn = s.open();
		expect(s.now()).toMatchObject({ phase: "connected", reason: null, cleanup: "none" });
		await settle();
		expect(s.google.revoke).not.toHaveBeenCalled();
	});

	it("writes nothing when a store fails, then revokes the unused permission", async () => {
		await s.signInAs();
		const review = s.review();
		const fail = vi.spyOn(s.vault, "createInTransaction").mockImplementation(() => {
			throw new Error("DYTEST store failure");
		});
		expect(() => s.complete(s.approval(review))).toThrow("UNAVAILABLE");
		fail.mockRestore();
		expect(s.accounts()).toEqual([]);
		expect(count("credentials")).toBe(0);
		s.clock.advance(GMAIL_FLOW_TTL_MS);
		await settle();
		expect(s.now()).toMatchObject({ reason: "expired", cleanup: "revoked" });
	});

	it("connects nothing once the time, the plugin or the device is gone", async () => {
		const second = s.secondDevice();
		await s.signInAs();
		const early = s.approval(s.review());
		s.clock.advance(GMAIL_FLOW_TTL_MS - 1);
		await settle();
		s.clock.mono += 1;
		expect(() => s.complete(early)).toThrow("STALE");
		expect(s.now()).toMatchObject({ reason: "expired", cleanup: "pending" });
		await settle();

		await s.signInAs();
		const replaced = s.approval(s.review());
		s.installed.current = { ...s.installation, generation: 5 };
		expect(() => s.complete(replaced)).toThrow("STALE");
		await settle();
		expect(s.now()).toMatchObject({ reason: "installation-changed", cleanup: "revoked" });
		s.installed.current = s.installation;

		await s.signInAs();
		const revoked = s.approval(s.review());
		s.revoke(s.device);
		expect(() => s.complete(revoked)).toThrow("STALE");
		await settle();
		expect(s.rows("SELECT reason,cleanup FROM main.gmail_connection_flows")).toEqual([
			{ reason: "device-changed", cleanup: "revoked" },
		]);
		expect(s.accounts()).toEqual([]);
		expect(s.signIn.current(second.peer)).toBeNull();
	});

	it("writes nothing when the time runs out during the writes", async () => {
		await s.signInAs();
		const context = s.approval(s.review());
		s.clock.advance(GMAIL_FLOW_TTL_MS - 1);
		await settle();
		const create = s.vault.createInTransaction.bind(s.vault);
		const late = vi.spyOn(s.vault, "createInTransaction").mockImplementationOnce((...values) => {
			s.clock.mono += 1;
			return create(...values);
		});
		expect(() => s.complete(context)).toThrow("STALE");
		expect(late).toHaveBeenCalled();
		expect(s.accounts()).toEqual([]);
		expect(count("credentials")).toBe(0);
	});

	it("ends when the device loses the admin right during the review", async () => {
		await s.signInAs();
		const context = s.approval(s.review());
		s.dropAdmin(s.device);
		expect(
			s.f.store.read((sql) => s.f.authorizer.requirePeerDevice(sql, s.device.peer, "approve")),
		).toMatchObject({ capabilities: ["read", "draft", "organize", "approve"] });
		expect(() => s.complete(context)).toThrow("STALE");
		await settle();
		expect(s.rows("SELECT phase,reason,cleanup FROM main.gmail_connection_flows")).toEqual([
			{ phase: "failed", reason: "device-changed", cleanup: "revoked" },
		]);
		expect(s.accounts()).toEqual([]);
		expect(count("credentials")).toBe(0);
		expect(count("gmail_account_clients")).toBe(0);
	});

	it("doesn't connect a mailbox twice, and leaves the permission in use alone", async () => {
		const account = await s.connected();
		expect(await s.signInAs()).toMatchObject({
			phase: "failed",
			reason: "already-connected",
			cleanup: "kept",
			address: MAILBOX,
		});
		// The mailbox isn't known here: it could be the connected one, or one that nothing uses.
		s.google.exchange.mockResolvedValueOnce(granted("openid email"));
		expect(await s.signInAs()).toMatchObject({ reason: "scope-refused", cleanup: "unconfirmed" });
		expect(s.google.revoke).not.toHaveBeenCalled();
		expect(s.accounts()).toEqual([account]);

		s.google.address.mockResolvedValueOnce(OTHER_MAILBOX);
		await s.connected();
		const mailboxes = s.accounts().map(({ alias, address }) => [alias, address]);
		expect(mailboxes.toSorted()).toEqual([
			["gmail-1", MAILBOX],
			["gmail-2", OTHER_MAILBOX],
		]);
	});

	it.each([
		["another Cloud project", "100000000002-a.example", "revoked"],
		["the same Cloud project", "100000000001-b.example", "unconfirmed"],
		["no known Cloud project", "DYTEST-second-client", "unconfirmed"],
	])(
		"settles a connected mailbox's second permission from a client of %s",
		async (_name, clientId, cleanup) => {
			const account = await s.connected();
			s.f.store.write((sql) =>
				sql.run("UPDATE main.gmail_account_clients SET client_id='100000000001-a.example'"),
			);
			const reconnect = again(account.id);
			const attempts: readonly [string, Record<string, unknown>, () => unknown][] = [
				["already-connected", NEW_ACCOUNT, () => {}],
				// The mailbox stays unknown in these two.
				[
					"scope-refused",
					NEW_ACCOUNT,
					() => s.google.exchange.mockResolvedValueOnce(granted("openid email")),
				],
				["cancelled", NEW_ACCOUNT, () => s.google.address.mockResolvedValueOnce(OTHER_MAILBOX)],
				["profile-refused", reconnect, () => s.google.address.mockResolvedValueOnce(undefined)],
				["wrong-mailbox", reconnect, () => s.google.address.mockResolvedValueOnce(OTHER_MAILBOX)],
			];
			for (const [reason, input, arrange] of attempts) {
				arrange();
				const flow = await s.signInAs(input, { clientId, clientSecret: null });
				if (flow.phase === "review") s.signIn.cancel(s.device.peer, { flowId: flow.id });
				await settle();
				// Signing an account in again never revokes, whatever the client.
				expect(s.now()).toMatchObject({
					reason,
					cleanup: input === reconnect ? "unconfirmed" : cleanup,
				});
			}
			expect(s.google.revoke).toHaveBeenCalledTimes(cleanup === "revoked" ? 3 : 0);
			expect(s.accounts()).toEqual([account]);
		},
	);

	it("ends when another account took the alias meanwhile", async () => {
		const account = await s.connected();
		s.google.address.mockResolvedValue(OTHER_MAILBOX);
		await s.signInAs({ ...NEW_ACCOUNT, alias: "work" });
		const context = s.approval(s.review());
		s.changeAccount(account.id, { alias: "work" });
		expect(() => s.complete(context)).toThrow("STALE");
		await settle();
		expect(s.now()).toMatchObject({ reason: "account-changed", cleanup: "unconfirmed" });
		expect(s.google.revoke).not.toHaveBeenCalled();
	});
});

describe("signing an account in again", () => {
	it("replaces the tokens and client, and ends a lost credential's deadline", async () => {
		const account = await s.connected();
		const credentials = count("credentials");
		s.changeAccount(account.id, {
			status: "credential_lost",
			deletionDeadline: s.clock.wall + 1_000,
			alias: "home",
			historyLimitDays: 30,
		});
		s.f.store.write((sql) =>
			sql.run("UPDATE main.gmail_credentials SET invalid_at=1,delete_at=2 WHERE account_id=?", [
				account.id,
			]),
		);
		const answer = granted();
		s.google.exchange.mockResolvedValueOnce(answer);
		const { id: flowId, ...flow } = s.signIn.start(s.device.peer, again(account.id));
		expect(flow).toMatchObject({ reconnect: true, accountId: account.id, alias: "home" });
		s.signIn.bindClient(s.device.peer, {
			flowId,
			client: { clientId: "DYTEST-public-client", clientSecret: null },
			redirectUri: REDIRECT,
		});
		const { authorizationUrl } = s.signIn.authorize(s.device.peer, { flowId });
		s.relay(flowId, new URL(authorizationUrl).searchParams.get("state") as string);
		await settle();
		const review = s.review();
		expect(review.subject).toMatchObject({ alias: "home", historyLimitDays: 30 });
		s.complete(s.approval(review));
		expect(s.accounts()).toEqual([
			{ ...account, alias: "home", historyLimitDays: 30, disclosureVersion: 3 },
		]);
		expect(await s.tokens(account.id)).toMatchObject({
			refreshToken: answer.grant.refreshToken,
		});
		expect(s.signIn.clients.credentials.deadline(account.id)).toBeNull();
		expect(s.rows("SELECT client_id,secret_ref FROM main.gmail_account_clients")).toEqual([
			{ client_id: "DYTEST-public-client", secret_ref: null },
		]);
		expect(count("credentials")).toBe(credentials - 1);
	});

	it.each([
		["the same client", "100000000001-a.example", "none"],
		["another client of its Cloud project", "100000000001-b.example", "none"],
		["a client of another Cloud project", "100000000002-a.example", "unconfirmed"],
		["a client of no known Cloud project", "DYTEST-second-client", "unconfirmed"],
	])("says what became of the earlier permission after %s", async (_name, clientId, cleanup) => {
		const account = await s.connected();
		s.f.store.write((sql) =>
			sql.run("UPDATE main.gmail_account_clients SET client_id='100000000001-a.example'"),
		);
		await s.signInAs(again(account.id), { clientId, clientSecret: null });
		s.complete(s.approval(s.review()));
		await settle();
		const connected = { phase: "connected", reason: null, cleanup };
		expect(s.now()).toMatchObject(connected);
		s.signIn = s.open();
		expect(s.now()).toMatchObject(connected);
		const cleanups = native.auditActions(s.f).filter((action) => action.includes(".cleanup."));
		expect(cleanups).toEqual(cleanup === "none" ? [] : ["gmail.connect.cleanup.unconfirmed"]);
		expect(s.google.revoke).not.toHaveBeenCalled();
	});

	it("switches the mode with a grant of its own and leaves a paused account paused", async () => {
		const account = await s.connected();
		s.changeAccount(account.id, { status: "paused" });
		const readOnly =
			"openid email https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/gmail.metadata";
		s.google.exchange.mockResolvedValueOnce(granted(readOnly));
		await s.signInAs(again(account.id, "read_only"));
		s.complete(s.approval(s.review()));
		expect(s.account(account.id)).toMatchObject({ mode: "read_only", status: "paused" });
	});

	it("keeps the live connection and its permission whatever goes wrong", async () => {
		const account = await s.connected();
		const tokens = await s.tokens(account.id);
		// Another address can be the same Google account, and an unknown one any.
		const failures: readonly [string, () => void][] = [
			["wrong-mailbox", () => s.google.address.mockResolvedValueOnce(OTHER_MAILBOX)],
			["profile-refused", () => s.google.address.mockResolvedValueOnce(undefined)],
			["scope-refused", () => s.google.exchange.mockResolvedValueOnce(granted("openid email"))],
			[
				"exchange-failed",
				() => s.google.exchange.mockResolvedValueOnce({ kind: "unusable", held: "DYTEST-half" }),
			],
		];
		for (const [reason, arrange] of failures) {
			arrange();
			const flow = await s.signInAs(again(account.id));
			expect(flow).toMatchObject({ reason, cleanup: "unconfirmed" });
		}
		expect(await cancelledAtReview(again(account.id))).toMatchObject({
			reason: "cancelled",
			cleanup: "kept",
		});
		await s.signInAs(again(account.id));
		s.signIn = s.open();
		expect(s.now()).toMatchObject({ reason: "interrupted", cleanup: "unconfirmed" });

		expect(s.google.revoke).not.toHaveBeenCalled();
		expect(s.account(account.id)).toEqual(account);
		expect(await s.tokens(account.id)).toEqual(tokens);
	});

	it.each<[string, (account: EmailAccount) => unknown]>([
		[
			"account waits for a new sign-in",
			({ id }) =>
				s.changeAccount(id, { status: "credential_lost", deletionDeadline: s.clock.wall + 1_000 }),
		],
		["tokens were refused by Google", ({ id }) => s.failedRefresh(id, "invalid_grant")],
	])("calls no permission in use while the connected mailbox's %s", async (_name, lose) => {
		const account = await s.connected();
		expect(await cancelledAtReview(again(account.id))).toMatchObject({ cleanup: "kept" });
		await lose(account);
		const outcome = { cleanup: "unconfirmed", address: MAILBOX };
		expect(await cancelledAtReview(again(account.id))).toMatchObject({
			...outcome,
			reason: "cancelled",
		});
		expect(await s.signInAs()).toMatchObject({ ...outcome, reason: "already-connected" });
		expect(s.google.revoke).not.toHaveBeenCalled();
	});

	it("still knows that the mailbox works after a refresh of its tokens was cut off", async () => {
		const account = await s.connected();
		await s.failedRefresh(account.id);
		expect(await cancelledAtReview(again(account.id))).toMatchObject({ cleanup: "kept" });
	});

	it("keeps the permission of a mailbox picked by mistake only for its own connection", async () => {
		const account = await s.connected();
		const pickOther = () => {
			s.google.address.mockResolvedValueOnce(OTHER_MAILBOX);
			return s.signInAs(again(account.id));
		};
		const wrong = { reason: "wrong-mailbox", address: OTHER_MAILBOX };
		expect(await pickOther()).toMatchObject({ ...wrong, cleanup: "unconfirmed" });
		s.google.address.mockResolvedValueOnce(OTHER_MAILBOX);
		const other = await s.connected();
		expect(await pickOther()).toMatchObject({ ...wrong, cleanup: "kept" });
		s.changeAccount(other.id, { status: "disconnecting" });
		expect(await pickOther()).toMatchObject({ ...wrong, cleanup: "unconfirmed" });
		expect(s.google.revoke).not.toHaveBeenCalled();
	});

	const failure = (): never => {
		throw new Error("DYTEST store failure");
	};
	it.each<[string, string, (review: GmailConnectReview) => AdminAcceptContext]>([
		[
			"whose time is up",
			"STALE",
			(review) => {
				const context = s.approval(review);
				s.clock.mono += 1;
				return context;
			},
		],
		[
			"from another device",
			"STALE",
			(review) => s.approval(review, { peer: s.secondDevice().peer }),
		],
		[
			"of a flow that has ended",
			"STALE",
			(review) => {
				s.open();
				return s.approval(review);
			},
		],
		[
			"whose time runs out during the writes",
			"STALE",
			(review) => {
				const create = s.vault.createInTransaction.bind(s.vault);
				vi.spyOn(s.vault, "createInTransaction").mockImplementationOnce((...values) => {
					s.clock.mono += 1;
					return create(...values);
				});
				return s.approval(review);
			},
		],
		[
			"whose client can't be stored",
			"UNAVAILABLE",
			(review) => {
				vi.spyOn(s.vault, "createInTransaction").mockImplementationOnce(failure);
				return s.approval(review);
			},
		],
		[
			"whose audit entry can't be written",
			"UNAVAILABLE",
			(review) => {
				const append = s.f.audit.append.bind(s.f.audit);
				vi.spyOn(s.f.audit, "append").mockImplementation((sql, entry) =>
					entry.action === "gmail.connect.connected" ? failure() : append(sql, entry),
				);
				return s.approval(review);
			},
		],
		[
			"whose new tokens can't be announced",
			"UNAVAILABLE",
			(review) => {
				vi.spyOn(EventLog.prototype, "append").mockImplementationOnce(failure);
				return s.approval(review);
			},
		],
	])("refuses an approval %s without stopping a token refresh", async (_name, code, approve) => {
		const account = await s.connected();
		s.clock.advance(3_600_000);
		await s.signInAs(again(account.id));
		const review = s.review();
		s.clock.advance(GMAIL_FLOW_TTL_MS - 1);
		await settle();
		const answer = deferred<GmailTokens>();
		const exchange = vi.fn(() => answer.promise);
		const refreshing = s.tokens(account.id, exchange);
		await settle();
		expect(exchange).toHaveBeenCalledOnce();

		const clients = s.rows("SELECT * FROM main.gmail_account_clients");
		const context = approve(review);
		expect(() => s.complete(context)).toThrow(code);
		vi.restoreAllMocks();
		const refreshed: GmailTokens = {
			kind: "gmail-oauth",
			accessToken: "DYTEST-refreshed",
			refreshToken: "DYTEST-refresh-kept",
			expiresAt: s.clock.wall + 3_600_000,
		};
		answer.resolve(refreshed);
		await expect(refreshing).resolves.toEqual(refreshed);
		expect(await s.tokens(account.id)).toEqual(refreshed);
		expect(s.account(account.id)).toEqual(account);
		expect(s.rows("SELECT * FROM main.gmail_account_clients")).toEqual(clients);
	});

	it("needs an account of this plugin the owner still has, and a disclosure no older", async () => {
		const account = await s.connected();
		expect(() => s.signIn.start(s.device.peer, again(newId()))).toThrow("NOT_FOUND");
		expect(() =>
			s.signIn.start(s.device.peer, { ...again(account.id), disclosureVersion: 1 }),
		).toThrow("INVALID_REQUEST");
		s.installed.current = { pluginInstanceId: newId(), generation: 1 };
		expect(() => s.signIn.start(s.device.peer, again(account.id))).toThrow("NOT_FOUND");
		s.installed.current = s.installation;
		s.changeAccount(account.id, { status: "disconnecting" });
		expect(() => s.signIn.start(s.device.peer, again(account.id))).toThrow("NOT_FOUND");
	});

	it("ends when the account is disconnected meanwhile, and revokes nothing", async () => {
		const account = await s.connected();
		const answer = deferred<TokenAnswer>();
		s.google.exchange.mockReturnValueOnce(answer.promise);
		await s.signInAs(again(account.id));
		s.changeAccount(account.id, { status: "disconnecting" });
		answer.resolve(granted());
		await settle();
		expect(s.now()).toMatchObject({ reason: "account-changed", cleanup: "unconfirmed" });
		expect(s.google.revoke).not.toHaveBeenCalled();
		expect(s.account(account.id)?.status).toBe("disconnecting");
	});

	it("asks for approval of the account as it is, not as it was", async () => {
		const account = await s.connected();
		await s.signInAs(again(account.id));
		const before = s.approval(s.review());
		s.changeAccount(account.id, { historyLimitDays: 7 });
		expect(() => s.complete(before)).toThrow("STALE");
		s.complete(s.approval(s.review()));
		expect(s.account(account.id)).toMatchObject({ historyLimitDays: 7, disclosureVersion: 3 });
	});
});
