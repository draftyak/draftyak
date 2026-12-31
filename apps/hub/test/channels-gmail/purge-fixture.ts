import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { GOOGLE_OAUTH_CLIENT_ID } from "@draftyak/fakes";
import { expect } from "vitest";
import { GmailAccountClients } from "../../src/channels/gmail/connection/account-clients.ts";
import type { GmailFlowClient } from "../../src/channels/gmail/connection/google-oauth.ts";
import {
	GmailAccountPurge,
	type GmailAccountPurgeOptions,
	type GmailDisconnect,
} from "../../src/channels/gmail/local-purge.ts";
import { gmailAccountData } from "../../src/channels/gmail/local-purge-data.ts";
import { CredentialVault } from "../../src/credentials/vault.ts";
import { NativeDraftRevisions } from "../../src/drafts/revisions.ts";
import { EventLog } from "../../src/events/log.ts";
import { ChallengeService } from "../../src/identity/challenges.ts";
import { WorkDatabase } from "../../src/jobs/database.ts";
import { systemClock, type TimerClock } from "../../src/kernel/clock.ts";
import { newId } from "../../src/kernel/ids.ts";
import { withOwnOutbox } from "../../src/outbox/own-outbox.ts";
import { NativeOutboxProposals } from "../../src/outbox/propose.ts";
import { SendApprovalVerifier } from "../../src/outbox/verifier.ts";
import type { SqlValue } from "../../src/store/store.ts";
import { device, idOf, type NativeFixture, type TestDevice } from "../authz/native-fixture.ts";
import {
	type AccountItemHost,
	accountProviders,
	approveItem,
	proposeItem,
	readItem,
	spendItem,
} from "../outbox/account-items.ts";
import {
	CLIENT_SECRET,
	createGoogleFixture,
	type GoogleFixture,
	PUBLIC_POLICY,
} from "./connection/google-fixture.ts";
import {
	canary,
	type EmailAccount,
	type LifecycleFixture,
	lifecycleFixture,
} from "./lifecycle-fixture.ts";

export const HOUR = 3_600_000;
export const GOOGLE_CLIENT: GmailFlowClient = Object.freeze({
	clientId: GOOGLE_OAUTH_CLIENT_ID,
	clientSecret: CLIENT_SECRET,
});

interface PurgeServices {
	readonly clock: TimerClock;
	readonly vault: CredentialVault;
	/** The sign-in opens the store by itself, apart from the purge. */
	readonly connections: WorkDatabase;
	readonly clients: GmailAccountClients;
	readonly revisions: NativeDraftRevisions;
	readonly target: NativeOutboxProposals;
	readonly verifier: SendApprovalVerifier;
	readonly challenges: ChallengeService;
}
export interface PurgeFixture extends PurgeServices, AccountItemHost {
	readonly life: LifecycleFixture;
	readonly google: GoogleFixture;
	readonly native: NativeFixture;
	device: TestDevice;
	readonly time: { wall: number; monotonic: number };
	/** Where the store keeps its copies from before an upgrade, once it was opened with one. */
	readonly snapshots: string;
	/** The tokens each account signed in with. */
	readonly tokens: Map<string, { readonly accessToken: string; readonly refreshToken: string }>;
	/** Accounts whose work was stopped, in order. */
	readonly stopped: string[];
	/** A mailbox that signed in at Google with its own client. */
	signedIn(overrides?: Partial<EmailAccount>): Promise<EmailAccount>;
	purge(overrides?: Partial<GmailAccountPurgeOptions>): GmailAccountPurge;
	begin(account: EmailAccount): GmailDisconnect;
	run(
		account: EmailAccount,
		overrides?: Partial<GmailAccountPurgeOptions>,
		signal?: AbortSignal,
	): Promise<GmailDisconnect>;
	/** Which needles stand in plain text in any file of the hub's folder. */
	exposed(needles: readonly string[]): string[];
	restart(migrations?: Readonly<Record<string, string>>): Promise<void>;
	close(): Promise<void>;
}

function services(life: LifecycleFixture, timeoutMs: number): PurgeServices {
	const { native, store, registry } = life,
		{ audit, key, authorizer, identity } = native,
		clock = { ...life.clock, after: systemClock.after },
		now = clock.wallMs,
		vault = new CredentialVault(store, audit, key, clock),
		connections = new WorkDatabase(store),
		clients = new GmailAccountClients({
			store,
			vault,
			database: connections,
			events: new EventLog(connections, now),
			audit,
			withOutbox: (work) =>
				withOwnOutbox({ store, audit, devices: registry, identity, masterKey: key, clock }, work),
			egressPolicy: PUBLIC_POLICY,
			now,
			timeoutMs,
		}),
		revisions = new NativeDraftRevisions(store, audit, key, clock),
		target = new NativeOutboxProposals(
			store,
			audit,
			key,
			revisions,
			registry,
			authorizer,
			identity,
			clock,
			{},
			accountProviders,
		),
		verifier = new SendApprovalVerifier(store, audit, registry, authorizer, {
			identity,
			target,
			masterKey: key,
			clock,
		}),
		challenges = new ChallengeService(store, audit, native.pins, registry, authorizer, {
			identity,
			send: verifier,
			clock,
		});
	return { clock, vault, connections, clients, revisions, target, verifier, challenges };
}

export async function purgeFixture({
	timeoutMs = 5_000,
}: {
	readonly timeoutMs?: number;
} = {}): Promise<PurgeFixture> {
	const life = await lifecycleFixture(),
		google = await createGoogleFixture(),
		lock = (): void => {
			f.challenges.lock();
			f.verifier.lock();
			f.target.destroy();
			f.revisions.destroy();
			f.vault.destroy();
		};
	const f: PurgeFixture = {
		...services(life, timeoutMs),
		life,
		google,
		native: life.native,
		device: life.native.devices[0] as TestDevice,
		time: life.time,
		snapshots: path.join(life.native.dir, "snapshots"),
		tokens: new Map(),
		stopped: [],
		async signedIn(overrides: Partial<EmailAccount> = {}): Promise<EmailAccount> {
			const account = life.mailbox(overrides),
				tokens = await google.signIn(GOOGLE_CLIENT);
			f.tokens.set(account.id, tokens);
			f.connections.write((scope) => {
				f.clients.credentials.createInTransaction(scope, account.id, account.userId, {
					kind: "gmail-oauth",
					...tokens,
					expiresAt: life.time.wall + HOUR,
				});
				f.clients.bindInTransaction(scope, account.id, GOOGLE_CLIENT, { kind: "hub", id: null });
			});
			return account;
		},
		purge: (overrides = {}) =>
			new GmailAccountPurge({
				folder: life.native.dir,
				store: life.store,
				database: life.database,
				accounts: life.accounts,
				registry: life.registry,
				jobs: life.jobs,
				metadata: life.metadata,
				outbox: f.target,
				vault: f.vault,
				credentials: f.clients.credentials,
				audit: life.native.audit,
				clock: life.clock,
				work: {
					async stop(accountId: string): Promise<void> {
						f.stopped.push(accountId);
					},
				},
				data: gmailAccountData(f.clients),
				...overrides,
			}),
		begin: (account) => {
			const ref = life.ref(account);
			return life.database.write((scope) => f.purge().beginInTransaction(scope, ref));
		},
		run: (account, overrides, signal = new AbortController().signal) =>
			google.run(() => f.purge(overrides).run(account.id, signal)),
		exposed(needles: readonly string[]): string[] {
			const found = new Set<string>();
			for (const entry of readdirSync(life.native.dir, { recursive: true, withFileTypes: true })) {
				if (!entry.isFile()) continue;
				const bytes = readFileSync(path.join(entry.parentPath, entry.name));
				for (const needle of needles) if (bytes.includes(needle)) found.add(needle);
			}
			return needles.filter((needle) => found.has(needle));
		},
		async restart(migrations: Readonly<Record<string, string>> = {}): Promise<void> {
			lock();
			mkdirSync(f.snapshots, { recursive: true, mode: 0o700 });
			await life.restart({
				snapshots: { directory: f.snapshots, clock: life.clock },
				migrations,
			});
			Object.assign(f, services(life, timeoutMs));
			f.device = await device(life.native, f.device);
		},
		async close(): Promise<void> {
			lock();
			await google.close();
			await life.cleanup();
		},
	};
	return f;
}

/** Runs the purge for one step. Asking Google is one, however long the answer takes. */
export function oneStep(f: PurgeFixture, account: EmailAccount): Promise<GmailDisconnect> {
	const stop = new AbortController(),
		asking = f.purge().state(account.id)?.phase === "revoke",
		afterOneStep = (): void => {
			if (asking && f.purge().state(account.id)?.phase === "revoke") setImmediate(afterOneStep);
			else stop.abort();
		};
	setImmediate(afterOneStep);
	return f.run(account, {}, stop.signal);
}

/** The search index stores the start that words share only once, so their random ends count too. */
export const withTails = (texts: readonly string[]): string[] =>
	texts.flatMap((text) => [text, text.slice(-12)]);

export interface FilledAccount {
	readonly account: EmailAccount;
	/** Text only this account has, in every place that can hold some. */
	readonly texts: string[];
	readonly words: readonly string[];
	readonly items: Readonly<
		Record<"pending" | "approved" | "scheduled" | "retrying" | "sending" | "unknown", string>
	>;
}
/** An account with something in every table that can hold a part of one. */
export async function filledAccount(f: PurgeFixture): Promise<FilledAccount> {
	const { life } = f,
		texts: string[] = [],
		text = (): string => {
			const value = canary();
			texts.push(value);
			return value;
		},
		words = [text(), text()] as const,
		account = await f.signedIn({ alias: text(), address: `${text()}@example.invalid` });
	const first = await life.mail(account, text(), words[0], { from: `${text()}@example.invalid` }),
		second = await life.mail(account, text(), words[1]);
	await life.rawObject(account, Buffer.from(`attachment ${text()}`));
	const item = (kind: "now" | "at" = "now"): string =>
			proposeItem(f, account, {
				kind,
				to: `${text()}@example.invalid`,
				subject: text(),
				body: text(),
			}).id,
		approved = (kind?: "now" | "at") => approveItem(f, item(kind));
	const items = {
		pending: item(),
		approved: (await approved()).id,
		scheduled: (await approved("at")).id,
		retrying: spendItem(f, await approved(), "RETRY_WAIT").id,
		sending: spendItem(f, await approved(), "SENDING").id,
		unknown: spendItem(f, await approved(), "UNKNOWN").id,
	};
	const { wall } = life.time,
		{ generation, ownerEpoch } = life.ref(account),
		{ id: accountId, userId, pluginInstanceId, mode } = account,
		id = (): string => newId(wall),
		mac = "a".repeat(64),
		operation = id(),
		scan = id(),
		draft = readItem(f, items.pending).binding.draftId;
	life.store.write((sql) => {
		const insert = (table: string, row: Readonly<Record<string, SqlValue>>): void => {
			const columns = Object.keys(row);
			sql.run(
				`INSERT INTO main.${table}(${columns}) VALUES(${columns.map(() => "?")})`,
				Object.values(row),
			);
		};
		// One attempt is found through its item, the other only by the account it names.
		for (const [outbox, payload] of [
			[items.sending, text()],
			[id(), JSON.stringify({ accountId, url: text() })],
		] as const) {
			const attempt = id();
			insert("native_send_attempts", {
				id: attempt,
				outbox_id: outbox,
				ticket_id: id(),
				payload,
				body: Buffer.from(text()),
				state: "SENDING",
				updated_at: wall,
				audit_seq: 1,
				mac,
			});
			insert("native_gmail_send_receipts", { attempt_id: attempt, receipt: Buffer.from(text()) });
			insert("native_gmail_sends", {
				attempt_id: attempt,
				outbox_id: outbox,
				account_id: accountId,
				claimed_at: wall,
				evidence: text(),
				mac,
			});
		}
		insert("native_provider_consents", {
			account_id: accountId,
			instance_id: id(),
			payload: text(),
			mac,
		});
		insert("native_auto_drafts", {
			account_id: accountId,
			instance_id: id(),
			payload: text(),
			mac,
		});
		insert("native_admin_operations", {
			id: operation,
			kind: "account.mode-full",
			owner_user_id: userId,
			epoch: ownerEpoch,
			account_id: accountId,
			account_generation: generation,
			state: "pending",
			payload: text(),
			audit_seq: 1,
			audit_mac: mac,
			mac,
		});
		insert("native_admin_challenges", {
			id: id(),
			nonce: id().slice(4),
			kind: "admin.v1",
			target_id: operation,
			device_id: idOf(f.device),
			user_id: userId,
			data_class: "hub.state",
			epoch: ownerEpoch,
			target_version: 1,
			statement: Buffer.from(text()),
			issued_at: wall,
			expires_at: wall + 1,
		});
		insert("pending_admin_operations", {
			id: operation,
			operation: JSON.stringify({ ids: [accountId], kind: "account.mode-full" }),
			target_digest: mac,
			device_id: idOf(f.device),
			user_id: userId,
			epoch: ownerEpoch,
			opened_at: wall,
			expires_at: wall + 1,
			mac,
		});
		insert("native_reply_sources", { draft_id: draft, initial_rev: 1, payload: text(), mac });
		insert("draft_runs", {
			id: id(),
			owner_id: userId,
			account_id: accountId,
			draft_id: draft,
			instance_id: id(),
			model: "DYTEST-model",
			answer_model: "DYTEST-model",
			prompt_sha256: mac,
			state: "SUCCEEDED",
			attempts: 1,
			draft_rev: 1,
			notes: text(),
			started_at: wall,
			finished_at: wall,
		});
		insert("known_contacts", {
			account_id: accountId,
			address_norm: `${text()}@example.invalid`,
			first_kind: "verified-send",
			first_ref: id(),
			first_at: wall,
			last_kind: "verified-send",
			last_ref: id(),
			last_at: wall,
		});
		insert("content_message_tokens", { token: text(), message_id: first.messageId });
		insert("content_own_mail", {
			account_id: accountId,
			provider_id: text(),
			kind: "verified-send",
			proof: id(),
			message_id: `<${text()}@example.invalid>`,
		});

		const owned = { account_id: accountId, generation },
			ran = {
				...owned,
				plugin_instance_id: pluginInstanceId,
				owner_epoch: ownerEpoch,
				mode,
			},
			job = sql.get<{ id: string }>(
				"SELECT job_id AS id FROM main.content_pages WHERE account_id=? LIMIT 1",
				[accountId],
			)?.id as string;
		insert("sync_scans", {
			...ran,
			id: scan,
			user_id: userId,
			job_id: job,
			status: "waiting",
			version: 1,
			ordinal: 1,
			resync_count: 0,
			request_mode: "initial",
			since: 0,
			cursor: text(),
			revision: 1,
			origin_revision: 0,
		});
		insert("sync_scan_pages", {
			...owned,
			scan_id: scan,
			ordinal: 0,
			job_id: job,
			previous_cursor: text(),
			previous_revision: 1,
			reported_more: 0,
			resync_count: 0,
			continuation_digest: mac,
		});
		insert("sync_page_observations", {
			...owned,
			scan_id: scan,
			page_ordinal: 0,
			change_index: 0,
			kind: "email.message",
			provider_id: text(),
			thread_id: text(),
			message_id: first.messageId,
		});
		insert("sync_scan_anchors", {
			scan_id: scan,
			anchor_version: 1,
			sampled_at: wall,
			history_days: 30,
			anchor_job_id: job,
			job_created_at: wall,
		});
		insert("gmail_sync_state", { ...owned, user_id: userId, history_id: "1", synced_at: wall });
		insert("gmail_rescans", {
			...ran,
			user_id: userId,
			scan_id: scan,
			since: 0,
			scanned_at: wall,
			attempts: 0,
			next_at: wall,
			removed: 0,
			kept: 0,
		});
		insert("gmail_rescan_checks", { account_id: accountId, message_id: second.messageId });
		insert("gmail_prefetch", {
			...owned,
			message_id: second.messageId,
			internal_date: wall,
			attempts: 0,
			next_at: wall,
		});
		insert("committed_body_evictions", {
			...ran,
			eviction_id: id(),
			message_id: first.messageId,
			raw_ref: first.rawRef,
			user_id: userId,
			raw_sha256: mac,
			raw_bytes: 1,
			chunk_count: 1,
			raw_created_at: wall,
			raw_expires_at: wall + 1,
			raw_max_bytes: 1,
			phase: "discarding",
			refetch_state: "pending",
		});
		insert("gmail_poll_journal", { ...ran, format_version: 1, revision: 0, payload: text() });
		insert("gmail_connection_flows", {
			id: id(),
			generation:
				(sql.get<{ last: number | null }>(
					"SELECT max(generation) AS last FROM main.gmail_connection_flows",
				)?.last ?? 0) + 1,
			user_id: userId,
			device_id: idOf(f.device),
			account_id: accountId,
			reconnect: 0,
			alias: text(),
			mode,
			history_limit_days: 30,
			disclosure_version: 1,
			phase: "connected",
			cleanup: "none",
			created_at: wall,
			expires_at: wall + 1,
		});
	});
	return { account, texts, words, items };
}
/**
 * Leaves a deleted text of the account in the search index, where it stays until its row is gone.
 * The next mail of any account clears that, so this comes after the last one.
 */
export function leaveDeletedText(f: PurgeFixture, { account, texts }: FilledAccount): void {
	const parts = [canary(), canary(), canary()];
	texts.push(...parts);
	f.life.store.write((sql) => {
		const last = sql.get<{ seq: number | null }>(
				"SELECT max(seq) AS seq FROM main.content_parsed_texts",
			)?.seq,
			seq = (last ?? 0) + 1;
		sql.run(
			"INSERT INTO main.content_parsed_removed(seq,account_id,scope_token,subject,addresses,cleaned_body) VALUES(?,?,'dytest',?,?,?)",
			[seq, account.id, ...parts],
		);
		sql.run(
			"INSERT INTO main.content_parsed_fts(rowid,scope_token,subject,addresses,cleaned_body) VALUES(?,'dytest',?,?,?)",
			[seq, ...parts],
		);
	});
}

/** Every table with a column for the account's id, and every one that refers to such a table. */
export function accountTables(f: PurgeFixture): string[] {
	const tables = f.life.store.read((sql) =>
			sql.all<{ name: string; definition: string }>(
				"SELECT name,sql AS definition FROM main.sqlite_schema WHERE type='table' AND sql IS NOT NULL",
			),
		),
		tied = new Set<string>();
	for (let before = -1; before < tied.size; ) {
		before = tied.size;
		for (const { name, definition } of tables)
			if (
				/\baccount_id\b/.test(definition) ||
				[...definition.matchAll(/\bREFERENCES\s+(\w+)/g)].some(([, parent]) =>
					tied.has(`${parent}`),
				)
			)
				tied.add(name);
	}
	return [...tied].sort();
}

/** Every table with the text anywhere in it. The search index is looked through as it is stored. */
export const tablesWith = (f: PurgeFixture, text: string): string[] =>
	f.life.store.read((sql) =>
		sql
			.all<{ name: string }>(
				"SELECT name FROM main.sqlite_schema WHERE type='table' AND sql NOT LIKE 'CREATE VIRTUAL %' ORDER BY name",
			)
			.map(({ name }) => name)
			.filter((name) =>
				sql
					.all<Record<string, SqlValue>>(`SELECT * FROM main."${name}"`)
					.some((row) =>
						Object.values(row).some(
							(value) =>
								value !== null &&
								Buffer.from(value instanceof Uint8Array ? value : `${value}`).includes(text),
						),
					),
			),
	);

/** How many rows of the account every table that names accounts still has. */
export const rowsOf = (f: PurgeFixture, account: EmailAccount): Record<string, number> =>
	f.life.store.read((sql) =>
		Object.fromEntries(
			sql
				.all<{ name: string }>(
					"SELECT name FROM main.sqlite_schema WHERE type='table' AND instr(sql,'account_id')>0",
				)
				.map(({ name }): [string, number] => [
					name,
					sql.get<{ n: number }>(`SELECT count(*) AS n FROM main.${name} WHERE account_id=?`, [
						account.id,
					])?.n ?? -1,
				])
				.filter(([, n]) => n !== 0),
		),
	);

/** Only the record of the disconnect is left, and what names the account and says nothing of it. */
export function expectGone(f: PurgeFixture, account: EmailAccount, texts: readonly string[]): void {
	expect(Object.keys(rowsOf(f, account)).sort()).toEqual(["events", "gmail_disconnects", "jobs"]);
	expect(f.life.count("credentials", "owner_id=?", [account.id])).toBe(0);
	expect(
		f.life.count(
			"native_drafts",
			"CASE WHEN json_valid(payload) THEN json_extract(payload,'$.draft.accountId')=? END",
			[account.id],
		),
	).toBe(0);
	expect(f.life.count("accounts", "id=? AND account_json IS NULL", [account.id])).toBe(1);
	expect(f.life.revealed(withTails(texts))).toEqual([]);
}
