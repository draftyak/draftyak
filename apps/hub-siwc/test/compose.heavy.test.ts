import { request } from "node:http";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
	type AdminOpResult,
	type AdminOps,
	createAdminOps,
	runCliAdminOp,
} from "../../hub/src/index.ts";
import {
	bootstrap,
	closeFixture,
	fixture,
	type NativeFixture,
	PIN,
} from "../../hub/test/authz/native-fixture.ts";
import { SIWC_CALLBACK } from "../src/auth-host.ts";
import { SIWC_DISCONNECT_LINES } from "../src/credential.ts";
import { SIWC_BUSY_LINE } from "../src/instance-gate.ts";
import { SIWC_CONNECT_KIND } from "../src/signin.ts";
import { type ComposeSeam, openComposeSeam, watchOutput } from "./support/compose-seam.ts";
import { acquirePortLock, type PortLock } from "./support/port-lock.ts";
import { SIWC_AUTH_PATHS, type SiwcAuthFront } from "./support/siwc-auth-front.ts";

// The composed hub's sign-in on the real callback port, under the machine-wide lock, with the
// admin-op service and its PIN check over the hub's native fixture.

const DISCONNECT = "ai.credential-disconnect";
const CALLBACK = `http://127.0.0.1:${SIWC_CALLBACK.port}/auth/callback`;
let lock: PortLock | undefined;

beforeAll(async () => {
	lock = await acquirePortLock({ label: "hub-callback-1455" });
});
afterAll(() => {
	lock?.release();
});

interface Hub {
	readonly seam: ComposeSeam;
	readonly ops: AdminOps;
	readonly front: SiwcAuthFront;
	close(): Promise<void>;
}

async function composedHub(): Promise<Hub> {
	const f: NativeFixture = await fixture();
	let seam: ComposeSeam | undefined;
	let ops: AdminOps | undefined;
	const close = async (): Promise<void> => {
		try {
			await ops?.close();
			await seam?.close();
		} finally {
			await closeFixture(f);
		}
	};
	try {
		await bootstrap(f);
		const opened = await openComposeSeam();
		seam = opened;
		const { store, audit, registry: devices, pins } = f;
		const made = createAdminOps({ store, audit, devices, pins, clock: opened.clock });
		ops = made;
		await opened.compose(opened.seamContext({ adminOps: { value: made.registry } }));
		const front = await opened.authFront();
		return { seam: opened, ops: made, front, close };
	} catch (error) {
		await close();
		throw error;
	}
}

// The owner's browser: the authorization endpoint's redirect, then a GET of the callback.
async function browse(front: SiwcAuthFront, url: string): Promise<number> {
	const answer = await front.fake.fetch(url, { redirect: "manual" });
	if (answer.status !== 302) throw new Error(`dytest: authorization answered ${answer.status}`);
	const location = new URL(answer.headers.get("location") ?? "");
	return new Promise((resolve, reject) => {
		const sent = request(
			{
				host: "127.0.0.1",
				port: Number(location.port),
				path: `${location.pathname}${location.search}`,
				headers: { host: `127.0.0.1:${location.port}` },
			},
			(reply) => {
				reply.resume();
				reply.once("end", () => resolve(reply.statusCode ?? 0));
			},
		);
		sent.once("error", reject);
		sent.end();
	});
}

interface Ran {
	readonly result: AdminOpResult;
	readonly notices: readonly string[];
	readonly url: string | undefined;
	readonly sent: number;
}

async function run(
	hub: Hub,
	kind: string,
	instance: string,
	pin: string | undefined,
	options: { browse?: boolean; during?: () => Promise<unknown>; signal?: AbortSignal } = {},
): Promise<Ran> {
	const notices: string[] = [];
	const first = Promise.withResolvers<void>();
	const before = hub.front.requests.length;
	const ran = hub.front.net(() =>
		runCliAdminOp(
			hub.ops,
			{ kind, ids: [instance], ...(pin !== undefined && { pin }) },
			{
				onNotice: (line) => {
					notices.push(line);
					first.resolve();
				},
				...(options.signal !== undefined && { signal: options.signal }),
			},
		),
	);
	if (options.browse === true || options.during !== undefined) {
		await Promise.race([first.promise, ran]);
		const url = notices.find((line) => line.startsWith("https://"));
		if (options.during !== undefined) await options.during();
		else if (url !== undefined) await browse(hub.front, url);
	}
	const result = await ran;
	await hub.seam.composition?.settled();
	return {
		result,
		notices,
		url: notices.find((line) => line.startsWith("https://")),
		sent: hub.front.requests.length - before,
	};
}

it("signs in through the CLI on 1455 and disconnects, on the composed hub", async () => {
	const hub = await composedHub();
	try {
		const instance = hub.seam.instances.signIn;
		const missing = await run(hub, SIWC_CONNECT_KIND, instance, undefined);
		const wrong = await run(hub, SIWC_CONNECT_KIND, instance, "000000");
		const signed = await run(hub, SIWC_CONNECT_KIND, instance, PIN, { browse: true });
		const row = hub.seam.row(instance);
		const held = hub.seam.vault.rows().filter(({ kind }) => kind === "siwc");
		const disconnect = await run(hub, DISCONNECT, instance, PIN);
		const after = hub.seam.row(instance);
		expect({
			missing: [missing.result, missing.sent],
			wrong: [wrong.result, wrong.sent],
			url: signed.notices.findIndex((line) => line.startsWith("https://")),
			callback: new URL(signed.url ?? "https://dytest.invalid/").searchParams.get("redirect_uri"),
			done: signed.result.ok && !signed.result.ownerAction,
			row: row?.signIn,
			held: held.map(({ status }) => status),
			reference: held[0]?.reference === row?.credential,
			disconnect: disconnect.result,
			revocations: hub.front.requests.filter(({ target }) => target === SIWC_AUTH_PATHS.revocation)
				.length,
			after: after?.signIn,
			kept: hub.seam.vault.peek(held[0]?.reference ?? "")?.status,
		}).toEqual({
			missing: [{ ok: false, code: "PIN_REQUIRED", notices: [] }, 0],
			wrong: [{ ok: false, code: "PIN_INVALID", notices: [] }, 0],
			url: 1,
			callback: CALLBACK,
			done: true,
			row: "signed-in",
			held: ["active"],
			reference: true,
			disconnect: {
				ok: true,
				ownerAction: false,
				notices: [SIWC_DISCONNECT_LINES.confirmed],
			},
			revocations: 1,
			after: "signed-out",
			kept: "disconnected",
		});
	} finally {
		await hub.close();
	}
});

it("keeps the sign-in's tokens out of every surface but the auth fake's token and revoke forms", async () => {
	const output = watchOutput();
	const hub = await composedHub();
	try {
		const instance = hub.seam.instances.signIn;
		const signed = await run(hub, SIWC_CONNECT_KIND, instance, PIN, { browse: true });
		const reference = hub.seam.row(instance)?.credential ?? "";
		const disconnect = await run(hub, DISCONNECT, instance, PIN);
		const refused: unknown = await hub.seam.holder.kinds
			.get("siwc")
			?.token(
				reference,
				{ ownerKind: "provider", ownerId: instance, kind: "siwc" },
				new AbortController().signal,
				async () => "dytest used",
			)
			.then(
				() => undefined,
				(error: unknown) => error,
			);
		const issued = hub.front.fake.issued();
		const canaries = [...issued.accessTokens, ...issued.refreshTokens, ...issued.idTokens];
		const forms = new Set(
			hub.front.requests
				.filter(
					({ target }) => target === SIWC_AUTH_PATHS.token || target === SIWC_AUTH_PATHS.revocation,
				)
				.map(({ body }) => Buffer.from(body).toString("utf8")),
		);
		const texts = [
			...hub.seam.surfaces(
				hub.seam.composition,
				signed.notices,
				signed.result,
				disconnect.notices,
				disconnect.result,
				refused,
			),
			...output.text(),
		];
		const revoked = hub.front.requests
			.filter(({ target }) => target === SIWC_AUTH_PATHS.revocation)
			.map(({ body }) => Buffer.from(body).toString("utf8"));
		expect({
			signedIn: signed.result.ok,
			disconnected: disconnect.result.ok,
			refused: refused instanceof Error,
			kinds: [issued.accessTokens.length, issued.refreshTokens.length, issued.idTokens.length],
			revoked: revoked.some((body) => issued.refreshTokens.some((token) => body.includes(token))),
			leaked: texts.filter(
				(text) => !forms.has(text) && canaries.some((canary) => text.includes(canary)),
			).length,
		}).toEqual({
			signedIn: true,
			disconnected: true,
			refused: true,
			kinds: [1, 1, 1],
			revoked: true,
			leaked: 0,
		});
	} finally {
		await hub.close();
		output.restore();
	}
});

it("answers a disconnect during a running sign-in as busy and sends nothing", async () => {
	const hub = await composedHub();
	try {
		const instance = hub.seam.instances.signIn;
		const stop = new AbortController();
		let busy: Ran | undefined;
		const signIn = await run(hub, SIWC_CONNECT_KIND, instance, PIN, {
			signal: stop.signal,
			during: async () => {
				busy = await run(hub, DISCONNECT, instance, PIN);
				stop.abort();
			},
		});
		expect({
			busy: busy?.result,
			sent: busy?.sent,
			signIn: signIn.result.ok ? "signed in" : signIn.result.code,
			held: hub.seam.vault.rows().filter(({ kind }) => kind === "siwc").length,
			requests: hub.front.requests.length,
		}).toEqual({
			busy: { ok: false, code: "SIGN_IN_BUSY", notices: [SIWC_BUSY_LINE] },
			sent: 0,
			signIn: "SIGN_IN_CANCELLED",
			held: 0,
			requests: signIn.sent,
		});
	} finally {
		await hub.close();
	}
});
