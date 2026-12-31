import { randomBytes } from "node:crypto";
import { addAbortListener } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import os from "node:os";
import path from "node:path";
import { inspect } from "node:util";
import { headersSha256, sha256Hex } from "@draftyak/protocol/hash";
import {
	HOST_MAX_ACTIVE_REQUESTS,
	HOST_MAX_STREAM_BYTES,
	type HostErrorCode,
	type HostFetchParams,
	type HostFetchResult,
	type HostNotification,
	parseHostParams,
	parseHostResult,
} from "@draftyak/protocol/host-channel";
import { MAX_INLINE_BYTES } from "@draftyak/protocol/normalized-change";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AuditChain } from "../../../src/audit/chain.ts";
import {
	type CredentialBinding,
	CredentialRefreshError,
	type CredentialValue,
	CredentialVault,
} from "../../../src/credentials/vault.ts";
import { systemClock } from "../../../src/kernel/clock.ts";
import { newId } from "../../../src/kernel/ids.ts";
import { MasterKey } from "../../../src/kernel/master-key.ts";
import { SendTicketStorage } from "../../../src/outbox/ticket-storage.ts";
import { SendTicketLedger } from "../../../src/outbox/tickets.ts";
import {
	type ChannelHostBinding,
	type ChannelHostFetchOptions,
	createChannelHostFetch,
} from "../../../src/plugins/broker/host-fetch.ts";
import {
	type NetworkTestHooks,
	withNetworkTestHooks,
} from "../../../src/plugins/broker/network/test-context.ts";
import type { PluginHostRequestContext } from "../../../src/plugins/supervisor/channel.ts";
import { PluginHostRefusal } from "../../../src/plugins/supervisor/errors.ts";
import { HubStore } from "../../../src/store/store.ts";
import { requireLoopbackNetworkGuard } from "../../helpers/loopback-network.ts";
import { migrations, nativeBinding } from "../../store/helpers.ts";
import { createTlsFixture } from "./tls-fixture.ts";

const MESSAGES = "https://gmail.googleapis.com/gmail/v1/users/me/messages";
const MODIFY_THREAD = "https://gmail.googleapis.com/gmail/v1/users/me/threads/t1/modify";
const SLACK = "https://slack.com/api";
const APPROVED = {
	"gmail-v1": {
		url: "https://gmail.googleapis.com/upload/gmail/v1/users/me/messages/send?uploadType=multipart",
		contentType: 'multipart/related; boundary="DYTEST_upload_boundary_01"',
		bytes: "DYTEST approved",
	},
	"slack-v1": {
		url: `${SLACK}/chat.postMessage`,
		contentType: "application/json",
		bytes: '{"channel":"C1","text":"DYTEST approved"}',
	},
} as const;
const RAW = { kind: "base64url-json-member", member: "raw" } as const;
const REF = newId();
const HOUR = 3_600_000;

let tls: Awaited<ReturnType<typeof createTlsFixture>>;
const cleanups: (() => Promise<void>)[] = [];
beforeAll(async () => {
	tls = await createTlsFixture(["gmail.googleapis.com", "slack.com"]);
});
beforeEach(() => requireLoopbackNetworkGuard().assertActive());
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const secret = (): string => `DYTEST-${randomBytes(20).toString("hex")}`;
const base64 = (text: string): string => Buffer.from(text).toString("base64url");
const inline = (type: string, text: string) =>
	({ headers: [["content-type", type]], body: { base64: base64(text) } }) as const;
const text = (result: unknown): string => {
	const { body } = result as HostFetchResult;
	return body && "base64" in body ? Buffer.from(body.base64, "base64url").toString() : "";
};

/** A hub store, vault and ledger behind host/fetch, and one local stand-in for the providers. */
async function fixture(
	profile: keyof typeof APPROVED = "gmail-v1",
	{ expiresIn = HOUR, ...options }: Partial<ChannelHostFetchOptions> & { expiresIn?: number } = {},
) {
	const dir = mkdtempSync(path.join(os.tmpdir(), "draftyak-host-fetch-"));
	const key = new MasterKey(randomBytes(32));
	const audit = new AuditChain(key.derive("audit"));
	const hub = path.resolve(import.meta.dirname, "../../../src");
	const store = new HubStore({
		filename: path.join(dir, "hub.db"),
		nativeBinding,
		masterKey: key,
		create: true,
		migrations: {
			audit: path.join(migrations, "audit"),
			credentials: path.join(hub, "credentials/migrations"),
			tickets: path.join(hub, "outbox/migrations"),
		},
	});
	for (const part of ["audit", "credentials", "tickets"]) await store.migrate(part);
	const vault = new CredentialVault(store, audit, key);
	const tickets = new SendTicketLedger(store, audit, vault, key);
	const storage = new SendTicketStorage(store, audit, vault, key, systemClock);

	const [accountId, instanceId, token, appToken] = [newId(), newId(), secret(), secret()];
	const instances = [instanceId, newId()];
	const kind = profile === "slack-v1" ? "slack-token" : "gmail-oauth";
	const account = { ownerKind: "account", ownerId: accountId } as const;
	const owner: CredentialBinding = { ...account, kind };
	const value = (accessToken: string, lifetime = HOUR): CredentialValue => {
		const expiresAt = Date.now() + lifetime;
		return kind === "slack-token"
			? { kind, accessToken, expiresAt }
			: { kind, accessToken, refreshToken: secret(), expiresAt };
	};
	const credential = store.write((tx) =>
		vault.createInTransaction(tx, owner, value(token, expiresIn)),
	);
	const app = { kind: "slack-app-token", accessToken: appToken } as const;
	const appCredential = store.write((tx) =>
		vault.createInTransaction(tx, { ...account, kind: app.kind }, app),
	);

	const seen: Pick<IncomingMessage, "method" | "url" | "headers">[] = [];
	const bodies: string[] = [];
	const sockets = new Set<Socket>();
	const binding = { accountId, profile, accountMode: "full", credential, appCredential } as const;
	const f = {
		kind: "channel" as PluginHostRequestContext["kind"],
		binding: binding as ChannelHostBinding | undefined,
		rebind: (change?: Partial<ChannelHostBinding>): void => {
			f.binding = change && { ...binding, ...change };
		},
		reply: (_request: IncomingMessage, response: ServerResponse): unknown => response.end("{}"),
		read: async (_signal: AbortSignal): Promise<void> => undefined,
		resolve: async (): Promise<void> => undefined,
		dial: (): unknown => undefined,
		address: "8.8.8.8",
		lookups: 0,
		connections: 0,
		bytes: 0,
		write: async (): Promise<void> => undefined,
		notes: [] as HostNotification[],
		misuse: [] as string[],
	};
	const server = createServer({ key: tls.key, cert: tls.cert }, (request, response) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.once("end", () => {
			seen.push({ method: request.method, url: request.url, headers: request.headers });
			bodies.push(Buffer.concat(chunks).toString());
			f.reply(request, response);
		});
	});
	server.on("tlsClientError", () => undefined);
	server.on("connection", (socket) => {
		f.connections++;
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
	});
	server.on("secureConnection", (socket) => {
		socket.on("error", () => undefined);
		socket.on("data", (chunk: Buffer) => {
			f.bytes += chunk.length;
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	const network: NetworkTestHooks = {
		ca: tls.ca,
		resolve: async () => {
			f.lookups++;
			await f.resolve();
			return [{ address: f.address, family: 4 }];
		},
		dial: () => {
			f.dial();
			return { address: "127.0.0.1", family: 4, port };
		},
	};

	const stored = new Map<string, Buffer>();
	const fetch = createChannelHostFetch({
		store,
		audit,
		vault,
		tickets,
		clock: systemClock,
		networkPolicy: { deniedAddresses: [], deniedPorts: [] },
		bindingFor: (context) => (instances.includes(context.instanceId) ? f.binding : undefined),
		readBlob: async (owner, { ref }, maxBytes, signal) => {
			await f.read(signal);
			const bytes = owner.accountId === accountId ? stored.get(ref) : undefined;
			if (bytes === undefined || bytes.length > maxBytes) throw new Error("DYTEST not stored");
			return bytes;
		},
		onMisuse: (context) => f.misuse.push(context.instanceId),
		...options,
	});
	const outcomes: string[] = [];
	/** The reply as the plugin would receive it, or the fixed code it is refused with. */
	const run = async (
		params: Partial<HostFetchParams>,
		signal: AbortSignal = new AbortController().signal,
		caller = instanceId,
	): Promise<HostFetchResult | string> => {
		const context = {
			instanceId: caller,
			generation: "g1",
			kind: f.kind,
			signal,
			replyWritten: Promise.resolve(),
			notify: async (note: HostNotification) => {
				await f.write();
				f.notes.push(note);
			},
		} as unknown as PluginHostRequestContext;
		const url = profile === "slack-v1" ? `${SLACK}/users.info?user=U1` : MESSAGES;
		const asked = parseHostParams("host/fetch", { method: "GET", url, headers: [], ...params });
		try {
			const result = await withNetworkTestHooks(network, () => fetch(asked, context));
			outcomes.push(JSON.stringify(result));
			return parseHostResult("host/fetch", result);
		} catch (error) {
			outcomes.push(inspect(error, { depth: 9, showHidden: true }));
			expect(error).toBeInstanceOf(PluginHostRefusal);
			return (error as PluginHostRefusal).code;
		}
	};
	const denials = () =>
		store
			.read((db) =>
				db.all<{ action: string; actor_id: string; refs: string }>(
					"SELECT action,actor_id,refs FROM main.audit_events WHERE action LIKE 'broker.%' ORDER BY seq",
				),
			)
			.map((row) => [row.action, row.actor_id, JSON.parse(row.refs)]);
	/** One approved request as the outbox stores it, and the plugin's one request for it. */
	const approve = () => {
		const { url, contentType, bytes } = APPROVED[profile];
		const headers = [["content-type", contentType]] as const;
		const body = Buffer.from(bytes);
		const [outboxId, ref] = [newId(), newId()];
		stored.set(ref, body);
		const sendTicket = store.write((tx) =>
			storage.insertInTransaction(tx, {
				accountId,
				credentialReference: credential,
				credentialGeneration: 1,
				credentialKind: kind,
				epoch: 1,
				contentHash: sha256Hex("DYTEST snapshot"),
				flagsHash: sha256Hex("DYTEST flags"),
				notBefore: null,
				deliverBy: Date.now() + 120_000,
				outboxId,
				instanceId,
				method: "POST",
				url,
				contentType,
				headers,
				body,
				approvedHeadersSha256: headersSha256(headers),
				approvedBodySha256: sha256Hex(body),
			}),
		);
		const request = { method: "POST", url, headers, body: { ref }, sendTicket } as const;
		return { request, bytes, state: () => tickets.getAttempt(outboxId)?.state };
	};
	cleanups.push(async () => {
		for (const socket of sockets) socket.destroy();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		const audited = store.read((db) => db.all("SELECT * FROM main.audit_events"));
		storage.destroy();
		tickets.destroy();
		store.close();
		audit.destroy();
		key.destroy();
		rmSync(dir, { recursive: true, force: true });
		// Whatever a test did: no credential in a reply, an error, a notification or the audit trail.
		const visible = [JSON.stringify(audited), JSON.stringify(f.notes), ...outcomes].join("\n");
		for (const shown of [token, appToken])
			for (const form of [shown, base64(shown)]) expect(visible).not.toContain(form);
	});
	const revoke = (): void =>
		store.write((tx) => vault.invalidateInTransaction(tx, credential, owner, "revoke"));
	const facts = { accountId, instanceId, instances, token, appToken, credential, owner };
	const tools = { vault, value, run, denials, approve, revoke, seen, bodies, sockets };
	return Object.assign(f, { ...facts, ...tools });
}

/** An in-memory stand-in for the account's encrypted blob store. */
function blobStore(committed = (): void => undefined) {
	const events: string[] = [];
	/** What the store heard with each commit about the mail that it holds. */
	const heard: unknown[] = [];
	const blobWriter = () => {
		const parts: Buffer[] = [];
		return {
			write: async (bytes: Uint8Array) => void parts.push(Buffer.from(bytes)),
			commit: async (_signal: AbortSignal, message?: unknown) => {
				events.push(`saved ${Buffer.concat(parts).toString()}`);
				heard.push(message);
				committed();
				return { ref: REF };
			},
			abort: async () => void events.push("discarded"),
		};
	};
	return { events, heard, blobWriter };
}

const breakOff = (sent: string) => (request: IncomingMessage, response: ServerResponse) => {
	response.setHeader("content-length", "100");
	response.write(sent);
	setTimeout(() => request.socket.destroy(), 30);
};

describe("host/fetch for channel plugins", () => {
	it("reads with the account's credential and gives the plugin only the reply", async () => {
		const f = await fixture();
		f.reply = (_request, response) => {
			response.setHeader("content-type", "application/json");
			response.setHeader("etag", '"DYTEST"');
			response.setHeader("set-cookie", "DYTEST=1");
			response.end('{"messages":[]}');
		};
		const result = await f.run({
			url: `${MESSAGES}?maxResults=1`,
			headers: [
				["Accept", "application/json"],
				["Authorization", "Bearer DYTEST-from-plugin"],
				["If-None-Match", '"DYTEST"'],
			],
		});
		expect(result).toEqual({
			status: 200,
			headers: [
				["content-type", "application/json"],
				["etag", '"DYTEST"'],
				["content-length", "15"],
			],
			body: { base64: base64('{"messages":[]}') },
		});
		const headers = {
			accept: "application/json",
			"accept-encoding": "identity",
			authorization: `Bearer ${f.token}`,
			connection: "keep-alive",
			host: "gmail.googleapis.com",
		};
		const url = "/gmail/v1/users/me/messages?maxResults=1";
		expect(f.seen).toEqual([{ method: "GET", url, headers }]);
		expect(f.denials()).toEqual([]);
	});

	it("opens Slack's socket with the app token and reads with the account's token", async () => {
		const f = await fixture("slack-v1");
		const form = inline("application/x-www-form-urlencoded", "pretty=1");
		const open = { method: "POST", url: `${SLACK}/apps.connections.open` } as const;
		await f.run({ url: `${SLACK}/conversations.history?channel=C1` });
		await f.run({ method: "POST", url: `${SLACK}/auth.test`, ...form });
		await f.run(open);
		const used = f.seen.map(({ headers }) => headers.authorization);
		expect(used).toEqual([f.token, f.token, f.appToken].map((token) => `Bearer ${token}`));
		expect(f.bodies).toEqual(["", "pretty=1", ""]);
		f.rebind({ appCredential: undefined });
		expect(await f.run(open)).toBe("DENIED");
	});

	it("refuses a foreign host, another kind of plugin and an unbound instance", async () => {
		const f = await fixture();
		const { accountId: account, instanceId: instance } = f;
		expect(await f.run({ url: "https://dytest.example/gmail/v1/users/me/messages" })).toBe(
			"DENIED",
		);
		const { request, state } = f.approve();
		f.kind = "ai-provider";
		expect(await f.run({})).toBe("DENIED");
		f.kind = "channel";
		f.binding = undefined;
		expect(await f.run(request)).toBe("DENIED");
		expect(state()).toBe("NEEDS_REAPPROVAL");
		expect(f.lookups).toBe(0);
		expect(f.denials()).toEqual([
			["broker.denied.off_profile", instance, { account, instance }],
			["broker.denied.off_profile", instance, { instance }],
			["broker.denied.off_profile", instance, { instance }],
		]);
		expect(f.misuse).toEqual([]);
	});

	it("records and counts what the channel refuses, but not what it only can't do now", async () => {
		let code: HostErrorCode = "TOO_LARGE";
		const admitRead = vi.fn(() => {
			throw new PluginHostRefusal(code);
		});
		const f = await fixture("gmail-v1", { admitRead });
		const { accountId: account, instanceId: instance } = f;
		expect(await f.run({})).toBe("TOO_LARGE");
		expect(f.denials()).toEqual([]);
		code = "DENIED";
		expect(await f.run({})).toBe("DENIED");
		expect(f.denials()).toEqual([
			["broker.denied.channel_refused", instance, { account, instance }],
		]);
		for (let asked = 1; asked <= 100; asked++) await f.run({});
		expect(f.misuse).toEqual([instance]);
		expect(f.lookups).toBe(0);
		// The channel only hears of requests that the rules allow.
		admitRead.mockClear();
		expect(await f.run({ url: "https://dytest.example/gmail/v1/users/me/messages" })).toBe(
			"DENIED",
		);
		expect(admitRead).not.toHaveBeenCalled();
	});

	it.each(["resolve", "dial"] as const)(
		"sends no byte with a credential revoked at the %s step",
		async (step) => {
			const f = await fixture();
			f[step] = () => Promise.resolve(f.revoke());
			expect(await f.run({})).toBe("DENIED");
			await expect.poll(() => f.sockets.size).toBe(0);
			expect(f.bytes).toBe(0);
		},
	);

	it("uses no credential that belongs to another account", async () => {
		const f = await fixture();
		f.rebind({ accountId: newId(), refresh: async () => f.value(secret()) });
		expect(await f.run({})).toBe("DENIED");
		expect(f.connections).toBe(0);
	});

	it.each(["revoked", "unbound"] as const)(
		"gives out no reply once the account is %s during the call",
		async (change) => {
			const f = await fixture();
			f.reply = (_request, response) => {
				if (change === "revoked") f.revoke();
				else f.binding = undefined;
				response.end('{"messages":[]}');
			};
			expect(await f.run({})).toBe("DENIED");
			expect(f.seen).toHaveLength(1);
		},
	);

	it("gives out no reply whose credential was revoked just as the call ended", async () => {
		const f = await fixture();
		const lend = f.vault.withCredential.bind(f.vault);
		vi.spyOn(f.vault, "withCredential").mockImplementation((reference, owner, request, use) =>
			lend(reference, owner, request, async (value, lease) => {
				await use(value, lease);
				f.revoke();
			}),
		);
		expect(await f.run({})).toBe("DENIED");
		expect(f.seen).toHaveLength(1);
	});

	it("stops an organize request whose account turned read-only before the first byte", async () => {
		const f = await fixture();
		const change = inline("application/json", '{"removeLabelIds":["UNREAD"]}');
		const organize = { method: "POST", url: `${MESSAGES}/m1/modify`, ...change } as const;
		expect(text(await f.run(organize))).toBe("{}");
		expect(f.bodies).toEqual(['{"removeLabelIds":["UNREAD"]}']);
		f.bytes = 0;
		f.dial = () => f.rebind({ accountMode: "read_only" });
		expect(await f.run(organize)).toBe("DENIED");
		expect(f.bytes).toBe(0);
	});

	it("passes the label changes of the Gmail plugin on as they are", async () => {
		const f = await fixture();
		const ids = Array.from({ length: 1_000 }, (_, index) => `18c2f0a1b2c3${4_096 + index}`);
		const changes = [
			[`${MESSAGES}/m1/modify`, '{"addLabelIds":[],"removeLabelIds":["INBOX"]}'],
			[`${MESSAGES}/m1/modify`, '{ "addLabelIds": ["Label_1", "Label_2"] }'],
			[MODIFY_THREAD, '{"removeLabelIds":["UNREAD"]}'],
			[`${MESSAGES}/batchModify`, JSON.stringify({ ids, addLabelIds: ["UNREAD"] })],
		] as const;
		for (const [url, body] of changes) {
			const change = { method: "POST", url, ...inline("application/json", body) } as const;
			expect(await f.run(change)).toMatchObject({ status: 200 });
		}
		expect(f.bodies).toEqual(changes.map(([, body]) => body));
		expect(f.denials()).toEqual([]);
	});

	it("denies any other label change before it looks Gmail up, and records only who asked", async () => {
		const f = await fixture();
		const { accountId: account, instanceId: instance } = f;
		const url = `${MESSAGES}/m1/modify`;
		const json = (body: string) => ({ url, ...inline("application/json", body) });
		const archive = json('{"removeLabelIds":["INBOX"]}');
		const asked = [
			["label_change", json('{"addLabelIds":["TRASH"]}')],
			["label_change", { ...json('{"addLabelIds":["SPAM"]}'), url: MODIFY_THREAD }],
			["label_change", { ...archive, url: `${MESSAGES}/batchModify` }],
			["label_change", { ...archive, url: `${url}?alt=json` }],
			["label_change", json('{"removeLabelIds":["SPAM"],"removeLabelIds":["INBOX"]}')],
			["label_change", json('{"removeLabelIds":["INBOX"]')],
			["label_change", json('["INBOX"]')],
			["label_change", { ...archive, ...inline("text/plain", '{"removeLabelIds":["INBOX"]}') }],
			["label_change", { ...archive, headers: [] }],
			["label_change", { url, headers: archive.headers }],
			["system_parameter", json('{"$alt":"json","addLabelIds":["TRASH"]}')],
			["query_credential", json('{"key":"DYTEST","removeLabelIds":["INBOX"]}')],
		] as const;
		for (const [, change] of asked)
			expect(await f.run({ method: "POST", ...change })).toBe("DENIED");
		expect(f.lookups).toBe(0);
		expect(f.denials()).toEqual(
			asked.map(([code]) => [`broker.denied.${code}`, instance, { account, instance }]),
		);
		expect(f.misuse).toEqual([]);
	});

	it("calls no label change refused once it has left, whatever happens to its answer", async () => {
		const f = await fixture();
		const change = inline("application/json", '{"removeLabelIds":["INBOX"]}');
		const archive = { method: "POST", url: `${MESSAGES}/m1/modify`, ...change } as const;
		const answers: ((response: ServerResponse) => unknown)[] = [
			(response) => response.writeHead(302, { location: `${MESSAGES}/m1` }).end("{}"),
			(response) => response.writeHead(200, { "content-encoding": "gzip" }).end("{}"),
			(response) => response.setHeader("etag", `"${f.token}"`).end("{}"),
			(response) => response.end(f.token),
			(response) => response.end(randomBytes(MAX_INLINE_BYTES + 1)),
			(response) => {
				f.rebind({ accountMode: "read_only" });
				response.end("{}");
			},
			(response) => {
				f.revoke();
				response.end("{}");
			},
		];
		for (const answer of answers) {
			f.rebind({});
			f.reply = (_request, response) => answer(response);
			expect(await f.run(archive)).toBe("TIMEOUT");
		}
		// Its credential is gone by now, so this one never leaves.
		expect(await f.run(archive)).toBe("DENIED");
		expect(f.bodies).toEqual(answers.map(() => '{"removeLabelIds":["INBOX"]}'));
	});

	it.each(["gmail-v1", "slack-v1"] as const)(
		"refuses a send without a ticket on %s and reports the plugin",
		async (profile) => {
			const f = await fixture(profile);
			const { accountId: account, instanceId: instance } = f;
			const { sendTicket: _approved, ...request } = f.approve().request;
			expect(await f.run(request)).toBe("DENIED");
			expect(f.lookups).toBe(0);
			expect(f.denials()).toEqual([
				["broker.denied.ticket_missing", instance, { account, instance }],
			]);
			expect(f.misuse).toEqual([instance]);
		},
	);

	it("refuses a ticket for other bytes, and burns it for the right ones", async () => {
		const f = await fixture("slack-v1");
		const { request, state } = f.approve();
		const altered = inline("application/json", '{"channel":"C1","text":"DYTEST altered"}');
		expect(await f.run({ ...request, ...altered })).toBe("DENIED");
		expect(await f.run(request)).toBe("DENIED");
		expect(f.lookups).toBe(0);
		expect(f.denials().map(([action]) => action)).toEqual([
			"broker.denied.ticket_body_mismatch",
			"broker.denied.ticket_unknown",
		]);
		expect(state()).toBe("NEEDS_REAPPROVAL");
	});

	it.each([
		["with a body that can't be read", { body: { ref: REF } }],
		["with a reply to be saved", { saveAs: "blob" }],
	] as const)("uses up the ticket of a send %s", async (_what, change) => {
		const f = await fixture("slack-v1");
		const { request, state } = f.approve();
		expect(await f.run({ ...request, ...change })).toBe("DENIED");
		expect(state()).toBe("NEEDS_REAPPROVAL");
		expect(f.denials().map(([action]) => action)).toEqual(["broker.denied.ticket_invalid"]);
		expect([f.lookups, f.misuse]).toEqual([0, []]);
	});

	it.each([
		["turned read-only", "account_read_only", { accountMode: "read_only" }],
		["was unbound", "off_profile", undefined],
	] as const)("ends a send whose account %s while its body was read", async (_what, code, now) => {
		const f = await fixture("slack-v1");
		f.read = async () => f.rebind(now);
		const { request, state } = f.approve();
		expect(await f.run(request)).toBe("DENIED");
		expect(f.denials().map(([action]) => action)).toEqual([`broker.denied.${code}`]);
		expect([state(), f.lookups]).toEqual(["FAILED", 0]);
	});

	it.each(
		(["gmail-v1", "slack-v1"] as const).flatMap((profile) => [
			[profile, "turned read-only", "resolve", { accountMode: "read_only" }] as const,
			[profile, "turned read-only", "dial", { accountMode: "read_only" }] as const,
			[profile, "was unbound", "resolve", undefined] as const,
			[profile, "was unbound", "dial", undefined] as const,
		]),
	)("sends nothing on %s once the account %s at the %s step", async (profile, _what, step, now) => {
		const f = await fixture(profile);
		const { request, state } = f.approve();
		f[step] = async () => f.rebind(now);
		expect(await f.run(request)).toBe("DENIED");
		expect(state()).toBe("FAILED");
		await expect.poll(() => f.sockets.size).toBe(0);
		expect([f.connections, f.bytes, f.seen]).toEqual([1, 0, []]);
	});

	it("keeps the ticket of a send while every place for one is taken", async () => {
		const f = await fixture("slack-v1");
		const { promise: found, resolve: find } = Promise.withResolvers<void>();
		f.resolve = () => found;
		const approve = () => {
			const { request, bytes, state } = f.approve();
			const inlined = { ...request, ...inline("application/json", bytes) };
			return { state, ask: () => f.run(inlined) };
		};
		const running = Array.from({ length: HOST_MAX_ACTIVE_REQUESTS }, () => approve().ask());
		await expect.poll(() => f.lookups).toBe(HOST_MAX_ACTIVE_REQUESTS);
		const next = approve();
		expect(await next.ask()).toBe("TOO_LARGE");
		f.rebind({ accountMode: "read_only" });
		expect(await next.ask()).toBe("TOO_LARGE");
		expect([next.state(), f.denials()]).toEqual(["ISSUED", []]);
		f.rebind({});
		find();
		await Promise.all(running);
		await expect.poll(next.ask).toMatchObject({ status: 200 });
	});

	it("records an instance's first denials, then one an hour, and reports a flood once", async () => {
		let now = 5_000;
		const f = await fixture("slack-v1", { clock: { ...systemClock, monotonicMs: () => now } });
		const { instanceId, instances } = f;
		const deny = async (times: number, method: string, caller = instanceId) => {
			for (let asked = 0; asked < times; asked++)
				expect(await f.run({ method: "POST", url: `${SLACK}/${method}` }, undefined, caller)).toBe(
					"DENIED",
				);
		};
		const recorded = () =>
			f.denials().map(([action, actor]) => [action.split(".").at(-1), instances.indexOf(actor)]);
		const first = [
			...Array.from({ length: 20 }, () => ["slack_scheduling", 0]),
			["more_unrecorded", 0],
		];
		await deny(100, "chat.scheduleMessage");
		expect([recorded(), f.misuse]).toEqual([first, []]);
		await deny(100, "chat.scheduleMessage");
		first.push(["more_than_100", 0]);
		expect([recorded(), f.misuse]).toEqual([first, [instanceId]]);
		await deny(1, "chat.scheduleMessage", instances[1]);
		await deny(2, "auth.revoke");
		now += HOUR;
		await deny(2, "chat.scheduleMessage");
		expect(recorded()).toEqual([
			...first,
			["slack_scheduling", 1],
			["hub_only", 0],
			["more_unrecorded", 0],
		]);
		expect(f.misuse).toEqual([instanceId]);
	});

	it("reads one send body at a time, and only while its request lasts", async () => {
		const f = await fixture("slack-v1");
		const { request, bytes, state } = f.approve();
		const reads: AbortSignal[] = [];
		f.read = (signal) => {
			reads.push(signal);
			return new Promise((_resolve, reject) => addAbortListener(signal, () => reject(signal)));
		};
		const ended = new AbortController();
		const both = [f.run(request, ended.signal), f.run(request, ended.signal)];
		ended.abort();
		expect(await Promise.all(both)).toEqual(["TIMEOUT", "TOO_LARGE"]);
		expect([reads.length, state()]).toEqual([1, "ISSUED"]);
		f.read = async () => undefined;
		expect(await f.run(request)).toMatchObject({ status: 200 });
		expect(f.bodies).toEqual([bytes]);
	});

	it("lets only one of two callers at once use a ticket", async () => {
		const f = await fixture("slack-v1");
		const { request, bytes } = f.approve();
		const inlined = { ...request, ...inline("application/json", bytes) };
		const outcomes = await Promise.all([f.run(inlined), f.run(request)]);
		expect(outcomes).toEqual([expect.objectContaining({ status: 200 }), "DENIED"]);
		expect(f.bodies).toEqual([bytes]);
	});

	it.each([
		["gmail-v1", "SENT"],
		["slack-v1", "UNKNOWN"],
	] as const)("sends exactly the approved bytes once on %s", async (profile, outcome) => {
		const f = await fixture(profile);
		const { request, bytes, state } = f.approve();
		const reply = {
			id: "DYTEST-message",
			threadId: "DYTEST-thread",
			labelIds: ["SENT"],
			internalDate: "1800000000000",
			sizeEstimate: 21,
			payload: { headers: [{ name: "Message-ID", value: "<DYTEST@example.test>" }] },
		};
		f.reply = (_request, response) => response.end(JSON.stringify(reply));
		expect(text(await f.run(request))).toBe(JSON.stringify(reply));
		expect(state()).toBe(outcome);
		expect(f.seen[0]).toMatchObject({
			method: "POST",
			headers: { authorization: `Bearer ${f.token}` },
		});
		expect(f.bodies.filter((body) => body !== "")).toEqual([bytes]);
		const requests = f.seen.length;
		expect(await f.run(request)).toBe("DENIED");
		expect(f.seen).toHaveLength(requests);
	});

	it.each([
		["before a byte left", "DENIED", "FAILED"],
		["after the provider got it", "TIMEOUT", "UNKNOWN"],
	] as const)("doesn't repeat a send that broke off %s", async (_when, code, outcome) => {
		const f = await fixture("slack-v1");
		const { request, state } = f.approve();
		if (outcome === "FAILED") f.resolve = async () => f.revoke();
		else f.reply = (sent) => sent.socket.destroy();
		expect(await f.run(request)).toBe(code);
		expect(state()).toBe(outcome);
		const { connections } = f;
		expect(await f.run(request)).toBe("DENIED");
		expect(f.connections).toBe(connections);
	});

	it("refuses a reply over 64 KiB unless the plugin asked for a stream", async () => {
		const f = await fixture();
		const large = randomBytes(MAX_INLINE_BYTES + 1);
		// It never ends, so only the limit can stop it.
		f.reply = (_request, response) => response.write(large);
		expect(await f.run({})).toBe("TOO_LARGE");
		f.reply = (_request, response) => response.end(large);
		const { streamId } = (await f.run({ stream: true })) as HostFetchResult;
		await expect.poll(() => f.notes.length).toBe(2);
		const chunks = f.notes.flatMap((note) =>
			note.method === "host/stream.chunk" ? [note.params] : [],
		);
		expect(chunks).toMatchObject([
			{ streamId, sequence: 0, done: false },
			{ streamId, sequence: 1, done: true },
		]);
		const received = chunks.map((chunk) => Buffer.from(chunk.base64, "base64url"));
		expect(Buffer.concat(received).equals(large)).toBe(true);
	});

	it("does nothing for a request that already ended, and keeps its ticket", async () => {
		const f = await fixture("slack-v1");
		const { request, state } = f.approve();
		const ended = new AbortController();
		f.read = async () => ended.abort();
		expect(await f.run(request, ended.signal)).toBe("TIMEOUT");
		expect(await f.run({}, ended.signal)).toBe("TIMEOUT");
		expect(f.lookups).toBe(0);
		expect(state()).toBe("ISSUED");
	});

	it.each([
		["resolve", "TIMEOUT", 0],
		["reply", "DENIED", 1],
	] as const)("stops a request that ends at the %s step", async (step, code, connections) => {
		const f = await fixture();
		const ended = new AbortController();
		f[step] = async () => ended.abort();
		expect(await f.run({}, ended.signal)).toBe(code);
		await expect.poll(() => f.sockets.size).toBe(0);
		expect(f.connections).toBe(connections);
	});

	it.each(["body", "header"] as const)(
		"refuses a reply that repeats the credential in its %s",
		async (place) => {
			const f = await fixture();
			f.reply = (_request, response) => {
				if (place === "header") return response.setHeader("etag", `"${f.token}"`).end("{}");
				response.write(`{"seen":"${f.token.slice(0, 12)}`);
				return setTimeout(() => response.end(`${f.token.slice(12)}"}`), 30);
			};
			expect(await f.run({})).toBe("DENIED");
		},
	);

	it.each([
		["a redirect", 302, { location: `${MESSAGES}/m1` }, "DENIED"],
		["a compressed reply", 200, { "content-encoding": "gzip" }, "UNSUPPORTED"],
	] as const)("refuses %s", async (_what, status, headers, code) => {
		const f = await fixture();
		f.reply = (_request, response) => response.writeHead(status, headers).end("{}");
		expect(await f.run({})).toBe(code);
		expect(f.seen).toHaveLength(1);
	});

	it("takes no local address for a provider, even where the hub may use local servers", async () => {
		const networkPolicy = { deniedAddresses: [], deniedPorts: [], allowLocal: true };
		const f = await fixture("gmail-v1", { networkPolicy });
		f.address = "192.168.1.20";
		expect(await f.run({})).toBe("TIMEOUT");
		expect(f.connections).toBe(0);
	});

	it("answers TIMEOUT, which a plugin may retry, when the provider can't be reached", async () => {
		const f = await fixture();
		f.reply = (request) => request.socket.destroy();
		expect(await f.run({})).toBe("TIMEOUT");
		f.reply = breakOff("DYTEST part");
		expect(await f.run({})).toBe("TIMEOUT");
		f.resolve = () => Promise.reject(new Error("DYTEST offline"));
		expect(await f.run({})).toBe("TIMEOUT");
		expect(f.denials()).toEqual([]);
	});

	it("saves a raw message or a whole reply and hands out only its reference", async () => {
		const { events, blobWriter } = blobStore();
		const f = await fixture("gmail-v1", { blobWriter });
		f.reply = (_request, response) => response.end(`{"id":"m1","raw":"${base64("DYTEST mail")}"}`);
		expect(await f.run({ saveAs: RAW })).toMatchObject({ status: 200, body: { ref: REF } });
		f.reply = (_request, response) => response.end("DYTEST whole reply");
		expect(await f.run({ saveAs: "blob" })).toMatchObject({ status: 200, body: { ref: REF } });
		f.reply = (_request, response) => response.writeHead(404).end('{"error":"DYTEST"}');
		const missing = await f.run({ saveAs: RAW });
		expect(missing).toMatchObject({ status: 404 });
		expect(text(missing)).toBe('{"error":"DYTEST"}');
		expect(events).toEqual(["saved DYTEST mail", "saved DYTEST whole reply"]);
	});

	it("tells the store how Gmail files the very mail that was asked for, and nothing else", async () => {
		const { heard, blobWriter } = blobStore();
		const f = await fixture("gmail-v1", { blobWriter });
		const message = { id: "m1", labelIds: ["SENT", "INBOX"] };
		f.reply = (_request, response) =>
			response.end(JSON.stringify({ ...message, raw: base64("DYTEST mail") }));
		const asked = async (url: string, saveAs: HostFetchParams["saveAs"] = RAW) => {
			expect(await f.run({ url, saveAs })).toMatchObject({ status: 200, body: { ref: REF } });
			return heard.pop();
		};
		expect(await asked(`${MESSAGES}/m1?format=raw`)).toEqual(message);
		expect(await asked(`${MESSAGES}/m2?format=raw`)).toBeUndefined();
		expect(await asked(MESSAGES)).toBeUndefined();
		expect(await asked(`${MESSAGES}/m1/attachments/m1`)).toBeUndefined();
		expect(await asked(`${MESSAGES.replace("/me/", "/m1/")}/m1`)).toBeUndefined();
		expect(await asked(`${MESSAGES}/m1`, "blob")).toBeUndefined();
	});

	it("discards what it saved of a reply that breaks off or isn't the promised document", async () => {
		const { events, blobWriter } = blobStore();
		const f = await fixture("gmail-v1", { blobWriter });
		f.reply = breakOff(`{"raw":"${base64("DYTEST part")}`);
		expect(await f.run({ saveAs: RAW })).toBe("TIMEOUT");
		expect(await f.run({ saveAs: "blob" })).toBe("TIMEOUT");
		f.reply = (_request, response) => response.end('{"raw":7}');
		expect(await f.run({ saveAs: RAW })).toBe("BAD_REQUEST");
		expect(events).toEqual(["discarded", "discarded", "discarded"]);
		const unsaved = await fixture();
		expect(await unsaved.run({ saveAs: RAW })).toBe("UNSUPPORTED");
		expect(unsaved.lookups).toBe(0);
	});

	it("discards a saved reply whose request ended during the commit", async () => {
		const ended = new AbortController();
		const { events, blobWriter } = blobStore(() => ended.abort());
		const f = await fixture("gmail-v1", { blobWriter });
		expect(await f.run({ saveAs: "blob" }, ended.signal)).toBe("DENIED");
		await expect.poll(() => events).toEqual(["saved {}", "discarded"]);
	});

	it.each([
		["application/json", '{"channel":"C1","Token":"DYTEST"}', "query_credential"],
		["application/x-www-form-urlencoded", "tok%65n=DYTEST", "query_credential"],
		["application/json", '{"$callback":"DYTEST"}', "system_parameter"],
		["application/json; charset=utf-16", '{"channel":"C1"}', undefined],
		["application/json", '["token"]', undefined],
	])("refuses the %s body %s", async (type, body, denial) => {
		const f = await fixture("slack-v1");
		const refused = { method: "POST", url: `${SLACK}/auth.test`, ...inline(type, body) } as const;
		expect(await f.run(refused)).toBe(denial ? "DENIED" : "BAD_REQUEST");
		expect(f.lookups).toBe(0);
		const audited = f.denials().map(([action]) => action);
		expect(audited).toEqual(denial ? [`broker.denied.${denial}`] : []);
	});

	it("reads with the refreshed credential when the old one is about to expire", async () => {
		const f = await fixture("gmail-v1", { expiresIn: 20_000 });
		const fresh = secret();
		f.rebind({ refresh: async () => f.value(fresh) });
		expect(text(await f.run({}))).toBe("{}");
		expect(f.seen[0]?.headers.authorization).toBe(`Bearer ${fresh}`);
	});

	it.each([
		["temporary", "TIMEOUT"],
		["invalid_grant", "DENIED"],
	] as const)("sends nothing when the refresh fails as %s", async (failure, code) => {
		const f = await fixture("gmail-v1", { expiresIn: -1_000 });
		f.rebind({ refresh: () => Promise.reject(new CredentialRefreshError(failure)) });
		expect(await f.run({})).toBe(code);
		expect(f.connections).toBe(0);
	});

	it("answers TIMEOUT when only the time of its credential ran out during the call", async () => {
		const f = await fixture();
		const refresh = () => Promise.reject(new CredentialRefreshError("temporary"));
		const other = { requestClass: "read", refresh } as const;
		const { promise: clockRight, resolve } = Promise.withResolvers<void>();
		f.reply = async (_request, response) => {
			const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2 * HOUR);
			const late = f.vault.withCredential(f.credential, f.owner, other, () => undefined);
			await expect(late).rejects.toThrow("Credential unavailable");
			now.mockRestore();
			resolve();
			response.end("DYTEST late reply");
		};
		expect(await f.run({})).toBe("TIMEOUT");
		await clockRight;
		expect(f.seen).toHaveLength(1);
		f.reply = (_request, response) => response.end("DYTEST reply");
		expect(text(await f.run({}))).toBe("DYTEST reply");
		expect(f.denials()).toEqual([]);
	});

	it("doesn't refresh a credential that a waiting ticket still needs", async () => {
		const f = await fixture("slack-v1", { expiresIn: 200_000 });
		f.rebind({ refresh: async () => f.value(secret()) });
		const { request } = f.approve();
		expect(await f.run({})).toMatchObject({ status: 200 });
		expect(await f.run(request)).toMatchObject({ status: 200 });
	});

	it("holds one full stream for a plugin at most, over all its open requests", async () => {
		const f = await fixture();
		const half = Buffer.alloc(HOST_MAX_STREAM_BYTES / 2, "A");
		const ask = (caller?: string) => f.run({ stream: true }, undefined, caller);
		f.reply = breakOff("DYTEST part");
		expect(await ask()).toBe("TIMEOUT");
		f.reply = (_request, response) => response.end(half);
		const { promise: taken, resolve: take } = Promise.withResolvers<void>();
		f.write = () => taken;
		expect([await ask(), await ask()]).toMatchObject([{ status: 200 }, { status: 200 }]);
		expect(await ask()).toBe("TOO_LARGE");
		expect(await ask(f.instances[1])).toMatchObject({ status: 200 });
		take();
		const ends = () => f.notes.filter(({ params }) => "done" in params && params.done);
		await expect.poll(ends).toHaveLength(3);
		f.notes.length = 0;
		expect(await ask()).toMatchObject({ status: 200 });
	});

	it("keeps a complete reply when another request refreshed the credential meanwhile", async () => {
		const f = await fixture("gmail-v1", { expiresIn: HOUR / 6 });
		const refresh = async () => f.value(secret());
		const other = { requestClass: "read", refresh, refreshAheadMs: HOUR / 3 } as const;
		f.reply = async (_request, response) => {
			await f.vault.withCredential(f.credential, f.owner, other, () => undefined);
			response.end("DYTEST reply");
		};
		expect(text(await f.run({}))).toBe("DYTEST reply");
	});
});
