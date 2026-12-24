import { createResponsesApiFake } from "@draftyak/fakes/responses-api";
import {
	type CredentialBinding,
	createProductionProviderBroker,
	ProviderHttpError,
} from "@draftyak/hub";
import { canonicalize } from "@draftyak/protocol/jcs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RESPONSES_SIWC_PATHS, withSiwc } from "../../../packages/fakes-siwc/src/responses-siwc.ts";
import { SIWC_API_HOST } from "../../../packages/protocol-siwc/src/siwc-l2.ts";
import { createSiwcBroker, type SiwcCall, type SiwcOperation } from "../src/broker.ts";
import type { SiwcComposition } from "../src/compose.ts";
import { createSiwcSignIn } from "../src/signin.ts";
import { SIWC_MODELS_URL, SIWC_PROFILE, SIWC_RESPONSES_URL } from "../src/verifier.ts";
import { SIGN_IN_AUTH, ulid } from "./credential-fixture.ts";
import {
	type ComposeSeam,
	denialRows,
	openComposeSeam,
	SEAM_POLICY,
} from "./support/compose-seam.ts";
import { SIWC_AUTH_HOST, SIWC_AUTH_PATHS } from "./support/siwc-auth-front.ts";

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
async function planHub() {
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
	const { reference } = await seam.grant(sink, { instance });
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
	api.enqueue({ kind: "model", model: "benign", times: 8 });
	front.serveApi((url, init) => api.fetch(url, init));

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
			? { draft: DRAFT, settings: { kind: "responses" }, endpoint: SIWC_RESPONSES_URL }
			: {
					operation,
					configuration: { profile: SIWC_PROFILE, endpoint: "https://api.openai.com/v1" },
					input: {},
				};
		const credential = { ownerKind: "provider", ownerId: instance, kind: "siwc" };
		const { signal } = new AbortController();
		const { registry, wrap } = composed();
		const broker = createProductionProviderBroker({
			registry,
			wrap,
			vault: seam.vault.own,
			networkPolicy: SEAM_POLICY,
			credentialKinds: seam.holder,
			currentCall: () => call,
		});
		return front
			.net(() =>
				broker.execute(
					SIWC_PROFILE,
					candidate,
					binding,
					reference,
					credential as unknown as CredentialBinding,
					signal,
				),
			)
			.then(
				({ status }) => String(status),
				(error: unknown) => (error instanceof ProviderHttpError ? "refused" : "thrown"),
			)
			.finally(() => broker.close());
	};
	const begin = (operation: SiwcOperation): SiwcCall =>
		composed().beginCall({ instance, operation, signal: new AbortController().signal });
	const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));

	return {
		instance,
		seam,
		begin,
		send,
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

// These need the hub's draft job and routing, with an API-key and an Anthropic instance enabled
// beside the plan's; both of their fakes must record no request.
describe("a failed plan draft", () => {
	it.todo("ends with its own error for each documented error, as a status and inside a stream");
	it.todo("ends with its own error when the grant lacks the plan scope");
	it.todo("ends with the hub's own refusal for PLAN_USAGE_DISABLED and REAUTH_REQUIRED");
	it.todo("ends UNAVAILABLE with the tokens kept when a refresh fails on the network, 429 or 503");
	it.todo("repairs a draft that breaks the schema once, on the same instance");
	it.todo("ends with its own error when the opt-in is withdrawn before the repair");
});
