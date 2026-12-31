import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import type { AiInstanceState } from "../../src/ai/instances/store.ts";
import type { PluginRelease } from "../../src/plugins/activation/release.ts";
import type { Api, Served, Step } from "../ai-providers/plugin-draft-fixture.ts";
import { requireLoopbackNetworkGuard } from "../helpers/loopback-network.ts";
import {
	type Answer,
	approve,
	ask,
	bundlesOf,
	type Hub,
	signs,
	switchOff,
	switchOn,
} from "../m4-device-routes/plugin-hub.ts";
import { closeRunning, runHub } from "../m4-device-routes/running.ts";
import { http, reply } from "../m4-device-routes/standings.ts";
import type { ServiceFixture } from "../m4-pending-admin/service-fixture.ts";
import type { TestPlugin } from "../plugins/activation/helpers.ts";
import type { Roots } from "../plugins/supervisor-helpers.ts";

requireLoopbackNetworkGuard();
/** Stands in for the signed release that only the packaged app has. */
const joined = vi.hoisted(() => ({
	signed: undefined as ((session: unknown) => Promise<PluginRelease>) | undefined,
}));
vi.mock("../../src/plugins/activation/release.ts", async (original) => {
	const actual = await original<typeof import("../../src/plugins/activation/release.ts")>();
	return {
		...actual,
		openNativePluginRelease: (session: unknown) =>
			(joined.signed ?? actual.openNativePluginRelease)(session),
	};
});
const { canonicalize } = await import("@draftyak/protocol/jcs");
const { bundlePlugin, messages, pluginManifest, serve } = await import(
	"../ai-providers/plugin-draft-fixture.ts"
);
const { hosted } = await import("../ai-providers/instances-fixture.ts");
const { keyValue, provider } = await import("../credentials/helpers.ts");
const { mailbox } = await import("../drafts/mailbox-fixture.ts");
const { sessionFixture } = await import("../lifecycle/session-helpers.ts");
const { native, serviceFixture } = await import("../m4-pending-admin/service-fixture.ts");
const { plugin } = await import("../plugins/activation/helpers.ts");
const { createTlsFixture } = await import("../plugins/broker/tls-fixture.ts");
const { bundle } = await import("../plugins/installer-fixtures.ts");
const { makeRoots, recordingHost, ulid } = await import("../plugins/supervisor-helpers.ts");
const { REPLY } = await import("./drafting-fixture.ts");
const { openNativeDraftingSources } = await import("../../src/ai/drafting-source.ts");
const { CredentialVault } = await import("../../src/credentials/vault.ts");
const { systemClock } = await import("../../src/kernel/clock.ts");
const { nativeAiInstances, nativePluginActivations } = await import(
	"../../src/lifecycle/session.ts"
);
const { withNetworkTestHooks } = await import("../../src/plugins/broker/network/test-context.ts");
const { validateDiscovery } = await import("../../src/plugins/discovery/index.ts");
const { createPluginSupervisor } = await import("../../src/plugins/supervisor/index.ts");

const LONG = 120_000;
const SOON = { timeout: 30_000 };
const BODY = "DYTEST-words that only the mail has";
const mail = plugin("channel-gmail");
let drafts: TestPlugin;
let roots: Roots;
let tls: Awaited<ReturnType<typeof createTlsFixture>>;

/** The hub's own plugin, built and packed as a release would have it. */
async function packed(api: Api): Promise<TestPlugin> {
	const manifest = pluginManifest(api);
	const installed = await bundlePlugin(roots, api.plugin, `plugins/${api.plugin}`, api.entry);
	const supervisor = await createPluginSupervisor({
		dataRoot: roots.dataRoot,
		stdioRoot: roots.stdioRoot,
		host: recordingHost() as never,
	});
	let surfaceDigest = "";
	try {
		const activation = await supervisor.activate(
			{
				pluginId: manifest.id,
				generation: "1",
				bundle: installed,
				manifest,
				acceptSurface: ({ discover, tools }) => {
					const found = validateDiscovery("ai-provider", discover, tools);
					if (found.ok) surfaceDigest = found.digest;
					return found.ok;
				},
			},
			{ epoch: { id: ulid(), signal: new AbortController().signal } },
		);
		await activation.instance(ulid(), { config: {} }).callTool("ai_describe", {});
	} finally {
		await supervisor.close();
	}
	const read = (name: string): string => readFileSync(path.join(installed.directory, name), "utf8");
	const others = readdirSync(installed.directory).filter((name) => name !== "server.mjs");
	const { version } = manifest;
	return {
		id: api.plugin,
		version,
		bundle: bundle(api.plugin, {
			version,
			manifest: { ...manifest },
			entry: "server.mjs",
			body: read("server.mjs"),
			extras: others.map((name) => ({ name: `package/${name}`, body: read(name) })),
		}),
		surfaceDigest,
		tool: "ai_describe",
	};
}

beforeAll(async () => {
	roots = makeRoots();
	tls = await createTlsFixture(["api.anthropic.com"]);
	drafts = await packed(messages);
	joined.signed = signs(mail, drafts);
}, LONG);
afterAll(() => roots?.cleanup());

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Scene {
	readonly f: ServiceFixture;
	readonly served: Served;
	readonly account: string;
	/** Open replies to one received mail each. */
	readonly replies: readonly string[];
	/** Where the provider's name leads. */
	readonly leads: { address: string };
	/** How often the hub has connected to the provider. */
	readonly connections: () => number;
	hub: Hub;
	restart(): Promise<void>;
	call(method: string, path: string, body?: object): Promise<Answer>;
}
/** A hub with a mailbox and both plugins on, whose provider answers with `steps`. */
async function play(steps: readonly Step[], work: (scene: Scene) => Promise<void>): Promise<void> {
	let connected = 0;
	const served = await serve(messages, steps, tls, { connected: () => connected++ });
	cleanups.push(() => served.close());
	const f = await serviceFixture();
	cleanups.push(f.close, closeRunning);
	const { store, audit, devices } = f.session;
	for (const namespace of ["content", "rawcontent", "chatcontent", "replysources"])
		await store.migrate(namespace);
	const ownerUserId = native.owner(f.native);
	const box = mailbox({ store, audit, devices, key: f.key, ownerUserId });
	const replies: string[] = [];
	for (let count = 0; count < 4; count++)
		replies.push(box.answer(await box.receive({ body: BODY })).draft.id);
	box.destroy();
	await f.retire();

	const leads = { address: "8.8.8.8" };
	const start = (): Promise<Hub> =>
		runHub(f.files, {
			bundles: bundlesOf(mail, drafts),
			drafting: openNativeDraftingSources,
		});
	const hooks = {
		ca: tls.ca,
		resolve: async () => [{ address: leads.address, family: 4 as const }],
		dial: () => ({ address: "127.0.0.1", family: 4 as const, port: served.port }),
	};
	await withNetworkTestHooks(hooks, async () => {
		const scene: Scene = {
			...{ f, served, replies, leads },
			account: box.account.id,
			connections: () => connected,
			hub: await start(),
			async restart() {
				await closeRunning();
				scene.hub = await start();
			},
			async call(method, path, body) {
				const text = body === undefined ? "" : canonicalize(body);
				const { port } = scene.hub;
				const { status, body: got } = await reply(
					port,
					f.device,
					http(port, method, path, [], text),
				);
				return { status, body: JSON.parse(got) };
			},
		};
		for (const item of [mail, drafts]) await switchOn(scene.hub, f.device, item);
		await work(scene);
	});
}

/** The owner's provider, with a key and with its content kept out of training. */
function addProvider({ hub: { session }, f }: Scene): string {
	const { records } = nativeAiInstances(session);
	const owner = session.devices.currentState().ownerUserId ?? expect.unreachable();
	const vault = new CredentialVault(session.store, session.audit, f.files.key(), systemClock);
	try {
		return session.store.write((tx) => {
			const input = hosted({ model: messages.model, training: "no-train" });
			const { id } = records.create(tx, owner, input);
			vault.createInTransaction(tx, provider(id), keyValue());
			return id;
		});
	} finally {
		vault.destroy();
	}
}
/** The owner lets the provider have the account's content: the one approval that needs a PIN. */
async function allow({ hub, f, account }: Scene, instance: string): Promise<void> {
	const opened = await ask(hub, f.device, "new-operation", {
		kind: "policy.routing-loosen",
		ids: [account, instance],
	});
	expect(opened.status).toBe("200");
	expect(await approve(hub, f.device, opened.body)).toBe("200");
}
/** The revision of the account's choice, as the owner's devices see it. */
async function revisionOf({ call, account }: Scene): Promise<number> {
	return (await call("GET", `/api/v1/ai/accounts/${account}/routing`)).body.revision;
}
async function choose(scene: Scene, instanceId: string): Promise<void> {
	const revision = await revisionOf(scene);
	const chosen = await scene.call("PUT", `/api/v1/ai/accounts/${scene.account}/provider`, {
		instanceId,
		revision,
	});
	expect(chosen).toMatchObject({ status: "200", body: { outcome: "chosen" } });
}
async function ready(scene: Scene): Promise<string> {
	const instance = addProvider(scene);
	await allow(scene, instance);
	await choose(scene, instance);
	return instance;
}

const RUNS = "/api/v1/draft-runs";
const request = async (
	{ call }: Scene,
	draftId: string | undefined,
	routingRevision: number | null = null,
) => {
	const wanted = { draftId, expectedRev: 1, instruction: "", routingRevision };
	const { status, body } = await call("POST", RUNS, wanted);
	expect(status).toBe("200");
	return body;
};
/** A draft that a device asks for, up to its end. */
async function drafted(
	scene: Scene,
	draftId: string | undefined,
	routingRevision?: number,
): Promise<void> {
	const { outcome, run } = await request(scene, draftId, routingRevision);
	expect(outcome).toBe("started");
	await expect
		.poll(async () => (await scene.call("GET", `${RUNS}/${run.id}`)).body, SOON)
		.toMatchObject({ state: "SUCCEEDED", draftRev: 2, destination: "cloud-no-train" });
}
const refusal = (reason: string) => ({ outcome: "refused", refusal: reason, run: null });
const withdraw = ({ call, account }: Scene, instance: string): Promise<Answer> =>
	call("POST", `/api/v1/policy/providers/${account}/${instance}/withdraw`);
/** The mail plugin's process, which has nothing to do with any draft. */
const mails = async ({ hub }: Scene) =>
	(await nativePluginActivations(hub.session)).start("channel-gmail");
const answer = messages.answer(JSON.stringify(REPLY));

it(
	"drafts through its own plugin beside the one for mail, each switched off alone, also after a restart",
	async () => {
		await play([answer, answer, answer], async (scene) => {
			await ready(scene);
			const reading = await mails(scene);
			const [first, second, third, fourth] = scene.replies;
			await drafted(scene, first);
			expect((await scene.call("GET", `/api/v1/drafts/${first}`)).body).toMatchObject({
				draft: { state: "open", rev: 2 },
				revision: { author: { kind: "ai" }, content: { body: REPLY.body } },
			});
			const sends = scene.hub.session.store.read((db) => db.all("SELECT id FROM main.outbox"));
			expect(sends).toEqual([]);
			const [sent] = scene.served.received();
			expect(messages.texts(sent?.body ?? expect.unreachable())[1]).toContain(BODY);

			await switchOff(scene.hub, mail, 1);
			expect(reading.revoked).toBe(true);
			await drafted(scene, second);
			await scene.restart();
			await drafted(scene, third);

			await switchOn(scene.hub, scene.f.device, mail);
			const again = await mails(scene);
			await switchOff(scene.hub, drafts, 1);
			expect(await request(scene, fourth)).toEqual(refusal("PLUGIN_OFF"));
			expect(again.revoked).toBe(false);
			expect(scene.served.received()).toHaveLength(3);
		});
	},
	LONG,
);

it(
	"sends nothing of a mail before the owner chose and allowed the provider, and says why",
	async () => {
		await play([answer], async (scene) => {
			const { hub, account, replies } = scene;
			const [draft] = replies;
			const source = openNativeDraftingSources(hub.session);
			const why = () => source.chosenProvider(account);
			const { records } = nativeAiInstances(hub.session);
			const owner = hub.session.devices.currentState().ownerUserId ?? expect.unreachable();
			const state = (id: string, next: AiInstanceState) =>
				hub.session.store.write((tx) => records.setState(tx, owner, id, next));

			expect(why()).toEqual({ refused: "AI_PROVIDER_NOT_CHOSEN" });
			expect(await request(scene, draft)).toEqual(refusal("NOT_CHOSEN"));
			const before = await revisionOf(scene);
			const instance = await ready(scene);
			const revision = await revisionOf(scene);
			expect(why()).toEqual({ instanceId: instance, revision });
			expect(await request(scene, draft, before)).toEqual(refusal("CHOICE_CHANGED"));
			expect(source.chosenProvider(ulid())).toEqual({ refused: "AI_PROVIDER_ACCOUNT_REFUSED" });
			state(instance, "disabled");
			expect(why()).toEqual({ refused: "AI_PROVIDER_NOT_CHOSEN" });
			expect(await request(scene, draft)).toEqual(refusal("NOT_CHOSEN"));
			state(instance, "enabled");
			expect((await withdraw(scene, instance)).body).toMatchObject({ consentWithdrawn: true });
			expect(why()).toEqual({ refused: "AI_PROVIDER_NOT_ALLOWED" });
			expect(await request(scene, draft)).toEqual(refusal("NOT_ALLOWED"));

			// Allowed again, but its address leads into the owner's own network now.
			await allow(scene, instance);
			scene.leads.address = "10.254.13.37";
			const { run } = await request(scene, draft);
			await expect
				.poll(async () => (await scene.call("GET", `${RUNS}/${run.id}`)).body, SOON)
				.toMatchObject({ state: "FAILED", reason: "ROUTE_REFUSED", destination: null });
			expect(scene.connections()).toBe(0);
			scene.leads.address = "8.8.8.8";
			await drafted(scene, draft, revision);
			expect(scene.served.received()).toHaveLength(1);
		});
	},
	LONG,
);

it.each([
	["its permission is taken back", withdraw, "NOT_ALLOWED"],
	["its plugin is switched off", ({ hub }: Scene) => switchOff(hub, drafts, 1), "PLUGIN_OFF"],
	[
		"its provider is removed",
		({ call }: Scene, id: string) => call("POST", `/api/v1/ai/instances/${id}/remove`),
		"NOT_CHOSEN",
	],
	[
		"its provider may train from now on",
		({ call }: Scene, id: string) =>
			call("PUT", `/api/v1/ai/instances/${id}`, {
				configurationRevision: 1,
				training: "may-train",
			}),
		"NOT_CHOSEN",
	],
] as const)(
	"ends a draft while the provider answers once %s",
	async (_what, end, reason) => {
		await play([messages.stalled], async (scene) => {
			const instance = await ready(scene);
			const reading = await mails(scene);
			const { run } = await request(scene, scene.replies[0]);
			await expect.poll(() => scene.served.sent(), SOON).toBeGreaterThan(0);
			expect(scene.served.open.size).toBe(1);
			await end(scene, instance);
			await expect.poll(() => scene.served.open.size, { timeout: 5_000 }).toBe(0);
			await expect
				.poll(async () => (await scene.call("GET", `${RUNS}/${run.id}`)).body, SOON)
				// The run's own check, every eight seconds, would say ROUTE_REFUSED.
				.toMatchObject({ state: "FAILED", reason: "UNAVAILABLE", draftRev: null });
			expect(await request(scene, scene.replies[1])).toEqual(refusal(reason));
			expect(scene.served.received()).toHaveLength(1);
			expect(reading.revoked).toBe(false);
		});
	},
	LONG,
);

it("opens in a new hub, which has no owner yet", async () => {
	const files = sessionFixture("draftyak-new-hub-");
	cleanups.push(() => files.remove(), closeRunning);
	const { session } = await runHub(files, { drafting: openNativeDraftingSources });
	const { chosenProvider } = openNativeDraftingSources(session);
	expect(chosenProvider(ulid())).toEqual({ refused: "AI_PROVIDER_UNAVAILABLE" });
});
