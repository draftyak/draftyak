import { afterEach, beforeEach, expect, it } from "vitest";
import {
	GMAIL_CONNECTION_MIGRATIONS,
	GmailAccountClients,
} from "../../../src/channels/gmail/connection/account-clients.ts";
import {
	GMAIL_CREDENTIAL_MIGRATIONS,
	type OutboxLoan,
} from "../../../src/channels/gmail/connection/google-credentials.ts";
import { GmailSignIn } from "../../../src/channels/gmail/connection/sign-in.ts";
import { CredentialVault } from "../../../src/credentials/vault.ts";
import { EventLog } from "../../../src/events/log.ts";
import type {
	AdminAcceptContext,
	AdminAcceptedFacts,
} from "../../../src/identity/challenges-admin.ts";
import { newId } from "../../../src/kernel/ids.ts";
import { withOwnOutbox } from "../../../src/outbox/own-outbox.ts";
import { idOf, owner } from "../../authz/native-fixture.ts";
import { SendHub } from "../../lifecycle/send-path-fixture.ts";
import { manySends } from "../../outbox/claim-fixture.ts";
import { PUBLIC_POLICY, REDIRECT } from "./google-fixture.ts";
import { CLIENT, CODE, granted, settle } from "./sign-in-fixture.ts";

const HUB = { kind: "hub", id: null } as const;
const READING =
	"openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/gmail.readonly";
const ENDED = { state: "CANCELLED", reason: null };

let hub: SendHub;
let vault: CredentialVault;
let services: GmailSignIn[];
beforeEach(async () => {
	services = [];
	hub = await SendHub.open({
		gmailcredentials: GMAIL_CREDENTIAL_MIGRATIONS,
		gmailconnections: GMAIL_CONNECTION_MIGRATIONS,
	});
	const { store, audit, key } = hub.f.native;
	vault = new CredentialVault(store, audit, key, hub.clock);
});
afterEach(async () => {
	for (const service of services) await service.close();
	vault.destroy();
	await hub.close();
});

const lend: OutboxLoan = (work) => {
	const { store, audit, identity, key, registry } = hub.f.native;
	return withOwnOutbox(
		{ store, audit, identity, devices: registry, masterKey: key, clock: hub.clock },
		work,
	);
};
/** Gives an account of the hub Google's tokens, as its first sign-in did. */
function connect(accountId: string): void {
	const { accountDatabase: database, native } = hub.f;
	const now = () => hub.clock.wall;
	const clients = new GmailAccountClients({
		store: native.store,
		vault,
		database,
		events: new EventLog(database, now),
		audit: native.audit,
		withOutbox: lend,
		egressPolicy: PUBLIC_POLICY,
		now,
	});
	const reference = native.store.read((db) =>
		db.get<{ id: string }>("SELECT id FROM main.credentials WHERE owner_id=?", [accountId]),
	);
	database.write((scope) => {
		if (reference)
			vault.purgeInTransaction(
				database.sql(scope),
				reference.id,
				{ ownerKind: "account", ownerId: accountId, kind: "gmail-oauth" },
				HUB,
			);
		clients.credentials.createInTransaction(scope, accountId, owner(native), {
			kind: "gmail-oauth",
			accessToken: "DYTEST-first",
			refreshToken: "DYTEST-refresh",
			expiresAt: Date.UTC(2100, 0, 1),
		});
		clients.bindInTransaction(scope, accountId, CLIENT, HUB);
	});
}
const account = (accountId: string) => hub.f.readAccount(accountId);

/** Signs an account in again up to the owner's approval, and returns what accepts that approval. */
async function signInAgain(
	accountId: string,
	mode: "full" | "read_only",
	withOutbox: () => OutboxLoan = () => lend,
) {
	const { device, native } = hub.f;
	const stored = account(accountId)?.account;
	if (stored?.channel !== "email") throw new Error("No mailbox");
	const { pluginInstanceId, address } = stored;
	let facts: AdminAcceptedFacts | undefined;
	const service = new GmailSignIn({
		store: native.store,
		vault,
		audit: native.audit,
		authorizer: native.authorizer,
		google: {
			exchange: async () => granted(mode === "full" ? undefined : READING),
			address: async () => address,
			revoke: async () => true,
		},
		egressPolicy: PUBLIC_POLICY,
		withOutbox: (work) => withOutbox()(work),
		installations: { current: () => ({ pluginInstanceId, generation: 1 }) },
		approvals: { consume: () => facts ?? expect.unreachable() },
		clock: hub.clock,
	});
	services.push(service);
	const { id: flowId } = service.start(device.peer, { mode, disclosureVersion: 1, accountId });
	service.bindClient(device.peer, { flowId, client: CLIENT, redirectUri: REDIRECT });
	const { authorizationUrl } = service.authorize(device.peer, { flowId });
	const state = new URL(authorizationUrl).searchParams.get("state") as string;
	service.relay(device.peer, { flowId, state, code: CODE, redirectUri: REDIRECT });
	await settle();
	const review = service.review(device.peer, accountId);
	facts = {
		statement: {
			op: newId(),
			kind: "account.connect",
			digest: review.digest,
		} as AdminAcceptedFacts["statement"],
		peer: device.peer,
		operationVersion: review.version,
		owner: owner(native),
		epoch: native.registry.currentState().epoch,
		deviceId: idOf(device),
		approvalKey: device.signingKey,
		now: { wall: hub.clock.wall, mono: hub.clock.mono },
		challengeId: newId(),
	};
	const context = Object.freeze({}) as AdminAcceptContext;
	return {
		phase: () => service.current(device.peer)?.phase,
		accept: (after: () => void = () => {}): void =>
			service.write((scope) => {
				service.complete(scope, context);
				after();
			}),
	};
}

it("ends what waits to be sent from a mailbox that may only be read from now on", async () => {
	const other = await hub.approve("at", { channel: "email" });
	const { accountId, ids } = manySends(hub.f, 3);
	connect(accountId);
	const again = await signInAgain(accountId, "read_only");
	expect(ids.map((id) => hub.state({ id }).state)).toEqual(Array(3).fill("PENDING_APPROVAL"));
	again.accept();
	await settle();
	expect(again.phase()).toBe("connected");
	expect(account(accountId)?.account).toMatchObject({ mode: "read_only", status: "active" });
	expect(ids.map((id) => hub.state({ id }))).toEqual(Array(3).fill(ENDED));
	expect(hub.state(other).state).toBe("SCHEDULED");
});

it("ends an approved message with it, which no later sign-in brings back", async () => {
	const item = await hub.approve("at", { channel: "email" });
	const { accountId } = item.binding;
	connect(accountId);
	(await signInAgain(accountId, "read_only")).accept();
	expect(hub.state(item)).toEqual(ENDED);
	(await signInAgain(accountId, "full")).accept();
	expect(account(accountId)?.account.mode).toBe("full");
	expect(hub.state(item)).toEqual(ENDED);
});

it("leaves the messages of a mailbox that may still send", async () => {
	const item = await hub.approve("at", { channel: "email" });
	connect(item.binding.accountId);
	(await signInAgain(item.binding.accountId, "full")).accept();
	expect(hub.state(item).state).toBe("SCHEDULED");
});

it("ends nothing when the approval isn't stored after all", async () => {
	const item = await hub.approve("at", { channel: "email" });
	const { accountId } = item.binding;
	connect(accountId);
	const before = account(accountId);
	const again = await signInAgain(accountId, "read_only");
	expect(() =>
		again.accept(() => {
			throw new Error("DYTEST rolled back");
		}),
	).toThrow("DYTEST rolled back");
	expect(account(accountId)).toEqual(before);
	expect(hub.state(item).state).toBe("SCHEDULED");
	await settle();
	again.accept();
	expect(hub.state(item)).toEqual(ENDED);
});

it("takes no right away while the waiting messages can't be reached", async () => {
	const item = await hub.approve("at", { channel: "email" });
	const { accountId } = item.binding;
	connect(accountId);
	const before = account(accountId);
	let lent: OutboxLoan = () => {
		throw new Error("DYTEST outbox");
	};
	const again = await signInAgain(accountId, "read_only", () => lent);
	expect(() => again.accept()).toThrow("DYTEST outbox");
	expect(account(accountId)).toEqual(before);
	expect(hub.state(item).state).toBe("SCHEDULED");
	lent = lend;
	again.accept();
	expect(account(accountId)?.account.mode).toBe("read_only");
	expect(hub.state(item)).toEqual(ENDED);
});
