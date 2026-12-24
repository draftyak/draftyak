import { afterEach, describe, expect, it, vi } from "vitest";
import {
	createInstanceLifecycleRegistry,
	type InstanceLifecycleRegistry,
} from "../../hub/src/ai/instances/lifecycle.ts";
import { readSiwcHostId } from "../src/registration.ts";
import { createSiwcSignIn, type SiwcSignInDeps } from "../src/signin.ts";
import { type SiwcAuditEvent, type SiwcGranted, ulid, until } from "./credential-fixture.ts";
import {
	auditRows,
	type ComposedHub,
	type ComposeSeam,
	openComposedHub,
	openComposeSeam,
} from "./support/compose-seam.ts";
import {
	SIWC_AUTH_ACCOUNT,
	SIWC_AUTH_PATHS,
	type SiwcAuthFront,
} from "./support/siwc-auth-front.ts";

// The removal hook as the hub runs it: composed on the hub's own lifecycle registry, vault, store
// and audit chain, with the auth fake behind the TLS front.

// Records what the composition hands the sign-in, and changes nothing.
vi.mock("../src/signin.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/signin.ts")>();
	return { ...actual, createSiwcSignIn: vi.fn(actual.createSiwcSignIn) };
});

interface Signed extends SiwcGranted {
	readonly instance: string;
}
interface Hub {
	readonly seam: ComposedHub;
	readonly front: SiwcAuthFront;
	readonly signIn: SiwcSignInDeps;
	signedIn(): Promise<Signed>;
	/** What the hub awaits before it deletes the instance. */
	beforeRemove(instance: string): Promise<readonly string[]>;
}

const seams: ComposeSeam[] = [];

afterEach(async () => {
	for (const seam of seams.splice(0)) await seam.close();
});

async function hub(): Promise<Hub> {
	const lifecycle: InstanceLifecycleRegistry<string> = createInstanceLifecycleRegistry<string>();
	const seam = await openComposedHub({ hooks: { lifecycle } });
	seams.push(seam);
	const signIn = vi.mocked(createSiwcSignIn).mock.calls.at(-1)?.[0];
	if (signIn === undefined) throw new Error("DYTEST: no sign-in was composed");
	const front = await seam.authFront();
	return {
		seam,
		front,
		signIn,
		async signedIn() {
			const instance = ulid();
			return { ...(await seam.grant(signIn.sink, { instance })), instance };
		},
		beforeRemove: (instance) => front.net(() => lifecycle.beforeRemove(instance)),
	};
}

/** The instance's audit events after the first `from` rows, from the verified chain. */
function audited({ seam }: Hub, instance: string, from: number): SiwcAuditEvent[] {
	const { jsonl } = seam.store.read((db) =>
		seam.audit.exportVerifiedJsonl(db, { afterSeq: from, limit: 1_000 }),
	);
	return jsonl
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line) as SiwcAuditEvent)
		.filter(({ refs }) => refs.provider === instance)
		.map(({ action, actor, refs }) => ({ action, actor, refs }));
}

/** The revocation's outcome, then the deletion: both by the hub, with ids alone. */
function removal(outcome: "confirmed" | "unconfirmed", signed: Signed): SiwcAuditEvent[] {
	const actor = { kind: "hub", id: null };
	const refs = { provider: signed.instance, credential: signed.reference };
	return [
		{ action: `ai.credential.revocation_${outcome}`, actor, refs },
		{ action: "credential.purged", actor, refs },
	];
}

/** The tables, the audit chain aside, that hold any of the texts. */
function holding({ seam }: Hub, texts: readonly string[]): string[] {
	const tables = seam.tables().filter((name) => name !== "audit_events");
	return seam.store.read((db) =>
		tables.filter((name) =>
			db
				.all<Record<string, unknown>>(`SELECT * FROM main."${name}"`)
				.flatMap((row) => Object.values(row))
				.some((value) => typeof value === "string" && texts.some((text) => value.includes(text))),
		),
	);
}

const refreshState = ({ front }: Hub, { refreshToken = "" }: Signed): string | undefined =>
	front.fake.refreshGrant(refreshToken)?.state;

describe("before an instance or the plugin is removed", () => {
	it("revokes at OpenAI, then deletes the instance's tokens and its row, and no other's", async () => {
		const h = await hub();
		const signed = await h.signedIn();
		const other = await h.signedIn();
		const row = h.seam.row(other.instance);
		const from = auditRows(h.seam.store).count;
		expect(await h.beforeRemove(signed.instance)).toEqual([]);
		expect(refreshState(h, signed)).toBe("revoked");
		expect(audited(h, signed.instance, from)).toEqual(removal("confirmed", signed));
		expect(holding(h, [signed.instance, signed.reference, signed.clientId])).toEqual([]);
		expect(refreshState(h, other)).toBe("current");
		expect(h.seam.row(other.instance)).toEqual(row);
		expect(h.seam.vault.rows().map(({ reference, status }) => [reference, status])).toEqual([
			[other.reference, "active"],
		]);
	});

	it("does so for each instance when the plugin is uninstalled, and keeps the host ID", async () => {
		const h = await hub();
		const signed = [await h.signedIn(), await h.signedIn()];
		const kept = [
			...signed.flatMap(({ instance, reference, clientId }) => [instance, reference, clientId]),
			SIWC_AUTH_ACCOUNT.subject,
			SIWC_AUTH_ACCOUNT.email ?? "",
		];
		expect(holding(h, kept)).toEqual(["credentials", "siwc_registrations"]);
		const from = auditRows(h.seam.store).count;
		const notices = await Promise.all(signed.map(({ instance }) => h.beforeRemove(instance)));
		expect(notices).toEqual([[], []]);
		for (const each of signed) {
			expect(refreshState(h, each)).toBe("revoked");
			expect(audited(h, each.instance, from)).toEqual(removal("confirmed", each));
		}
		expect(h.seam.vault.rows()).toEqual([]);
		expect(holding(h, kept)).toEqual([]);
		expect(h.seam.store.read((db) => readSiwcHostId(db))).toBe(signed[0]?.hostId);
	});

	it("deletes the tokens only once OpenAI answered, and reports an unconfirmed revocation", async () => {
		const h = await hub();
		const signed = await h.signedIn();
		const from = auditRows(h.seam.store).count;
		const sent = h.front.requests.length;
		const held = Promise.withResolvers<void>();
		// An answer of the front's own: the fake revokes nothing, so the token still works.
		h.front.answerNext({ status: 200, after: held.promise });
		const notices = h.beforeRemove(signed.instance);
		try {
			await until(() => h.front.requests.length > sent);
			expect(h.front.requests[sent]?.target).toBe(SIWC_AUTH_PATHS.revocation);
			expect(h.seam.vault.peek(signed.reference)?.status).toBe("active");
			expect(h.seam.row(signed.instance)).toEqual(signed.row);
			expect(audited(h, signed.instance, from)).toEqual([]);
		} finally {
			held.resolve();
		}
		expect(await notices).toEqual(["revoke-unconfirmed"]);
		expect(audited(h, signed.instance, from)).toEqual(removal("unconfirmed", signed));
		expect(h.seam.vault.rows()).toEqual([]);
		expect(holding(h, [signed.instance, signed.reference, signed.clientId])).toEqual([]);
	});

	it("sends nothing and changes nothing for an instance that never signed in", async () => {
		const h = await hub();
		const { apiKey } = h.seam.instances;
		h.seam.vault.addProviderKey(apiKey);
		const rows = h.seam.vault.rows();
		const audit = auditRows(h.seam.store);
		const sent = h.front.requests.length;
		h.seam.events.length = 0;
		expect(await h.beforeRemove(apiKey)).toEqual([]);
		expect(h.seam.events).toEqual([]);
		expect(h.seam.vault.rows()).toEqual(rows);
		expect(auditRows(h.seam.store)).toEqual(audit);
		expect(h.front.requests.length).toBe(sent);
	});

	it.each([
		[
			"while a sign-in runs for it",
			(h: Hub, instance: string) => {
				h.signIn.gate.enter(instance, "sign-in");
				return instance;
			},
		],
		[
			"when the hub names it by anything but its id",
			(_h: Hub, instance: string) => ({ id: instance }) as unknown as string,
		],
	])("refuses to let the instance go %s", async (_when, prepare) => {
		const h = await hub();
		const signed = await h.signedIn();
		const rows = h.seam.vault.rows();
		const sent = h.front.requests.length;
		await expect(h.beforeRemove(prepare(h, signed.instance))).rejects.toMatchObject({
			name: "InstanceLifecycleError",
			failures: [{ kind: "siwc", code: "callback-rejected" }],
			notices: [],
		});
		expect(h.front.requests.length).toBe(sent);
		expect(h.seam.vault.rows()).toEqual(rows);
		expect(h.seam.row(signed.instance)).toEqual(signed.row);
	});

	it("is registered or the composition is refused", async () => {
		const lifecycle = {
			registerBeforeRemove(): never {
				throw new Error("DYTEST lifecycle");
			},
			registerInstanceHosts: () => undefined,
		};
		const seam = await openComposeSeam({ hooks: { lifecycle } });
		seams.push(seam);
		await expect(seam.compose()).rejects.toThrow(/^Sign-in composition refused$/);
	});
});
