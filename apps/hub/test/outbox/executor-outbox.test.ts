import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import type { CredentialRefresh } from "../../src/credentials/vault.ts";
import type { SendAttemptState } from "../../src/outbox/ticket-storage.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import type { ApprovedItem } from "./claim-fixture.ts";
import type { Channel, PortFixture } from "./claim-port-fixture.ts";

requireLoopbackNetworkGuard();
const { itemRow, setWall } = await import("./claim-fixture.ts");
const { approved, attemptOf, credential, portFixture, renewToken, requestFor } = await import(
	"./claim-port-fixture.ts"
);
const { loopbackTo } = await import("./executor-fixture.ts");
const { createTlsFixture } = await import("../plugins/broker/tls-fixture.ts");
const { nativeBinding } = await import("../store/helpers.ts");
const { CredentialRefreshError } = await import("../../src/credentials/vault.ts");
const { createNativeSender, createSendExecutor } = await import("../../src/outbox/executor.ts");
const { createNativeCredentialRefresh } = await import("../../src/outbox/executor-credentials.ts");
const { createNativeHttpSendTransport } = await import("../../src/outbox/http-send.ts");
const { PACING_MS } = await import("../../src/outbox/scheduler-rules.ts");
const { settleNativeOutboxAttempt, settleNativeOutboxSends } = await import(
	"../../src/outbox/settle.ts"
);
const { SendTicketLedger } = await import("../../src/outbox/tickets.ts");
const { withNetworkTestHooks } = await import("../../src/plugins/broker/network/test-context.ts");
const { openEncrypted } = await import("../../src/store/open.ts");

const { signal } = new AbortController(),
	fenced = { kind: "refused", reason: "fenced" },
	cleanup: (() => unknown)[] = [];
let tls: Awaited<ReturnType<typeof createTlsFixture>>;
beforeAll(async () => {
	tls = await createTlsFixture(["gmail.googleapis.com", "slack.com"]);
});
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});
afterAll(() => void tls?.key.fill(0));

/** A provider on this machine, reached through the transport's real TLS. */
async function provide(answer: (request: IncomingMessage, response: ServerResponse) => unknown) {
	const requests: string[] = [],
		tokens: (string | undefined)[] = [],
		server = createServer({ key: tls.key, cert: tls.cert }, (request, response) => {
			request.on("error", () => undefined).resume();
			request.once("end", () => {
				requests.push(`${request.method} ${request.headers.host}`);
				tokens.push(request.headers.authorization);
				answer(request, response);
			});
		}).on("tlsClientError", () => undefined);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	cleanup.push(async () => {
		const closed = once(server, "close");
		server.close();
		server.closeAllConnections();
		await closed;
	});
	return { requests, tokens, hooks: loopbackTo(tls.ca, (server.address() as AddressInfo).port) };
}
const mail = (request: IncomingMessage, response: ServerResponse): unknown =>
	response.setHeader("content-type", "application/json").end(
		JSON.stringify({
			id: "DYTEST-message",
			...(request.method === "GET" && {
				threadId: "DYTEST-thread",
				internalDate: "1800000000000",
				labelIds: ["SENT"],
				sizeEstimate: 321,
				payload: { headers: [{ name: "Message-ID", value: "<DYTEST@example.test>" }] },
			}),
		}),
	);

/** Slack's answer to a message in the channel that the fixture's chats belong to. */
const posted = (_: IncomingMessage, response: ServerResponse): unknown =>
	response
		.setHeader("content-type", "application/json")
		.end(JSON.stringify({ ok: true, channel: "C0DYTEST01", ts: "1800000000.000100" }));

/** The hub's own services with one approved item that is due, and a second connection to its file. */
async function setup(
	channel: Channel,
	kind: ApprovedItem["kind"],
	answer: Parameters<typeof provide>[0],
) {
	const p = await portFixture(),
		{ f } = p,
		provider = await provide(answer);
	cleanup.push(() => p.close());
	const item = await approved(p, kind, channel),
		other = openEncrypted({ filename: f.native.filename, nativeBinding }, f.native.key),
		read = other.prepare(
			"SELECT (SELECT state FROM native_send_attempts WHERE outbox_id=outbox.id) AS attempt, state AS item FROM outbox WHERE id=?",
		);
	cleanup.push(() => other.close());
	return { p, item, provider, other, committed: () => read.get(item.id) };
}
type Setup = Awaited<ReturnType<typeof setup>>;

/** What a start of the hub builds to send its approved items, in that order. */
function start({ p, item, provider, committed }: Setup, email?: CredentialRefresh) {
	const { f, options } = p,
		{ store, vault, attempts } = options,
		ledger = new SendTicketLedger(store, f.native.audit, vault, f.native.key, f.clock),
		ended = settleNativeOutboxSends(f.target),
		transport = createNativeHttpSendTransport({
			ledger,
			vault,
			networkPolicy: { deniedAddresses: [], deniedPorts: [] },
			clock: f.clock,
		}),
		settled: unknown[] = [],
		native = createNativeSender({ ledger, attempts, transport }),
		executor = createSendExecutor({
			store,
			lifecycle: { beginClaim: () => ({ release: () => undefined }) },
			attempts,
			credentials: createNativeCredentialRefresh({
				store,
				vault,
				exchanges: email ? { email } : {},
			}),
			claims: p.port,
			settlement: {
				settle(attemptId, tx) {
					const before = committed(),
						{ state } = settleNativeOutboxAttempt(f.target, tx, attemptId),
						attempt = attempts.find(tx, "id", attemptId)?.state;
					settled.push({ before, within: { attempt, item: state } });
				},
			},
			senders: { email: native, chat: native },
			clock: f.clock,
		});
	cleanup.push(() => ledger.destroy(), transport.drain);
	return {
		ended,
		/** Each time the item followed its attempt: what was stored until then, and what the write stored. */
		settled,
		send() {
			setWall(f, f.time.wall + PACING_MS.email);
			const { accountId, channel: kind } = item.binding,
				due = { kind, pacingKey: accountId, claim: requestFor(p, item) };
			return withNetworkTestHooks(provider.hooks, () => executor.execute(due, signal));
		},
	};
}
const ended = (state: SendAttemptState, settled = true) => ({
	kind: "ended",
	settled,
	attempt: expect.objectContaining({ state }),
});
const draftOf = ({ f }: PortFixture, item: ApprovedItem) => {
	const { draft, lockId } = f.revisions.current(item.binding);
	return { state: draft.state, locked: lockId !== null };
};

it.each([
	["email", mail, ["POST gmail.googleapis.com", "GET gmail.googleapis.com"]],
	["chat", posted, ["POST slack.com"]],
] as const)(
	"claims an approved item, sends it once and ends it in the write that ended its attempt (%s)",
	async (channel, answer, requests) => {
		const s = await setup(channel, "at", answer),
			{ p, item, provider, committed } = s,
			hub = start(s);
		expect(committed()).toEqual({ attempt: null, item: "SCHEDULED" });
		await expect(hub.send()).resolves.toEqual(ended("SENT"));
		expect(hub.settled).toEqual([
			{
				before: { attempt: "SENDING", item: "SENDING" },
				within: { attempt: "SENT", item: "SENT" },
			},
		]);
		expect(committed()).toEqual({ attempt: "SENT", item: "SENT" });
		expect(draftOf(p, item)).toEqual({ state: "sent", locked: false });
		await expect(hub.send()).resolves.toEqual(fenced);
		expect(provider.requests).toEqual(requests);
		p.f.native.store.read((db) => p.f.native.audit.verify(db));
	},
);

it("sends an item whose token has run out as soon as the token can be refreshed", async () => {
	const s = await setup("email", "now", mail),
		{ p, item, provider, committed } = s,
		exchanges = [
			() => Promise.reject(new CredentialRefreshError("temporary")),
			async () => credential("email", "DYTEST-next"),
		],
		hub = start(s, async () => {
			const next = exchanges.shift();
			if (!next) throw new Error("DYTEST exchange");
			return next();
		});
	renewToken(p, item, -1_000);
	await expect(hub.send()).resolves.toEqual({ kind: "busy", retryInMs: 15_000 });
	expect(committed()).toEqual({ attempt: null, item: "APPROVED" });
	expect(provider.requests).toEqual([]);
	// The next exchange is due five seconds later.
	const now = performance.now.bind(performance),
		later = vi.spyOn(performance, "now").mockImplementation(() => now() + 5_000);
	cleanup.push(() => later.mockRestore());
	await expect(hub.send()).resolves.toEqual(ended("SENT"));
	expect(committed()).toEqual({ attempt: "SENT", item: "SENT" });
	expect(provider.requests).toEqual(["POST gmail.googleapis.com", "GET gmail.googleapis.com"]);
	expect(new Set(provider.tokens)).toEqual(new Set(["Bearer DYTEST-next"]));
	expect(exchanges).toEqual([]);
});

it.each(["email", "chat"] as const)(
	"ends an item UNKNOWN whose connection was cut, and never sends it again (%s)",
	async (channel) => {
		const s = await setup(channel, "now", (request) => request.socket.destroy()),
			{ p, item, provider, committed } = s,
			hub = start(s);
		await expect(hub.send()).resolves.toEqual(ended("UNKNOWN"));
		expect(hub.settled).toEqual([
			{
				before: { attempt: "SENDING", item: "SENDING" },
				within: { attempt: "UNKNOWN", item: "UNKNOWN" },
			},
		]);
		expect(committed()).toEqual({ attempt: "UNKNOWN", item: "UNKNOWN" });
		expect(draftOf(p, item)).toEqual({ state: "open", locked: true });
		await expect(hub.send()).resolves.toEqual(fenced);
		const next = start(s);
		expect(next.ended).toBe(0);
		await expect(next.send()).resolves.toEqual(fenced);
		expect(provider.requests).toHaveLength(1);
	},
);

it("keeps the outcome of an item that can't follow, and ends that item at the next start", async () => {
	const s = await setup("email", "now", mail),
		{ p, item, provider, other, committed } = s,
		hub = start(s);
	other.exec(
		"CREATE TRIGGER dytest_fault BEFORE UPDATE ON outbox WHEN NEW.state='SENT' BEGIN SELECT RAISE(ABORT,'DYTEST fault'); END",
	);
	await expect(hub.send()).resolves.toEqual(ended("SENT", false));
	expect(hub.settled).toEqual([]);
	expect(committed()).toEqual({ attempt: "SENT", item: "SENDING" });
	other.exec("DROP TRIGGER dytest_fault");
	const next = start(s);
	expect(next.ended).toBe(1);
	expect(committed()).toEqual({ attempt: "SENT", item: "SENT" });
	expect(draftOf(p, item)).toEqual({ state: "sent", locked: false });
	expect(attemptOf(p, item.id)?.state).toBe("SENT");
	expect(itemRow(p.f, item.id).state).toBe("SENT");
	await expect(next.send()).resolves.toEqual(fenced);
	expect(provider.requests).toHaveLength(2);
});
