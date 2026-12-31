import type { DraftOutcome, DraftRequest } from "@draftyak/protocol/ai-provider-v1";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { DraftAskAnswer, DraftRunView } from "../../../src/ai/drafting-service.ts";
import { type DraftProviderCall, DraftProviderError } from "../../../src/ai/provider.ts";
import {
	type NativeDeviceApiContext,
	openNativeDeviceApi,
} from "../../../src/api/device/context.ts";
import { newId } from "../../../src/kernel/ids.ts";
import { LOCAL, NETWORK, reply, ScriptedProvider } from "../../ai/drafting-fixture.ts";
import { mailbox } from "../../drafts/mailbox-fixture.ts";
import {
	nativeBinding,
	type SessionFixture,
	sessionFixture,
} from "../../lifecycle/session-helpers.ts";
import { openFakeDevice } from "../../support/fake-device/client.ts";
import { exchange, prepareRouteDevices, request } from "./route-helpers.ts";

const SOON = { timeout: 10_000 };
let fixture: SessionFixture;
let context: NativeDeviceApiContext | undefined;
beforeEach(() => {
	fixture = sessionFixture("draftyak-drafting-context-");
});
afterEach(async () => {
	await context?.close();
	context = undefined;
	await fixture.remove();
});

/** An open reply of the owner to one received mail. */
async function prepareReply(): Promise<{ readonly accountId: string; readonly draftId: string }> {
	const key = fixture.key();
	const session = await fixture.open({ masterKey: key });
	const { store, audit, devices } = session;
	for (const namespace of ["content", "rawcontent", "chatcontent", "replysources"])
		await store.migrate(namespace);
	const ownerUserId = devices.currentState().ownerUserId ?? "";
	const box = mailbox({ store, audit, devices, key, ownerUserId });
	const { draft } = box.answer(await box.receive());
	box.destroy();
	await session.close();
	return { accountId: draft.accountId, draftId: draft.id };
}
/** A model that answers nobody and stops when it is told to. */
const silent = (_request: DraftRequest, { signal }: DraftProviderCall): Promise<never> =>
	new Promise((_resolve, reject) => {
		signal.addEventListener("abort", () => reject(new DraftProviderError()), { once: true });
	});

it("drafts on after a device's connection has ended, stops when asked and ends with the hub", async () => {
	const { confirmed } = await prepareRouteDevices(fixture);
	const { accountId, draftId } = await prepareReply();
	const written = Promise.withResolvers<DraftOutcome>();
	const provider = new ScriptedProvider(
		{
			accountId,
			instanceId: newId(),
			profileId: "chat-completions-v1",
			provider: "gmail",
			providerName: "DYTEST Compatible",
			endpoint: LOCAL,
			destination: "local",
			training: "no-train",
		},
		[(...asked) => Promise.race([written.promise, silent(...asked)]), silent, silent],
	);
	const atClose: unknown[] = [];
	const hub = await openNativeDeviceApi(
		{ folder: fixture.folder, nativeBinding, masterKey: fixture.key() },
		Object.freeze({ testUpstreams: false }),
		undefined,
		undefined,
		({ store }) => ({
			providers: {
				provider: async () => provider,
				close: async () => {
					atClose.push(
						...store.read((db) => db.all("SELECT state,reason FROM main.draft_runs ORDER BY id")),
					);
				},
			},
			chosenProvider: () => ({ instanceId: provider.target.instanceId, revision: 1 }),
			network: NETWORK,
		}),
	);
	context = hub;
	const { port, hid } = hub.endpoint;
	/** One request on a connection of its own, which has ended when this answers. */
	const call = async (method: string, path: string, body?: object) => {
		const bytes = Buffer.from(body ? JSON.stringify(body) : "");
		const { status, body: answer } = await exchange(
			await openFakeDevice({ port, hid }, confirmed),
			request(
				port,
				method,
				`/api/v1/draft-runs${path}`,
				body && ["Content-Type: application/json", `Content-Length: ${bytes.length}`],
				bytes,
			),
		);
		expect(status).toBe(200);
		return JSON.parse(answer.toString("utf8"));
	};
	const ask = async (expectedRev: number, count: number): Promise<string> => {
		const answer: DraftAskAnswer = await call("POST", "", {
			draftId,
			expectedRev,
			instruction: "",
			routingRevision: null,
		});
		expect(answer).toMatchObject({ outcome: "started", run: { draftId, state: "RUNNING" } });
		await expect.poll(() => provider.requests.length, SOON).toBe(count);
		return `/${answer.run?.id}`;
	};
	const read = (run: string): Promise<DraftRunView> => call("GET", run);

	const first = await ask(1, 1);
	expect(await read(first)).toMatchObject({ state: "RUNNING", destination: "local" });
	written.resolve(reply());
	await expect.poll(() => read(first), SOON).toMatchObject({ state: "SUCCEEDED", draftRev: 2 });

	const second = await ask(2, 2);
	expect(await call("POST", `${second}/stop`)).toMatchObject({ state: "CANCELLED" });
	expect(await read(second)).toMatchObject({ state: "CANCELLED", draftRev: null });

	await ask(2, 3);
	await hub.close();
	expect(atClose).toEqual([
		{ state: "SUCCEEDED", reason: null },
		{ state: "CANCELLED", reason: "CANCELLED" },
		{ state: "FAILED", reason: "INTERRUPTED" },
	]);
});
