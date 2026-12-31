import { afterEach, beforeEach, expect, it } from "vitest";
import type { GmailFlowStatus } from "../../src/channels/gmail/connection/flow-values.ts";
import { GoogleSignInRequests } from "../../src/channels/gmail/connection/google-requests.ts";
import {
	type GmailConnectReview,
	GmailSignIn,
} from "../../src/channels/gmail/connection/sign-in.ts";
import type {
	AdminAcceptContext,
	AdminAcceptedFacts,
} from "../../src/identity/challenges-admin.ts";
import { newId } from "../../src/kernel/ids.ts";
import { withOwnOutbox } from "../../src/outbox/own-outbox.ts";
import { idOf, owner } from "../authz/native-fixture.ts";
import { MAILBOX, PUBLIC_POLICY, REDIRECT } from "./connection/google-fixture.ts";
import type { EmailAccount } from "./lifecycle-fixture.ts";
import {
	expectGone,
	GOOGLE_CLIENT,
	HOUR,
	type PurgeFixture,
	purgeFixture,
} from "./purge-fixture.ts";

let f: PurgeFixture;
let account: EmailAccount;
let signIn: GmailSignIn;
let approved: AdminAcceptedFacts | undefined;
const pluginInstanceId = newId();
beforeEach(async () => {
	f = await purgeFixture();
	account = await f.signedIn({ address: MAILBOX, pluginInstanceId });
	approved = undefined;
	// The installed plugin and the owner's PIN approval are stand-ins; the rest is the hub's own.
	const { registry, store } = f.life;
	const { audit, identity, key } = f.native;
	const own = { store, audit, devices: registry, identity, masterKey: key, clock: f.clock };
	signIn = new GmailSignIn({
		store,
		vault: f.vault,
		audit,
		withOutbox: (work) => withOwnOutbox(own, work),
		authorizer: f.native.authorizer,
		google: new GoogleSignInRequests(PUBLIC_POLICY),
		egressPolicy: PUBLIC_POLICY,
		installations: { current: () => ({ pluginInstanceId, generation: 1 }) },
		approvals: {
			consume() {
				if (!approved) throw new Error("DYTEST not approved");
				return approved;
			},
		},
		clock: f.clock,
	});
});
afterEach(async () => {
	await signIn.close();
	await f.close();
});

const again = () => ({ accountId: account.id, mode: "full", disclosureVersion: 1 });
const fresh = { mode: "full", disclosureVersion: 1, historyLimitDays: 30 };
function flow(): GmailFlowStatus {
	const status = signIn.current(f.device.peer);
	if (!status) throw new Error("No flow");
	return status;
}
/** Plays the owner's browser up to what the hub makes of Google's answer. */
async function answered(input: Record<string, unknown>): Promise<GmailFlowStatus> {
	const { peer } = f.device,
		{ id: flowId } = signIn.start(peer, input);
	signIn.bindClient(peer, { flowId, client: GOOGLE_CLIENT, redirectUri: REDIRECT });
	const { authorizationUrl } = signIn.authorize(peer, { flowId }),
		{ searchParams } = await f.google.consent(authorizationUrl),
		[state, code] = ["state", "code"].map((name) => `${searchParams.get(name)}`) as [
			string,
			string,
		];
	await f.google.run(async () => {
		signIn.relay(peer, { flowId, state, code, redirectUri: REDIRECT });
		await expect.poll(() => flow().phase).not.toBe("exchanging");
		await expect.poll(() => flow().cleanup).not.toBe("pending");
	});
	return flow();
}
function approve(review: GmailConnectReview): void {
	const { registry } = f.native;
	approved = {
		statement: { op: newId(), kind: "account.connect", digest: review.digest } as never,
		peer: f.device.peer,
		operationVersion: review.version,
		owner: owner(f.native),
		epoch: registry.currentState().epoch,
		deviceId: idOf(f.device),
		approvalKey: f.device.signingKey,
		now: { wall: f.time.wall, mono: f.time.monotonic },
		challengeId: newId(),
	};
}
const complete = (): void =>
	signIn.write((scope) => signIn.complete(scope, Object.freeze({}) as AdminAcceptContext));
const refusal = (code: string) => expect.objectContaining({ name: "GmailFlowError", code });
const tokensOf = (id: string): number => f.life.count("gmail_credentials", "account_id=?", [id]);

it("refuses a reconnect in every phase of the purge, and takes the mailbox as new after it", async () => {
	const answers = new Set<string>(),
		ask = (): void => {
			const { phase } = f.purge().state(account.id) ?? {};
			let answer = "started";
			try {
				signIn.start(f.device.peer, again());
			} catch (error) {
				answer = `${(error as { code?: unknown }).code}`;
			}
			answers.add(`${phase}: ${answer}`);
		};
	let running = true;
	// The purge lets other work in between its steps.
	const watch = (): void => {
		if (!running) return;
		ask();
		setImmediate(watch);
	};
	f.begin(account);
	watch();
	expect(await f.run(account)).toMatchObject({ phase: "done", revocation: "revoked" });
	running = false;
	ask();
	expect([...answers]).toEqual([
		"cancel: NOT_FOUND",
		"stop: NOT_FOUND",
		"revoke: NOT_FOUND",
		"content: NOT_FOUND",
		"records: NOT_FOUND",
		"credentials: NOT_FOUND",
		"retire: NOT_FOUND",
		"compact: NOT_FOUND",
		"done: NOT_FOUND",
	]);
	expectGone(f, account, []);

	expect(await answered(fresh)).toMatchObject({ phase: "review", address: MAILBOX });
	approve(signIn.review(f.device.peer, flow().accountId));
	complete();
	const next = flow().accountId;
	expect(next).not.toBe(account.id);
	expect([tokensOf(next), tokensOf(account.id)]).toEqual([1, 0]);
	expect(f.life.count("gmail_account_clients", "account_id=?", [next])).toBe(1);
	expect(f.purge().due()).toEqual([]);
	expect(f.purge().preview(next).account.accountId).toBe(next);
});

it("refuses a new connection to the mailbox while Google's answer is missing", async () => {
	f.begin(account);
	f.google.next("/revoke", { kind: "reply", status: 503, body: "{}" });
	expect(await f.run(account)).toMatchObject({ phase: "credentials", revocation: "pending" });
	expect(await answered(fresh)).toMatchObject({
		phase: "failed",
		reason: "already-connected",
		cleanup: "revoked",
	});
	expect(f.purge().state(account.id)).toMatchObject({
		phase: "credentials",
		revocation: "pending",
	});
	f.life.advance(HOUR);
	expect(await f.run(account)).toMatchObject({ phase: "done", revocation: "revoked" });
	expectGone(f, account, []);
});

it("ends a reconnect that waited for its approval when the account was disconnected", async () => {
	expect(await answered(again())).toMatchObject({ phase: "review", reconnect: true });
	const review = signIn.review(f.device.peer, account.id);
	approve(review);
	f.begin(account);
	expect(complete).toThrow(refusal("STALE"));
	await expect.poll(() => flow().cleanup).not.toBe("pending");
	expect(flow()).toMatchObject({ phase: "failed", reason: "account-changed" });
	expect(f.life.count("accounts", "account_json LIKE '%disconnecting%'")).toBe(1);
	expect(await f.run(account)).toMatchObject({ phase: "done", revocation: "revoked" });
	expectGone(f, account, []);
	expect(() => signIn.review(f.device.peer, account.id)).toThrow(refusal("STALE"));
	expect(complete).toThrow(refusal("STALE"));

	// No row of the earlier flow is left, and its approval still fits no later one.
	expect(f.life.count("gmail_connection_flows")).toBe(0);
	await answered(fresh);
	const later = signIn.review(f.device.peer, flow().accountId);
	expect(later.version).toBeGreaterThan(review.version);
	expect(complete).toThrow(refusal("STALE"));
	approve(later);
	complete();
	expect(tokensOf(later.subject.account)).toBe(1);
});

it("purges a sign-in that is still under way, which then ends by itself", async () => {
	const { id } = signIn.start(f.device.peer, again());
	signIn.bindClient(f.device.peer, {
		flowId: id,
		client: GOOGLE_CLIENT,
		redirectUri: REDIRECT,
	});
	const { authorizationUrl } = signIn.authorize(f.device.peer, { flowId: id }),
		{ searchParams } = await f.google.consent(authorizationUrl);
	f.begin(account);
	expect(await f.run(account)).toMatchObject({ phase: "done" });
	expectGone(f, account, []);
	const asked = f.google.requests.length;
	expect(
		signIn.relay(f.device.peer, {
			flowId: id,
			state: `${searchParams.get("state")}`,
			code: `${searchParams.get("code")}`,
			redirectUri: REDIRECT,
		}),
	).toMatchObject({ phase: "failed", reason: "account-changed", cleanup: "none" });
	expect(f.google.requests).toHaveLength(asked);
	expect(f.life.count("gmail_connection_flows")).toBe(0);
	expect(signIn.start(f.device.peer, fresh)).toMatchObject({ phase: "awaiting-client" });
});
