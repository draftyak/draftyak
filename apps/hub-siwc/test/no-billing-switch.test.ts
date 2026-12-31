import { createResponsesApiFake } from "@draftyak/fakes/responses-api";
import type { PluginErrorCode } from "@draftyak/protocol/errors";
import { HostFetchParams, type HostFetchResult } from "@draftyak/protocol/host-channel";
import { canonicalize } from "@draftyak/protocol/jcs";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	RESPONSES_SIWC_PATHS,
	type ResponsesSiwcErrorCode,
	type ResponsesSiwcStep,
	withSiwc,
} from "../../../packages/fakes-siwc/src/responses-siwc.ts";
import {
	SIWC_API_HOST,
	SIWC_PLAN_SCOPE,
	SIWC_SCOPES,
} from "../../../packages/protocol-siwc/src/siwc-l2.ts";
import { type PlanChoice, planChoice } from "../../../plugins/ai-responses-siwc/src/siwc/errors.ts";
import {
	type MountedReply,
	mountedPlan,
} from "../../../plugins/ai-responses-siwc/test/siwc/helpers.ts";
import {
	type CredentialBinding,
	createProductionProviderBroker,
	ProviderHttpError,
} from "../../hub/src/index.ts";
import { createSiwcBroker, type SiwcCall, type SiwcOperation } from "../src/broker.ts";
import type { SiwcComposition } from "../src/compose.ts";
import { createSiwcSignIn } from "../src/signin.ts";
import { SIWC_MODELS_URL, SIWC_PROFILE, SIWC_RESPONSES_URL } from "../src/verifier.ts";
import { canary, SIGN_IN_AUTH, tokenAnswer, ulid } from "./credential-fixture.ts";
import {
	type ComposeSeam,
	denialRows,
	openComposeSeam,
	SEAM_POLICY,
} from "./support/compose-seam.ts";
import {
	SIWC_AUTH_HOST,
	SIWC_AUTH_PATHS,
	type SiwcAuthFrontAnswer,
} from "./support/siwc-auth-front.ts";

// The plan is used only for the owner's own action: the composed hub sends nothing by itself, a
// request no hub call asked for is refused and recorded, and an action sends its one request.

vi.mock("../src/signin.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/signin.ts")>();
	return { ...actual, createSiwcSignIn: vi.fn(actual.createSiwcSignIn) };
});

type Action = Exclude<SiwcOperation, "ai_describe">;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const STEP = 15 * MINUTE;
const DRAFT = Object.freeze({
	model: "dytest-plan-model",
	system: "DYTEST system",
	prompt: "DYTEST prompt",
	contextIds: Object.freeze(["c1"]),
});
const BENIGN: readonly ResponsesSiwcStep[] = [{ kind: "model", model: "benign", times: 8 }];
const REFRESH = `POST ${SIWC_AUTH_PATHS.token}`;
const SENT: Readonly<Record<Action, string>> = {
	ai_probe: `GET ${RESPONSES_SIWC_PATHS.models}`,
	ai_models_list: `GET ${RESPONSES_SIWC_PATHS.models}`,
	ai_draft_generate: `POST ${RESPONSES_SIWC_PATHS.responses}`,
};
const ACTIONS = Object.keys(SENT) as Action[];

const seams: ComposeSeam[] = [];
afterEach(async () => {
	for (const seam of seams.splice(0)) await seam.close();
});

/** One signed-in instance in the composed hub, whose provider broker reaches only fakes. */
async function planHub(
	options: {
		readonly scopes?: readonly string[];
		/** The plan's answers to drafts, in order. */
		readonly answers?: readonly ResponsesSiwcStep[];
	} = {},
) {
	const { scopes = SIWC_SCOPES, answers = BENIGN } = options;
	const instance = ulid();
	let name = "DYTEST plan";
	const seam = await openComposeSeam({
		lookup: (asked) =>
			asked === instance ? Object.freeze({ name, auth: SIGN_IN_AUTH }) : undefined,
	});
	seams.push(seam);
	const front = await seam.authFront();
	await front.net(() => seam.compose());
	const sink = vi.mocked(createSiwcSignIn).mock.lastCall?.[0].sink;
	if (sink === undefined) throw new Error("dytest: no token sink");
	const { reference, refreshToken } = await seam.grant(sink, { instance, scopes });
	front.reset();
	const composed = (): SiwcComposition => {
		if (seam.composition === undefined) throw new Error("dytest: nothing composed");
		return seam.composition;
	};

	const { siwcDraftBody } = createSiwcBroker(seam.ports().ports.broker);
	const drafted = siwcDraftBody({ model: DRAFT.model }, DRAFT) as {
		readonly text: { readonly format: { readonly schema: unknown } };
	};
	const { schema } = drafted.text.format;
	const api = withSiwc(createResponsesApiFake({ clock: seam.clock.time }), front.fake, { schema });
	api.enqueue(...answers);
	front.serveApi((url, init) => api.fetch(url, init));

	const credential = {
		ownerKind: "provider",
		ownerId: instance,
		kind: "siwc",
	} as unknown as CredentialBinding;
	const draftBinding = {
		draft: DRAFT,
		settings: { kind: "responses" },
		endpoint: SIWC_RESPONSES_URL,
	};
	const productionBroker = (call: SiwcCall | undefined) => {
		const { registry, wrap } = composed();
		return createProductionProviderBroker({
			registry,
			wrap,
			vault: seam.vault.own,
			networkPolicy: SEAM_POLICY,
			credentialKinds: seam.holder,
			currentCall: () => call,
		});
	};
	/** The request the plan plugin sends for one operation, through the hub's production broker. */
	const send = (call: SiwcCall | undefined, operation: Action): Promise<string> => {
		const drafting = operation === "ai_draft_generate";
		const candidate = {
			method: drafting ? "POST" : "GET",
			url: drafting ? SIWC_RESPONSES_URL : SIWC_MODELS_URL,
			headers: [
				drafting ? ["content-type", "application/json"] : ["accept", "application/json"],
				["authorization", "Bearer brokered"],
			],
			...(drafting && { body: new TextEncoder().encode(canonicalize(drafted)) }),
		};
		const binding = drafting
			? draftBinding
			: {
					operation,
					configuration: { profile: SIWC_PROFILE, endpoint: "https://api.openai.com/v1" },
					input: {},
				};
		const { signal } = new AbortController();
		const broker = productionBroker(call);
		return front
			.net(() => broker.execute(SIWC_PROFILE, candidate, binding, reference, credential, signal))
			.then(
				({ status }) => String(status),
				(error: unknown) => (error instanceof ProviderHttpError ? "refused" : "thrown"),
			)
			.finally(() => broker.close());
	};
	const begin = (operation: SiwcOperation): SiwcCall =>
		composed().beginCall({ instance, operation, signal: new AbortController().signal });
	const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));
	const bytes = (body: HostFetchResult["body"]): Uint8Array | undefined =>
		body && "base64" in body ? new Uint8Array(Buffer.from(body.base64, "base64url")) : undefined;

	/** One owner's draft by the plan plugin itself, over the hub's production broker. */
	const draft = async (): Promise<Drafted> => {
		const call = begin("ai_draft_generate");
		const broker = productionBroker(call);
		const given: HostFetchResult[] = [];
		let reply: MountedReply = {};
		let deliver: (chunk: unknown) => void = () => {};
		const fetch = async (method: string, raw: unknown, signal: AbortSignal) => {
			if (method !== "host/fetch") throw new Error(`dytest: ${method}`);
			const { method: verb, url, headers, body } = HostFetchParams.parse(raw);
			const candidate = { method: verb, url, headers, body: bytes(body) };
			const stream = broker.stream(
				SIWC_PROFILE,
				candidate,
				draftBinding,
				reference,
				credential,
				signal,
				async (chunk) => deliver(chunk),
			);
			void stream.completion.catch(() => undefined);
			const answer = await stream.response;
			given.push(answer);
			if (answer.streamId !== undefined) setImmediate(() => stream.start());
			return answer;
		};
		try {
			await mountedPlan(fetch, async ({ ask, host }) => {
				deliver = (chunk) => host.notify(chunk as never);
				reply = await front.net(() =>
					ask("tools/call", { name: "ai_draft_generate", arguments: { ...DRAFT } }),
				);
			});
		} finally {
			broker.close();
			composed().closeCall(call);
		}
		const { isError = false, structuredContent } = reply.result ?? {};
		const { code } = (structuredContent ?? {}) as { readonly code?: PluginErrorCode };
		return {
			ended: isError && code !== undefined ? [code, planChoice(code)] : "drafted",
			answers: given.map(({ status, headers, body }) =>
				headers.some(([name]) => name === "x-should-retry")
					? { status, headers, body: new TextDecoder().decode(bytes(body)) }
					: status,
			),
		};
	};

	return {
		instance,
		seam,
		front,
		refreshToken,
		begin,
		send,
		draft,
		rename: (to: string): void => {
			name = to;
		},
		restart: () => front.net(() => seam.restart()),
		close: (call: SiwcCall): void => composed().closeCall(call),
		/** Lets the hub's clock run on with no owner about, each step followed by all it set off. */
		async idle(ms: number): Promise<void> {
			for (let gone = 0; gone < ms; gone += STEP)
				await front.net(async () => {
					seam.clock.advance(STEP);
					await settle();
				});
		},
		/** Everything that left the hub, and each token read for it. */
		traffic: () => ({
			lookups: [...front.resolved],
			auth: front.requests
				.filter(({ host }) => host === SIWC_AUTH_HOST)
				.map(({ method, target }) => `${method} ${target}`),
			plan: api.siwcRequests().map(({ method, target }) => `${method} ${target}`),
			apiKey: api.forwarded(),
			reads: seam.vaultCalls.filter(({ method }) => method === "withCredential").length,
		}),
	};
}

const SILENT = { lookups: [], auth: [], plan: [], apiKey: 0, reads: 0 };
/** A request refused at its credential: the hub looks its host up first, and sends nothing. */
const REFUSED = { ...SILENT, lookups: [SIWC_API_HOST] };
/** How a draft ended for its job: drafted, or an error code with the choice it leaves the owner. */
interface Drafted {
	readonly ended: "drafted" | readonly [PluginErrorCode, PlanChoice | null];
	/** The hub's answers to the plugin: a status, or the whole answer when it is a refusal. */
	readonly answers: readonly unknown[];
}
/** The hub's own refusal, as the plugin gets it. */
const refusal = (status: number, code: string) => ({
	status,
	headers: [
		["content-type", "application/json"],
		["x-should-retry", "false"],
	],
	body: JSON.stringify({ error: { type: "broker_refused", code } }),
});

describe("without the owner", () => {
	it("sends nothing past the token's expiry, after a restart or for a new name", async () => {
		const hub = await planHub();
		const kept = hub.seam.row(hub.instance);
		expect(kept).toMatchObject({ signIn: "signed-in", planUsage: "on" });
		const seen: unknown[] = [];
		const look = (label: string) => {
			seen.push({ label, ...hub.traffic(), waits: hub.seam.clock.pending() });
		};
		await hub.idle(3 * HOUR);
		look("three hours");
		await hub.restart();
		await hub.idle(HOUR);
		look("a restart");
		hub.rename("DYTEST plan, renamed");
		await hub.idle(HOUR);
		look("a new name");
		await hub.restart();
		await hub.idle(HOUR);
		look("a restart under the new name");
		expect(seen).toEqual(
			["three hours", "a restart", "a new name", "a restart under the new name"].map((label) => ({
				label,
				...SILENT,
				waits: 0,
			})),
		);
		expect(hub.seam.row(hub.instance)).toEqual(kept);
		expect(denialRows(hub.seam.store)).toEqual([]);
	});

	it("refuses and records each request a plugin's own timer sends, and reads no token for it", async () => {
		const hub = await planHub();
		const old = hub.begin("ai_probe");
		hub.close(old);
		const outcomes: string[] = [];
		const told: unknown[] = [];
		// 45, 90 and 135 minutes in: the token's hour ends after the first.
		for (let tick = 0; tick < 3; tick++) {
			await hub.idle(45 * MINUTE);
			for (const action of ACTIONS)
				outcomes.push(await hub.send(undefined, action), await hub.send(old, action));
			const at = hub.seam.clock.wallMs();
			for (const _ of ACTIONS)
				told.push(
					{ at, actor: { kind: "hub", id: null }, refs: {} },
					{ at, actor: { kind: "plugin", id: hub.instance }, refs: { instance: hub.instance } },
				);
		}
		expect(outcomes).toEqual(Array.from({ length: 18 }, () => "refused"));
		expect(denialRows(hub.seam.store)).toEqual(told);
		expect(hub.traffic()).toEqual(SILENT);
	});
});

describe("an owner's action", () => {
	it.each(ACTIONS)(
		"%s sends its one request with the one refresh it needs, and nothing else",
		async (action) => {
			const hub = await planHub();
			await hub.idle(2 * HOUR);
			const act = async (): Promise<string[]> => {
				const call = hub.begin(action);
				try {
					return [await hub.send(call, action), await hub.send(call, action)];
				} finally {
					hub.close(call);
				}
			};
			const one = {
				lookups: [SIWC_API_HOST, SIWC_AUTH_HOST],
				auth: [REFRESH],
				plan: [SENT[action]],
				apiKey: 0,
				reads: 1,
			};
			expect(await act()).toEqual(["200", "refused"]);
			expect(hub.traffic()).toEqual(one);
			await hub.idle(30 * MINUTE);
			expect(hub.traffic()).toEqual(one);
			// The refreshed token still holds, so the next action needs its own request alone.
			expect(await act()).toEqual(["200", "refused"]);
			expect(hub.traffic()).toEqual({
				...one,
				lookups: [...one.lookups, SIWC_API_HOST],
				plan: [SENT[action], SENT[action]],
				reads: 2,
			});
			expect(denialRows(hub.seam.store)).toHaveLength(2);
		},
	);
});

const DOCUMENTED = {
	subscription_sharing_usage_limit_exceeded: [429, "QUOTA_EXCEEDED", "manage-usage"],
	subscription_sharing_usage_unavailable: [503, "TRANSIENT", "wait"],
	subscription_sharing_user_unavailable: [503, "TRANSIENT", "wait"],
	subscription_sharing_user_not_eligible: [403, "PERMISSION_DENIED", "use-api-key"],
	subscription_sharing_unsupported_capability: [400, "UNSUPPORTED", "use-api-key"],
	subscription_sharing_route_not_supported: [403, "UNSUPPORTED", "use-api-key"],
	subscription_sharing_invalid_user: [401, "AUTH_REVOKED", "sign-in"],
	chatpass_v2_scope_not_authorized: [403, "PERMISSION_DENIED", "use-api-key"],
	chatpass_v2_invalid_authorization_context: [403, "PERMISSION_DENIED", "use-api-key"],
} as const satisfies Readonly<
	Record<ResponsesSiwcErrorCode, readonly [number, PluginErrorCode, PlanChoice]>
>;

// The plugin's draft over the hub's broker, whose one end the draft job gets. The API-key route
// shares the plan's host, so its fake counts every request that would have been billed another way.
describe("a failed plan draft", () => {
	it("ends with its own error for each documented error, as a status and inside a stream", async () => {
		const cases = Object.entries(DOCUMENTED).flatMap(([code, [status, ...ended]]) => [
			{ code: code as ResponsesSiwcErrorCode, form: "http" as const, ended, answers: [status] },
			{ code: code as ResponsesSiwcErrorCode, form: "stream" as const, ended, answers: [200] },
		]);
		const hub = await planHub({
			answers: cases.map(({ code, form }) => ({ kind: "error", code, form })),
		});
		const kept = hub.seam.row(hub.instance);
		const drafts: unknown[] = [];
		for (const { code, form } of cases) drafts.push({ code, form, ...(await hub.draft()) });
		expect(drafts).toEqual(cases);
		expect(hub.traffic()).toEqual({
			lookups: drafts.map(() => SIWC_API_HOST),
			auth: [],
			plan: drafts.map(() => SENT.ai_draft_generate),
			apiKey: 0,
			reads: drafts.length,
		});
		expect(hub.seam.row(hub.instance)).toEqual(kept);
		expect(denialRows(hub.seam.store)).toEqual([]);
	});

	it("ends with its own error when the grant lacks the plan scope", async () => {
		const ended = ["PERMISSION_DENIED", "use-api-key"];
		const off = { ended, answers: [refusal(403, "PLAN_USAGE_DISABLED")] };
		const scopes = SIWC_SCOPES.filter((scope) => scope !== SIWC_PLAN_SCOPE);
		const without = await planHub({ scopes });
		expect(await without.draft()).toEqual(off);
		expect(without.traffic()).toEqual(REFUSED);

		// A refresh can lose the scope later on.
		const hub = await planHub();
		await hub.idle(2 * HOUR);
		hub.front.answerNext(
			tokenAnswer({
				access_token: canary("access"),
				refresh_token: canary("refresh"),
				token_type: "Bearer",
				expires_in: 3_600,
				scope: scopes.join(" "),
			}),
		);
		expect([await hub.draft(), await hub.draft()]).toEqual([off, off]);
		expect(hub.traffic()).toMatchObject({ auth: [REFRESH], plan: [], apiKey: 0 });
	});

	it.each([
		["PLAN_USAGE_DISABLED", 403, { planUsage: "off" }, ["PERMISSION_DENIED", "use-api-key"]],
		["REAUTH_REQUIRED", 401, { signIn: "reauth-required" }, ["AUTH_REVOKED", "sign-in"]],
	] as const)(
		"ends with the hub's own refusal for %s, and sends nothing",
		async (code, status, change, ended) => {
			const hub = await planHub();
			hub.seam.state(hub.instance, change);
			expect(await hub.draft()).toEqual({ ended, answers: [refusal(status, code)] });
			expect(hub.traffic()).toEqual(REFUSED);
		},
	);

	it.each<[string, SiwcAuthFrontAnswer]>([
		["on the network", { drop: true }],
		["with a 429", { status: 429 }],
		["with a 503", { status: 503 }],
	])("ends UNAVAILABLE with the tokens kept when a refresh fails %s", async (_, answer) => {
		const hub = await planHub();
		await hub.idle(2 * HOUR);
		hub.front.answerNext(answer);
		expect(await hub.draft()).toEqual({
			ended: ["TRANSIENT", "wait"],
			answers: [refusal(503, "UNAVAILABLE")],
		});
		expect(hub.traffic()).toMatchObject({ auth: [REFRESH], plan: [], apiKey: 0 });
		expect(hub.seam.row(hub.instance)).toMatchObject({ signIn: "signed-in", planUsage: "on" });
		// The owner's next draft refreshes with the same token.
		expect(await hub.draft()).toEqual({ ended: "drafted", answers: [200] });
		const sent = hub.front.requests
			.filter(({ target }) => target === SIWC_AUTH_PATHS.token)
			.map(({ body }) => new URLSearchParams(Buffer.from(body).toString()).get("refresh_token"));
		expect(sent).toEqual([hub.refreshToken, hub.refreshToken]);
		expect(hub.traffic()).toMatchObject({ plan: [SENT.ai_draft_generate], apiKey: 0 });
	});

	// These need the hub's draft job with its one repair, and its routing: an API-key and an
	// Anthropic instance are enabled for the same account, and their fakes must record no request.
	it.todo("repairs a draft that breaks the schema once, on the same instance");
	it.todo("ends with its own error when the opt-in is withdrawn before the repair");
	it.todo("sends nothing to the API-key and Anthropic instances its account has enabled too");
});
