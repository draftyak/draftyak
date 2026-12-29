import { types } from "node:util";
import { OperationRequest } from "@draftyak/protocol/device-api";
import { ADMIN_KINDS } from "@draftyak/protocol/statements/admin";
import { AuditChain } from "../audit/chain.ts";
import { dataMember, isPlainFunction } from "../extensions/values.ts";
import { DeviceRegistry, isDeviceRegistry } from "../identity/devices.ts";
import { PinError, type PinProof, PinService } from "../identity/pin.ts";
import { systemClock, type TimerClock } from "../kernel/clock.ts";
import { newId } from "../kernel/ids.ts";
import { HubStore, type SqlReader, type SqlTransaction } from "../store/store.ts";
import { Authorizer } from "./authorizer.ts";
import { plainArray, plainRecord } from "./decide.ts";
import { AUTHZ_ERROR_CODES, AuthzError, type AuthzErrorCode } from "./errors.ts";

/** A device's approval of an op: what its review showed, which device approved it, and when. */
export interface AdminOpApproval {
	/** The device that asked for the op and then approved it. No other device can. */
	readonly device: string;
	readonly approvedAt: number;
	/** The frozen subject whose digest the device signed. Do what it says or fail. */
	readonly subject: Readonly<Record<string, unknown>>;
}
export interface AdminOp {
	readonly id: string;
	readonly kind: string;
	readonly ids: readonly string[];
	/** Set only when a device approved the op; its id is then that of the reviewed operation. */
	readonly approval?: AdminOpApproval;
}
/**
 * A code has up to 64 characters from A-Z, 0-9 and _, the first a letter. `ownerAction` means that
 * the op is done but the owner still has something to do, which the notices name.
 */
export type AdminOpResult =
	| { readonly ok: true; readonly ownerAction: boolean; readonly notices: readonly string[] }
	| { readonly ok: false; readonly code: string; readonly notices: readonly string[] };
/**
 * What a handler returns: lines for the caller, then the result with lines of its own. Each list
 * holds at most 8 lines of 1 to 8192 printable ASCII characters. Anything else is reported as
 * ADMIN_OP_FAILED, even if the work is done, and so is a code that the runner itself refuses with,
 * such as UNAVAILABLE or PIN_REQUIRED: those say that no handler ran. Start the work last: if it
 * fails before the run is returned, nothing handles that failure and the process ends. After an
 * abort `done` must still settle: the caller waits for it, and close() does for up to 10 seconds.
 */
export interface AdminOpRun {
	readonly notices: readonly string[];
	readonly done: Promise<AdminOpResult>;
}
export type AdminOpHandler = (
	op: AdminOp,
	context: { readonly signal: AbortSignal },
) => Promise<AdminOpRun>;
export interface AdminOpRegistry {
	registerAdminOp(kind: string, handler: AdminOpHandler): void;
}

export interface AdminOps {
	readonly registry: AdminOpRegistry;
	/**
	 * Aborts the running handlers and waits for them, but no longer than 10 seconds. Call it before
	 * closing the hub session, which neither stops a running handler nor waits for it.
	 */
	close(): Promise<void>;
}
export interface AdminOpsOptions {
	readonly store: HubStore;
	readonly audit: AuditChain;
	readonly devices: DeviceRegistry;
	readonly pins: PinService;
	readonly clock?: TimerClock;
}
export interface CliAdminOpRequest {
	readonly kind: string;
	/**
	 * What the protocol's OperationRequest takes for this kind, but at most 31 ids: the audit record
	 * names every one. A kind whose request also holds a wanted value, such as the key of a
	 * data.export, has no place for it here and stays closed: INVALID_REQUEST.
	 */
	readonly ids: readonly string[];
	readonly pin?: string;
}
export interface AdminOpRunOptions {
	readonly signal?: AbortSignal;
	readonly onNotice?: (line: string) => void;
}

interface Service {
	readonly store: HubStore;
	readonly audit: AuditChain;
	readonly devices: DeviceRegistry;
	readonly pins: PinService;
	readonly authorizer: Authorizer;
	readonly wallMs: () => unknown;
	readonly after: (ms: number, signal: AbortSignal) => unknown;
	readonly handlers: Map<string, AdminOpHandler>;
	readonly controllers: Set<AbortController>;
	readonly running: Set<Promise<AdminOpResult>>;
	closed: boolean;
	closing: Promise<void> | undefined;
}
interface Input {
	readonly kind: string;
	readonly ids: readonly string[];
	readonly scope: string;
	readonly action: string;
	readonly pin: string | undefined;
	readonly signal: AbortSignal | undefined;
	readonly onNotice: ((line: string) => void) | undefined;
}
type Notify = ((line: string) => void) | undefined;
type Recorded = Pick<Input, "action" | "ids">;

const KINDS: ReadonlySet<string> = new Set<string>(ADMIN_KINDS);
// An audit entry holds 32 ids: the op's own and these.
const MAX_IDS = 31;
const CLOSE_MS = 10_000;
const MAX_NOTICES = 8;
const NOTICE = /^[ -~]{1,8192}$/;
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const FAILED = "ADMIN_OP_FAILED";
const CLI = Object.freeze({ kind: "cli" as const });
const NO_NOTICES: readonly string[] = Object.freeze([]);
const AUTHZ_CODES: ReadonlySet<string> = new Set<string>(AUTHZ_ERROR_CODES);
const PIN_CODES: ReadonlySet<string> = new Set([
	"PIN_REQUIRED",
	"PIN_LOCKED",
	"PIN_INVALID",
	"PIN_CHANGED",
	"PIN_BUSY",
]);
// Every code that means no handler ran.
const REFUSALS: ReadonlySet<string> = new Set([
	...AUTHZ_CODES,
	...PIN_CODES,
	"INVALID_REQUEST",
	"CANCELLED",
]);

const storeRead = HubStore.prototype.read,
	storeWrite = HubStore.prototype.write;
const auditAppend = AuditChain.prototype.append,
	auditVerify = AuditChain.prototype.verify;
const pinVerify = PinService.prototype.verify,
	pinConsume = PinService.prototype.consume,
	pinDiscard = PinService.prototype.discard;
const registryState = DeviceRegistry.prototype.state,
	registryStore = DeviceRegistry.prototype.assertStore;
const requirePrincipal = Authorizer.prototype.requirePrincipal;
const promiseThen = Promise.prototype.then;
const listen = EventTarget.prototype.addEventListener,
	unlisten = EventTarget.prototype.removeEventListener;
const signalAborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, "aborted")?.get;
const services = new WeakMap<object, Service>();

function refuse(code: AuthzErrorCode): never {
	throw new AuthzError(code);
}
const ignore = (): void => {};
const isNativePromise = (value: unknown): value is Promise<unknown> =>
	types.isPromise(value) && !types.isProxy(value);
const refusal = (code: string): AdminOpResult =>
	Object.freeze({ ok: false, code, notices: NO_NOTICES });
const list = (value: unknown, max: number): unknown[] | undefined =>
	types.isProxy(value) ? undefined : plainArray(value, max);

// The platform getter checks only the signal's internal brand, which a plain object holding a
// signal's internal fields also passes; passing it doesn't mean the object takes a listener.
function signalState(value: unknown): boolean | undefined {
	if (value === null || typeof value !== "object" || types.isProxy(value) || !signalAborted)
		return undefined;
	try {
		const state: unknown = Reflect.apply(signalAborted, value, []);
		return typeof state === "boolean" ? state : undefined;
	} catch {
		return undefined;
	}
}

function codeOf(error: unknown): string {
	if (error === null || typeof error !== "object" || types.isProxy(error)) return "UNAVAILABLE";
	const codes =
		error instanceof AuthzError ? AUTHZ_CODES : error instanceof PinError ? PIN_CODES : undefined;
	const code: unknown = codes && Object.getOwnPropertyDescriptor(error, "code")?.value;
	return codes && typeof code === "string" && codes.has(code) ? code : "UNAVAILABLE";
}

const actionOf = (kind: string): string => `admin.${kind.replaceAll("-", "_")}`;

function readInput(request: unknown, options: unknown): Input | string {
	const record = plainRecord(request, ["kind", "ids"], ["pin"]);
	if (!record) return "INVALID_REQUEST";
	const { kind, pin } = record;
	if (typeof kind !== "string" || !KINDS.has(kind)) return "KIND_UNKNOWN";
	const ids = list(record.ids, MAX_IDS);
	if (!ids || !OperationRequest.safeParse({ kind, ids }).success) return "INVALID_REQUEST";
	if (pin !== undefined && typeof pin !== "string") return "INVALID_REQUEST";
	const settings: Record<string, unknown> | undefined =
		options === undefined ? {} : plainRecord(options, [], ["signal", "onNotice"]);
	if (!settings) return "INVALID_REQUEST";
	const { signal, onNotice } = settings;
	if (
		(signal !== undefined && signalState(signal) === undefined) ||
		(onNotice !== undefined && !isPlainFunction(onNotice))
	)
		return "INVALID_REQUEST";
	return {
		kind,
		ids: Object.freeze(ids as string[]),
		scope: [kind, ...ids.slice(0, 1)].join(":").toLowerCase(),
		action: actionOf(kind),
		pin,
		signal: signal as AbortSignal | undefined,
		onNotice: onNotice as Notify,
	};
}

// The hub's owner, if there is one yet, once the policy lets the command line ask for the kind.
function authority(service: Service, db: SqlReader, input: Input): string | undefined {
	if (requirePrincipal.call(service.authorizer, db, CLI, input.kind).pin !== "required")
		refuse("UNAVAILABLE");
	const state = registryState.call(service.devices, db);
	return state.bootstrapDone && state.ownerUserId !== null ? state.ownerUserId : undefined;
}

function wallTime(service: Service): number {
	const at = service.wallMs();
	if (typeof at !== "number" || !Number.isSafeInteger(at) || at < 0) refuse("UNAVAILABLE");
	return at;
}

function recordApproval(
	service: Service,
	tx: SqlTransaction,
	{ action, ids }: Recorded,
	id: string,
	at: number,
	device: string | null,
): void {
	const refs: Record<string, string> = { operation: id };
	for (const [index, target] of ids.entries())
		refs[index === 0 ? "target" : `target${index + 1}`] = target;
	auditAppend.call(service.audit, tx, {
		id: newId(at),
		at,
		action: `${action}.approved`,
		actor: device === null ? { kind: "cli", id: null } : { kind: "device", id: device },
		refs,
	});
}

// Authority, the PIN and the approval record commit together or not at all.
function approve(
	service: Service,
	tx: SqlTransaction,
	input: Input,
	owner: string,
	proof: PinProof,
): string {
	if (authority(service, tx, input) !== owner) refuse("UNAVAILABLE");
	pinConsume.call(service.pins, tx, proof, owner, input.scope);
	const at = wallTime(service);
	const id = newId(at);
	recordApproval(service, tx, input, id, at, null);
	return id;
}

// An approval without an end is an op that the hub stopped under, or whose end couldn't be written.
function recordEnd(service: Service, { action }: Recorded, id: string, ok: boolean): void {
	try {
		const at = wallTime(service);
		storeWrite.call(service.store, (tx: SqlTransaction) =>
			auditAppend.call(service.audit, tx, {
				id: newId(at),
				at,
				action: `${action}.${ok ? "completed" : "failed"}`,
				actor: { kind: "hub", id: null },
				refs: { operation: id },
			}),
		);
	} catch {
		// The op is over, so its answer stands.
	}
}

function readNotices(value: unknown): readonly string[] | undefined {
	const lines = list(value, MAX_NOTICES);
	return lines?.every((line) => typeof line === "string" && NOTICE.test(line))
		? Object.freeze(lines as string[])
		: undefined;
}
function readRun(
	value: unknown,
): { notices: readonly string[]; done: Promise<unknown> } | undefined {
	const record = plainRecord(value, ["notices", "done"]);
	const notices = record && readNotices(record.notices);
	return record && notices && isNativePromise(record.done)
		? { notices, done: record.done }
		: undefined;
}
function readResult(value: unknown): AdminOpResult | undefined {
	const record = plainRecord(value, ["ok", "notices"], ["ownerAction", "code"]);
	const notices = record && readNotices(record.notices);
	if (!record || !notices) return undefined;
	const { ok, ownerAction, code } = record;
	if (ok === true && typeof ownerAction === "boolean" && !Object.hasOwn(record, "code"))
		return Object.freeze({ ok, ownerAction, notices });
	if (
		ok === false &&
		typeof code === "string" &&
		CODE.test(code) &&
		!REFUSALS.has(code) &&
		!Object.hasOwn(record, "ownerAction")
	)
		return Object.freeze({ ok, code, notices });
	return undefined;
}
// A malformed run's done, when it is a plain native promise the run holds as data.
function strayDone(value: unknown): Promise<unknown> | undefined {
	if (value === null || typeof value !== "object" || types.isProxy(value)) return undefined;
	const descriptor = Object.getOwnPropertyDescriptor(value, "done");
	return descriptor && "value" in descriptor && isNativePromise(descriptor.value)
		? descriptor.value
		: undefined;
}
// The value is wrapped so it is never resolved again: a then on a handler's value is not adopted.
function settle(promise: Promise<unknown>): Promise<{ readonly value: unknown }> {
	return new Promise((resolve, reject) => {
		Reflect.apply(promiseThen, promise, [(value: unknown) => resolve({ value }), reject]);
	});
}
function relay(onNotice: Notify, lines: readonly string[]): void {
	if (!onNotice) return;
	for (const line of lines) {
		try {
			const answer: unknown = Reflect.apply(onNotice, undefined, [line]);
			if (isNativePromise(answer)) Reflect.apply(promiseThen, answer, [undefined, ignore]);
		} catch {
			// A listener's failure never changes the op; the caller's signal is its way out.
		}
	}
}

async function handle(
	handler: AdminOpHandler,
	args: readonly [AdminOp, { readonly signal: AbortSignal }],
	controller: AbortController,
	onNotice: Notify,
): Promise<AdminOpResult> {
	const failed = (): AdminOpResult => {
		controller.abort();
		return refusal(FAILED);
	};
	try {
		const pending: unknown = Reflect.apply(handler, undefined, args);
		const promised = isNativePromise(pending);
		let value: unknown = pending;
		try {
			if (promised) value = (await settle(pending)).value;
		} catch {
			return failed();
		}
		// A run returned without its promise is malformed too, but its work is still waited for.
		const run = promised ? readRun(value) : undefined;
		if (!run) {
			controller.abort();
			const done = strayDone(value);
			if (done) await settle(done).then(ignore, ignore);
			return refusal(FAILED);
		}
		relay(onNotice, run.notices);
		let outcome: unknown;
		try {
			outcome = (await settle(run.done)).value;
		} catch {
			return refusal(FAILED);
		}
		const result = readResult(outcome);
		if (!result) return refusal(FAILED);
		relay(onNotice, result.notices);
		return result;
	} catch {
		return failed();
	}
}

async function perform(
	service: Service,
	input: Input,
	controller: AbortController,
): Promise<AdminOpResult> {
	let owner: string | undefined;
	try {
		owner = storeRead.call(service.store, (db: SqlReader) => authority(service, db, input)) as
			| string
			| undefined;
	} catch (error) {
		return refusal(codeOf(error));
	}
	if (owner === undefined) return refusal("NOT_BOOTSTRAPPED");
	const handler = service.handlers.get(input.kind);
	if (!handler) return refusal("UNAVAILABLE");
	if (input.pin === undefined) return refusal("PIN_REQUIRED");
	let proof: PinProof;
	try {
		proof = await pinVerify.call(service.pins, owner, input.pin, input.scope);
	} catch (error) {
		return refusal(codeOf(error));
	}
	let id: string;
	try {
		if (service.closed) return refusal("UNAVAILABLE");
		if (controller.signal.aborted) return refusal("CANCELLED");
		id = storeWrite.call(service.store, (tx: SqlTransaction) =>
			approve(service, tx, input, owner, proof),
		) as string;
	} catch (error) {
		return refusal(codeOf(error));
	} finally {
		pinDiscard.call(service.pins, proof);
	}
	const op: AdminOp = Object.freeze({ id, kind: input.kind, ids: input.ids });
	const result = await handle(
		handler,
		[op, Object.freeze({ signal: controller.signal })],
		controller,
		input.onNotice,
	);
	recordEnd(service, input, id, result.ok);
	return result;
}

async function execute(
	service: Service,
	request: unknown,
	options: unknown,
): Promise<AdminOpResult> {
	const controller = new AbortController();
	const stop = (): void => controller.abort();
	let caller: AbortSignal | undefined;
	service.controllers.add(controller);
	try {
		const input = readInput(request, options);
		if (typeof input === "string") return refusal(input);
		if (input.signal) {
			if (signalState(input.signal)) return refusal("CANCELLED");
			try {
				Reflect.apply(listen, input.signal, ["abort", stop, { once: true }]);
			} catch {
				// An object can pass the platform's brand check and still refuse a listener.
				return refusal("INVALID_REQUEST");
			}
			caller = input.signal;
			// Adding the listener can run the caller's code, which may abort the signal first.
			if (signalState(caller)) return refusal("CANCELLED");
		}
		return await perform(service, input, controller);
	} catch {
		return refusal("UNAVAILABLE");
	} finally {
		service.controllers.delete(controller);
		if (caller) {
			try {
				Reflect.apply(unlisten, caller, ["abort", stop]);
			} catch {
				// A signal changed during the op may refuse the removal; the op's answer stands.
			}
		}
	}
}

// Runs what a device approved. The op's record gets its end even when it could no longer start.
async function executeApproved(
	service: Service,
	op: AdminOp,
	handler: AdminOpHandler,
	recorded: Recorded,
): Promise<AdminOpResult> {
	const controller = new AbortController();
	service.controllers.add(controller);
	try {
		const args = [op, Object.freeze({ signal: controller.signal })] as const;
		const result = service.closed
			? refusal("UNAVAILABLE")
			: await handle(handler, args, controller, undefined);
		recordEnd(service, recorded, op.id, result.ok);
		return result;
	} finally {
		service.controllers.delete(controller);
	}
}

const stateOf = (service: unknown): Service | undefined => {
	const state = service !== null && typeof service === "object" ? services.get(service) : undefined;
	return state?.closed ? undefined : state;
};

// Tracked before the run starts: it can run foreign code at once, close() included.
function track(service: Service, run: () => Promise<AdminOpResult>): Promise<AdminOpResult> {
	const entry = Promise.withResolvers<AdminOpResult>();
	const untrack = (): void => {
		service.running.delete(entry.promise);
	};
	service.running.add(entry.promise);
	Reflect.apply(promiseThen, entry.promise, [untrack, untrack]);
	Reflect.apply(promiseThen, run(), [entry.resolve, () => entry.resolve(refusal("UNAVAILABLE"))]);
	return entry.promise;
}

function enter(service: unknown, request: unknown, options: unknown): Promise<AdminOpResult> {
	const state = stateOf(service);
	return state
		? track(state, () => execute(state, request, options))
		: Promise.resolve(refusal("UNAVAILABLE"));
}

async function drain(service: Service): Promise<void> {
	service.closed = true;
	for (const controller of service.controllers) controller.abort();
	if (service.running.size === 0) return;
	const timer = new AbortController();
	try {
		await Promise.race([
			Promise.allSettled(service.running),
			service.after(CLOSE_MS, timer.signal),
		]);
	} catch {
		// A failed timer ends the wait, as the bound does.
	} finally {
		timer.abort();
	}
}

/** The admin-op service over the hub's own store, audit chain, device registry and PIN service. */
export function createAdminOps(options: AdminOpsOptions): AdminOps {
	let service: Service;
	try {
		const settings = plainRecord(options, ["store", "audit", "devices", "pins"], ["clock"]);
		if (!settings) return refuse("UNAVAILABLE");
		const { store, audit, devices, pins } = settings;
		const clock = settings.clock === undefined ? systemClock : settings.clock;
		if (
			[store, audit, pins, clock].some(
				(value) => value === null || typeof value !== "object" || types.isProxy(value),
			) ||
			!isDeviceRegistry(devices)
		)
			refuse("UNAVAILABLE");
		registryStore.call(devices, store as HubStore);
		pinDiscard.call(pins as PinService, Object.freeze(Object.create(null)));
		storeRead.call(store as HubStore, (db: SqlReader) => auditVerify.call(audit as AuditChain, db));
		const wallMs = dataMember(clock as object, "wallMs", "config"),
			after = dataMember(clock as object, "after", "config");
		if (!isPlainFunction(wallMs) || !isPlainFunction(after)) refuse("UNAVAILABLE");
		service = {
			store: store as HubStore,
			audit: audit as AuditChain,
			devices,
			pins: pins as PinService,
			authorizer: new Authorizer(devices),
			wallMs: () => Reflect.apply(wallMs, clock, []),
			after: (ms, signal) => Reflect.apply(after, clock, [ms, signal]),
			handlers: new Map(),
			controllers: new Set(),
			running: new Set(),
			closed: false,
			closing: undefined,
		};
	} catch {
		throw new AuthzError("UNAVAILABLE");
	}
	function registerAdminOp(this: unknown, kind: unknown, handler: unknown): void {
		if (this !== registry) throw new TypeError("Admin op registry refused");
		if (service.closed) throw new TypeError("Admin op registry closed");
		if (typeof kind !== "string" || !KINDS.has(kind)) throw new TypeError("Admin op kind refused");
		if (!isPlainFunction(handler)) throw new TypeError("Admin op handler refused");
		if (service.handlers.has(kind)) throw new TypeError("Admin op kind already registered");
		service.handlers.set(kind, handler as AdminOpHandler);
	}
	const registry: AdminOpRegistry = Object.freeze({ registerAdminOp });
	const ops: AdminOps = Object.freeze({
		registry,
		close: (): Promise<void> => {
			service.closing ??= drain(service);
			return service.closing;
		},
	});
	services.set(ops, service);
	return ops;
}

/**
 * Runs a registered op as the command line, after the policy allows it and the PIN is right; never
 * rejects. It doesn't check who is calling. The control socket that proves it comes later, so until
 * then the caller must already know that the request comes from the owner's own command line.
 */
export function runCliAdminOp(
	service: AdminOps,
	request: CliAdminOpRequest,
	options?: AdminOpRunOptions,
): Promise<AdminOpResult> {
	return enter(service, request, options);
}

/** Whether an op of this kind could run now. */
export function hasAdminOp(service: AdminOps, kind: string): boolean {
	return stateOf(service)?.handlers.has(kind) === true;
}

/**
 * Records a device's approval inside the transaction that takes it, and answers the op's one start.
 * Call that once the transaction has committed, and not at all if it hasn't. The caller has checked
 * the signature, the PIN and the device's rights; close() stops the op like any other.
 */
export function approveDeviceAdminOp(
	service: AdminOps,
	tx: SqlTransaction,
	op: AdminOp & { readonly approval: AdminOpApproval },
): () => void {
	const state = stateOf(service);
	const handler = state?.handlers.get(op.kind);
	if (!state || !handler) return refuse("UNAVAILABLE");
	const recorded: Recorded = { action: actionOf(op.kind), ids: op.ids };
	recordApproval(state, tx, recorded, op.id, op.approval.approvedAt, op.approval.device);
	let started = false;
	return () => {
		if (started) return;
		started = true;
		void track(state, () => executeApproved(state, op, handler, recorded));
	};
}
