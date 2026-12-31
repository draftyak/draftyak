import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { aiInstanceDestination } from "../../src/ai/instances/configuration.ts";
import {
	type AiInstances,
	createAiInstances,
	type NewAiInstance,
} from "../../src/ai/instances/store.ts";
import { createNativeApiRouter, type NativeApiRouter } from "../../src/api/router.ts";
import type { NativeDevicePeer } from "../../src/authz/native-peer.ts";
import { CredentialVault } from "../../src/credentials/vault.ts";
import { newId } from "../../src/kernel/ids.ts";
import { keyValue, provider } from "../credentials/helpers.ts";
import { type SchedulingFixture, schedulingFixture } from "../m4-scheduling/scheduling-fixture.ts";
import { native } from "../outbox/propose-fixture.ts";
import { composedProfiles, hosted, local, MESSAGES } from "./instances-fixture.ts";

const PATH = "/api/v1/ai/instances";
/** As long as an address may be. */
const LONGEST = `https://composed.example.com/${"a".repeat(2_019)}`;
const refused = (status: number, code: string) => ({ status, body: { code } });

let f: SchedulingFixture;
let vault: CredentialVault;
let instances: AiInstances;
let api: NativeApiRouter;
let owner: string;

const hub = () => f.expiry.base.native;

beforeAll(async () => {
	f = await schedulingFixture();
	const { store, audit, key } = hub();
	vault = new CredentialVault(store, audit, key);
	instances = createAiInstances({
		store,
		audit,
		masterKey: key,
		vault,
		profiles: composedProfiles(LONGEST),
	});
	api = createNativeApiRouter(f.session, undefined, undefined, undefined, instances);
	owner = native.owner(hub());
}, 120_000);

afterEach(() => {
	hub().store.write((tx) => {
		for (const { id, state } of instances.list(tx, owner)) {
			if (state !== "removing") instances.setState(tx, owner, id, "removing");
			instances.remove(tx, owner, id);
		}
	});
});

afterAll(async () => {
	vault?.destroy();
	await f?.close();
});

const desktop = (): NativeDevicePeer => f.expiry.base.device.peer;
const create = (input: NewAiInstance, user = owner): string =>
	hub().store.write((tx) => instances.create(tx, user, input)).id;
function text(peer = desktop(), method = "GET", path = PATH, router = api, sent?: Uint8Array) {
	const { status, body } = router.dispatch(peer, method, path, sent);
	return { status, body: Buffer.from(body).toString() };
}
function call(...request: Parameters<typeof text>) {
	const { status, body } = text(...request);
	return { status, body: JSON.parse(body) as unknown };
}
const listed = (): readonly { readonly id: string }[] =>
	(call().body as { instances: readonly { readonly id: string }[] }).instances;

describe("the list of provider instances", () => {
	it("shows a paired device each one's state and destination, and nothing of its credential", async () => {
		expect(call()).toEqual({ status: 200, body: { instances: [] } });
		const ids = [
			create(local()),
			create(
				local({
					endpoint: "http://192.168.1.20:8080/v1/chat/completions",
					allowPlaintextLan: true,
				}),
			),
			create(local({ endpoint: "https://models.example.net/v1/chat/completions" })),
			create(hosted({ settings: { effort: "DYTEST-effort" }, training: "no-train" })),
		];
		const [here, network, named, cloud] = ids as [string, string, string, string];
		const reference = hub().store.write((tx) => {
			instances.setState(tx, owner, network, "disabled");
			instances.setState(tx, owner, named, "removing");
			return vault.createInTransaction(tx, provider(cloud), keyValue());
		});
		const server = {
			name: "Local model",
			pluginId: "ai-chat-completions",
			profile: "chat-completions-v1",
			model: "dytest-model",
			training: "may-train",
			configurationRevision: 1,
		};
		const { status, body } = text();
		expect({ status, body: JSON.parse(body) }).toEqual({
			status: 200,
			body: {
				instances: [
					{
						...server,
						id: here,
						endpoint: "http://127.0.0.1:8080/v1/chat/completions",
						state: "enabled",
						destination: "local",
					},
					{
						...server,
						id: network,
						endpoint: "http://192.168.1.20:8080/v1/chat/completions",
						state: "disabled",
						destination: "local-network",
					},
					{
						...server,
						id: named,
						endpoint: "https://models.example.net/v1/chat/completions",
						state: "removing",
						destination: null,
					},
					{
						id: cloud,
						name: "Messages",
						pluginId: "ai-messages-api",
						profile: "messages-api-v1",
						endpoint: MESSAGES,
						model: null,
						training: "no-train",
						configurationRevision: 1,
						state: "enabled",
						destination: "cloud",
					},
				],
			},
		});
		for (const secret of [reference, "DYTEST-effort", owner, "credential", "settings"])
			expect(body).not.toContain(secret);
		expect(call(f.cli.peer)).toEqual(call());
	});

	it("follows each change, and never shows another user's instance", async () => {
		const other = newId();
		hub().store.write((tx) => {
			tx.run("INSERT INTO main.users(id,created_at) VALUES(?,1)", [other]);
		});
		create(local(), other);
		const id = create(local());
		expect(listed().map((entry) => entry.id)).toEqual([id]);
		hub().store.write((tx) =>
			instances.configure(tx, owner, id, 1, {
				endpoint: "http://127.0.0.1:9090/v1/chat/completions",
				format: "json_object",
				model: null,
				settings: {},
				training: "no-train",
				allowPlaintextLan: false,
			}),
		);
		expect(listed()).toMatchObject([
			{
				endpoint: "http://127.0.0.1:9090/v1/chat/completions",
				model: null,
				training: "no-train",
				configurationRevision: 2,
			},
		]);
	});

	it("is refused to a device that isn't confirmed, and to one the owner removed", async () => {
		create(local());
		const unconfirmed = await native.device(hub());
		expect(call(unconfirmed.peer)).toEqual(refused(403, "FORBIDDEN"));
		const phone = await f.pairPhone();
		expect(call(phone.peer)).toEqual(call());
		hub().store.write((tx) => f.session.devices.revoke(tx, native.idOf(phone), { kind: "cli" }));
		expect(call(phone.peer)).toEqual(refused(403, "FORBIDDEN"));
	});

	it("answers no other request on its path, and leaves those under it alone", async () => {
		create(local());
		for (const method of ["PUT", "POST", "PATCH", "DELETE", "HEAD", "get", ""])
			expect(call(desktop(), method), method).toEqual(refused(400, "INVALID_REQUEST"));
		for (const rest of ["?", "?state=enabled", "?/"])
			expect(call(desktop(), "GET", `${PATH}${rest}`), rest).toEqual(
				refused(400, "INVALID_REQUEST"),
			);
		for (const sent of [new Uint8Array(), Buffer.from("{}")])
			expect(call(desktop(), "GET", PATH, api, sent)).toEqual(refused(400, "INVALID_REQUEST"));
		for (const path of [
			`${PATH}-extra`,
			`${PATH}/`,
			`${PATH}/${newId()}`,
			"/api/v1/ai",
			"/api/v1/AI/instances",
		])
			expect(call(desktop(), "GET", path), path).toEqual(refused(404, "NOT_FOUND"));
	});

	it("is unavailable without the instances, and after a row was changed behind the hub", async () => {
		const bare = createNativeApiRouter(f.session);
		expect(call(desktop(), "GET", PATH, bare)).toEqual(refused(503, "UNAVAILABLE"));
		expect(call(desktop(), "PUT", PATH, bare)).toEqual(refused(400, "INVALID_REQUEST"));

		const { store } = hub();
		const [kept, changed] = [create(local()), create(local({ model: "other-model" }))];
		expect(listed().map(({ id }) => id)).toEqual([kept, changed]);
		const change = (assignment: string) =>
			store.write((tx) => {
				tx.run(`UPDATE main.ai_instances SET ${assignment},audit_seq=audit_seq+1 WHERE id=?`, [
					changed,
				]);
			});
		change("model='dytest-model'");
		expect(call()).toEqual(refused(503, "UNAVAILABLE"));
		change("state='removing'");
		expect(call()).toEqual(refused(503, "UNAVAILABLE"));
		// Without that row the rest of the list is right again.
		store.write((tx) => {
			tx.run("DELETE FROM main.ai_instances WHERE id=?", [changed]);
		});
		expect(listed().map(({ id }) => id)).toEqual([kept]);
	});

	it("has room for as many instances as an owner can have, each as large as it can be", async () => {
		for (let index = 0; index < 32; index++)
			create(
				hosted({
					pluginId: `@${"p".repeat(100)}/${"q".repeat(112)}`,
					providerName: '"'.repeat(64),
					profile: "responses-plan-v1",
					endpoint: LONGEST,
					model: "\\".repeat(256),
				}),
			);
		const { status, body } = text();
		expect(status).toBe(200);
		expect((JSON.parse(body) as { instances: unknown[] }).instances).toHaveLength(32);
		expect(Buffer.byteLength(body)).toBeGreaterThan(98_304);
		expect(Buffer.byteLength(body)).toBeLessThan(131_072);
		// An answer above the limit is none, rather than a part of the list.
		const router = createNativeApiRouter(f.session, undefined, undefined, undefined, {
			list(db, user) {
				const found = instances.list(db, user);
				return [...found, ...found];
			},
		});
		expect(call(desktop(), "GET", PATH, router)).toEqual(refused(503, "UNAVAILABLE"));
	});
});

describe("where drafts go", () => {
	it.each([
		["http://localhost:11434/api/chat", "local"],
		["http://127.0.0.1/api/chat", "local"],
		["http://127.8.9.10/api/chat", "local"],
		["http://[::1]:11434/api/chat", "local"],
		["http://10.0.0.1/api/chat", "local-network"],
		["https://172.16.0.1/api/chat", "local-network"],
		["http://100.64.0.1/api/chat", "local-network"],
		["http://169.254.7.7/api/chat", "local-network"],
		["http://[fd00::1]/api/chat", "local-network"],
		["http://[fe80::1]/api/chat", "local-network"],
		["https://8.8.8.8/api/chat", "cloud"],
		["https://[2606:4700::1111]/api/chat", "cloud"],
		["https://models.example.net/api/chat", null],
		["http://printer.local/api/chat", null],
		["https://localhost.example.net/api/chat", null],
	])("is told by the address of an owner's server: %s", (endpoint, destination) => {
		expect(aiInstanceDestination({ endpoint, format: "ollama" })).toBe(destination);
	});

	it("is the cloud for every hosted profile", () => {
		expect(aiInstanceDestination({ endpoint: MESSAGES, format: null })).toBe("cloud");
	});
});

// Last, as it ends every connection of the fixture.
it("is refused when the connection ends during the read", async () => {
	let closing: Promise<void> | undefined;
	const router = createNativeApiRouter(f.session, undefined, undefined, undefined, {
		list(db, user) {
			const found = instances.list(db, user);
			closing = hub().tls.close();
			return found;
		},
	});
	expect(call(desktop(), "GET", PATH, router)).toEqual(refused(403, "FORBIDDEN"));
	await closing;
});
