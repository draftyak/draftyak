import path from "node:path";
import type { Account } from "@draftyak/protocol/entities/account";
import { CONFIRMATION_PRESETS, type DeviceCapability } from "@draftyak/protocol/entities/device";
import { type Mock, vi } from "vitest";
import { NativeAccounts } from "../../../src/accounts/records.ts";
import { CAPABILITY_BITS } from "../../../src/authz/decide.ts";
import { GMAIL_CONNECTION_MIGRATIONS } from "../../../src/channels/gmail/connection/account-clients.ts";
import type { GmailInstallation } from "../../../src/channels/gmail/connection/flow-accounts.ts";
import type { GmailFlowStatus } from "../../../src/channels/gmail/connection/flow-values.ts";
import {
	GMAIL_CREDENTIAL_MIGRATIONS,
	type OutboxLoan,
} from "../../../src/channels/gmail/connection/google-credentials.ts";
import type {
	GmailFlowClient,
	TokenAnswer,
} from "../../../src/channels/gmail/connection/google-oauth.ts";
import type {
	CodeExchange,
	GoogleSignInRequests,
} from "../../../src/channels/gmail/connection/google-requests.ts";
import {
	type GmailConnectReview,
	GmailSignIn,
	type GmailSignInOptions,
} from "../../../src/channels/gmail/connection/sign-in.ts";
import {
	type CredentialRefresh,
	CredentialRefreshError,
	type CredentialRefreshFailure,
	type CredentialValue,
	CredentialVault,
} from "../../../src/credentials/vault.ts";
import { EVENT_MIGRATIONS, EventLog } from "../../../src/events/log.ts";
import { CHALLENGE_MIGRATIONS } from "../../../src/identity/challenges.ts";
import type {
	AdminAcceptContext,
	AdminAcceptedFacts,
} from "../../../src/identity/challenges-admin.ts";
import { WorkDatabase } from "../../../src/jobs/database.ts";
import { JOB_MIGRATIONS } from "../../../src/jobs/queue.ts";
import { newId } from "../../../src/kernel/ids.ts";
import { withOwnOutbox } from "../../../src/outbox/own-outbox.ts";
import { OUTBOX_MIGRATIONS } from "../../../src/outbox/propose.ts";
import { APPROVAL_MIGRATIONS } from "../../../src/outbox/verifier.ts";
import * as native from "../../authz/native-fixture.ts";
import { FakeClock, settle } from "../../kernel/fake-clock.ts";
import { MAILBOX, PUBLIC_POLICY, REDIRECT } from "./google-fixture.ts";

export { native, settle };
export type EmailAccount = Extract<Account, { channel: "email" }>;
export type GmailTokens = Extract<CredentialValue, { kind: "gmail-oauth" }>;
export const CLIENT: Readonly<{ clientId: string; clientSecret: string }> = Object.freeze({
	clientId: "DYTEST-google-desktop",
	clientSecret: "DYTEST-client-secret",
});
export const CODE = "DYTEST-code-000001";
export const NEW_ACCOUNT: Readonly<Record<string, unknown>> = Object.freeze({
	mode: "full",
	disclosureVersion: 2,
	historyLimitDays: 90,
});
const FULL_SCOPE =
	"openid https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/gmail.modify";

const capabilityBits = (capabilities: readonly DeviceCapability[]): number =>
	capabilities.reduce((mask, capability) => mask | CAPABILITY_BITS[capability], 0);

let issued = 0;
export function granted(scope: string = FULL_SCOPE): Extract<TokenAnswer, { kind: "granted" }> {
	const number = ++issued;
	return {
		kind: "granted",
		grant: {
			accessToken: `DYTEST-access-${number}`,
			refreshToken: `DYTEST-refresh-${number}`,
			expiresInMs: 3_600_000,
			scope,
		},
	};
}

const root = path.resolve(import.meta.dirname, "../../../src");

type Input = Readonly<Record<string, unknown>>;
export interface SignInFixture {
	readonly f: native.NativeFixture;
	readonly device: native.TestDevice;
	/** Paired, but not confirmed until `secondDevice` is called. */
	readonly second: native.TestDevice;
	readonly clock: FakeClock;
	readonly vault: CredentialVault;
	readonly google: {
		readonly exchange: Mock<GoogleSignInRequests["exchange"]>;
		readonly address: Mock<GoogleSignInRequests["address"]>;
		readonly revoke: Mock<GoogleSignInRequests["revoke"]>;
	};
	readonly installation: GmailInstallation;
	readonly installed: { current: GmailInstallation | undefined };
	signIn: GmailSignIn;
	/** Another service over the same database, as after a restart or with other parts. */
	open(changes?: Partial<GmailSignInOptions>): GmailSignIn;
	/** Binds the client, asks for the address, and returns the state Google would send back. */
	toGoogle(flowId: string, client?: GmailFlowClient): string;
	relay(flowId: string, state: string, code?: string): GmailFlowStatus;
	/** Plays a flow from its start to Google's answer and returns how it stands then. */
	signInAs(input?: Input, client?: GmailFlowClient): Promise<GmailFlowStatus>;
	now(): GmailFlowStatus;
	review(): GmailConnectReview;
	/** A one-use stand-in for the owner's accepted PIN approval of the review. */
	approval(
		review: GmailConnectReview,
		changes?: Partial<AdminAcceptedFacts>,
		statement?: Input,
	): AdminAcceptContext;
	complete(context: AdminAcceptContext): void;
	/** A finished connection, as a later flow finds it. */
	connected(input?: Input): Promise<EmailAccount>;
	account(accountId: string): EmailAccount | undefined;
	accounts(): readonly EmailAccount[];
	changeAccount(accountId: string, change: Partial<EmailAccount>): void;
	/** The tokens as a reader of the mailbox gets them; expired ones need a `refresh`. */
	tokens(accountId: string, refresh?: CredentialRefresh): Promise<GmailTokens>;
	/** Lets the tokens expire and their refresh fail: with Google's answer, or with none. */
	failedRefresh(accountId: string, failure?: CredentialRefreshFailure): Promise<void>;
	rows<T>(sql: string): readonly T[];
	/** The second device, now confirmed: as a desktop for all the first may do, or as a phone. */
	secondDevice(preset?: "desktop" | "mobile"): native.TestDevice;
	/** Takes the admin right from a device that stays confirmed. */
	dropAdmin(target: native.TestDevice): void;
	revoke(target: native.TestDevice): void;
	close(): Promise<void>;
}

/**
 * Real device authority, storage, vault, outbox and audit chain. Google, the installed plugin and the
 * PIN approval are stand-ins, because the parts that supply the last two don't exist yet.
 */
export async function signInFixture(): Promise<SignInFixture> {
	const f = await native.fixture({
		jobs: JOB_MIGRATIONS,
		events: EVENT_MIGRATIONS,
		credentials: path.join(root, "credentials/migrations"),
		accounts: path.join(root, "accounts/migrations"),
		revisions: path.join(root, "drafts/migrations"),
		outbox: OUTBOX_MIGRATIONS,
		challenges: CHALLENGE_MIGRATIONS,
		verifier: APPROVAL_MIGRATIONS,
		gmailcredentials: GMAIL_CREDENTIAL_MIGRATIONS,
		gmailconnections: GMAIL_CONNECTION_MIGRATIONS,
	});
	// Pairing without a confirmed device ends at bootstrap, so the second desktop is admitted first.
	const second = await native.device(f);
	native.admit(f, second);
	const device = await native.bootstrap(f);
	const clock = new FakeClock();
	const vault = new CredentialVault(f.store, f.audit, f.key, clock);
	const database = new WorkDatabase(f.store);
	const accounts = new NativeAccounts(
		database,
		new EventLog(database, () => clock.wall),
		f.audit,
		() => clock.wall,
	);
	const installation = { pluginInstanceId: newId(), generation: 4 };
	const installed: { current: typeof installation | undefined } = { current: installation };
	const approvals = new Map<AdminAcceptContext, AdminAcceptedFacts>();
	const google = {
		exchange: vi.fn(async (_input: CodeExchange, _signal: AbortSignal) => granted() as TokenAnswer),
		address: vi.fn(
			async (_token: string, _signal: AbortSignal): Promise<string | undefined> => MAILBOX,
		),
		revoke: vi.fn(async (_token: string, _signal: AbortSignal) => true),
	} satisfies Pick<GoogleSignInRequests, "exchange" | "address" | "revoke">;
	const withOutbox: OutboxLoan = (work) => {
		const { store, audit, identity, registry: devices, key: masterKey } = f;
		return withOwnOutbox({ store, audit, identity, devices, masterKey, clock }, work);
	};
	const services: GmailSignIn[] = [];
	const open = (changes: Partial<GmailSignInOptions> = {}): GmailSignIn => {
		const service = new GmailSignIn({
			store: f.store,
			vault,
			audit: f.audit,
			authorizer: f.authorizer,
			google,
			egressPolicy: PUBLIC_POLICY,
			withOutbox,
			installations: { current: () => installed.current },
			approvals: {
				consume(context) {
					const facts = approvals.get(context);
					if (facts === undefined) throw new Error("DYTEST approval already spent");
					approvals.delete(context);
					return facts;
				},
			},
			clock,
			...changes,
		});
		services.push(service);
		return service;
	};
	const fixture: SignInFixture = {
		f,
		device,
		second,
		clock,
		vault,
		google,
		installation,
		installed,
		signIn: open(),
		open,
		toGoogle(flowId: string, client: GmailFlowClient = CLIENT): string {
			const { signIn } = fixture;
			signIn.bindClient(device.peer, { flowId, client, redirectUri: REDIRECT });
			const { authorizationUrl } = signIn.authorize(device.peer, { flowId });
			return new URL(authorizationUrl).searchParams.get("state") as string;
		},
		relay(flowId: string, state: string, code = CODE): GmailFlowStatus {
			return fixture.signIn.relay(device.peer, { flowId, state, code, redirectUri: REDIRECT });
		},
		async signInAs(input: Input = NEW_ACCOUNT, client?: GmailFlowClient): Promise<GmailFlowStatus> {
			const { id } = fixture.signIn.start(device.peer, input);
			fixture.relay(id, fixture.toGoogle(id, client));
			await settle();
			return fixture.now();
		},
		now(): GmailFlowStatus {
			const status = fixture.signIn.current(device.peer);
			if (status === null) throw new Error("No flow");
			return status;
		},
		review(): GmailConnectReview {
			return fixture.signIn.review(device.peer, fixture.now().accountId);
		},
		approval(
			review: GmailConnectReview,
			changes: Partial<AdminAcceptedFacts> = {},
			statement: Input = {},
		): AdminAcceptContext {
			const context = Object.freeze({}) as AdminAcceptContext;
			approvals.set(context, {
				statement: {
					op: newId(),
					kind: "account.connect",
					digest: review.digest,
					...statement,
				} as AdminAcceptedFacts["statement"],
				peer: device.peer,
				operationVersion: review.version,
				owner: native.owner(f),
				epoch: f.registry.currentState().epoch,
				deviceId: native.idOf(device),
				approvalKey: device.signingKey,
				now: { wall: clock.wall, mono: clock.mono },
				challengeId: newId(),
				...changes,
			});
			return context;
		},
		complete(context: AdminAcceptContext): void {
			fixture.signIn.write((scope) => fixture.signIn.complete(scope, context));
		},
		async connected(input: Input = NEW_ACCOUNT): Promise<EmailAccount> {
			const { accountId } = await fixture.signInAs(input);
			fixture.complete(fixture.approval(fixture.review()));
			await settle();
			const account = fixture.account(accountId);
			if (account === undefined) throw new Error("Not connected");
			return account;
		},
		account(accountId: string): EmailAccount | undefined {
			const record = database.write((scope) => accounts.get(scope, native.owner(f), accountId));
			return record?.account as EmailAccount | undefined;
		},
		accounts(): readonly EmailAccount[] {
			const page = database.write((scope) => accounts.page(scope, native.owner(f)));
			return page.accounts.map(({ account }) => account as EmailAccount);
		},
		changeAccount(accountId: string, change: Partial<EmailAccount>): void {
			database.write((scope) => {
				const record = accounts.get(scope, native.owner(f), accountId);
				if (record === undefined) throw new Error("No account");
				accounts.replace(
					scope,
					{ ...record.account, ...change } as EmailAccount,
					record.generation,
				);
			});
		},
		async tokens(accountId: string, refresh?: CredentialRefresh): Promise<GmailTokens> {
			const row = f.store.read((sql) =>
				sql.get<{ ref: string }>(
					"SELECT credential_ref AS ref FROM main.gmail_credentials WHERE account_id=?",
					[accountId],
				),
			);
			if (row === undefined) throw new Error("No credential");
			return vault.withCredential(
				row.ref,
				{ ownerKind: "account", ownerId: accountId, kind: "gmail-oauth" },
				{
					requestClass: "read",
					signal: new AbortController().signal,
					...(refresh === undefined ? {} : { refresh }),
				},
				(value) => {
					if (value.kind !== "gmail-oauth") throw new Error("Not a Gmail credential");
					return { ...value };
				},
			);
		},
		async failedRefresh(accountId: string, failure?: CredentialRefreshFailure): Promise<void> {
			clock.advance(3_600_000);
			await settle();
			const refresh = fixture.tokens(accountId, async () => {
				throw failure === undefined
					? new Error("DYTEST lost")
					: new CredentialRefreshError(failure);
			});
			await refresh.then(
				() => {
					throw new Error("Refreshed");
				},
				() => undefined,
			);
		},
		rows<T>(sql: string): readonly T[] {
			return f.store.read((db) => db.all<T>(sql));
		},
		secondDevice(preset: "desktop" | "mobile" = "desktop"): native.TestDevice {
			f.store.write((tx) =>
				tx.run(
					`UPDATE main.devices SET (user_id,capabilities,confirmed_epoch,confirmed_via,
					 confirmed_preset,confirmed_by,confirmed_at)=(SELECT user_id,?,confirmed_epoch,
					 'approver',?,id,confirmed_at FROM main.devices WHERE id=?) WHERE id=?`,
					[
						capabilityBits(CONFIRMATION_PRESETS[preset]),
						preset,
						native.idOf(device),
						native.idOf(second),
					],
				),
			);
			return second;
		},
		dropAdmin(target: native.TestDevice): void {
			f.store.write((tx) =>
				tx.run("UPDATE main.devices SET capabilities=capabilities & ~? WHERE id=?", [
					capabilityBits(["admin"]),
					native.idOf(target),
				]),
			);
		},
		revoke(target: native.TestDevice): void {
			f.store.write((tx) => f.registry.revoke(tx, native.idOf(target), { kind: "cli" }));
		},
		async close(): Promise<void> {
			for (const service of services) await service.close();
			vault.destroy();
			await native.closeFixture(f);
		},
	};
	return fixture;
}
