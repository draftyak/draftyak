import { afterEach, describe, expect, it, vi } from "vitest";
import { findProfileCredentialKind } from "../../hub/src/credentials/registry.ts";
import {
	captureEgressPolicy,
	HUB_COMPOSITION_RUNTIME,
	type HubComposed,
	type HubComposition,
	type HubCompositionContext,
	type HubSession,
} from "../../hub/src/index.ts";
import { type SessionFixture, sessionFixture } from "../../hub/test/lifecycle/session-helpers.ts";
import { SIWC_ISSUER } from "../src/auth-host.ts";
import adapter from "../src/compose.ts";
import { checkSiwcEndpoints } from "../src/discovery.ts";
import { readSiwcRegistration } from "../src/registration.ts";
import { createSiwcSignIn, type SiwcSignInDeps } from "../src/signin.ts";
import {
	fixtureClock,
	grant,
	SIGN_IN_AUTH,
	type SiwcCredentialFixture,
	type SiwcGranted,
	ulid,
	until,
} from "./credential-fixture.ts";
import {
	createSiwcAuthFake,
	SIWC_AUTH_ENDPOINTS,
	type SiwcAuthFront,
	type SiwcAuthFrontAnswers,
	startSiwcAuthFront,
} from "./support/siwc-auth-front.ts";

// The composition as the hub runs it: opened and closed by the hub's own session, over its store,
// vault and runtime list, with the auth fake behind the TLS front.

// Records what the composition hands the sign-in, and changes nothing.
vi.mock("../src/signin.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/signin.ts")>();
	return { ...actual, createSiwcSignIn: vi.fn(actual.createSiwcSignIn) };
});

const HOUR = 3_600_000;
const instance = ulid();
const clock = fixtureClock();
let f: SessionFixture | undefined;
let front: SiwcAuthFront | undefined;

afterEach(async () => {
	await f?.remove();
	await front?.close();
});

const unused = (): never => {
	throw new Error("DYTEST unused");
};
// The seam wants every member of its contract; no case here opens the window or reads the state.
function composition(): HubComposition {
	const made = adapter(HUB_COMPOSITION_RUNTIME) as unknown as HubComposition;
	return Object.freeze({
		...made,
		compose: async (context: HubCompositionContext) =>
			Object.assign(
				{ approvalWindow: unused, readState: unused },
				await made.compose(context),
			) as HubComposed,
	});
}

interface Opened {
	readonly session: HubSession;
	readonly deps: SiwcSignInDeps;
	/** One use of the plan's bearer, as the hub's broker makes it. */
	use(reference: string, answers?: SiwcAuthFrontAnswers): Promise<string>;
	row(): ReturnType<typeof readSiwcRegistration>;
}
async function open(at: SessionFixture, auth: SiwcAuthFront): Promise<Opened> {
	const module = composition();
	const session = await at.open({
		clock,
		composition: module,
		instanceLookup: (id) =>
			id === instance ? { name: "DYTEST plan", auth: SIGN_IN_AUTH } : undefined,
	});
	const deps = vi.mocked(createSiwcSignIn).mock.calls.at(-1)?.[0];
	const kind = findProfileCredentialKind(module.credentialKinds, "responses-plan-v1");
	if (deps === undefined || kind === undefined) throw new Error("DYTEST: nothing was composed");
	const binding = { ownerKind: "provider", ownerId: instance, kind: "siwc" } as const;
	return {
		session,
		deps,
		use: (reference, answers) =>
			auth.net(
				() =>
					kind.token(reference, binding, new AbortController().signal, async (bearer) => bearer),
				answers,
			),
		row: () => session.store.read((db) => readSiwcRegistration(db, instance)),
	};
}

function signIn({ session, deps }: Opened, auth: SiwcAuthFront): Promise<SiwcGranted> {
	const { authorization, token, revocation, jwks } = SIWC_AUTH_ENDPOINTS;
	const fixture = {
		store: session.store,
		fake: auth.fake,
		front: auth,
		net: <T>(work: () => T): T => auth.net(work),
		endpoints: checkSiwcEndpoints({ issuer: SIWC_ISSUER, authorization, token, revocation, jwks }),
		auth: deps.auth,
		credentials: { tokenSink: deps.sink },
	};
	return grant(fixture as unknown as SiwcCredentialFixture, { instance });
}

// A lookup that only its cancel ends, one turn later, as Node's own resolver does.
const lookup = (_host: string, signal: AbortSignal): Promise<never> =>
	new Promise((_, reject) => {
		signal.addEventListener("abort", () => setImmediate(reject, signal.reason), { once: true });
	});

describe("the composition in the hub's session", () => {
	it.each([
		["looks the issuer up", false],
		["waits for the answer", true],
	])(
		"is still signed in after a quit while a refresh %s, and refreshes once",
		async (_name, sent) => {
			const at = sessionFixture();
			f = at;
			const auth = await startSiwcAuthFront({ fake: createSiwcAuthFake({ clock: clock.time }) });
			front = auth;
			const first = await open(at, auth);
			expect(captureEgressPolicy(first.deps.auth.policy).allowLocal).toBe(false);
			const granted = await signIn(first, auth);
			clock.advance(HOUR);
			if (sent) auth.answerNext({ hold: true });
			const reached = sent ? auth.requests : auth.resolved;
			const from = reached.length;
			const cut = first
				.use(granted.reference, sent ? undefined : lookup)
				.catch((error: unknown) => error);
			await until(() => reached.length > from);
			await first.session.close();
			expect(await cut).toBeInstanceOf(Error);

			const next = await open(at, auth);
			expect(next.row()).toMatchObject({ signIn: "signed-in", refreshUnanswered: sent });
			expect(await next.use(granted.reference)).not.toBe(granted.accessToken);
			const refreshes = auth.fake
				.tokenRequests()
				.filter(({ grantType }) => grantType === "refresh_token");
			expect(refreshes).toHaveLength(1);
			expect(next.row()).toMatchObject({ signIn: "signed-in", refreshUnanswered: false });
		},
	);
});
