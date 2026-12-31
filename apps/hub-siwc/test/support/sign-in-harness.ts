import { request } from "node:http";
import { createAdminOps } from "../../../hub/src/authz/admin-ops.ts";
import {
	type AdminOpHandler,
	type AdminOpRegistry,
	type AdminOpResult,
	type AdminOps,
	type AuditInput,
	captureEgressPolicy,
	createPinnedHttpsConnection,
	type NativeDevicePeer,
	resolveEgressAnswers,
	runCliAdminOp,
	type SqlReader,
	type SqlTransaction,
	validateEgressAnswers,
} from "../../../hub/src/index.ts";
import {
	admit,
	bootstrap,
	closeFixture,
	device,
	fixture,
	idOf,
	type NativeFixture,
	owner,
	PIN,
} from "../../../hub/test/authz/native-fixture.ts";
import { SIWC_ISSUER, SIWC_RESOURCE, SIWC_SCOPES, type SiwcAuthBase } from "../../src/auth-host.ts";
import {
	createSiwcInstanceGate,
	type SiwcInstanceGate,
	type SiwcInstances,
	type SiwcSignInHint,
	type SiwcSignInHints,
} from "../../src/instance-gate.ts";
import {
	SIWC_MIGRATIONS,
	type SiwcAdminOp,
	type SiwcKept,
	type SiwcTokenSink,
} from "../../src/registration.ts";
import {
	createSiwcSignIn,
	registerSiwcSignIn,
	SIWC_CONNECT_KIND,
	type SiwcSignIn,
	type SiwcSignInStore,
} from "../../src/signin.ts";
import { type ManualClock, manualClock } from "./manual-clock.ts";
import {
	createSiwcAuthFake,
	SIWC_AUTH_ACCOUNT,
	SIWC_AUTH_REGISTRATION_CLIENT,
	type SiwcAuthFake,
	type SiwcAuthFront,
	startSiwcAuthFront,
} from "./siwc-auth-front.ts";

// The sign-in's test hub: the hub's native fixture with the siwc namespace, the admin-op service
// over its real PIN check, the auth fake behind M7.S1's TLS front, and in-memory ports.

export { PIN, SIWC_CONNECT_KIND };
export interface InstanceAuth {
	readonly kind: string;
	readonly [member: string]: unknown;
}
export const SIGN_IN_AUTH: InstanceAuth = Object.freeze({
	kind: "oauth2-dynamic-agent",
	scopes: SIWC_SCOPES,
	requiredGrantedScopes: Object.freeze(["openid"]),
	issuer: SIWC_ISSUER,
	resource: SIWC_RESOURCE,
});
export const API_KEY_AUTH: InstanceAuth = Object.freeze({
	kind: "api-key",
	header: "authorization",
});

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
let serial = 0;
/** A fresh ULID for test ids. */
export function ulid(): string {
	serial += 1;
	let tail = "";
	for (let value = serial, at = 0; at < 8; at++, value = Math.floor(value / 32))
		tail = `${CROCKFORD[value % 32]}${tail}`;
	return `01DYTEST${"0".repeat(10)}${tail}`;
}

let shared: { front: SiwcAuthFront; current: { clock: ManualClock } } | undefined;
/** One front per file; each harness points its fake's time at the harness's clock. */
export async function sharedFront(): Promise<SiwcAuthFront> {
	if (shared === undefined) {
		const current = { clock: manualClock() };
		const fake = createSiwcAuthFake({ clock: { now: () => current.clock.wallMs() } });
		shared = { front: await startSiwcAuthFront({ fake }), current };
	}
	return shared.front;
}
export async function closeSharedFront(): Promise<void> {
	await shared?.front.close();
	shared = undefined;
}

export interface MemorySink extends SiwcTokenSink {
	readonly kept: SiwcKept[];
	readonly transactions: SqlTransaction[];
	fail?: Error;
}
export interface MemoryHints extends SiwcSignInHints {
	readonly saved: Map<string, SiwcSignInHint | Error>;
	readonly calls: { instance: string; signal: AbortSignal }[];
}
export interface StubInstances extends SiwcInstances {
	readonly lookup: Map<string, { name: string; auth: unknown }>;
	readonly calls: string[];
}

export interface Harness {
	readonly f: NativeFixture;
	readonly clock: ManualClock;
	readonly front: SiwcAuthFront;
	readonly fake: SiwcAuthFake;
	readonly ops: AdminOps;
	readonly signIn: SiwcSignIn;
	readonly sink: MemorySink;
	readonly hints: MemoryHints;
	readonly instances: StubInstances;
	readonly gate: SiwcInstanceGate;
	readonly audits: { tx: SqlTransaction; event: AuditInput }[];
	readonly registered: { kind: string; handler: AdminOpHandler; self: unknown }[];
	readonly registry: AdminOpRegistry;
	readonly opIds: string[];
	readonly approverId: string;
	readonly devices: Devices | undefined;
	readonly store: SiwcSignInStore & {
		tamper?: (sql: string, row: Record<string, unknown>) => Record<string, unknown>;
	};
	readonly instance: string;
	/** The issuer answers a registration with the live client it gave the host ID before. */
	oneClientPerHost?: boolean;
	handler(): AdminOpHandler;
	close(): Promise<void>;
}

export const siwcBase = (clock: ManualClock): SiwcAuthBase => ({
	network: {
		captureEgressPolicy,
		resolveEgressAnswers,
		validateEgressAnswers,
		createPinnedHttpsConnection,
	},
	policy: { deniedAddresses: [], deniedPorts: [] },
	clock,
});

// A device confirmed through a pairing window, stored as the hub's own admin-op test stores one: an
// approver confirms the desktop and mobile presets, and the CLI the read and draft one.
async function confirmedDevice(
	f: NativeFixture,
	preset: "desktop" | "mobile" | "cli",
	approver: string,
): Promise<string> {
	const client = await device(f);
	const id = ulid();
	const at = Date.now();
	const [capabilities, via, by] =
		preset === "cli" ? [3, "cli", null] : [preset === "mobile" ? 7 : 31, "approver", approver];
	f.store.write((tx) =>
		tx.run(
			"INSERT INTO main.devices(id, user_id, role, name, spki_sha256, approval_key, claim_window, paired_epoch, paired_at, capabilities, confirmed_epoch, confirmed_via, confirmed_preset, confirmed_by, confirmed_at) VALUES(?, ?, 'device', 'DYTEST confirmed', ?, ?, 'pairing', 0, ?, ?, 0, ?, ?, ?, ?)",
			[
				id,
				owner(f),
				client.transportSpkiSha256,
				client.signingKey,
				at,
				capabilities,
				via,
				preset,
				by,
				at,
			],
		),
	);
	client.id = id;
	return id;
}

/** The desktop app that runs the hub, and a device of each other standing. */
export async function pairedDevices(f: NativeFixture): Promise<Devices> {
	// Devices pair through the sidecar window only before the bootstrap closes it.
	const pending = admit(f, await device(f));
	const revoked = admit(f, await device(f));
	const approverId = idOf(await bootstrap(f));
	f.store.write((tx) => f.registry.revoke(tx, revoked, { kind: "cli" }));
	return {
		approverId,
		pending,
		revoked,
		desktop: await confirmedDevice(f, "desktop", approverId),
		mobile: await confirmedDevice(f, "mobile", approverId),
		drafting: await confirmedDevice(f, "cli", approverId),
	};
}

type Bindings = Parameters<SqlReader["get"]>[1];

// Rows read through the sign-in's store pass the test's tamper hook, when one is set.
function tampered<T extends SqlReader>(db: T, store: Harness["store"]): T {
	const tamper = store.tamper;
	if (tamper === undefined) return db;
	const wrapper: SqlReader & Partial<SqlTransaction> = {
		get<R>(sql: string, bindings?: Bindings): R | undefined {
			const row = db.get<Record<string, unknown>>(sql, bindings);
			return (row === undefined ? undefined : tamper(sql, row)) as R | undefined;
		},
		all: <R>(sql: string, bindings?: Bindings): R[] =>
			db.all<Record<string, unknown>>(sql, bindings).map((row) => tamper(sql, row)) as R[],
		...("run" in db && {
			run: (sql: string, bindings?: Bindings) =>
				(db as unknown as SqlTransaction).run(sql, bindings),
		}),
	};
	return wrapper as T;
}

/**
 * A fresh hub with one sign-in instance on an OS-chosen port; pass `callbackPort` for a fixed port,
 * or `defaultPort` to leave the port unset so the sign-in's own default applies.
 */
export async function harness(
	options: { callbackPort?: number; defaultPort?: boolean; devices?: boolean } = {},
): Promise<Harness> {
	const front = await sharedFront();
	front.reset();
	const clock = manualClock();
	if (shared) shared.current.clock = clock;
	const fake = front.fake;
	fake.useAccount(SIWC_AUTH_ACCOUNT);
	const f = await fixture({ siwc: SIWC_MIGRATIONS });
	const devices = options.devices ? await pairedDevices(f) : undefined;
	const approverId = devices?.approverId ?? idOf(await bootstrap(f));
	const instance = ulid();
	const lookup = new Map<string, { name: string; auth: unknown }>([
		[instance, { name: "ChatGPT plan", auth: SIGN_IN_AUTH }],
	]);
	const instances: StubInstances = {
		lookup,
		calls: [],
		describe(id: string) {
			instances.calls.push(id);
			const entry = lookup.get(id);
			const kind = (entry?.auth as { kind?: unknown } | undefined)?.kind;
			return entry !== undefined && kind === "oauth2-dynamic-agent" ? entry : undefined;
		},
	};
	const hints: MemoryHints = {
		saved: new Map(),
		calls: [],
		async signInHint(id: string, signal: AbortSignal) {
			hints.calls.push({ instance: id, signal });
			const saved = hints.saved.get(id);
			if (saved instanceof Error) throw saved;
			return saved ?? null;
		},
		settled: async () => undefined,
	};
	const sink: MemorySink = {
		kept: [],
		transactions: [],
		keep(tx, kept) {
			if (sink.fail) throw sink.fail;
			sink.kept.push(kept);
			sink.transactions.push(tx);
			return kept.credential ?? ulid();
		},
	};
	const audits: { tx: SqlTransaction; event: AuditInput }[] = [];
	const store: Harness["store"] = {
		read: (work) => f.store.read((db) => work(tampered(db, store))),
		write: (work) => f.store.write((tx) => work(tampered(tx, store))),
	};
	const gate = createSiwcInstanceGate();
	const signIn = createSiwcSignIn({
		clock,
		store,
		audit: {
			append(tx, event) {
				audits.push({ tx, event });
				f.audit.append(tx, event);
			},
		},
		auth: siwcBase(clock),
		sink,
		hints,
		instances,
		gate,
		...(options.defaultPort !== true && { callbackPort: options.callbackPort ?? 0 }),
	});
	const service = createAdminOps({
		store: f.store,
		audit: f.audit,
		devices: f.registry,
		pins: f.pins,
		clock,
	});
	const registered: Harness["registered"] = [];
	const opIds: string[] = [];
	const ops: AdminOpRegistry = {
		registerAdminOp(this: unknown, kind: string, handler: AdminOpHandler) {
			registered.push({ kind, handler, self: this });
			service.registry.registerAdminOp(kind, (op, context) => {
				opIds.push(op.id);
				return handler(op, context);
			});
		},
	};
	registerSiwcSignIn(ops, signIn);
	return {
		f,
		clock,
		front,
		fake,
		ops: service,
		signIn,
		sink,
		hints,
		instances,
		gate,
		audits,
		registered,
		registry: ops,
		opIds,
		approverId,
		devices,
		store,
		instance,
		handler() {
			const entry = registered[0];
			if (entry === undefined) throw new Error("no handler registered");
			return entry.handler;
		},
		async close() {
			signIn.close();
			await service.close();
			await signIn.settled();
			await closeFixture(f);
		},
	};
}

// Under oneClientPerHost, a registration's authorization as the fake sees it: for the live client
// it holds for that host ID, whose callback then names it. Undefined for anything else.
function reused(h: Harness, url: string): { url: string; clientId: string } | undefined {
	const authorization = new URL(url);
	const query = authorization.searchParams;
	if (h.oneClientPerHost !== true || query.get("client_id") !== SIWC_AUTH_REGISTRATION_CLIENT)
		return undefined;
	const host = query.get("ext_agent_host_id");
	const client = h.fake.clients().find((entry) => entry.hostId === host && !entry.removed);
	if (client === undefined) return undefined;
	query.set("client_id", client.clientId);
	query.delete("agent_name_hint");
	return { url: authorization.href, clientId: client.clientId };
}

/** The owner's browser: the authorization endpoint's 302, then a GET of the callback. */
export async function browse(
	h: Harness,
	url: string,
	tamper?: (location: URL) => void,
): Promise<{ status: number; body: string }> {
	const registration = reused(h, url);
	const response = await h.fake.fetch(registration?.url ?? url, { redirect: "manual" });
	if (response.status !== 302) throw new Error(`authorization answered ${response.status}`);
	const location = new URL(response.headers.get("location") ?? "");
	if (registration !== undefined) location.searchParams.set("client_id", registration.clientId);
	tamper?.(location);
	return new Promise((resolve, reject) => {
		const sent = request(
			{
				host: "127.0.0.1",
				port: Number(location.port),
				path: `${location.pathname}${location.search}`,
				headers: { host: `127.0.0.1:${location.port}` },
			},
			(answer) => {
				const chunks: Buffer[] = [];
				answer.on("data", (chunk: Buffer) => chunks.push(chunk));
				answer.once("end", () =>
					resolve({ status: answer.statusCode ?? 0, body: Buffer.concat(chunks).toString() }),
				);
			},
		);
		sent.once("error", reject);
		sent.end();
	});
}

export interface Ran {
	readonly result: AdminOpResult;
	readonly notices: readonly string[];
	readonly url: string | undefined;
}

/** A paired device's id, or a principal that is no device. */
export type DeviceCaller =
	| string
	| { readonly kind: "browser" | "agent" | "plugin"; readonly id: string };

// A device comes in by its live native peer. Nothing gives any other principal one, so its own
// value stands there.
export function peerOf(f: NativeFixture, caller: DeviceCaller): NativeDevicePeer {
	if (typeof caller !== "string") return caller as unknown as NativeDevicePeer;
	const client = f.devices.find((entry) => entry.id === caller);
	if (client === undefined) throw new Error("not a device of this hub");
	return client.peer;
}

// The hub's call once a device approved an op. Which device may, its review, its PIN and the op's
// one use are the hub's own, and are over by now.
async function runApproved(
	h: Harness,
	op: SiwcAdminOp,
	onNotice: (line: string) => void,
	signal = new AbortController().signal,
): Promise<AdminOpResult> {
	h.opIds.push(op.id);
	const { notices, done } = await h.handler()(Object.freeze(op), Object.freeze({ signal }));
	for (const line of notices) onNotice(line);
	return done;
}

/** One admin op through the hub's CLI entry or a device's approval, with the browser step in between. */
export async function run(
	h: Harness,
	entry:
		| { kind: "cli"; pin?: string }
		| {
				kind: "device";
				device: string;
				id?: string;
				/** What the device reviewed; what the hub holds now if left out. */
				subject?: Readonly<Record<string, unknown>>;
		  },
	options: {
		instance?: string;
		ids?: readonly string[];
		browse?: (url: string | undefined) => Promise<unknown>;
		signal?: AbortSignal;
		opKind?: string;
	} = {},
): Promise<Ran> {
	const notices: string[] = [];
	const first = Promise.withResolvers<void>();
	const onNotice = (line: string): void => {
		notices.push(line);
		first.resolve();
	};
	const ids = options.ids ?? [options.instance ?? h.instance];
	const kind = options.opKind ?? SIWC_CONNECT_KIND;
	const ran = h.front.net(() =>
		entry.kind === "cli"
			? runCliAdminOp(
					h.ops,
					{ kind, ids, ...(entry.pin !== undefined && { pin: entry.pin }) },
					{
						onNotice,
						...(options.signal && { signal: options.signal }),
					},
				)
			: runApproved(
					h,
					{
						id: entry.id ?? ulid(),
						kind,
						ids,
						approval: Object.freeze({
							device: entry.device,
							approvedAt: h.clock.wallMs(),
							subject: entry.subject ?? { ...h.signIn.facts(ids[0] ?? "") },
						}),
					},
					onNotice,
					options.signal,
				),
	);
	if (options.browse) {
		await Promise.race([first.promise, ran]);
		const url = notices.find((line) => line.startsWith("https://"));
		await options.browse(url ?? openUrl(h));
	}
	const result = await ran;
	// A revocation the run started never takes an answer a later step scripts on the front.
	await h.signIn.settled();
	return { result, notices, url: notices.find((line) => line.startsWith("https://")) };
}

/** The URL of the last op's open flow, for the device path, which prints none. */
export function openUrl(h: Harness): string | undefined {
	const op = h.opIds.at(-1);
	const flow = op === undefined ? undefined : h.signIn.flow(op);
	return flow?.state === "open" ? flow.authorizationUrl : undefined;
}

/** A CLI sign-in that the browser completes, as the owner would. */
export function cliSignIn(
	h: Harness,
	options: { instance?: string; tamper?: (location: URL) => void } = {},
): Promise<Ran> {
	return run(
		h,
		{ kind: "cli", pin: PIN },
		{
			...(options.instance && { instance: options.instance }),
			browse: async (url) => {
				if (url !== undefined) await browse(h, url, options.tamper);
			},
		},
	);
}

export interface Devices {
	readonly approverId: string;
	readonly pending: string;
	readonly revoked: string;
	/** A desktop approver that isn't the app that runs the hub. */
	readonly desktop: string;
	readonly mobile: string;
	/** A desktop confirmed for reading and drafting only. */
	readonly drafting: string;
}
