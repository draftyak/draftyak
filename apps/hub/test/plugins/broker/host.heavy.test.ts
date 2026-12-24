import { randomBytes } from "node:crypto";
import type { IncomingHttpHeaders, ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo, Socket } from "node:net";
import path from "node:path";
import { headersSha256, sha256Hex } from "@draftyak/protocol/hash";
import type { HostFetchParams } from "@draftyak/protocol/host-channel";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { AuditChain } from "../../../src/audit/chain.ts";
import { CredentialVault } from "../../../src/credentials/vault.ts";
import { systemClock } from "../../../src/kernel/clock.ts";
import { newId } from "../../../src/kernel/ids.ts";
import { MasterKey } from "../../../src/kernel/master-key.ts";
import { SendTicketStorage } from "../../../src/outbox/ticket-storage.ts";
import { SendTicketLedger } from "../../../src/outbox/tickets.ts";
import {
	createPluginHostHandler,
	type PluginHostHandlerOptions,
} from "../../../src/plugins/broker/host.ts";
import { createChannelHostFetch } from "../../../src/plugins/broker/host-fetch.ts";
import { withNetworkTestHooks } from "../../../src/plugins/broker/network/test-context.ts";
import {
	type CallToolOptions,
	createPluginSupervisor,
	type PluginKind,
	type SupervisedProcess,
} from "../../../src/plugins/supervisor/index.ts";
import { HubStore } from "../../../src/store/store.ts";
import { requireLoopbackNetworkGuard } from "../../helpers/loopback-network.ts";
import { migrations, nativeBinding } from "../../store/helpers.ts";
import {
	epoch,
	generation,
	lineBundle,
	makeRoots,
	type Roots,
	ulid,
} from "../supervisor-helpers.ts";
import { createTlsFixture } from "./tls-fixture.ts";

let tls: Awaited<ReturnType<typeof createTlsFixture>>;
const cleanups: (() => void | Promise<void>)[] = [];
const networkPolicy = { deniedAddresses: [], deniedPorts: [] };

beforeAll(async () => {
	requireLoopbackNetworkGuard().assertActive();
	tls = await createTlsFixture(["guard.example", "api.anthropic.com", "slack.com"]);
});
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Seen {
	readonly path: string;
	readonly headers: IncomingHttpHeaders;
	body: string;
	closed: boolean;
}

/** A TLS provider on this machine: every fixture host name is dialled here. */
async function localProvider(reply: (response: ServerResponse, path: string) => void) {
	const sockets = new Set<Socket>();
	const requests: Seen[] = [];
	const server = createServer({ key: tls.key, cert: tls.cert }, (request, response) => {
		const { url: target = "", headers } = request;
		const seen: Seen = { path: target, headers, body: "", closed: false };
		requests.push(seen);
		response.once("close", () => {
			seen.closed = true;
		});
		request.setEncoding("utf8").on("data", (text: string) => {
			seen.body += text;
		});
		request.once("end", () => reply(response, seen.path));
	});
	server.on("connection", (socket) => {
		sockets.add(socket);
		socket.once("close", () => sockets.delete(socket));
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanups.push(async () => {
		const stopped = new Promise((resolve) => server.close(resolve));
		for (const socket of sockets) socket.destroy();
		await stopped;
	});
	const { port } = server.address() as AddressInfo;
	const hooks = {
		ca: tls.ca,
		resolve: async () => [{ address: "8.8.8.8", family: 4 as const }],
		dial: () => ({ address: "127.0.0.1", family: 4 as const, port }),
	};
	return { requests, hooks };
}

async function openStore() {
	const roots = makeRoots();
	cleanups.push(() => roots.cleanup());
	const masterKey = new MasterKey(randomBytes(32));
	const audit = new AuditChain(masterKey.derive("audit"));
	const store = new HubStore({
		filename: path.join(roots.base, "hub.db"),
		nativeBinding,
		masterKey,
		create: true,
		migrations: {
			audit: path.join(migrations, "audit"),
			credentials: path.resolve(import.meta.dirname, "../../../src/credentials/migrations"),
			tickets: path.resolve(import.meta.dirname, "../../../src/outbox/migrations"),
		},
	});
	cleanups.push(() => {
		store.close();
		audit.destroy();
		masterKey.destroy();
	});
	for (const migration of ["audit", "credentials", "tickets"]) await store.migrate(migration);
	const vault = new CredentialVault(store, audit, masterKey);
	const secret = `DYTEST-${randomBytes(20).toString("hex")}`;
	return { roots, masterKey, audit, store, vault, secret };
}

/** A supervised plugin whose host requests the handler answers through these ports. */
async function startPlugin(
	roots: Roots,
	kind: PluginKind,
	ports: Pick<PluginHostHandlerOptions, "channelFetch" | "providerFetch">,
) {
	const handles = new Map<string, SupervisedProcess>();
	const supervisor = await createPluginSupervisor({
		dataRoot: roots.dataRoot,
		stdioRoot: roots.stdioRoot,
		host: createPluginHostHandler({
			...ports,
			processFor: (context) => handles.get(context.instanceId),
			onChanged: async () => {},
			clock: systemClock,
		}),
	});
	cleanups.push(async () => {
		expect((await supervisor.close()).cleanupFailures).toBe(0);
	});
	const bundle = lineBundle(path.join(roots.bundles, "plugin"));
	const activation = await supervisor.activate(generation(bundle, { kind }), { epoch: epoch() });
	const handle = activation.instance(ulid());
	handles.set(handle.instanceId, handle);
	/** Has the plugin send one fetch and hand back all it received. */
	const fetch = async (
		params: HostFetchParams,
		options: CallToolOptions = {},
		notifications = 0,
	): Promise<unknown[]> => {
		const steps = [
			{ request: { method: "host/fetch", params } },
			...Array.from({ length: notifications }, () => ({ notification: true })),
		];
		const answer = await handle.callTool("run", { do: "host-steps", steps }, options);
		return (answer as { outcomes: unknown[] }).outcomes;
	};
	return { handle, fetch };
}

function unreached(): never {
	throw new Error("DYTEST unreached");
}

const base64 = (text: string): string => Buffer.from(text).toString("base64url");

describe("a supervised plugin behind the host handler", () => {
	it("lets a channel plugin read its own account and send only what was approved, once", async () => {
		const { roots, store, audit, vault, masterKey, secret } = await openStore();
		const accountId = newId();
		const owner = { ownerKind: "account", ownerId: accountId, kind: "slack-token" } as const;
		const credential = store.write((tx) =>
			vault.createInTransaction(tx, owner, {
				kind: "slack-token",
				accessToken: secret,
				expiresAt: null,
			}),
		);
		const answer = JSON.stringify({ ok: true, messages: [] });
		const { requests, hooks } = await localProvider((response) => {
			response.writeHead(200, { "content-type": "application/json" });
			response.end(answer);
		});
		const url = "https://slack.com/api/chat.postMessage";
		const contentType = "application/json";
		const headers = [["content-type", contentType]] as const;
		const approved = Buffer.from('{"channel":"C0DYTEST","text":"DYTEST approved"}');
		const stored = { ref: newId() };
		const channelFetch = createChannelHostFetch({
			store,
			audit,
			vault,
			clock: systemClock,
			networkPolicy,
			tickets: new SendTicketLedger(store, audit, vault, masterKey),
			bindingFor: ({ instanceId }) =>
				instanceId === handle.instanceId
					? { accountId, profile: "slack-v1", accountMode: "full", credential }
					: undefined,
			readBlob: async (_binding, { ref }) => (ref === stored.ref ? approved : unreached()),
		});
		const { handle, fetch } = await startPlugin(roots, "channel", {
			channelFetch: (...args) => withNetworkTestHooks(hooks, () => channelFetch(...args)),
			providerFetch: unreached,
		});
		const read = await fetch({
			method: "GET",
			url: "https://slack.com/api/conversations.history?channel=C0DYTEST",
			headers: [],
		});
		expect(read).toMatchObject([{ result: { status: 200, body: { base64: base64(answer) } } }]);
		expect(JSON.stringify(read)).not.toContain(secret);

		const send = { method: "POST", url, headers, body: stored } as const;
		expect(await fetch(send)).toEqual([{ error: "DENIED" }]);
		const storage = new SendTicketStorage(store, audit, vault, masterKey, systemClock);
		cleanups.push(() => storage.destroy());
		const sendTicket = store.write((tx) =>
			storage.insertInTransaction(tx, {
				accountId,
				credentialReference: credential,
				credentialGeneration: 1,
				credentialKind: owner.kind,
				epoch: 1,
				contentHash: sha256Hex("DYTEST snapshot"),
				flagsHash: sha256Hex("DYTEST flags"),
				notBefore: null,
				deliverBy: Date.now() + 120_000,
				outboxId: newId(),
				instanceId: handle.instanceId,
				method: "POST",
				url,
				contentType,
				headers,
				body: approved,
				approvedHeadersSha256: headersSha256(headers),
				approvedBodySha256: sha256Hex(approved),
			}),
		);
		expect(await fetch({ ...send, sendTicket })).toMatchObject([{ result: { status: 200 } }]);
		expect(await fetch({ ...send, sendTicket })).toEqual([{ error: "DENIED" }]);
		const authorization = `Bearer ${secret}`;
		expect(requests).toMatchObject([
			{ path: "/api/conversations.history?channel=C0DYTEST", headers: { authorization } },
			{ path: "/api/chat.postMessage", headers: { authorization }, body: approved.toString() },
		]);
	});
});
