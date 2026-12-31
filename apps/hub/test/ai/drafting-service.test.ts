import { setImmediate as turn } from "node:timers/promises";
import type { DraftContent } from "@draftyak/protocol/entities/draft";
import type { AiProfile } from "@draftyak/protocol/manifest/ai-http";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
	DRAFT_ASK_WAIT_MS,
	type DraftAskAnswer,
	DraftingService,
	type DraftingServiceParts,
} from "../../src/ai/drafting-service.ts";
import { type DraftProvider, DraftProviderError } from "../../src/ai/provider.ts";
import { ON_DEMAND_PROFILES, type ProviderCallOrigin } from "../../src/ai/providers/on-demand.ts";
import { NativeDraftRuns } from "../../src/ai/runs.ts";
import { Authorizer } from "../../src/authz/authorizer.ts";
import {
	closeNativeDeviceConnections,
	type HeldDevicePeer,
	holdNativeDevicePeer,
	nativePeerEkm,
	nativePeerSpki,
} from "../../src/authz/native-peer.ts";
import type { DraftBinding } from "../../src/drafts/revisions.ts";
import type { JobLease } from "../../src/jobs/queue.ts";
import { newId } from "../../src/kernel/ids.ts";
import { HUB_NAMESPACES } from "../../src/kernel/namespaces.ts";
import type { ProviderConsentTarget } from "../../src/policy/consent.ts";
import { holdsAny } from "../credentials/helpers.ts";
import {
	type ProviderConsentFixture,
	providerConsentFixture,
} from "../policy/provider-consent-fixture.ts";
import {
	canary,
	type DraftingFixture,
	draftingFixture,
	MODEL,
	REPLY,
	reply,
	ScriptedProvider,
	type Step,
} from "./drafting-fixture.ts";

/** Every device that is held for a run, so that a test can see when it is let go. */
const holds: HeldDevicePeer[] = vi.hoisted(() => []);
vi.mock("../../src/authz/native-peer.ts", async (original) => {
	const actual = await original<typeof import("../../src/authz/native-peer.ts")>();
	return {
		...actual,
		holdNativeDevicePeer: (...of: Parameters<typeof actual.holdNativeDevicePeer>) => {
			const held = actual.holdNativeDevicePeer(...of);
			holds.push(held);
			return held;
		},
	};
});
/** Whose device asks, once a test says that it isn't the owner's. */
const stranger = vi.hoisted((): { userId: string | undefined } => ({ userId: undefined }));
vi.mock("../../src/authz/authorizer.ts", async (original) => {
	const actual = await original<typeof import("../../src/authz/authorizer.ts")>();
	const { requirePeerDevice } = actual.Authorizer.prototype;
	actual.Authorizer.prototype.requirePeerDevice = function (...of) {
		const grant = requirePeerDevice.apply(this, of);
		return stranger.userId === undefined ? grant : { ...grant, userId: stranger.userId };
	};
	return actual;
});

const OWNER: ProviderCallOrigin = "owner-draft";
const OTHERS: readonly ProviderCallOrigin[] = [
	"owner-test",
	"owner-model-picker",
	"startup",
	"restart",
	"timer",
	"configuration-change",
	"dns-change",
	"auto-draft",
];

/** The revision of the account's choice, as long as a test names no other. */
const CHOICE = 7;
const MAIL: DraftContent = {
	channel: "email",
	to: ["sender@example.invalid"],
	cc: [],
	bcc: [],
	subject: "DYTEST",
	body: "DYTEST",
	attachments: [],
};
const CHAT: DraftContent = {
	channel: "chat",
	body: "DYTEST",
	threadTs: "100.200",
	broadcast: false,
};

let f: DraftingFixture;
const services: DraftingService[] = [];
beforeAll(async () => {
	f = await draftingFixture();
});
afterEach(async () => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	await Promise.all(services.splice(0).map((service) => service.close()));
});
afterAll(() => f?.close());

function open(
	on: DraftingFixture,
	provider: DraftProvider | (() => Promise<DraftProvider>),
	more: Partial<DraftingServiceParts> = {},
): DraftingService {
	const { registry, authorizer, database, accounts, revisions, nativeClock } = on.native;
	const service = new DraftingService({
		registry,
		authorizer,
		database,
		accounts,
		revisions,
		replies: on.replies,
		prompts: on.prompts,
		runs: on.runs,
		routing: on.routing,
		clock: nativeClock,
		providers: {
			provider: typeof provider === "function" ? provider : async () => provider,
			close: async () => {},
		},
		chosenProvider: () => ({
			instanceId: typeof provider === "function" ? newId() : provider.target.instanceId,
			revision: CHOICE,
		}),
		...more,
	});
	services.push(service);
	return service;
}
const scripted = (
	steps: readonly Step[],
	target: ProviderConsentTarget = f.target(),
): ScriptedProvider => new ScriptedProvider(target, steps);

async function until(ready: () => boolean): Promise<void> {
	for (const end = performance.now() + 30_000; !ready(); await turn())
		if (performance.now() > end) throw new Error("DYTEST condition never held");
}
/** A model that answers nobody and stops when it is told to. */
const silent: Step = (_request, { signal }) =>
	new Promise((_resolve, reject) => {
		signal.addEventListener("abort", () => reject(new DraftProviderError()), { once: true });
	});

const askFor = (
	service: DraftingService,
	{ draftId }: Pick<DraftBinding, "draftId">,
	{
		origin = OWNER as ProviderCallOrigin,
		expectedRev = 1,
		instruction = "",
		routingRevision = null as number | null,
		on = f,
		current = () => {},
	} = {},
) =>
	service.ask(
		on.native.peer,
		{ draftId, expectedRev, instruction, routingRevision },
		origin,
		current,
	);

function runOf(answer: Awaited<ReturnType<typeof askFor>>): NonNullable<DraftAskAnswer["run"]> {
	if (typeof answer !== "object" || answer.outcome !== "started" || answer.run === null)
		throw new Error(`DYTEST no run was started: ${JSON.stringify(answer)}`);
	return answer.run;
}
const refused = (refusal: string) => ({ outcome: "refused", refusal, run: null });
const ended = (service: DraftingService, runId: string): Promise<void> =>
	until(() => service.read(f.native.peer, runId)?.state !== "RUNNING");

/** A draft that the owner began without a message to reply to. */
function begun(
	{ account: { account }, revisions, store }: ProviderConsentFixture,
	content: DraftContent,
	conversationId: string | null,
): DraftBinding {
	const { channel } = content;
	const binding = { draftId: newId(), accountId: account.id, conversationId, channel };
	store.write((tx) =>
		revisions.createInTransaction(tx, {
			...binding,
			author: { kind: "owner", id: account.userId },
			content,
			flags: [],
		}),
	);
	return binding;
}

function setRights(on: DraftingFixture, mask: number): void {
	on.native.store.write((tx) => tx.run("UPDATE main.devices SET capabilities=?", [mask]));
}

describe("an ask", () => {
	it("answers with the running run, which then shows how it ended", async () => {
		const binding = f.draft();
		const provider = scripted([reply()]);
		const service = open(f, provider);
		const answer = await askFor(service, binding, { instruction: "DYTEST say yes" });
		const run = runOf(answer);
		expect(answer).toMatchObject({ outcome: "started", refusal: null });
		const shown = {
			id: run.id,
			draftId: binding.draftId,
			accountId: binding.accountId,
			instanceId: provider.target.instanceId,
			model: MODEL,
			retryAt: null,
			startedAt: f.native.clock.wall,
		};
		expect(run).toEqual({
			...shown,
			state: "RUNNING",
			reason: null,
			destination: null,
			tokens: null,
			draftRev: null,
			ownerNotes: null,
			questions: [],
			omittedMessages: null,
			truncatedCharacters: null,
			finishedAt: null,
		});
		await ended(service, run.id);
		expect(service.read(f.native.peer, run.id)).toEqual({
			...shown,
			state: "SUCCEEDED",
			reason: null,
			destination: "local",
			tokens: { input: 11, output: 5 },
			draftRev: 2,
			ownerNotes: REPLY.ownerNotes,
			questions: REPLY.needsOwnerInput,
			omittedMessages: 0,
			truncatedCharacters: 0,
			finishedAt: f.native.clock.wall,
		});
		expect(f.current(binding).revision.content.body).toBe(REPLY.body);
		expect(provider.requests).toHaveLength(1);
		expect(provider.requests[0]?.prompt).toContain("DYTEST say yes");
		expect(provider.calls[0]?.origin).toBe(OWNER);
	});

	it("starts nothing for a draft that changed, is locked, was discarded or isn't the owner's", async () => {
		const provider = scripted([]);
		const service = open(f, provider);
		const before = f.started();
		const nothing = { refusal: null, run: null };
		const changed = f.draft();
		f.edit(changed, "DYTEST newer");
		expect(await askFor(service, changed)).toEqual({ outcome: "conflict", ...nothing });
		const locked = f.draft();
		f.freeze(locked);
		expect(await askFor(service, locked)).toEqual({ outcome: "locked", ...nothing });
		const discarded = f.draft();
		f.native.store.write((tx) =>
			f.native.revisions.discardInTransaction(tx, { ...discarded, expectedRev: 1 }),
		);
		expect(await askFor(service, discarded)).toBe("INVALID_REQUEST");
		expect(await askFor(service, { draftId: newId() })).toBeUndefined();
		expect(f.started()).toBe(before);
		expect(provider.requests).toEqual([]);
	});

	it("says when a message of the thread is still to come, and when one can't be read", async () => {
		const provider = scripted([]);
		const service = open(f, provider);
		const before = f.started();
		for (const [text, outcome] of [
			["DYTEST", "incomplete"],
			["x".repeat(1_100_000), "unreadable"],
		] as const) {
			const threadId = `DYTEST-${newId()}`;
			const [mail] = await f.mail({ threadId, text, at: 1_000 }, { threadId, at: 2_000 });
			const binding = f.draft({ conversationId: mail?.conversationId ?? "" });
			f.arrive({ threadId, at: 3_000 });
			expect(await askFor(service, binding)).toEqual({ outcome, refusal: null, run: null });
		}
		expect(f.started()).toBe(before);
		expect(provider.requests).toEqual([]);
	});

	it("asks no provider for a chat draft, nor for a new mail", async () => {
		const provider = vi.fn(async () => scripted([]));
		const service = open(f, provider);
		for (const draft of [
			begun(f.native, CHAT, f.conversationId),
			begun(f.native, MAIL, null),
			begun(f.native, MAIL, newId()),
		])
			expect(await askFor(service, draft)).toEqual({
				outcome: "incomplete",
				refusal: null,
				run: null,
			});
		expect(provider).not.toHaveBeenCalled();
	});

	it("asks no provider while the hub has no mail at all", async () => {
		const { draftruns } = HUB_NAMESPACES;
		const native = await providerConsentFixture({ channel: "email", migrations: { draftruns } });
		try {
			const { database, nativeClock, queue, store } = native;
			const runs = new NativeDraftRuns(store, database, queue, nativeClock);
			const on: DraftingFixture = { ...f, native, runs };
			const provider = vi.fn(async () => scripted([]));
			const service = open(on, provider);
			expect(await askFor(service, begun(native, MAIL, newId()), { on })).toEqual({
				outcome: "incomplete",
				refusal: null,
				run: null,
			});
			expect(provider).not.toHaveBeenCalled();
			await service.close();
		} finally {
			await native.close();
		}
	});

	it("asks no provider for an account that is paused", async () => {
		const own = await draftingFixture();
		try {
			const provider = vi.fn(async () => scripted([]));
			const service = open(own, provider);
			const draft = own.draft();
			const { accounts, database, ref } = own.native;
			database.write((scope) => {
				const { account, generation } =
					accounts.get(scope, own.ownerId, ref.accountId) ?? expect.unreachable();
				accounts.replace(scope, { ...account, status: "paused" }, generation);
			});
			expect(await askFor(service, draft, { on: own })).toEqual(refused("ACCOUNT_INACTIVE"));
			expect(provider).not.toHaveBeenCalled();
			await service.close();
		} finally {
			await own.close();
		}
	});

	it("starts one run for a draft and names the one that is at work", async () => {
		const binding = f.draft();
		const provider = scripted([silent, reply()]);
		const service = open(f, provider);
		const { id } = runOf(await askFor(service, binding));
		await until(() => provider.requests.length === 1);
		const run = service.read(f.native.peer, id);
		expect(await askFor(service, binding)).toEqual({ outcome: "busy", refusal: null, run });
		// Another draft of the account has to wait too, but that run isn't about it.
		expect(await askFor(service, f.draft())).toEqual({
			outcome: "busy",
			refusal: null,
			run: null,
		});
		await service.stop(f.native.peer, id);
		await until(() => f.run(id).state !== "RUNNING");
		const next = runOf(await askFor(service, binding));
		await ended(service, next.id);
		expect(service.read(f.native.peer, next.id)?.state).toBe("SUCCEEDED");
	});

	it("waits for a provider that still has to let go of a stopped run", async () => {
		const late = Promise.withResolvers<ReturnType<typeof reply>>();
		const provider = scripted([() => late.promise, silent]);
		const service = open(f, provider);
		const stopped = runOf(await askFor(service, f.draft()));
		await until(() => provider.requests.length === 1);
		expect(await service.stop(f.native.peer, stopped.id)).toMatchObject({ state: "CANCELLED" });
		const before = f.started();
		const asked = askFor(service, f.draft());
		await turn();
		expect(f.started()).toBe(before);
		late.resolve(reply());
		await service.stop(f.native.peer, runOf(await asked).id);
		expect(f.started()).toBe(before + 1);
	});

	it("starts one run when two asks for a draft wait for the provider together", async () => {
		const binding = f.draft();
		const provider = scripted([silent]);
		const service = open(f, async () => {
			await turn();
			return provider;
		});
		const before = f.started();
		const answers = await Promise.all([askFor(service, binding), askFor(service, binding)]);
		const { id } = runOf(answers[0]);
		// The run may have gone on before the second answer named it.
		expect(answers[1]).toMatchObject({
			outcome: "busy",
			refusal: null,
			run: { id, state: "RUNNING" },
		});
		expect(f.started()).toBe(before + 1);
		await service.stop(f.native.peer, id);
	});

	it.each([
		["AI_PROVIDER_NOT_CHOSEN", "NOT_CHOSEN"],
		["AI_PROVIDER_NOT_ALLOWED", "NOT_ALLOWED"],
		["DYTEST unknown", "UNAVAILABLE"],
	])("asks no provider when the lookup refuses with %s", async (code, refusal) => {
		const provider = vi.fn(async () => scripted([]));
		const service = open(f, provider, { chosenProvider: () => ({ refused: code }) });
		const before = f.started();
		expect(await askFor(service, f.draft())).toEqual(refused(refusal));
		expect(provider).not.toHaveBeenCalled();
		expect(f.started()).toBe(before);
	});

	it.each([
		["AI_INSTANCE_DISABLED", "DISABLED"],
		["AI_INSTANCE_NOT_FOUND", "NOT_ALLOWED"],
		["AI_INSTANCE_MODEL_MISSING", "MODEL_MISSING"],
		["AI_INSTANCE_CREDENTIAL_MISSING", "KEY_MISSING"],
		["AI_PROVIDER_PLUGIN_OFF", "PLUGIN_OFF"],
		["AI_PROVIDER_CONSENT_MISSING", "CONSENT_MISSING"],
		["AI_PROVIDER_ACCOUNT_REFUSED", "ACCOUNT_INACTIVE"],
		["AI_PROVIDER_UNSUPPORTED", "UNAVAILABLE"],
		["toString", "UNAVAILABLE"],
	])("says why the provider refused with %s", async (code, refusal) => {
		const service = open(f, async () => {
			throw Object.assign(new Error("DYTEST secret text"), { code });
		});
		const before = f.started();
		expect(await askFor(service, f.draft())).toEqual(refused(refusal));
		expect(f.started()).toBe(before);
	});

	it("starts nothing when the owner saw another choice than the one that counts now", async () => {
		const provider = scripted([silent, silent]);
		const lookup = vi.fn(async () => provider);
		const service = open(f, lookup);
		const before = f.started();
		for (const routingRevision of [0, CHOICE - 1, CHOICE + 1])
			expect(await askFor(service, f.draft(), { routingRevision })).toEqual(
				refused("CHOICE_CHANGED"),
			);
		expect(lookup).not.toHaveBeenCalled();
		expect(f.started()).toBe(before);
		for (const routingRevision of [CHOICE, null]) {
			const { id } = runOf(await askFor(service, f.draft(), { routingRevision }));
			await service.stop(f.native.peer, id);
		}
	});

	it.each([
		["anew", (instanceId: string) => ({ instanceId, revision: CHOICE + 1 }), "CHOICE_CHANGED"],
		["none any more", () => ({ refused: "AI_PROVIDER_NOT_CHOSEN" }), "NOT_CHOSEN"],
	])(
		"starts nothing when the owner chose %s while the provider opened",
		async (_, next, refusal) => {
			const provider = scripted([]);
			const { instanceId } = provider.target;
			const before = f.started();
			for (const opens of [true, false]) {
				const chosenProvider = vi.fn<DraftingServiceParts["chosenProvider"]>(() => ({
					instanceId,
					revision: CHOICE,
				}));
				const service = open(
					f,
					async () => {
						await turn();
						chosenProvider.mockReturnValue(next(instanceId));
						if (!opens) throw Object.assign(new Error("DYTEST"), { code: "AI_INSTANCE_STALE" });
						return provider;
					},
					{ chosenProvider },
				);
				for (const routingRevision of [CHOICE, null]) {
					chosenProvider.mockReturnValue({ instanceId, revision: CHOICE });
					expect(await askFor(service, f.draft(), { routingRevision })).toEqual(refused(refusal));
				}
			}
			expect(f.started()).toBe(before);
			expect(provider.requests).toEqual([]);
		},
	);

	it("asks no provider for a draft that could take no answer any more", async () => {
		const binding = f.draft();
		const provider = scripted([reply()]);
		const service = open(f, provider);
		const { database, revisions } = f.native;
		// One place among the hundred authors is left, and each run is an author of its own.
		database.write((scope) => {
			const sql = database.sql(scope);
			let current = revisions.currentInTransaction(sql, binding);
			while (current.authors.length < 99)
				current = revisions.appendModelBodyInTransaction(sql, {
					...binding,
					expectedRev: current.draft.rev,
					author: { kind: "ai", id: newId() },
					body: current.revision.content.body,
					flags: current.revision.flags,
				});
		});
		const { id } = runOf(await askFor(service, binding, { expectedRev: 99 }));
		await ended(service, id);
		expect(service.read(f.native.peer, id)).toMatchObject({ state: "SUCCEEDED", draftRev: 100 });
		const before = f.started();
		expect(await askFor(service, binding, { expectedRev: 100 })).toEqual(refused("DRAFT_FULL"));
		expect(f.started()).toBe(before);
		expect(provider.requests).toHaveLength(1);
	});

	it("starts nothing once nobody waits for its answer", async () => {
		const binding = f.draft();
		const service = open(f, scripted([reply()]));
		const before = f.started();
		const gone = new Error("DYTEST request is over");
		await expect(
			askFor(service, binding, {
				current: () => {
					throw gone;
				},
			}),
		).rejects.toBe(gone);
		expect(f.started()).toBe(before);
	});
});

describe("an ask while the hub fetches the account's mail", () => {
	const nothing = { refusal: null, run: null };
	const complete = (page: JobLease): void =>
		f.native.database.write((scope) => f.native.queue.complete(scope, page));
	/** As in a sync, the end of one page's job stores the next one's, and here `claim` takes it. */
	const nextPage = (page: JobLease, claim: boolean): JobLease | undefined =>
		f.native.database.write((scope) => {
			const { queue, ref } = f.native;
			queue.complete(scope, page);
			const next = { id: newId(), accountId: ref.accountId, ownerId: f.ownerId, refId: newId() };
			queue.enqueue(scope, { ...next, kind: "sync" });
			return claim ? queue.claim(scope, ref.accountId) : undefined;
		});
	const due = (): JobLease | undefined =>
		f.native.database.write((scope) => f.native.queue.claim(scope, f.native.ref.accountId));

	it("gets its turn between two pages", async () => {
		const service = open(f, scripted([silent]));
		const page = f.lease();
		const before = f.started();
		const asked = [askFor(service, f.draft()), askFor(service, f.draft())];
		await turn();
		expect(f.started()).toBe(before);
		nextPage(page, false);
		// The job runner looks for the next page in the event loop's next turn.
		await turn();
		expect(due()).toBeUndefined();
		const answers = await Promise.all(asked);
		expect(f.started()).toBe(before + 1);
		const started = answers.findIndex((one) => typeof one === "object" && one.run !== null);
		expect(answers[1 - started]).toEqual({ outcome: "busy", ...nothing });
		await service.stop(f.native.peer, runOf(answers[started]).id);
		complete(due() ?? expect.unreachable());
	});

	it("says so once its request can't wait any longer", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
		const service = open(f, scripted([]));
		const before = f.started();
		const page = f.lease();
		const answered = vi.fn();
		const asked = askFor(service, f.draft());
		void asked.then(answered);
		await vi.advanceTimersByTimeAsync(DRAFT_ASK_WAIT_MS / 2);
		const next = nextPage(page, true) ?? expect.unreachable();
		await vi.advanceTimersByTimeAsync(DRAFT_ASK_WAIT_MS / 2 - 1);
		expect(answered).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(await asked).toEqual({ outcome: "syncing", ...nothing });
		expect(vi.getTimerCount()).toBe(0);
		complete(next);
		await turn();
		expect(f.started()).toBe(before);
	});

	it("goes by the draft and the choice as they are when its turn comes", async () => {
		const provider = scripted([]);
		const { instanceId } = provider.target;
		let revision = CHOICE;
		const service = open(f, provider, { chosenProvider: () => ({ instanceId, revision }) });
		const before = f.started();
		const page = f.lease();
		const edited = f.draft();
		const asked = [
			askFor(service, edited),
			askFor(service, f.draft(), { routingRevision: CHOICE }),
		];
		await turn();
		f.edit(edited, "DYTEST newer");
		revision += 1;
		complete(page);
		expect(await Promise.all(asked)).toEqual([
			{ outcome: "conflict", ...nothing },
			refused("CHOICE_CHANGED"),
		]);
		expect(f.started()).toBe(before);
	});

	it("starts nothing when the hub closes or its request ends", async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const before = f.started();
		const page = f.lease();
		const closing = open(f, scripted([]));
		const closed = expect(askFor(closing, f.draft())).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		await turn();
		await closing.close();
		await closed;
		expect(vi.getTimerCount()).toBe(0);

		const over = new Error("DYTEST request is over");
		const current = vi.fn();
		const late = expect(askFor(open(f, scripted([])), f.draft(), { current })).rejects.toBe(over);
		await turn();
		current.mockImplementation(() => {
			throw over;
		});
		complete(page);
		await late;
		expect(f.started()).toBe(before);
	});
});

describe("a provider that only the owner may call", () => {
	const onDemand = (): ProviderConsentTarget => ({
		...f.target(),
		profileId: ON_DEMAND_PROFILES[0] as AiProfile,
	});

	it.each(OTHERS)("is never asked because of %s", async (origin) => {
		const provider = scripted([], onDemand());
		const service = open(f, provider);
		const before = f.started();
		await expect(askFor(service, f.draft(), { origin })).rejects.toMatchObject({
			code: "PROVIDER_CALL_REFUSED",
		});
		expect(f.started()).toBe(before);
		expect(provider.requests).toEqual([]);
	});

	it("gets a run when the owner asks for a draft", async () => {
		const service = open(f, scripted([], onDemand()));
		const run = runOf(await askFor(service, f.draft()));
		await ended(service, run.id);
	});

	it("doesn't change what other providers are called for", async () => {
		const provider = scripted([reply()]);
		const service = open(f, provider);
		const run = runOf(await askFor(service, f.draft(), { origin: "auto-draft" }));
		await ended(service, run.id);
		expect(provider.calls[0]?.origin).toBe("auto-draft");
	});
});

describe("a run", () => {
	it("loses against the owner's edit", async () => {
		const binding = f.draft();
		const service = open(
			f,
			scripted([
				() => {
					f.edit(binding, "DYTEST the owner's own words");
					return reply();
				},
			]),
		);
		const run = runOf(await askFor(service, binding));
		await ended(service, run.id);
		expect(service.read(f.native.peer, run.id)).toMatchObject({
			state: "FAILED",
			reason: "DRAFT_CHANGED",
			draftRev: null,
			ownerNotes: null,
			questions: [],
		});
		const { draft, revision } = f.current(binding);
		expect(draft.rev).toBe(2);
		expect(revision.content.body).toBe("DYTEST the owner's own words");
	});

	it("shows how much of a long thread its model didn't see", async () => {
		const threadId = `DYTEST-${newId()}`;
		const text = "padding ".repeat(2_200);
		const [mail] = await f.mail({ threadId, text }, { threadId, text }, { threadId, text });
		const service = open(f, scripted([reply()]));
		const binding = f.draft({ conversationId: mail?.conversationId ?? "" });
		const run = runOf(await askFor(service, binding));
		await ended(service, run.id);
		expect(service.read(f.native.peer, run.id)).toMatchObject({
			state: "SUCCEEDED",
			omittedMessages: 1,
			truncatedCharacters: 0,
		});
	});

	it("stops when the owner says so and leaves the draft alone", async () => {
		const binding = f.draft();
		const service = open(f, scripted([silent]));
		const run = runOf(await askFor(service, binding));
		const stopped = await service.stop(f.native.peer, run.id);
		expect(stopped).toMatchObject({ id: run.id, state: "CANCELLED", reason: "CANCELLED" });
		expect(await service.stop(f.native.peer, run.id)).toEqual(stopped);
		expect(service.read(f.native.peer, run.id)).toEqual(stopped);
		expect(f.current(binding).draft.rev).toBe(1);
	});

	it("that has ended can't be stopped any more", async () => {
		const service = open(f, scripted([reply()]));
		const run = runOf(await askFor(service, f.draft()));
		await ended(service, run.id);
		expect(await service.stop(f.native.peer, run.id)).toMatchObject({
			state: "SUCCEEDED",
			reason: null,
		});
	});

	it("reads as unknown when it doesn't exist", async () => {
		const service = open(f, scripted([]));
		expect(service.read(f.native.peer, newId())).toBeUndefined();
		expect(await service.stop(f.native.peer, newId())).toBeUndefined();
	});

	/** Still running by its row, though nothing works on it any more. */
	const lost = (): string => {
		const { draftId, accountId } = f.draft();
		const id = newId();
		f.native.database.write((scope) => {
			f.runs.abandon(
				f.runs.start(scope, {
					id,
					ownerId: f.ownerId,
					accountId,
					draftId,
					instanceId: newId(),
					model: MODEL,
					promptSha256: "0".repeat(64),
				}),
			);
		});
		expect(f.run(id).state).toBe("RUNNING");
		return id;
	};

	it("that a restart cut off ends as interrupted and isn't repeated", async () => {
		const id = lost();
		const provider = scripted([]);
		const service = open(f, provider);
		expect(f.run(id)).toMatchObject({ state: "FAILED", reason: "INTERRUPTED" });
		// One that couldn't be ended doesn't wait for the next start.
		const later = lost();
		for (const run of [id, later])
			expect(service.read(f.native.peer, run)).toMatchObject({
				state: "FAILED",
				reason: "INTERRUPTED",
			});
		expect(provider.requests).toEqual([]);
	});

	it("ends as interrupted when the service closes, before its provider does", async () => {
		const provider = scripted([silent]);
		const closed: string[] = [];
		let runId = "";
		const service = open(f, provider, {
			providers: {
				provider: async () => provider,
				close: async () => {
					closed.push(f.run(runId).state);
				},
			},
		});
		runId = runOf(await askFor(service, f.draft())).id;
		await service.close();
		expect(f.run(runId)).toMatchObject({ state: "FAILED", reason: "INTERRUPTED" });
		expect(closed).toEqual(["FAILED"]);
		await expect(askFor(service, f.draft())).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(() => service.read(f.native.peer, runId)).toThrow("UNAVAILABLE");
	});

	it("doesn't start when the service closes while the provider opens", async () => {
		const opening = Promise.withResolvers<DraftProvider>();
		const service = open(f, () => opening.promise);
		const before = f.started();
		const asked = askFor(service, f.draft());
		await service.close();
		opening.resolve(scripted([reply()]));
		await expect(asked).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(f.started()).toBe(before);
	});
});

describe("the device", () => {
	it("needs the right to draft, and to read what it asked for", async () => {
		const service = open(f, scripted([silent]));
		const binding = f.draft();
		const run = runOf(await askFor(service, binding));
		try {
			setRights(f, 1);
			await expect(askFor(service, binding)).rejects.toMatchObject({ code: "CAPABILITY_MISSING" });
			await expect(service.stop(f.native.peer, run.id)).rejects.toMatchObject({
				code: "CAPABILITY_MISSING",
			});
			expect(service.read(f.native.peer, run.id)?.id).toBe(run.id);
			setRights(f, 2);
			expect(() => service.read(f.native.peer, run.id)).toThrow("CAPABILITY_MISSING");
		} finally {
			setRights(f, 31);
		}
		await service.stop(f.native.peer, run.id);
	});

	it("gets nothing when it isn't the owner's", async () => {
		const provider = scripted([silent]);
		const service = open(f, provider);
		const binding = f.draft();
		const { id } = runOf(await askFor(service, binding));
		await until(() => provider.requests.length === 1);
		stranger.userId = newId();
		try {
			const refusal = { code: "PRINCIPAL_REFUSED" };
			await expect(askFor(service, binding)).rejects.toMatchObject(refusal);
			await expect(service.stop(f.native.peer, id)).rejects.toMatchObject(refusal);
			expect(() => service.read(f.native.peer, id)).toThrow("PRINCIPAL_REFUSED");
		} finally {
			stranger.userId = undefined;
		}
		expect(service.read(f.native.peer, id)?.state).toBe("RUNNING");
		await service.stop(f.native.peer, id);
	});

	it("loses a run together with its right to draft", async () => {
		const binding = f.draft();
		const service = open(
			f,
			scripted([
				() => {
					setRights(f, 1);
					return reply();
				},
			]),
		);
		try {
			const run = runOf(await askFor(service, binding));
			await until(() => f.run(run.id).state !== "RUNNING");
			expect(f.run(run.id)).toMatchObject({ state: "FAILED", draftRev: null });
			expect(f.current(binding).draft.rev).toBe(1);
		} finally {
			setRights(f, 31);
		}
	});

	it("gets its draft after the connection that asked for it has ended", async () => {
		const own = await draftingFixture();
		try {
			const gate = Promise.withResolvers<void>();
			const provider = new ScriptedProvider(own.target(), [
				async () => {
					await gate.promise;
					return reply();
				},
			]);
			const service = open(own, provider);
			const binding = own.draft();
			const run = runOf(await askFor(service, binding, { on: own }));
			await own.native.closePeer();
			expect(() => service.read(own.native.peer, run.id)).toThrow("PEER_REFUSED");
			gate.resolve();
			await until(() => own.run(run.id).state !== "RUNNING");
			expect(own.run(run.id)).toMatchObject({ state: "SUCCEEDED", draftRev: 2 });
			await service.close();
		} finally {
			await own.close();
		}
	});

	it("starts nothing when its connection ends while the provider opens", async () => {
		const own = await draftingFixture();
		try {
			const opening = Promise.withResolvers<DraftProvider>();
			const service = open(own, () => opening.promise);
			const before = own.started();
			const asked = askFor(service, own.draft(), { on: own });
			await own.native.closePeer();
			opening.resolve(new ScriptedProvider(own.target(), [reply()]));
			await expect(asked).rejects.toMatchObject({ code: "PEER_REFUSED" });
			expect(own.started()).toBe(before);
			await service.close();
		} finally {
			await own.close();
		}
	});

	it("is let go with its run, however that ends, and when none starts", async () => {
		const { authorizer, peer, store } = f.native;
		const right = (): string => {
			const held = holds.at(-1) as HeldDevicePeer;
			try {
				store.read((db) => authorizer.requirePeerDevice(db, held.peer, "draft"));
				return "held";
			} catch (error) {
				return (error as Error).message;
			}
		};
		for (const [steps, state] of [
			[[reply()], "SUCCEEDED"],
			[[], "FAILED"],
		] as const) {
			const run = runOf(await askFor(open(f, scripted(steps)), f.draft()));
			expect(right()).toBe("held");
			await until(() => right() !== "held");
			expect(right()).toBe("PEER_REFUSED");
			expect(f.run(run.id).state).toBe(state);
		}

		const service = open(f, scripted([silent, silent]));
		const stopped = runOf(await askFor(service, f.draft()));
		expect(right()).toBe("held");
		await service.stop(peer, stopped.id);
		expect(right()).toBe("PEER_REFUSED");
		await askFor(service, f.draft());
		expect(right()).toBe("held");
		await service.close();
		expect(right()).toBe("PEER_REFUSED");

		const opening = Promise.withResolvers<DraftProvider>();
		const binding = f.draft();
		const asked = askFor(
			open(f, () => opening.promise),
			binding,
		);
		f.edit(binding, "DYTEST newer");
		const count = holds.length;
		opening.resolve(scripted([]));
		expect(await asked).toMatchObject({ outcome: "conflict" });
		expect(holds).toHaveLength(count + 1);
		expect(right()).toBe("PEER_REFUSED");
	});

	it("is held for drafting only, until it is let go", () => {
		const { authorizer, peer, registry, store } = f.native;
		const grant = (
			held: ReturnType<typeof holdNativeDevicePeer>,
			capability: "read" | "draft" | "approve" | "admin",
			by = authorizer,
		) => store.read((db) => by.requirePeerDevice(db, held.peer, capability).deviceId);
		const held = holdNativeDevicePeer(registry, peer);
		const device = store.read((db) => authorizer.requirePeerDevice(db, peer, "draft").deviceId);
		expect(grant(held, "draft")).toBe(device);
		for (const capability of ["read", "approve", "admin"] as const)
			expect(() => grant(held, capability)).toThrow("PEER_REFUSED");
		expect(() => store.read((db) => authorizer.requirePeerRoute(db, held.peer, "status"))).toThrow(
			"PEER_REFUSED",
		);
		expect(() =>
			store.read((db) => authorizer.requirePeerKind(db, held.peer, "approval.send.v1")),
		).toThrow("PEER_REFUSED");
		expect(() => nativePeerSpki(registry, held.peer)).toThrow("PEER_REFUSED");
		expect(() => nativePeerEkm(registry, held.peer, new Uint8Array(16))).toThrow("PEER_REFUSED");
		expect(() => holdNativeDevicePeer(registry, held.peer)).toThrow("PEER_REFUSED");
		held.release();
		expect(() => grant(held, "draft")).toThrow("PEER_REFUSED");
	});

	it("is no longer held once its connections are ended", async () => {
		const own = await draftingFixture();
		try {
			const { peer, registry, store } = own.native;
			const held = holdNativeDevicePeer(registry, peer);
			const draft = () =>
				store.read((db) => new Authorizer(registry).requirePeerDevice(db, held.peer, "draft"));
			expect(draft().capabilities).toContain("draft");
			expect(() =>
				f.native.store.read((db) => f.native.authorizer.requirePeerDevice(db, held.peer, "draft")),
			).toThrow("PEER_REFUSED");
			closeNativeDeviceConnections(registry, nativePeerSpki(registry, peer));
			expect(draft).toThrow("PEER_REFUSED");
		} finally {
			await own.close();
		}
	});
});

it("keeps nothing of the instruction or the mail in a run, the database or the output", async () => {
	const words = canary("instruction");
	const mail = canary("mail");
	await f.mail({ text: mail });
	const printed = [
		...(["debug", "error", "info", "log", "warn"] as const).map((name) =>
			vi.spyOn(console, name).mockImplementation(() => {}),
		),
		vi.spyOn(process.stdout, "write"),
		vi.spyOn(process.stderr, "write"),
	];
	const provider = scripted([
		reply(),
		(request) => {
			throw new Error(request.prompt);
		},
	]);
	const service = open(f, provider);
	const seen: unknown[] = [];
	for (const _ of [1, 2]) {
		const answer = await askFor(service, f.draft(), { instruction: words });
		await ended(service, runOf(answer).id);
		seen.push(answer, service.read(f.native.peer, runOf(answer).id));
	}
	const output = JSON.stringify(printed.map((spy) => spy.mock.calls));
	vi.restoreAllMocks();
	expect(provider.requests).toHaveLength(2);
	for (const { prompt } of provider.requests) {
		expect(prompt).toContain(words);
		expect(prompt).toContain(mail);
	}
	expect(seen[3]).toMatchObject({ state: "FAILED", reason: "UNAVAILABLE" });
	for (const text of [words, mail]) {
		expect(JSON.stringify(seen)).not.toContain(text);
		expect(output).not.toContain(text);
	}
	expect(holdsAny(f.native.store, f.native.filename, [words, "Owner context: "])).toBe(false);
	const runs = f.native.store.read((sql) => sql.all("SELECT * FROM main.draft_runs"));
	expect(JSON.stringify(runs)).not.toContain(mail);
});
