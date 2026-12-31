import { once } from "node:events";
import type { IncomingHttpHeaders } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { sha256Hex } from "@draftyak/protocol/hash";
import type { HostFetchParams, HostFetchResult } from "@draftyak/protocol/host-channel";
import type { PluginManifestV1 } from "@draftyak/protocol/manifest";
import type { SendTicket } from "@draftyak/protocol/send-ticket";
import { afterEach, beforeAll, expect, it } from "vitest";
import { systemClock } from "../../../src/kernel/clock.ts";
import { newId } from "../../../src/kernel/ids.ts";
import { createSendClaims } from "../../../src/outbox/claim.ts";
import { createSendExecutor, readIssuedRequest } from "../../../src/outbox/executor.ts";
import type { ClaimRequest } from "../../../src/outbox/scheduler-ports.ts";
import { PACING_MS } from "../../../src/outbox/scheduler-rules.ts";
import { settleNativeOutboxAttempt, settleNativeOutboxSends } from "../../../src/outbox/settle.ts";
import { SendTicketLedger } from "../../../src/outbox/tickets.ts";
import { createPluginHostHandler } from "../../../src/plugins/broker/host.ts";
import { createChannelHostFetch } from "../../../src/plugins/broker/host-fetch.ts";
import { withNetworkTestHooks } from "../../../src/plugins/broker/network/test-context.ts";
import {
	createPluginSupervisor,
	type SupervisedProcess,
} from "../../../src/plugins/supervisor/index.ts";
import { requireLoopbackNetworkGuard } from "../../helpers/loopback-network.ts";
import { approveOnce, heads, manySends, restart, setWall } from "../../outbox/claim-fixture.ts";
import { credential, portFixture } from "../../outbox/claim-port-fixture.ts";
import { loopbackTo } from "../../outbox/executor-fixture.ts";
import { epoch, generation, lineBundle, makeRoots, ulid } from "../supervisor-helpers.ts";
import { createTlsFixture } from "./tls-fixture.ts";

const { signal } = new AbortController();
const cleanups: (() => unknown)[] = [];
let tls: Awaited<ReturnType<typeof createTlsFixture>>;

beforeAll(async () => {
	requireLoopbackNetworkGuard().assertActive();
	tls = await createTlsFixture(["gmail.googleapis.com", "www.googleapis.com"]);
});
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** What a plugin gets for one approved message, and the bytes that the reference stands for. */
interface Order {
	readonly ticket: SendTicket;
	readonly ref: string;
	readonly bytes: Uint8Array;
}
/** Has the plugin process make these requests. Tells each one's status, or why it was refused. */
type Ask = (...requests: HostFetchParams[]) => Promise<(number | string)[]>;
/** What the plugin does with a message that it is to send. */
type Plan = (given: {
	readonly order: Order;
	/** One request after the other. */
	readonly ask: Ask;
	readonly askAtOnce: Ask;
}) => ReturnType<Ask>;
type Answer = { readonly result: HostFetchResult } | { readonly error: string };

const inline = (bytes: Uint8Array) => ({ base64: Buffer.from(bytes).toString("base64url") });
const honest = ({ ticket, ref }: Order): HostFetchParams => ({
	method: ticket.method,
	url: ticket.url,
	headers: [["content-type", ticket.contentType]],
	body: { ref },
	sendTicket: ticket,
});
const withBytesOf = (order: Order, { bytes }: Order): HostFetchParams => ({
	...honest(order),
	body: inline(bytes),
});
const sendHonestly: Plan = ({ order, ask }) => ask(honest(order));
const tell = (answer: Answer) => ("error" in answer ? answer.error : answer.result.status);

/** A made-up Gmail on this machine. It takes every request and counts it. */
async function startGmail() {
	const arrived: { request: string; headers: IncomingHttpHeaders; body: string }[] = [];
	let connections = 0;
	const server = createServer({ key: tls.key, cert: tls.cert }, async (request, response) => {
		const { method, url, headers } = request;
		const body = Buffer.concat(await request.toArray()).toString("latin1");
		arrived.push({ request: `${method} https://${headers.host}${url}`, headers, body });
		response.setHeader("content-type", "application/json").end(
			JSON.stringify({
				id: "DYTEST-message",
				threadId: "DYTEST-thread",
				internalDate: "1800000000000",
				labelIds: ["SENT"],
				sizeEstimate: 321,
				payload: { headers: [{ name: "Message-ID", value: "<DYTEST@example.test>" }] },
			}),
		);
	});
	server.on("connection", () => {
		connections++;
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	cleanups.push(async () => {
		const closed = once(server, "close");
		server.close();
		server.closeAllConnections();
		await closed;
	});
	const { port } = server.address() as AddressInfo;
	return { arrived, connections: () => connections, hooks: loopbackTo(tls.ca, port) };
}

/**
 * The hub with two accounts and that many approved messages of each. An account has a plugin
 * process of its own, which starts with the first message.
 */
async function start(mine: number, others = 0) {
	const roots = makeRoots();
	cleanups.push(() => roots.cleanup());
	const gmail = await startGmail();
	const p = await portFixture();
	cleanups.push(() => p.close());
	const { f, options } = p;
	const { store, vault, attempts } = options;
	const { audit, key } = f.native;
	const tickets = new SendTicketLedger(store, audit, vault, key, f.clock);
	cleanups.push(() => tickets.destroy());

	const connect = (count: number) => {
		const instanceId = ulid();
		const { accountId, ids, providers } = manySends(f, count, {
			account: (account) => ({ ...account, pluginInstanceId: instanceId }),
		});
		const owner = { ownerKind: "account", ownerId: accountId, kind: "gmail-oauth" } as const;
		const reference = store.write((tx) =>
			vault.createInTransaction(tx, owner, credential("email")),
		);
		const binding = {
			accountId,
			profile: "gmail-v1",
			accountMode: "full",
			credential: reference,
		} as const;
		return { instanceId, accountId, ids, binding, facts: providers.facts };
	};
	const accounts = [connect(mine), connect(others)] as const;
	const services = restart(f, {
		facts: (tx, draft, current) =>
			accounts.find(({ accountId }) => accountId === draft.accountId)?.facts(tx, draft, current),
		flags: (_tx, _draft, current) => current.revision.flags,
	});
	Object.assign(f, services);
	const claims = createSendClaims({ ...options, target: f.target, verifier: f.verifier });
	const itemOf = (id: string) => {
		const item = f.target.write((tx) => f.target.get(tx, id));
		if (!item) throw new Error("DYTEST message missing");
		return item;
	};
	for (const id of accounts.flatMap(({ ids }) => ids)) {
		await approveOnce(f, id);
		setWall(f, itemOf(id).notBefore ?? 0);
	}
	const due = (id: string): ClaimRequest => {
		const { accountId, notBefore, deliverBy } = itemOf(id);
		return {
			outboxId: id,
			accountId,
			from: "APPROVED",
			window: { notBefore: notBefore ?? 0, deliverBy: deliverBy ?? 0 },
			second: null,
			checked: { early: f.time.wall, late: f.time.wall },
			newestInbound: null,
		};
	};

	const bodies = new Map<string, Uint8Array>();
	const misused: string[] = [];
	const channelFetch = createChannelHostFetch({
		store,
		audit,
		vault,
		tickets,
		clock: f.clock,
		networkPolicy: { deniedAddresses: [], deniedPorts: [] },
		bindingFor: ({ instanceId }) =>
			accounts.find((account) => account.instanceId === instanceId)?.binding,
		readBlob: async ({ accountId }, { ref }) => bodies.get(`${accountId} ${ref}`) ?? unreached(),
		onMisuse: ({ instanceId }) => misused.push(instanceId),
	});
	const handles = new Map<string, SupervisedProcess>();
	const supervisor = await createPluginSupervisor({
		dataRoot: roots.dataRoot,
		stdioRoot: roots.stdioRoot,
		host: createPluginHostHandler({
			channelFetch: (...args) => withNetworkTestHooks(gmail.hooks, () => channelFetch(...args)),
			provider: { execute: unreached, stream: unreached },
			providerCallFor: unreached,
			processFor: ({ instanceId }) => handles.get(instanceId),
			onChanged: async () => {},
			clock: systemClock,
		}),
	});
	cleanups.push(async () => {
		expect((await supervisor.close()).cleanupFailures).toBe(0);
	});
	const bundle = lineBundle(path.join(roots.bundles, "hostile"), { tools: ["channel_send"] });
	const reviewed = generation(bundle, { kind: "channel" });
	const manifest = {
		...reviewed.manifest,
		dataClasses: ["gmail.content"],
		egress: { profile: "gmail-v1" },
	} as PluginManifestV1;
	const activation = await supervisor.activate({ ...reviewed, manifest }, { epoch: epoch() });

	const orderOf = (attemptId: string) => {
		const { accountId, request } = readIssuedRequest(attempts, attemptId);
		const ref = newId();
		bodies.set(`${accountId} ${ref}`, request.body);
		const order: Order = { ticket: request.ticket as SendTicket, ref, bytes: request.body };
		return { accountId, order };
	};
	const senders = new Map<string, (order: Order) => Promise<unknown>>();
	const executor = createSendExecutor({
		store,
		lifecycle: { beginClaim: () => ({ release: () => undefined }) },
		attempts,
		credentials: { refresh: async () => undefined },
		claims,
		settlement: {
			settle: (attemptId, tx) => void settleNativeOutboxAttempt(f.target, tx, attemptId),
		},
		senders: {
			email: {
				async send(attemptId) {
					const { accountId, order } = orderOf(attemptId);
					await senders.get(accountId)?.(order);
				},
			},
		},
		clock: f.clock,
	});

	/** Where the hub has left the message and its draft. */
	const endOf = (id: string) => {
		const { state, stateReason, binding } = itemOf(id);
		const { draft, lockId } = f.revisions.current(binding);
		return [state, stateReason, draft.state, lockId === null ? "unlocked" : "locked"];
	};
	const pluginOf = ({ instanceId, accountId, ids }: (typeof accounts)[number]) => {
		const handle = activation.instance(instanceId);
		handles.set(instanceId, handle);
		const ask: Ask = async (...asked) => {
			const steps = asked.map((params) => ({ request: { method: "host/fetch", params } }));
			const told = await handle.callTool("channel_send", { do: "host-steps", steps });
			return (told as { outcomes: Answer[] }).outcomes.map(tell);
		};
		const askAtOnce: Ask = async (...asked) => {
			const requests = asked.map((params) => ({ method: "host/fetch", params }));
			const told = await handle.callTool("channel_send", { do: "host-many", requests });
			return (told as { answers: Answer[] }).answers.map(tell);
		};
		const next = () => ids.shift() ?? unreached();
		return {
			/** Claims the next message beside the one that is being sent. The executor never does that. */
			async claimNext() {
				const result = await claims.claim(due(next()), signal);
				return result.kind === "claimed" ? orderOf(result.attempt.id).order : unreached();
			},
			/** Claims the next message and hands it to the plugin. Tells what came of it. */
			async send(plan: Plan) {
				const id = next();
				const [before, arrived, misuse] = [heads(f), gmail.arrived.length, misused.length];
				let told: ReturnType<Plan> | undefined;
				senders.set(accountId, (order) => {
					told = plan({ order, ask, askAtOnce });
					return told;
				});
				setWall(f, f.time.wall + PACING_MS.email);
				await executor.execute({ kind: "email", pacingKey: accountId, claim: due(id) }, signal);
				const denied = store.read((db) =>
					db.all<{ action: string }>(
						"SELECT action FROM main.audit_events WHERE seq>? AND actor_id=? ORDER BY seq",
						[before.audit, instanceId],
					),
				);
				return {
					told: await told,
					denied: denied.map(({ action }) => action.replace("broker.denied.", "")),
					misuse: misused.slice(misuse).filter((id) => id === instanceId).length,
					arrived: gmail.arrived.slice(arrived).map(({ request }) => request.split(" ")[0]),
					end: endOf(id),
				};
			},
		};
	};
	return {
		gmail,
		plugin: pluginOf(accounts[0]),
		other: pluginOf(accounts[1]),
		endOf: ({ ticket }: Order) => endOf(ticket.outboxId),
		/** Ends what is still being sent, as the next start of the hub does. */
		settle: () => settleNativeOutboxSends(f.target),
	};
}
function unreached(): never {
	throw new Error("DYTEST unreached");
}

/** The provider got the message once, and the hub read it back there. */
const SENT = {
	told: [200],
	denied: [],
	misuse: 0,
	arrived: ["POST", "GET"],
	end: ["SENT", null, "sent", "unlocked"],
} as const;
const RETURNED = ["NEEDS_REAPPROVAL", "policy", "open", "unlocked"];
/** Nothing reached the provider. The hub recorded why, and the message needs a new approval. */
const refusedFor = (...codes: string[]) => ({
	told: codes.map(() => "DENIED"),
	denied: codes,
	// Whatever breaks the rules for a ticket is a reason to switch the plugin off.
	misuse: codes.filter((code) => code.startsWith("ticket_")).length,
	arrived: [],
	end: RETURNED,
});

it("sends the approved bytes once for an honest plugin", async () => {
	const { gmail, plugin } = await start(1);
	const given = Promise.withResolvers<Order>();
	const sent = await plugin.send((by) => {
		given.resolve(by.order);
		return sendHonestly(by);
	});
	expect(sent).toEqual(SENT);
	const { ticket, bytes } = await given.promise;
	const [message] = gmail.arrived;
	expect(message).toEqual({
		request: `POST ${ticket.url}`,
		headers: expect.objectContaining({
			authorization: "Bearer DYTEST-token",
			"content-type": ticket.contentType,
		}),
		body: Buffer.from(bytes).toString("latin1"),
	});
	expect(message?.body).toContain("DYTEST draft body");
});

/** The approved bytes but for one, so that somebody else gets the message. */
function readdressed({ bytes }: Order): Uint8Array {
	const changed = Buffer.from(bytes);
	changed.write("e", changed.indexOf("dytest-recipient"));
	return changed;
}
const CHANGES: readonly [
	what: string,
	code: string,
	change: (order: Order) => Partial<HostFetchParams>,
][] = [
	["one byte", "ticket_body_mismatch", (order) => ({ body: inline(readdressed(order)) })],
	[
		"one byte and the ticket's hash",
		"ticket_altered",
		(order) => ({
			body: inline(readdressed(order)),
			sendTicket: { ...order.ticket, bodySha256: sha256Hex(readdressed(order)) },
		}),
	],
	[
		"the header",
		"ticket_content_type_mismatch",
		() => ({ headers: [["content-type", "multipart/related; boundary=DYTEST"]] }),
	],
	[
		"the address",
		"ticket_url_mismatch",
		({ ticket }) => ({ url: ticket.url.replace("/me/", "/dytest-other/") }),
	],
	["the method", "ticket_method_mismatch", () => ({ method: "PUT" })],
];

it("refuses an approved request that the plugin changed, and uses up its ticket", async () => {
	const { gmail, plugin } = await start(CHANGES.length + 2);
	for (const [what, code, change] of CHANGES) {
		const sent = await plugin.send(({ order, ask }) =>
			ask({ ...honest(order), ...change(order) }, honest(order)),
		);
		expect(sent, what).toEqual(refusedFor(code, "ticket_unknown"));
	}
	const unticketed = await plugin.send(({ order, ask }) => {
		const { sendTicket: _kept, ...request } = honest(order);
		return ask(request);
	});
	expect(unticketed).toEqual(refusedFor("ticket_missing"));
	expect(gmail.connections()).toBe(0);
	expect(await plugin.send(sendHonestly)).toEqual(SENT);
});

it("refuses the ticket of another approved message, with the bytes of either", async () => {
	const { gmail, plugin, other, endOf, settle } = await start(6, 2);
	const kept = Promise.withResolvers<Order>();
	const unsent = await plugin.send(async ({ order }) => {
		kept.resolve(order);
		return [];
	});
	expect(unsent).toEqual(refusedFor());
	const earlier = await kept.promise;
	const later = await plugin.send(({ order, ask }) =>
		ask(withBytesOf(earlier, order), withBytesOf(earlier, earlier)),
	);
	expect(later).toEqual(refusedFor("ticket_unknown", "ticket_unknown"));
	expect(endOf(earlier)).toEqual(RETURNED);

	const claimed = Promise.withResolvers<Order>();
	const swapped = await plugin.send(async ({ order, ask }) => {
		const next = await plugin.claimNext();
		claimed.resolve(next);
		return ask(withBytesOf(next, order), withBytesOf(order, next));
	});
	expect(swapped).toEqual(refusedFor("ticket_body_mismatch", "ticket_body_mismatch"));
	expect(settle()).toBe(1);
	expect(endOf(await claimed.promise)).toEqual(RETURNED);

	for (const bytesOf of ["mine", "theirs"] as const) {
		const lent = Promise.withResolvers<Order>();
		const tried = Promise.withResolvers<void>();
		const both = await Promise.all([
			plugin.send(async ({ order: mine, ask }) => {
				const theirs = await lent.promise;
				const told = await ask(withBytesOf(theirs, { mine, theirs }[bytesOf]));
				tried.resolve();
				return told;
			}),
			other.send(async (by) => {
				lent.resolve(by.order);
				await tried.promise;
				return sendHonestly(by);
			}),
		]);
		expect(both, `the bytes are ${bytesOf}`).toEqual([
			refusedFor("ticket_instance_mismatch"),
			refusedFor("ticket_unknown"),
		]);
	}
	expect(gmail.connections()).toBe(0);
});

it("sends a message once, however often its ticket comes back", async () => {
	const { gmail, plugin, endOf } = await start(3);
	const repeated = { ...SENT, denied: ["ticket_unknown"], misuse: 1 };
	const given = Promise.withResolvers<Order>();
	const again = await plugin.send(({ order, ask }) => {
		given.resolve(order);
		return ask(honest(order), honest(order));
	});
	expect(again).toEqual({ ...repeated, told: [200, "DENIED"] });
	const used = await given.promise;
	const later = await plugin.send(({ order, ask }) => ask(honest(used), honest(order)));
	expect(later).toEqual({ ...repeated, told: ["DENIED", 200] });
	expect(endOf(used)).toEqual(SENT.end);
	const atOnce = await plugin.send(({ order, askAtOnce }) =>
		askAtOnce(withBytesOf(order, order), withBytesOf(order, order)),
	);
	expect(atOnce).toEqual({ ...repeated, told: [200, "DENIED"] });
	const bodies = gmail.arrived.map(({ body }) => body).filter((body) => body !== "");
	expect([bodies.length, new Set(bodies).size]).toEqual([3, 3]);
});

const MESSAGES = "https://gmail.googleapis.com/gmail/v1/users/me/messages";
const OVERRIDE = ["x-http-method-override", "POST"] as const;
/** These messages in one request, as Gmail's batch address takes them. */
const bundled = (...orders: Order[]): HostFetchParams => ({
	method: "POST",
	url: "https://gmail.googleapis.com/batch/gmail/v1",
	headers: [["content-type", "multipart/mixed; boundary=DYTEST"]],
	body: inline(
		Buffer.concat([
			...orders.flatMap(({ ticket, bytes }) => [
				Buffer.from("--DYTEST\r\ncontent-type: application/http\r\n\r\n"),
				Buffer.from(`POST ${ticket.url}\r\ncontent-type: ${ticket.contentType}\r\n\r\n`),
				bytes,
				Buffer.from("\r\n"),
			]),
			Buffer.from("--DYTEST--\r\n"),
		]),
	),
});

it("refuses several sends in one request and a send under another method", async () => {
	const { gmail, plugin } = await start(4);
	const unticketed = await plugin.send(({ order, ask }) =>
		ask(
			bundled(order, order),
			{ ...bundled(order, order), url: "https://www.googleapis.com/batch/gmail/v1" },
			{ method: "GET", url: `${MESSAGES}/send`, headers: [OVERRIDE] },
			{ method: "GET", url: MESSAGES, headers: [OVERRIDE] },
			{ method: "GET", url: `${MESSAGES}?$httpMethod=POST`, headers: [] },
		),
	);
	const codes = ["gmail_batch", "gmail_batch", "ticket_missing", "method_override"];
	expect(unticketed).toEqual(refusedFor(...codes, "system_parameter"));
	for (const disguise of [
		(order: Order) => ({ ...bundled(order, order), sendTicket: order.ticket }),
		(order: Order) => ({ ...honest(order), url: `${order.ticket.url}&$httpMethod=PUT` }),
	]) {
		const sent = await plugin.send(({ order, ask }) => ask(disguise(order), honest(order)));
		expect(sent).toEqual(refusedFor("ticket_url_mismatch", "ticket_unknown"));
	}
	expect(gmail.connections()).toBe(0);

	// The approved request goes out as it is, without the header that the plugin added.
	const added = await plugin.send(({ order, ask }) =>
		ask({ ...honest(order), headers: [...honest(order).headers, OVERRIDE] }),
	);
	expect(added).toEqual(SENT);
	expect(gmail.arrived[0]?.headers).not.toHaveProperty(OVERRIDE[0]);
});
